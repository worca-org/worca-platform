// Who pays for background work (D83): tenant admins pick one member of the instance (or nobody);
// that person's sign-in address, lower-cased, is set on the worca service as
// WORCA_BROKER_SYSTEM_BILL_TO, and removed again when nobody pays or the person leaves the instance.
import { beforeEach, describe, expect, it } from 'vitest';
import { releaseBillTo, sweepBillTo } from '../../../packages/platform/src/control/instances/bill-to';
import { runOp, type OpsContext } from '../../../packages/platform/src/control/instances/ops';
import { getProviders } from '../../../packages/platform/src/control/providers';
import { createRailwayProvider } from '../../../packages/platform/src/control/providers/railway';
import { instanceEnvironment, removedWorcaVariables, worcaSettingsVariables } from '../../../packages/platform/src/control/providers/instance-env';
import type { Env } from '../../../packages/platform/src/control/env';
import type { ComputeRef, InstanceVariables, WorcaSettings } from '../../../packages/platform/src/control/providers/types';
import { E, fakeStubFetch, gateFake, immediateSteps, installFakes, instanceRow, recorded, seedInstance, seedOrg, testApp, type Org } from './instances-helpers';

const app = testApp();
const setBillTo = (orgId: string, id: string, user: string, body: unknown, mfa = true) =>
  app.call('PUT', `/api/orgs/${orgId}/instances/${id}/bill-to`, { user, body, headers: mfa ? {} : { 'x-test-mfa': '0' } });
const getBillTo = (orgId: string, id: string, user: string) => app.call('GET', `/api/orgs/${orgId}/instances/${id}/bill-to`, { user });

const opsCtx = (stub: ReturnType<typeof fakeStubFetch>): OpsContext => ({ env: E, providers: getProviders(E, stub.fetchImpl), steps: immediateSteps(), pollMs: 1, maxPolls: 3 });

/** An instance shared with teamA (o.user and o.both are in it; o.outsider is in no team, o.admin is a tenant admin in none). */
async function teamInstance(o: Org, fields: Partial<Record<string, string | number | null>> = {}) {
  const i = await seedInstance(o.orgId, fields);
  await E.DB.prepare(`INSERT INTO instance_teams (instance_id, team_id) VALUES (?, ?)`).bind(i.id, o.teamA).run();
  return i;
}

beforeEach(async () => {
  installFakes();
  await gateFake().reset();
});

describe('PUT /api/orgs/:orgId/instances/:id/bill-to', () => {
  it('a tenant admin charges themselves: no passkey needed, stored, pending, audited, reconfigure started, no mail', async () => {
    const o = await seedOrg();
    const i = await teamInstance(o);
    const res = await setBillTo(o.orgId, i.id, o.admin, { userId: o.admin }, false);
    expect(res).toMatchObject({ status: 200, json: { ok: true, result: 'applying', billTo: { userId: o.admin } } });
    expect(await instanceRow(i.id)).toMatchObject({ bill_to_user: o.admin, bill_to_pending: 1, bill_to_cleared_at: null, pending_op: 'reconfigure' });
    expect(recorded.ops).toEqual([{ op: 'reconfigure', instanceId: i.id, actorId: o.admin }]);
    expect(recorded.auditOrg).toEqual([
      { orgId: o.orgId, actorId: o.admin, actorScope: 'tenant', action: 'instance.bill_to_set', targetType: 'instance', targetId: i.id, details: { from: null, to: o.admin } },
    ]);
    expect(recorded.mails).toEqual([]);
    const view = await app.call('GET', `/api/orgs/${o.orgId}/instances/${i.id}`, { user: o.admin });
    expect(view.json.billTo).toEqual({ set: true, pending: true, clearedAt: null });
  });

  it('charging someone else needs a passkey session, and tells that person', async () => {
    const o = await seedOrg();
    const i = await teamInstance(o);
    expect(await setBillTo(o.orgId, i.id, o.admin, { userId: o.user }, false)).toMatchObject({ status: 403, json: { error: 'mfa_required' } });
    expect(await instanceRow(i.id)).toMatchObject({ bill_to_user: null, pending_op: null });
    expect(await setBillTo(o.orgId, i.id, o.admin, { userId: o.user })).toMatchObject({ status: 200, json: { result: 'applying' } });
    expect(await instanceRow(i.id)).toMatchObject({ bill_to_user: o.user });
    expect(recorded.mails).toHaveLength(1);
    expect(recorded.mails[0]).toMatchObject({ to: `${o.user}@example.com`, subject: 'You now pay for background work on Main' });
    // Nobody: no passkey needed.
    await E.DB.prepare(`UPDATE instances SET pending_op = NULL WHERE id = ?`).bind(i.id).run();
    expect(await setBillTo(o.orgId, i.id, o.admin, { userId: null }, false)).toMatchObject({ status: 200, json: { result: 'applying', billTo: null } });
    expect(recorded.auditOrg.map((a) => a.details)).toEqual([{ from: null, to: o.user }, { from: o.user, to: null }]);
  });

  it('only members of the instance can be charged: its teams and the tenant admins', async () => {
    const o = await seedOrg();
    const i = await teamInstance(o);
    const other = await seedOrg();
    for (const userId of [o.outsider, other.admin, 'no-such-user']) {
      expect(await setBillTo(o.orgId, i.id, o.admin, { userId })).toMatchObject({ status: 400, json: { error: 'bill_to_not_member' } });
    }
    // A disabled account is no member either.
    await E.DB.prepare(`UPDATE "user" SET status = 'disabled' WHERE id = ?`).bind(o.both).run();
    expect(await setBillTo(o.orgId, i.id, o.admin, { userId: o.both })).toMatchObject({ status: 400, json: { error: 'bill_to_not_member' } });
    expect(await instanceRow(i.id)).toMatchObject({ bill_to_user: null, pending_op: null });
    expect(recorded.auditOrg).toEqual([]);
  });

  it('validates the body; tenant users and members of no team are refused', async () => {
    const o = await seedOrg();
    const i = await teamInstance(o);
    for (const body of [{}, { userId: '' }, { userId: 5 }, { userId: o.user, email: 'x@example.com' }, { email: 'x@example.com' }, null]) {
      expect((await setBillTo(o.orgId, i.id, o.admin, body)).json).toEqual({ error: 'invalid_body' });
    }
    expect((await setBillTo(o.orgId, i.id, o.user, { userId: o.user })).status).toBe(403);
    expect((await setBillTo(o.orgId, i.id, o.outsider, { userId: o.user })).status).toBe(403);
    expect((await setBillTo(o.orgId, crypto.randomUUID(), o.admin, { userId: o.admin })).status).toBe(404);
    expect(recorded.ops).toEqual([]);
  });

  it('a suspended or stopped instance stores it for its next start; busy ones refuse', async () => {
    const o = await seedOrg();
    for (const status of ['suspended', 'stopped']) {
      const i = await teamInstance(o, { status });
      expect(await setBillTo(o.orgId, i.id, o.admin, { userId: o.user })).toMatchObject({ status: 200, json: { result: 'saved' } });
      expect(await instanceRow(i.id)).toMatchObject({ bill_to_user: o.user, bill_to_pending: 1, pending_op: null });
    }
    expect(recorded.auditOrg.map((a) => a.details)).toEqual([
      { from: null, to: o.user, appliesOnStart: true },
      { from: null, to: o.user, appliesOnStart: true },
    ]);
    for (const fields of [{ status: 'creating' }, { status: 'deleting' }, { pending_op: 'suspend' }, { status: 'upgrading', target_version: '1.9.0' }]) {
      const i = await teamInstance(o, fields);
      expect(await setBillTo(o.orgId, i.id, o.admin, { userId: o.user })).toMatchObject({ status: 409, json: { error: 'instance_busy' } });
    }
    expect(recorded.ops).toEqual([]);
  });

  it('the same person changes nothing (and dismisses the "left" notice); still pending on a running instance, it is applied again', async () => {
    const o = await seedOrg();
    const i = await teamInstance(o, { bill_to_user: o.user });
    expect(await setBillTo(o.orgId, i.id, o.admin, { userId: o.user }, false)).toMatchObject({ status: 200, json: { result: 'unchanged' } });
    const cleared = await teamInstance(o, { bill_to_cleared_at: 123 });
    expect(await setBillTo(o.orgId, cleared.id, o.admin, { userId: null })).toMatchObject({ json: { result: 'unchanged' } });
    expect(await instanceRow(cleared.id)).toMatchObject({ bill_to_cleared_at: null });
    const failed = await teamInstance(o, { bill_to_user: o.user, bill_to_pending: 1 });
    expect(await setBillTo(o.orgId, failed.id, o.admin, { userId: o.user })).toMatchObject({ json: { result: 'applying' } });
    expect(recorded.ops.map((p) => p.instanceId)).toEqual([failed.id]);
    expect(recorded.auditOrg).toEqual([]);
  });
});

describe('GET /api/orgs/:orgId/instances/:id/bill-to', () => {
  it('admins see the person, their address and who they can pick; members see only the name', async () => {
    const o = await seedOrg();
    const i = await teamInstance(o, { bill_to_user: o.both, bill_to_pending: 1 });
    const admin = await getBillTo(o.orgId, i.id, o.admin);
    expect(admin.json).toMatchObject({ billTo: { userId: o.both, name: o.both, email: `${o.both}@example.com`, you: false, member: true }, pending: true, clearedAt: null });
    expect(admin.json.candidates.map((p: { id: string }) => p.id).sort()).toEqual([o.admin, o.user, o.both].sort());
    expect(admin.json.candidates.find((p: { id: string }) => p.id === o.admin)).toMatchObject({ you: true, email: `${o.admin}@example.com` });

    const member = await getBillTo(o.orgId, i.id, o.user);
    expect(member.json).toEqual({ billTo: { userId: o.both, name: o.both, email: null, you: false, member: true }, pending: true, clearedAt: null });
    expect((await getBillTo(o.orgId, i.id, o.both)).json.billTo).toMatchObject({ you: true, email: `${o.both}@example.com` });
    expect((await getBillTo(o.orgId, i.id, o.outsider)).status).toBe(404); // in no team of the instance

    const nobody = await teamInstance(o);
    expect((await getBillTo(o.orgId, nobody.id, o.user)).json).toEqual({ billTo: null, pending: false, clearedAt: null });
  });
});

describe('applied by the operations', () => {
  it('reconfigure sets the lower-cased address; nobody removes it; pending cleared', async () => {
    const o = await seedOrg();
    await E.DB.prepare(`UPDATE "user" SET email = 'Pat.Doe@Example.COM' WHERE id = ?`).bind(o.user).run();
    const i = await teamInstance(o, { bill_to_user: o.user, bill_to_pending: 1, pending_op: 'reconfigure' });
    const stub = fakeStubFetch();
    expect(await runOp(opsCtx(stub), { op: 'reconfigure', instanceId: i.id })).toEqual({ ok: true, outcome: 'applied' });
    expect(stub.calls[0]!.body.variables.systemBillTo).toBe('pat.doe@example.com');
    expect(await instanceRow(i.id)).toMatchObject({ pending_op: null, bill_to_pending: 0, bill_to_user: o.user });

    await E.DB.prepare(`UPDATE instances SET bill_to_user = NULL, bill_to_pending = 1, pending_op = 'reconfigure' WHERE id = ?`).bind(i.id).run();
    const stub2 = fakeStubFetch();
    expect(await runOp(opsCtx(stub2), { op: 'reconfigure', instanceId: i.id })).toEqual({ ok: true, outcome: 'applied' });
    expect(stub2.calls[0]!.body.variables.systemBillTo).toBeNull();
    expect(await instanceRow(i.id)).toMatchObject({ bill_to_pending: 0 });
  });

  it('a wake applies a choice saved while suspended', async () => {
    const o = await seedOrg();
    const i = await teamInstance(o, { status: 'suspended', pending_op: 'wake', bill_to_user: o.admin, bill_to_pending: 1 });
    const stub = fakeStubFetch();
    const ctx: OpsContext = {
      ...opsCtx(stub),
      steps: immediateSteps(async () => void (await app.call('POST', '/api/heartbeat', { body: { health: 'ok', version: '1.8.0', pipelines: { running: 0, queued: 0 }, nextScheduledAt: null, suspendable: true }, headers: { authorization: `Bearer ${i.credential}` } }))),
    };
    expect(await runOp(ctx, { op: 'wake', instanceId: i.id })).toEqual({ ok: true, outcome: 'running' });
    expect(stub.calls[0]!.body.variables.systemBillTo).toBe(`${o.admin}@example.com`);
    expect(await instanceRow(i.id)).toMatchObject({ bill_to_pending: 0 });
  });

  it('a person who left by the time it applies is never sent: cleared, audited, nobody pays', async () => {
    const o = await seedOrg();
    const i = await teamInstance(o, { bill_to_user: o.user, bill_to_pending: 1, pending_op: 'reconfigure' });
    await E.DB.prepare(`DELETE FROM teamMember WHERE userId = ?`).bind(o.user).run();
    const stub = fakeStubFetch();
    expect(await runOp(opsCtx(stub), { op: 'reconfigure', instanceId: i.id })).toEqual({ ok: true, outcome: 'applied' });
    expect(stub.calls[0]!.body.variables.systemBillTo).toBeNull();
    const row = await instanceRow(i.id);
    expect(row).toMatchObject({ bill_to_user: null, bill_to_pending: 0, pending_op: null });
    expect(row!.bill_to_cleared_at).toBeGreaterThan(0);
    expect(recorded.auditOrg.map((a) => [a.action, a.actorScope, a.details])).toEqual([['instance.bill_to_cleared', 'system', { from: o.user, reason: 'not_member' }]]);
  });
});

describe('cleared when the person leaves', () => {
  it('releaseBillTo: removed from the team, a running idle instance restarts Worca now and the admins hear of it', async () => {
    const o = await seedOrg();
    const i = await teamInstance(o, { bill_to_user: o.user });
    const kept = await teamInstance(o, { bill_to_user: o.both });
    await E.DB.prepare(`DELETE FROM teamMember WHERE userId = ? AND teamId = ?`).bind(o.user, o.teamA).run();
    expect(await releaseBillTo(E, { userId: o.user })).toBe(1);
    expect(await releaseBillTo(E, { userId: o.user })).toBe(0); // once
    const row = await instanceRow(i.id);
    expect(row).toMatchObject({ bill_to_user: null, bill_to_pending: 1, pending_op: 'reconfigure' });
    expect(row!.bill_to_cleared_at).toBeGreaterThan(0);
    expect(recorded.ops).toEqual([{ op: 'reconfigure', instanceId: i.id, actorId: null }]);
    expect(recorded.mails.map((m) => [m.to, m.subject])).toEqual([[`${o.admin}@example.com`, 'Nobody pays for background work on Main any more']]);
    expect(await instanceRow(kept.id)).toMatchObject({ bill_to_user: o.both, pending_op: null });
    // The page says so until an admin saves the setting again.
    const view = await getBillTo(o.orgId, i.id, o.admin);
    expect(view.json).toMatchObject({ billTo: null, pending: true, clearedAt: row!.bill_to_cleared_at });
  });

  it('a tenant admin outside the teams stops being eligible when demoted; a suspended instance only stores it', async () => {
    const o = await seedOrg();
    const i = await teamInstance(o, { status: 'suspended', bill_to_user: o.admin });
    await E.DB.prepare(`UPDATE member SET role = 'tenant_user' WHERE userId = ? AND organizationId = ?`).bind(o.admin, o.orgId).run();
    expect(await releaseBillTo(E, { instanceIds: [i.id] })).toBe(1);
    expect(await instanceRow(i.id)).toMatchObject({ bill_to_user: null, bill_to_pending: 1, pending_op: null });
    expect(recorded.ops).toEqual([]);
  });

  it('removing the instance\'s team from it clears the person through the teams route', async () => {
    const o = await seedOrg();
    const i = await teamInstance(o, { bill_to_user: o.user });
    const res = await app.call('PUT', `/api/orgs/${o.orgId}/instances/${i.id}/teams`, { user: o.admin, body: { teamIds: [o.teamB] } });
    expect(res.status).toBe(200);
    expect(await instanceRow(i.id)).toMatchObject({ bill_to_user: null, bill_to_pending: 1, pending_op: 'reconfigure' });
    // o.both is in teamB too: still a member, still paying.
    const j = await teamInstance(o, { bill_to_user: o.both });
    await app.call('PUT', `/api/orgs/${o.orgId}/instances/${j.id}/teams`, { user: o.admin, body: { teamIds: [o.teamB] } });
    expect(await instanceRow(j.id)).toMatchObject({ bill_to_user: o.both });
  });

  it('the 5-minute sweep: a deleted account is cleared; a clear made while busy gets one restart once idle', async () => {
    const o = await seedOrg();
    const gone = await teamInstance(o, { bill_to_user: o.user });
    const busy = await teamInstance(o, { bill_to_user: o.both, pending_op: 'suspend' });
    await E.DB.batch([
      E.DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(o.user),
      E.DB.prepare(`DELETE FROM "user" WHERE id = ?`).bind(o.user),
      E.DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(o.both),
    ]);
    expect(await sweepBillTo(E)).toEqual({ cleared: 2, applying: 0 }); // `gone` restarts as it is cleared
    expect(await instanceRow(gone.id)).toMatchObject({ bill_to_user: null, pending_op: 'reconfigure' });
    expect(await instanceRow(busy.id)).toMatchObject({ bill_to_user: null, bill_to_pending: 1, pending_op: 'suspend' });
    // Idle again: the next sweep restarts it once to apply the clear.
    await E.DB.prepare(`UPDATE instances SET pending_op = NULL WHERE id = ?`).bind(busy.id).run();
    await E.DB.prepare(`UPDATE instances SET pending_op = NULL, bill_to_pending = 0 WHERE id = ?`).bind(gone.id).run();
    expect(await sweepBillTo(E)).toEqual({ cleared: 0, applying: 1 });
    expect(recorded.ops.map((p) => p.instanceId)).toEqual([gone.id, busy.id]);
    // Say that reconfigure failed (still pending): no restart loop.
    await E.DB.prepare(`UPDATE instances SET pending_op = NULL WHERE id = ?`).bind(busy.id).run();
    expect(await sweepBillTo(E)).toEqual({ cleared: 0, applying: 0 });
  });
});

describe('the worca service variable', () => {
  const vars = (extra: Partial<InstanceVariables> = {}): InstanceVariables => ({
    tunnelToken: 't', allowedHosts: 'a.example.com', identityIssuer: 'https://app.example.com', identityAudience: 'a.example.com', keyPageAudience: 'k.example.com',
    heartbeatUrl: 'https://app.example.com/api/heartbeat', heartbeatCredential: 'h', egress: { mode: 'open', allow: 'x', deny: '.invalid' },
    brokerSecret: 's'.repeat(43), brokerVaultKey: 'v', instanceUrl: 'https://a.example.com', keyPageUrl: 'https://k.example.com',
    terminalRemote: false, actionsRemote: false, size: { cpu: 2, memoryMb: 4096, maxParallel: 4, maxParallelScripts: 2 }, ...extra,
  });

  it('is set on worca only, lower-cased, and only when someone pays', () => {
    const on = instanceEnvironment(vars({ systemBillTo: ' Pat.Doe@Example.COM ' }), 'broker.internal');
    expect(on.worca.WORCA_BROKER_SYSTEM_BILL_TO).toBe('pat.doe@example.com');
    expect(on.broker).not.toHaveProperty('WORCA_BROKER_SYSTEM_BILL_TO');
    expect(instanceEnvironment(vars(), 'broker.internal').worca).not.toHaveProperty('WORCA_BROKER_SYSTEM_BILL_TO');
    expect(instanceEnvironment(vars({ systemBillTo: '  ' }), 'broker.internal').worca).not.toHaveProperty('WORCA_BROKER_SYSTEM_BILL_TO');
    const s: WorcaSettings = { terminalRemote: false, actionsRemote: false, egress: { mode: 'open', allow: 'x', deny: '.invalid' }, size: { cpu: 2, memoryMb: 4096, maxParallel: 4, maxParallelScripts: 2 } };
    expect(worcaSettingsVariables({ ...s, systemBillTo: 'a@example.com' }).WORCA_BROKER_SYSTEM_BILL_TO).toBe('a@example.com');
    expect(worcaSettingsVariables(s)).not.toHaveProperty('WORCA_BROKER_SYSTEM_BILL_TO');
    expect(removedWorcaVariables(s)).toEqual(['WORCA_EGRESS_ALLOWLIST', 'WORCA_BROKER_SYSTEM_BILL_TO']);
    expect(removedWorcaVariables({ systemBillTo: 'a@example.com' })).toEqual(['WORCA_EGRESS_ALLOWLIST']);
  });

  describe('railway setWorcaSettings', () => {
    const env = { RAILWAY_TOKEN: 'rw-token', RAILWAY_WORKSPACE_ID: 'ws-1', RESOURCE_PREFIX: 'worca-run-' } as unknown as Env;
    const ref: ComputeRef = {
      projectId: 'proj-1', environmentId: 'env-1',
      services: { worca: { serviceId: 'svc-worca' }, broker: { serviceId: 'svc-broker' }, cloudflared: { serviceId: 'svc-cloudflared' } },
    };
    const settings: WorcaSettings = { terminalRemote: false, actionsRemote: false, egress: { mode: 'open', allow: 'x', deny: '.invalid' }, size: { cpu: 2, memoryMb: 4096, maxParallel: 4, maxParallelScripts: 2 } };
    function fakeRailway(o: { keep?: boolean } = {}) {
      const calls: { op: string; variables: Record<string, any> }[] = [];
      let held: Record<string, string> = { WORCA_BROKER_SYSTEM_BILL_TO: 'old@example.com' };
      const fetchImpl = (async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        if (body.operationName === 'projectName') return Response.json({ data: { project: { id: 'proj-1', name: 'worca-run-0123456789abcdef012345' } } });
        calls.push({ op: body.operationName, variables: body.variables });
        if (body.operationName === 'variableCollectionUpsert') {
          held = { ...held, ...body.variables.input.variables };
          return Response.json({ data: { variableCollectionUpsert: true } });
        }
        if (body.operationName === 'variableDelete') {
          if (!(body.variables.input.name in held)) return Response.json({ errors: [{ message: 'Variable not found' }] });
          if (!o.keep) delete held[body.variables.input.name];
          return Response.json({ data: { variableDelete: true } });
        }
        if (body.operationName === 'variables') return Response.json({ data: { variables: held } });
        if (body.operationName === 'serviceInstanceLimitsUpdate') return Response.json({ data: { serviceInstanceLimitsUpdate: true } });
        throw new Error(`unexpected ${body.operationName}`);
      }) as unknown as typeof fetch;
      return { calls, provider: createRailwayProvider(env, fetchImpl, { sleep: async () => {} }), held: () => held };
    }

    it('someone pays: upserted with the others, only the old allowlist deleted', async () => {
      const r = fakeRailway();
      await r.provider.setWorcaSettings(ref, { ...settings, systemBillTo: 'New@Example.com' });
      expect(r.calls[0]!.variables.input.variables.WORCA_BROKER_SYSTEM_BILL_TO).toBe('new@example.com');
      expect(r.calls.filter((c) => c.op === 'variableDelete').map((c) => c.variables.input.name)).toEqual(['WORCA_EGRESS_ALLOWLIST']);
      expect(r.held().WORCA_BROKER_SYSTEM_BILL_TO).toBe('new@example.com');
    });

    it('nobody pays: the variable is deleted and confirmed gone, or the apply fails (stays pending)', async () => {
      const r = fakeRailway();
      await r.provider.setWorcaSettings(ref, settings);
      expect(r.calls[0]!.variables.input.variables).not.toHaveProperty('WORCA_BROKER_SYSTEM_BILL_TO');
      expect(r.calls.filter((c) => c.op === 'variableDelete').map((c) => c.variables.input.name)).toEqual(['WORCA_EGRESS_ALLOWLIST', 'WORCA_BROKER_SYSTEM_BILL_TO']);
      expect(r.held()).not.toHaveProperty('WORCA_BROKER_SYSTEM_BILL_TO');
      const stuck = fakeRailway({ keep: true });
      await expect(stuck.provider.setWorcaSettings(ref, settings)).rejects.toThrow(/WORCA_BROKER_SYSTEM_BILL_TO \(still set\)/);
    });
  });
});
