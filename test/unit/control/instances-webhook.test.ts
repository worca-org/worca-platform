// The GitHub webhook's secret (D84): stored with the git credentials, never returned, set only with
// a passkey, sent to worca, and what the gate's signature check answers.
import { beforeEach, describe, expect, it } from 'vitest';
import { EMPTY_GIT, gitNeedsMfa, gitVariables, mergeGitInput, WORCA_GIT_VARIABLES } from '../../../packages/platform/src/control/instances/git';
import { verifyGithubWebhook } from '../../../packages/platform/src/control/instances/rpc-handlers';
import { E, gateFake, installFakes, instanceRow, recorded, seedInstance, seedOrg, testApp } from './instances-helpers';

const app = testApp();
const SECRET = 'a-long-webhook-secret-0123456789';
const put = (orgId: string, id: string, user: string, body: unknown, mfa = true) =>
  app.call('PUT', `/api/orgs/${orgId}/instances/${id}/git`, { user, body, headers: mfa ? {} : { 'x-test-mfa': '0' } });
const bytes = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
async function sign(body: string, secret = SECRET): Promise<string> {
  const key = await crypto.subtle.importKey('raw', bytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return `sha256=${[...new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes(body)))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

beforeEach(async () => {
  installFakes();
  await gateFake().reset();
});

describe('the setting', () => {
  it('stored encrypted with a passkey, never returned or audited, kept when left out, removed without a passkey', async () => {
    const o = await seedOrg();
    const i = await seedInstance(o.orgId, { status: 'suspended' });
    expect(await put(o.orgId, i.id, o.admin, { version: 0, webhook: { secret: SECRET } }, false)).toMatchObject({ status: 403 });
    const set = await put(o.orgId, i.id, o.admin, { version: 0, webhook: { secret: ` ${SECRET} ` } });
    expect(set.json).toMatchObject({ result: 'saved', git: { github: null, webhook: { setAt: expect.any(Number) } } });
    const read = await app.call('GET', `/api/orgs/${o.orgId}/instances/${i.id}/git`, { user: o.admin });
    expect(read.json.webhook).toEqual({ setAt: expect.any(Number) });
    expect((await instanceRow(i.id))!.git_settings).toMatch(/^enc:/);

    expect((await put(o.orgId, i.id, o.admin, { version: 1, webhook: {} }, false)).json).toMatchObject({ git: { webhook: { setAt: expect.any(Number) } } });
    const version = ((await instanceRow(i.id)) as unknown as { git_version: number }).git_version;
    expect((await put(o.orgId, i.id, o.admin, { version, webhook: null }, false)).json).toMatchObject({ result: 'saved', git: { webhook: null } });
    for (const seen of [set.json, read.json, recorded]) expect(JSON.stringify(seen)).not.toContain(SECRET);
  });

  it('refuses a short or spaced secret, and keeping one that is not stored', () => {
    const merge = (webhook: { secret?: string }) => mergeGitInput(EMPTY_GIT, { webhook }, 1);
    for (const secret of ['fifteen-letters', `${SECRET} x`]) expect(merge({ secret })).toEqual({ problem: { code: 'git_webhook_secret_invalid', field: 'webhook.secret' } });
    expect(merge({})).toEqual({ problem: { code: 'git_secret_required', field: 'webhook.secret' } });
  });

  it('goes to worca as WORCA_GH_WEBHOOK_SECRET, which is removed when it is turned off', () => {
    const on = { ...EMPTY_GIT, webhook: { secret: SECRET, setAt: 1 } };
    expect(gitVariables(on)).toEqual({ worca: { WORCA_GH_WEBHOOK_SECRET: SECRET, WORCA_GH_AS_PERSON: 'prefer' }, broker: {} });
    expect(gitVariables(EMPTY_GIT).worca).not.toHaveProperty('WORCA_GH_WEBHOOK_SECRET');
    expect(WORCA_GIT_VARIABLES).toContain('WORCA_GH_WEBHOOK_SECRET');
    expect([gitNeedsMfa(EMPTY_GIT, on), gitNeedsMfa(on, on), gitNeedsMfa(on, EMPTY_GIT)]).toEqual([true, false, false]);
  });
});

describe('verifyGithubWebhook', () => {
  it('true only for the body this instance’s secret signed', async () => {
    const o = await seedOrg();
    const stored = (secret: string) => ({ git_settings: `enc:${JSON.stringify({ ...EMPTY_GIT, webhook: { secret, setAt: 1 } })}`, git_version: 1 });
    const i = await seedInstance(o.orgId, { status: 'suspended', ...stored(SECRET) });
    const other = await seedInstance(o.orgId, stored('another-long-secret-0123456789'));
    const none = await seedInstance(o.orgId);
    const gone = await seedInstance(o.orgId, { status: 'deleting', ...stored(SECRET) });
    const sig = await sign('{"a":1}');
    expect(await verifyGithubWebhook(E, i.id, sig, bytes('{"a":1}'))).toBe(true);
    expect(await verifyGithubWebhook(E, i.id, sig, bytes('{"a":2}'))).toBe(false);
    for (const id of [other.id, none.id, gone.id, 'no-such-instance']) expect(await verifyGithubWebhook(E, id, sig, bytes('{"a":1}'))).toBe(false);
    for (const bad of ['', 'sha256=', sig.toUpperCase(), sig.slice(0, -1), sig.replace('sha256', 'sha1')]) expect(await verifyGithubWebhook(E, i.id, bad, bytes('{"a":1}'))).toBe(false);
  });
});
