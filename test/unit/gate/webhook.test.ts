// GitHub's webhook through the gate (D84): only signed deliveries pass, one with work in it wakes a
// suspended instance, and one that arrives while the instance goes to sleep isn't lost.
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstanceStatus } from '../../../packages/platform/src/shared/contracts';
import { GITHUB_WEBHOOK_PATH, MAX_WEBHOOK_BODY, hasWork } from '../../../packages/platform/src/gate/webhook';
import { control, env, gate, mockUpstream, newInstance, stub, type Instance, type Upstream } from './helpers';

const SECRET = 'a-long-webhook-secret-0123456789';
const OPENED = JSON.stringify({ action: 'opened', issue: { number: 7 }, repository: { full_name: 'acme/shop' } });

async function sign(body: string, secret = SECRET): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}
async function deliver(i: Instance, o: { event?: string; body?: string; signature?: string | null; path?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  const body = o.body ?? OPENED;
  const signature = o.signature === undefined ? await sign(body) : o.signature;
  return gate(new Request(i.url(o.path ?? GITHUB_WEBHOOK_PATH), {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'x-github-event': o.event ?? 'issues', 'x-github-delivery': 'd-1', ...(signature ? { 'x-hub-signature-256': signature } : {}), ...o.headers },
  }));
}
const callsNamed = async (name: string) => (await control.calls()).filter((c) => c[0] === name);
const withSecret = () => control.script({ webhookSecret: SECRET } as never);
async function instance(status: InstanceStatus | null = 'running'): Promise<Instance> {
  const i = await newInstance(status);
  await withSecret();
  return i;
}

let up: Upstream;
beforeEach(() => {
  up = mockUpstream();
});

describe('what passes', () => {
  it('running: a signed delivery is forwarded byte for byte, without an identity token or cookies', async () => {
    const i = await instance();
    up.respond = () => Response.json({ ok: true }, { status: 202 });
    const res = await deliver(i, { headers: { 'x-worca-identity': 'forged', cookie: '__Host-a=1' } });
    expect(res.status).toBe(202);
    expect(up.bodies).toEqual([OPENED]);
    const h = up.requests[0]!.headers;
    expect(h.get('x-worca-identity')).toBeNull();
    expect(h.get('x-forwarded-host')).toBe(i.host);
    expect(h.get('x-hub-signature-256')).toBe(await sign(OPENED));
    expect(h.get('x-github-event')).toBe('issues');
  });

  it('unsigned, wrongly signed, or no secret stored: the same 404 whatever the status, nothing forwarded or woken', async () => {
    for (const status of ['running', 'suspended', 'stopped'] as const) {
      const i = await instance(status);
      for (const signature of [null, 'sha256=xyz', await sign(OPENED, 'another-secret-0123456789')]) {
        const res = await deliver(i, { signature });
        expect([res.status, await res.json()]).toEqual([404, { error: 'not_found' }]);
      }
      expect(await callsNamed('requestWake')).toEqual([]);
      await control.script({});
      expect((await deliver(i)).status).toBe(404);
    }
    expect(up.requests).toEqual([]);
  });

  it('a malformed signature never reaches the control plane', async () => {
    const i = await instance();
    await deliver(i, { signature: null });
    await deliver(i, { signature: 'sha1=abc' });
    expect(await callsNamed('verifyGithubWebhook')).toEqual([]);
  });

  it('only that path, on the instance itself: others still need a session, the key page has none', async () => {
    const i = await instance();
    for (const path of ['/api/ingress/github/', '/API/ingress/github', '/api/ingress/azure', '/api/automations']) {
      expect((await deliver(i, { path })).status).toBe(403); // cross-origin, no session
    }
    await env.HOSTS.put(i.host, JSON.stringify({ instanceId: i.instanceId, kind: 'keypage', upstream: 'http://127.0.0.1:9100' }));
    expect((await deliver(i)).status).toBe(404);
    expect(up.requests).toEqual([]);
  });

  it('an oversized body is refused before it is checked', async () => {
    const i = await instance();
    expect((await deliver(i, { body: 'x'.repeat(MAX_WEBHOOK_BODY + 1) })).status).toBe(413);
    expect(await callsNamed('verifyGithubWebhook')).toEqual([]);
  });
});

describe('waking', () => {
  it('suspended: work wakes it once, however many deliveries come', async () => {
    const i = await instance('suspended');
    for (let n = 0; n < 3; n++) {
      const res = await deliver(i);
      expect([res.status, await res.json()]).toEqual([202, { ok: true, waking: true }]);
    }
    expect(await callsNamed('requestWake')).toEqual([['requestWake', i.instanceId, 'webhook']]);
    expect(up.requests).toEqual([]);
  });

  it('suspended: a wake that could not be started is tried again by the alarm', async () => {
    const i = await instance('suspended');
    await control.script({ webhookSecret: SECRET, wakeFails: 2 } as never);
    expect((await deliver(i)).status).toBe(202);
    expect((await stub(i).getState()).alarmAt! - Date.now()).toBeGreaterThan(50_000);
    await runDurableObjectAlarm(stub(i)); // fails again
    expect((await stub(i).getState()).alarmAt! - Date.now()).toBeGreaterThan(50_000);
    await runDurableObjectAlarm(stub(i));
    expect(await callsNamed('requestWake')).toHaveLength(3);
    expect(await stub(i).getState()).toMatchObject({ waking: true, alarmAt: null });
  });

  it('suspended: a ping or an event worca ignores is acknowledged and wakes nothing', async () => {
    const i = await instance('suspended');
    for (const [event, body] of [['ping', '{"zen":"x"}'], ['push', '{}'], ['issues', '{"action":"closed"}'], ['issues', 'not json']] as const) {
      const res = await deliver(i, { event, body });
      expect([res.status, await res.json()]).toEqual([202, { ok: true, waking: false }]);
    }
    expect(await callsNamed('requestWake')).toEqual([]);
  });

  it('creating, upgrading and stopped: 503, nothing starts', async () => {
    for (const status of ['creating', 'upgrading', 'stopped'] as const) {
      const i = await instance(status);
      const res = await deliver(i);
      expect([res.status, await res.json()]).toEqual([503, { error: `instance_${status}`, status }]);
      expect(await callsNamed('requestWake')).toEqual([]);
    }
  });

  it('hasWork follows what worca acts on', () => {
    const has = (event: string, payload: unknown) => hasWork(event, new TextEncoder().encode(JSON.stringify(payload)));
    expect(has('issues', { action: 'labeled' })).toBe(true);
    expect(has('pull_request', { action: 'synchronize' })).toBe(true);
    expect(has('pull_request', { action: 'closed' })).toBe(false);
    expect(has('issue_comment', { action: 'created', issue: { number: 1 } })).toBe(true);
    expect(has('issue_comment', { action: 'created', issue: { number: 1, pull_request: {} } })).toBe(false);
    expect(has('constructor', { action: 'opened' })).toBe(false);
    expect(has('issues', null)).toBe(false);
  });
});

describe('the idle clock', () => {
  const age = (i: Instance, seconds: number) => runInDurableObject(stub(i), (o) => {
    const meta = (o as unknown as { meta: { lastVisit: number | null; statusAt: number | null } }).meta;
    meta.lastVisit = meta.statusAt = Date.now() - seconds * 1000;
  });

  it('work counts as a visit; a ping does not', async () => {
    const i = await instance();
    await stub(i).heartbeat(i.instanceId, { suspendable: true, nextScheduledAt: null });
    await age(i, 86_401);
    await deliver(i, { event: 'ping', body: '{}' });
    expect((await stub(i).getState()).lastVisit!).toBeLessThan(Date.now() - 86_000_000);
    await deliver(i);
    expect((await stub(i).getState()).lastVisit!).toBeGreaterThan(Date.now() - 5_000);
    await runDurableObjectAlarm(stub(i));
    expect(await callsNamed('requestSuspend')).toEqual([]);
  });

  /** Idle and asked to suspend, but still `running`: the services are being stopped. */
  async function goingToSleep(): Promise<Instance> {
    const i = await instance();
    await stub(i).heartbeat(i.instanceId, { suspendable: true, nextScheduledAt: null });
    await age(i, 86_401);
    await runDurableObjectAlarm(stub(i));
    expect(await callsNamed('requestSuspend')).toHaveLength(1);
    return i;
  }

  it('work that arrives while the instance goes to sleep wakes it as soon as it is suspended', async () => {
    const i = await goingToSleep();
    up.respond = () => new Response('tunnel down', { status: 530 });
    expect((await deliver(i)).status).toBe(502);
    expect(await callsNamed('requestWake')).toEqual([]);
    await stub(i).setStatus(i.instanceId, 'suspended');
    await runDurableObjectAlarm(stub(i)); // may already have fired by itself
    await vi.waitFor(async () => expect(await callsNamed('requestWake')).toEqual([['requestWake', i.instanceId, 'webhook']]));
  });

  it('work from before the suspend was asked for does not', async () => {
    const i = await instance();
    await deliver(i);
    await new Promise((r) => setTimeout(r, 5));
    await stub(i).heartbeat(i.instanceId, { suspendable: true, nextScheduledAt: null });
    await age(i, 86_401);
    await runDurableObjectAlarm(stub(i));
    await stub(i).setStatus(i.instanceId, 'suspended');
    expect((await stub(i).getState()).alarmAt).toBeNull();
    expect(await callsNamed('requestWake')).toEqual([]);
  });
});
