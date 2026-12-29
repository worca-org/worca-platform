// What the gate asks for over ControlRpc (D27, D47, D56, D84). Suspend and wake are idempotent: the
// gate may ask again while an operation is already under way.
import type { WakeReason } from '../../shared/contracts';
import type { Env } from '../env';
import { getInstance, startOp } from './api';
import { readGit } from './git-api';

/**
 * Suspends only a running instance whose latest heartbeat says it may be suspended and that isn't
 * kept running (D82: checked here too, so a gate object with a stale copy of the switch can't
 * suspend it).
 */
export async function requestSuspend(env: Env, _ctx: ExecutionContext, instanceId: string): Promise<void> {
  const res = await env.DB.prepare(
    `UPDATE instances SET pending_op = 'suspend', updated_at = ?
      WHERE id = ? AND status = 'running' AND pending_op IS NULL AND keep_running = 0
        AND EXISTS (SELECT 1 FROM heartbeats h WHERE h.instance_id = instances.id AND h.suspendable = 1)`,
  )
    .bind(Date.now(), instanceId)
    .run();
  if (!res.meta.changes) return;
  await startOrRelease(env, instanceId, 'suspend');
}

/** Wakes a suspended instance once, however many visits ask (stopped instances never wake, D47). */
export async function requestWake(env: Env, _ctx: ExecutionContext, instanceId: string, reason: WakeReason): Promise<void> {
  const res = await env.DB.prepare(
    `UPDATE instances SET pending_op = 'wake', updated_at = ? WHERE id = ? AND status = 'suspended' AND pending_op IS NULL`,
  )
    .bind(Date.now(), instanceId)
    .run();
  if (!res.meta.changes) return;
  console.log(JSON.stringify({ at: 'instances.requestWake', instanceId, reason }));
  await startOrRelease(env, instanceId, 'wake');
}

/**
 * D84: whether `signature` signs `body` with the instance's stored webhook secret. The secret stays
 * here: the gate only learns yes or no, and never why not.
 */
export async function verifyGithubWebhook(env: Env, instanceId: string, signature: string, body: ArrayBuffer): Promise<boolean> {
  const hex = /^sha256=([0-9a-f]{64})$/.exec(signature)?.[1];
  if (!hex) return false;
  const row = await getInstance(env, instanceId);
  if (!row || row.status === 'deleting') return false;
  const secret = (await readGit(env, row)).webhook?.secret;
  if (!secret) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16)), body);
}

/** If the Workflow can't be started, clear the claim so the next request can try again. */
async function startOrRelease(env: Env, instanceId: string, op: 'suspend' | 'wake'): Promise<void> {
  try {
    await startOp(env, { op, instanceId, actorId: null });
  } catch (err) {
    await env.DB.prepare(`UPDATE instances SET pending_op = NULL WHERE id = ? AND pending_op = ?`).bind(instanceId, op).run();
    throw err;
  }
}
