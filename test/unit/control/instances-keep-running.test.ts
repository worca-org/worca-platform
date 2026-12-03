// Keep running (D81): the tenant-admin switch, its audit, the gate call, the heartbeat that carries
// it, and requestSuspend refusing an instance kept running.
import { createExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { requestSuspend, requestWake } from '../../../packages/platform/src/control/instances/rpc-handlers';
import { beat, E, gateFake, installFakes, instanceRow, recorded, seedInstance, seedOrg, testApp } from './instances-helpers';

const app = testApp();
const ctx = () => createExecutionContext();

beforeEach(async () => {
  installFakes();
  await gateFake().reset();
});

const keepCalls = async () => (await gateFake().calls()).filter((c) => c[0] === 'setKeepRunning');
const postBeat = (credential: string, body: unknown) =>
  app.call('POST', '/api/heartbeat', { body, headers: { authorization: `Bearer ${credential}` } });

describe('settings route', () => {
  it('lets tenant admins turn it on and off; audited once per change; members read it', async () => {
    const o = await seedOrg();
    const i = await seedInstance(o.orgId);
    await E.DB.prepare(`INSERT INTO instance_teams (instance_id, team_id) VALUES (?, ?)`).bind(i.id, o.teamA).run();
    const path = `/api/orgs/${o.orgId}/instances/${i.id}/keep-running`;
    expect((await instanceRow(i.id))?.keep_running).toBe(0); // off by default
    expect((await app.call('PUT', path, { user: o.user, body: { enabled: true } })).status).toBe(403);
    expect(await app.call('PUT', path, { user: o.admin, body: { enabled: 'yes' } })).toEqual({ status: 400, json: { error: 'invalid_body' } });
    expect(await app.call('PUT', path, { user: o.admin, body: {} })).toEqual({ status: 400, json: { error: 'invalid_body' } });
    expect(recorded.auditOrg).toEqual([]);

    expect(await app.call('PUT', path, { user: o.admin, body: { enabled: true } })).toEqual({ status: 200, json: { ok: true, keepRunning: true } });
    expect((await instanceRow(i.id))?.keep_running).toBe(1);
    expect(recorded.auditOrg).toEqual([
      { orgId: o.orgId, actorId: o.admin, actorScope: 'tenant', action: 'instance.keep_running_set', targetType: 'instance', targetId: i.id, details: { enabled: true } },
    ]);
    expect(await keepCalls()).toEqual([['setKeepRunning', i.id, true]]);

    // The same value again isn't audited, but is told to the gate again (repairs a missed call).
    expect((await app.call('PUT', path, { user: o.admin, body: { enabled: true } })).status).toBe(200);
    expect(recorded.auditOrg).toHaveLength(1);
    expect(await keepCalls()).toHaveLength(2);

    const seen = await app.call('GET', `/api/orgs/${o.orgId}/instances/${i.id}`, { user: o.user });
    expect(seen.json.keepRunning).toBe(true);

    expect((await app.call('PUT', path, { user: o.admin, body: { enabled: false } })).json).toEqual({ ok: true, keepRunning: false });
    expect((await instanceRow(i.id))?.keep_running).toBe(0);
    expect(recorded.auditOrg.at(-1)).toMatchObject({ action: 'instance.keep_running_set', details: { enabled: false } });
    expect((await keepCalls()).at(-1)).toEqual(['setKeepRunning', i.id, false]);

    const other = await seedOrg();
    expect((await app.call('PUT', path, { user: other.admin, body: { enabled: true } })).status).toBe(404);
  });

  it('every heartbeat carries the stored switch, so a gate object that missed a change catches up', async () => {
    const o = await seedOrg();
    const i = await seedInstance(o.orgId, { keep_running: 1 }); // as if the route's gate call had failed
    await postBeat(i.credential, beat({ suspendable: true }));
    expect((await gateFake().calls()).filter((c) => c[0] === 'heartbeat')).toEqual([
      ['heartbeat', i.id, { suspendable: true, nextScheduledAt: null, keepRunning: true }],
    ]);
  });

  it('suspended and stopped instances: stored, nothing started', async () => {
    const o = await seedOrg();
    const asleep = await seedInstance(o.orgId, { status: 'suspended' });
    const stopped = await seedInstance(o.orgId, { status: 'stopped' });
    for (const i of [asleep, stopped]) {
      expect((await app.call('PUT', `/api/orgs/${o.orgId}/instances/${i.id}/keep-running`, { user: o.admin, body: { enabled: true } })).status).toBe(200);
    }
    expect(recorded.ops).toEqual([]);
    expect(await instanceRow(asleep.id)).toMatchObject({ status: 'suspended', keep_running: 1, pending_op: null });
    expect(await instanceRow(stopped.id)).toMatchObject({ status: 'stopped', keep_running: 1, pending_op: null });
    // A stopped instance still never wakes (D47); a suspended one wakes on a visit as before.
    await requestWake(E, ctx(), stopped.id, 'visit');
    await requestWake(E, ctx(), asleep.id, 'visit');
    expect(recorded.ops).toEqual([{ op: 'wake', instanceId: asleep.id, actorId: null }]);
  });

  it('a deleting instance is stored but not sent to the gate', async () => {
    const o = await seedOrg();
    const i = await seedInstance(o.orgId, { status: 'deleting' });
    expect((await app.call('PUT', `/api/orgs/${o.orgId}/instances/${i.id}/keep-running`, { user: o.admin, body: { enabled: true } })).status).toBe(200);
    expect(await keepCalls()).toEqual([]);
  });
});

describe('suspend (D27 with D81)', () => {
  it('requestSuspend never suspends an instance kept running, whatever the gate thinks', async () => {
    const o = await seedOrg();
    const kept = await seedInstance(o.orgId, { keep_running: 1 });
    const idle = await seedInstance(o.orgId);
    await postBeat(kept.credential, beat({ suspendable: true }));
    await postBeat(idle.credential, beat({ suspendable: true }));
    await requestSuspend(E, ctx(), kept.id);
    await requestSuspend(E, ctx(), idle.id);
    expect(recorded.ops).toEqual([{ op: 'suspend', instanceId: idle.id, actorId: null }]);
    expect(await instanceRow(kept.id)).toMatchObject({ status: 'running', pending_op: null });
  });
});
