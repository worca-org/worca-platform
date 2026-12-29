// (g) Idle suspend and wake (D27, D47, D48, D56; instance-lifecycle.md "Suspend and wake"), and
// "Keep running" (D82).
// Needs E2E_FAST=1 for both `npm run dev` and the tests: IDLE_SECONDS=20, RECHECK_SECONDS=10,
// SCHEDULE_WAKE_LEAD_SECONDS=30.
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { skipUnlessUp, IDLE_SECONDS, GATE_PORT, instanceOrigin } from './lib/config.mjs';
import {
  eventually, expectStatus, gateState, getInstance, instanceFetch, instanceFixture, setStubReport, signInToInstance, sleep, stubAdmin, stubInstance, waitForStatus,
} from './lib/flows.mjs';
import { request } from './lib/http.mjs';

const skip = await skipUnlessUp({ needFast: true });
const RECHECK_SECONDS = Number(process.env.E2E_RECHECK_SECONDS || 10);
const WAKE_LEAD_SECONDS = Number(process.env.E2E_WAKE_LEAD_SECONDS || 30);
const SUSPEND_TIMEOUT = (IDLE_SECONDS + RECHECK_SECONDS + 60) * 1000;

describe('idle suspend and wake', { skip }, () => {
  let fx;
  before(async () => {
    fx = await instanceFixture('idle');
  });

  it('is not suspended while the heartbeat says it is busy', async () => {
    const { admin, orgId, inst, member } = fx;
    await setStubReport(inst.id, { suspendable: false, pipelines: { running: 1 } });
    await signInToInstance(member, inst.host); // a visit: the idle clock starts now
    await sleep((IDLE_SECONDS + RECHECK_SECONDS / 2) * 1000);
    assert.equal((await getInstance(admin, orgId, inst.id)).status, 'running');
    assert.equal((await stubInstance(inst.id)).state, 'running');
  });

  it('suspends once idle and suspendable; the next visit shows "starting" and wakes it', async () => {
    const { admin, orgId, inst, member } = fx;
    await setStubReport(inst.id, { suspendable: true, pipelines: {} });
    await waitForStatus(admin, orgId, inst.id, 'suspended', SUSPEND_TIMEOUT);
    await eventually(async () => (await stubInstance(inst.id))?.state === 'stopped', { what: 'services stopped (D48)' });
    const beatsWhileSuspended = (await stubInstance(inst.id)).beats;

    const page = await member.browser.fetch(`http://${inst.host}:${GATE_PORT}/`, { navigate: true });
    assert.equal(page.status, 503, page.describe());
    assert.match(page.text, /starting/i);
    assert.match(page.text, /\/\.gate\/status/, 'the page polls the gate status');
    const api = await instanceFetch(member, inst.host, '/api/x');
    assert.equal(api.status, 503);
    assert.equal(api.json().error, 'instance_starting');

    await eventually(async () => {
      const s = await instanceFetch(member, inst.host, '/.gate/status');
      return s.status === 200 && s.json().status === 'running';
    }, { timeoutMs: 60_000, what: '/.gate/status running' });
    // The status flips while the waking heartbeat is answered; the stub counts it just after.
    await eventually(async () => {
      const st = await stubInstance(inst.id);
      return st.state === 'running' && st.beats > beatsWhileSuspended;
    }, { timeoutMs: 10_000, what: 'stub running and heartbeating again' });
    assert.equal((await getInstance(admin, orgId, inst.id)).status, 'running');
    const echo = await instanceFetch(member, inst.host, '/after-wake');
    assert.equal(echo.status, 200, echo.describe());
  });

  it('a scheduled run wakes a suspended instance shortly before it (D56)', async () => {
    const { admin, orgId, inst } = fx;
    const nowS = Math.floor(Date.now() / 1000);
    const nextScheduledAt = nowS + IDLE_SECONDS + RECHECK_SECONDS + WAKE_LEAD_SECONDS + 30;
    await setStubReport(inst.id, { suspendable: true, pipelines: {}, nextScheduledAt });
    expectStatus(await stubAdmin('POST', `/${inst.id}/heartbeat`), 200, 'beat now'); // the gate object learns the schedule
    await waitForStatus(admin, orgId, inst.id, 'suspended', SUSPEND_TIMEOUT);
    const woke = await waitForStatus(admin, orgId, inst.id, 'running', (nextScheduledAt - Math.floor(Date.now() / 1000) + 60) * 1000);
    assert.ok(Date.now() / 1000 < nextScheduledAt, `woke before the scheduled run (${woke.status})`);
    await setStubReport(inst.id, { nextScheduledAt: null });
  });
});

describe('GitHub webhook (D84)', { skip }, () => {
  it('a signed delivery reaches a running instance and wakes a suspended one; an unsigned or idle one does not', async () => {
    const { admin, orgId, inst } = await instanceFixture('hook');
    const secret = `hook-secret-${Date.now()}-0123456789`;
    const deliver = async (event, payload, key = secret) => {
      const body = JSON.stringify(payload);
      return request(`${instanceOrigin(inst.host)}/api/ingress/github`, {
        method: 'POST', body,
        headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': `d-${Date.now()}`, 'x-hub-signature-256': `sha256=${createHmac('sha256', key).update(body).digest('hex')}` },
      });
    };
    const opened = { action: 'opened', issue: { number: 1 }, repository: { full_name: 'acme/shop' } };
    assert.equal((await deliver('issues', opened)).status, 404, 'no secret stored yet');

    const path = `/api/orgs/${orgId}/instances/${inst.id}`;
    expectStatus(await admin.put(`${path}/git`, { version: 0, webhook: { secret } }), 200, 'store the secret');
    await eventually(async () => {
      const g = expectStatus(await admin.get(`${path}/git`), 200).json();
      return !g.pending && (await stubInstance(inst.id)).state === 'running';
    }, { timeoutMs: 60_000, what: 'secret applied' });
    await eventually(async () => (await deliver('issues', opened)).status === 202, { what: 'delivered to the running instance' });
    const seen = expectStatus(await stubAdmin('GET', `/${inst.id}/requests`), 200).json().requests.filter((r) => r.path === '/api/ingress/github');
    assert.ok(seen.length >= 1 && seen.every((r) => r.identity === false), 'forwarded without an identity token');

    await setStubReport(inst.id, { suspendable: true, pipelines: {} });
    await waitForStatus(admin, orgId, inst.id, 'suspended', SUSPEND_TIMEOUT);
    assert.equal((await deliver('issues', opened, 'not-the-secret-0123456789')).status, 404);
    assert.equal((await deliver('ping', {})).status, 202);
    await sleep(3000);
    assert.equal((await getInstance(admin, orgId, inst.id)).status, 'suspended', 'neither woke it');
    assert.equal((await deliver('issues', opened)).status, 202);
    await waitForStatus(admin, orgId, inst.id, 'running', 60_000);
  });
});

describe('keep running (D82)', { skip }, () => {
  let fx;
  before(async () => {
    fx = await instanceFixture('keep');
  });

  it('an idle, suspendable instance kept running is never suspended; switched off, it sleeps a full idle period later', async () => {
    const { admin, orgId, inst } = fx;
    const path = `/api/orgs/${orgId}/instances/${inst.id}/keep-running`;
    expectStatus(await admin.put(path, { enabled: true }), 200, 'keep running on');
    await setStubReport(inst.id, { suspendable: true, pipelines: {} });
    expectStatus(await stubAdmin('POST', `/${inst.id}/heartbeat`), 200, 'beat now');
    const gs = await gateState(inst.id);
    if (gs) {
      assert.equal(gs.keepRunning, true);
      assert.equal(gs.alarmAt, null, 'no idle alarm');
    }
    await sleep((IDLE_SECONDS + RECHECK_SECONDS * 2) * 1000);
    assert.equal((await getInstance(admin, orgId, inst.id)).status, 'running');
    assert.equal((await stubInstance(inst.id)).state, 'running');

    const offAt = Date.now();
    expectStatus(await admin.put(path, { enabled: false }), 200, 'keep running off');
    const asleep = await waitForStatus(admin, orgId, inst.id, 'suspended', SUSPEND_TIMEOUT);
    assert.equal(asleep.keepRunning, false);
    assert.ok(Date.now() - offAt >= IDLE_SECONDS * 1000, 'not before a full idle period after the switch');
  });

  it('turned on while asleep: wakes nothing; once woken, it stays running', async () => {
    const { admin, orgId, inst, member } = fx;
    if ((await getInstance(admin, orgId, inst.id)).status !== 'suspended') {
      await waitForStatus(admin, orgId, inst.id, 'suspended', SUSPEND_TIMEOUT);
    }
    expectStatus(await admin.put(`/api/orgs/${orgId}/instances/${inst.id}/keep-running`, { enabled: true }), 200, 'keep running on');
    await sleep(5_000);
    assert.equal((await getInstance(admin, orgId, inst.id)).status, 'suspended', 'the switch alone wakes nothing');
    await signInToInstance(member, inst.host); // a visit wakes it
    await waitForStatus(admin, orgId, inst.id, 'running', 60_000);
    await sleep((IDLE_SECONDS + RECHECK_SECONDS * 2) * 1000);
    assert.equal((await getInstance(admin, orgId, inst.id)).status, 'running');
  });
});
