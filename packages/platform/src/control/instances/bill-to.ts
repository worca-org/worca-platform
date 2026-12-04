// Who pays for background work (D83; docs/instance-lifecycle.md "Who pays for background work").
// With the credential broker in multi mode, Worca charges every spawn to the person who caused it;
// work no signed-in person started (Git event automations, schedules nobody edited, chat channels)
// is charged to WORCA_BROKER_SYSTEM_BILL_TO, or refused when it is not set. Per instance, the org's
// tenant admins pick one MEMBER of the instance (someone in one of its teams, or a tenant admin) or
// nobody. The person is stored by user id; their sign-in address, lower-cased, is what the worca
// service gets (egress-api.ts worcaSettingsFor), so it always follows the account, never a typed
// address. A person who stops being a member (left the org, the team, the instance's teams, or was
// deleted or disabled) is cleared by the control plane: right after the change that removed them
// (releaseBillTo, called from tenancy), and by the 5-minute cron as a backstop (sweepBillTo).
import { HTTPException } from 'hono/http-exception';
import type { Env } from '../env';
import { auditOrgSafe, decryptDisplayName, hostFor, instanceUrl, notifyOrgAdmins, startOp, type InstanceRow } from './api';
import { deps } from './deps';
import { latestOps } from './progress';

export interface BillToPerson {
  id: string;
  name: string | null;
  email: string | null;
}

const isAdminRole = (role: string | null | undefined): boolean =>
  !!role && role.split(',').map((r) => r.trim()).includes('tenant_admin');

/** "Is in one of the instance's teams", as access to the instance is decided (tenancy/policy.ts D19). */
const IN_TEAM = `EXISTS (SELECT 1 FROM instance_teams it
    JOIN team t ON t.id = it.team_id AND t.organizationId = m.organizationId
    JOIN teamMember tm ON tm.teamId = it.team_id AND tm.userId = u.id
   WHERE it.instance_id = ?2)`;

/**
 * Whether `userId` may be charged for the instance's background work: an active account, a member
 * of the instance's org, and a tenant admin of it or in one of the instance's teams.
 */
export async function isBillToEligible(env: Env, orgId: string, instanceId: string, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT m.role AS role, u.status AS status, ${IN_TEAM} AS inTeam
       FROM "user" u JOIN member m ON m.userId = u.id AND m.organizationId = ?1
      WHERE u.id = ?3`,
  )
    .bind(orgId, instanceId, userId)
    .first<{ role: string; status: string | null; inTeam: number }>();
  if (!row || (row.status ?? 'active') !== 'active') return false;
  return isAdminRole(row.role) || !!row.inTeam;
}

async function decryptUser(env: Env, id: string, column: 'email' | 'name', value: string | null): Promise<string | null> {
  if (!value) return null;
  const ring = deps().getKeyRing(env);
  if (!ring.isCiphertext(value)) return value;
  try {
    return await ring.decrypt({ table: 'user', column, rowId: id, owner: { type: 'user', id } }, value);
  } catch {
    return null; // the account's key is gone (being deleted)
  }
}

/** One person's name and sign-in address (decrypted); null when the account doesn't exist. */
export async function billToPerson(env: Env, userId: string): Promise<BillToPerson | null> {
  const u = await env.DB.prepare(`SELECT id, name, email FROM "user" WHERE id = ?`).bind(userId).first<{ id: string; name: string | null; email: string }>();
  if (!u) return null;
  return { id: u.id, name: await decryptUser(env, u.id, 'name', u.name), email: await decryptUser(env, u.id, 'email', u.email) };
}

/** Everyone the tenant admins can pick for this instance: its teams' members and the org's tenant admins, active accounts only. */
export async function billToCandidates(env: Env, row: Pick<InstanceRow, 'id' | 'org_id'>): Promise<BillToPerson[]> {
  const { results } = await env.DB.prepare(
    `SELECT u.id AS id, u.name AS name, u.email AS email, m.role AS role, ${IN_TEAM} AS inTeam
       FROM member m JOIN "user" u ON u.id = m.userId
      WHERE m.organizationId = ?1 AND COALESCE(u.status, 'active') = 'active'`,
  )
    .bind(row.org_id, row.id)
    .all<{ id: string; name: string | null; email: string; role: string; inTeam: number }>();
  const people: BillToPerson[] = [];
  for (const r of results) {
    if (!isAdminRole(r.role) && !r.inTeam) continue;
    people.push({ id: r.id, name: await decryptUser(env, r.id, 'name', r.name), email: await decryptUser(env, r.id, 'email', r.email) });
  }
  return people.sort((a, b) => (a.name ?? a.email ?? '').localeCompare(b.name ?? b.email ?? ''));
}

/**
 * What the worca service gets for `row` now: the stored person's lower-cased sign-in address, or
 * nothing. A stored person who is no longer a member is cleared here (audited, the admins told),
 * so an apply never sends the address of someone who left; `userId` is then null, which is what
 * the caller marks as applied.
 */
export async function billToFor(env: Env, row: Pick<InstanceRow, 'id' | 'org_id' | 'bill_to_user'>): Promise<{ userId: string | null; email: string | null }> {
  const uid = row.bill_to_user ?? null;
  if (!uid) return { userId: null, email: null };
  const email = (await isBillToEligible(env, row.org_id, row.id, uid)) ? (await billToPerson(env, uid))?.email : null;
  if (email) return { userId: uid, email: email.trim().toLowerCase() };
  await clearDepartedBillTo(env, row, uid, { apply: false });
  return { userId: null, email: null };
}

/**
 * Claims a `reconfigure` for a running instance with nothing under way whose bill-to setting is
 * pending, and starts it. False when it isn't running, is busy, or the start failed (the claim is
 * released; the value stays pending for the next start or the cron's retry).
 */
async function applyNow(env: Env, instanceId: string): Promise<boolean> {
  const claim = await env.DB.prepare(
    `UPDATE instances SET pending_op = 'reconfigure', updated_at = ? WHERE id = ? AND status = 'running' AND pending_op IS NULL AND bill_to_pending = 1`,
  )
    .bind(Date.now(), instanceId)
    .run();
  if (!claim.meta.changes) return false;
  try {
    await startOp(env, { op: 'reconfigure', instanceId, actorId: null });
    return true;
  } catch (err) {
    console.error(JSON.stringify({ at: 'instances.billTo.apply', instanceId, message: (err as Error).message }));
    await env.DB.prepare(`UPDATE instances SET pending_op = NULL WHERE id = ? AND pending_op = 'reconfigure'`).bind(instanceId).run();
    return false;
  }
}

/**
 * The person `userId` is no longer a member of the instance: nobody pays from now on. Compare-and-set
 * on `userId`, so it happens once (and never undoes an admin's newer choice). Audited as
 * `instance.bill_to_cleared` (actor: the system), the org's tenant admins are emailed (automations
 * are refused until they pick someone), and with `apply` a running instance restarts Worca now.
 */
export async function clearDepartedBillTo(env: Env, row: Pick<InstanceRow, 'id' | 'org_id'>, userId: string, opts: { apply: boolean }): Promise<boolean> {
  const now = Date.now();
  const res = await env.DB.prepare(
    `UPDATE instances SET bill_to_user = NULL, bill_to_pending = 1, bill_to_cleared_at = ?, updated_at = ? WHERE id = ? AND bill_to_user = ?`,
  )
    .bind(now, now, row.id, userId)
    .run();
  if (!res.meta.changes) return false;
  await auditOrgSafe(env, row.org_id, {
    actorId: null, actorScope: 'system', action: 'instance.bill_to_cleared', targetType: 'instance', targetId: row.id,
    details: { from: userId, reason: 'not_member' },
  });
  const applying = opts.apply ? await applyNow(env, row.id) : false;
  try {
    const full = await env.DB.prepare(`SELECT id, org_id, slug, display_name FROM instances WHERE id = ?`).bind(row.id).first<InstanceRow>();
    if (full) {
      const name = await decryptDisplayName(env, full);
      await notifyOrgAdmins(
        env,
        row.org_id,
        `Nobody pays for background work on ${name} any more`,
        `The person charged for background work on ${name} (${instanceUrl(env, hostFor(env, full.slug))}) is no longer a member of the instance, so nobody is charged now. ` +
          `Work nobody started themselves, such as automations on git events and schedules nobody edited, is refused until a tenant admin picks someone on the instance page.` +
          (applying ? ' Worca is restarting to apply this.' : ''),
      );
    }
  } catch (err) {
    console.error(JSON.stringify({ at: 'instances.billTo.notify', instanceId: row.id, message: (err as Error).message }));
  }
  return true;
}

/**
 * Clears the bill-to setting of instances whose person is no longer a member: those charged to
 * `userId`, and/or the instances in `instanceIds`. Called by tenancy right after a change that can
 * remove someone from an instance (member removed or demoted, team membership, a team's
 * instances, account deleted). Never throws: the 5-minute cron catches what this misses.
 */
export async function releaseBillTo(env: Env, input: { userId?: string; instanceIds?: string[] }): Promise<number> {
  const ids = input.instanceIds ?? [];
  if (!input.userId && !ids.length) return 0;
  let cleared = 0;
  try {
    const where = [input.userId ? 'bill_to_user = ?' : null, ids.length ? `id IN (${ids.map(() => '?').join(',')})` : null].filter(Boolean).join(' OR ');
    const { results } = await env.DB.prepare(
      `SELECT id, org_id, bill_to_user FROM instances WHERE bill_to_user IS NOT NULL AND status <> 'deleting' AND (${where})`,
    )
      .bind(...(input.userId ? [input.userId] : []), ...ids)
      .all<{ id: string; org_id: string; bill_to_user: string }>();
    for (const r of results) {
      if (await isBillToEligible(env, r.org_id, r.id, r.bill_to_user)) continue;
      if (await clearDepartedBillTo(env, r, r.bill_to_user, { apply: true })) cleared++;
    }
  } catch (err) {
    console.error(JSON.stringify({ at: 'instances.billTo.release', message: (err as Error).message }));
  }
  return cleared;
}

/**
 * The 5-minute cron's backstop: clears every instance's person who is no longer a member, and
 * gives each instance the platform cleared while it was busy one restart to apply it (a running
 * instance with nothing under way whose latest operation isn't a reconfigure started since).
 */
export async function sweepBillTo(env: Env, limit = 500): Promise<{ cleared: number; applying: number }> {
  const { results } = await env.DB.prepare(
    `SELECT id, org_id, bill_to_user FROM instances WHERE bill_to_user IS NOT NULL AND status <> 'deleting' ORDER BY id LIMIT ?`,
  )
    .bind(limit)
    .all<{ id: string; org_id: string; bill_to_user: string }>();
  let cleared = 0;
  for (const r of results) {
    if (await isBillToEligible(env, r.org_id, r.id, r.bill_to_user)) continue;
    if (await clearDepartedBillTo(env, r, r.bill_to_user, { apply: true })) cleared++;
  }
  const { results: waiting } = await env.DB.prepare(
    `SELECT id, bill_to_cleared_at AS clearedAt FROM instances
      WHERE status = 'running' AND pending_op IS NULL AND bill_to_pending = 1 AND bill_to_user IS NULL AND bill_to_cleared_at IS NOT NULL
      ORDER BY id LIMIT ?`,
  )
    .bind(limit)
    .all<{ id: string; clearedAt: number }>();
  const ops = await latestOps(env, waiting.map((w) => w.id));
  let applying = 0;
  for (const w of waiting) {
    const op = ops.get(w.id);
    if (op && op.kind === 'reconfigure' && op.started_at >= w.clearedAt) continue; // tried once already: the page says so
    if (await applyNow(env, w.id)) applying++;
  }
  return { cleared, applying };
}

export type BillToResult = 'unchanged' | 'applying' | 'saved';

/**
 * A tenant admin's choice (`next`: a user id the route checked is a member, or null for nobody).
 * Same shape as remote access (api.ts changeRemoteAccess): running with nothing under way, stores
 * it, marks it pending and starts `reconfigure` ('applying'); suspended or stopped, stores it for
 * the next start ('saved'); the same person, applied: 'unchanged' (the "cleared because they left"
 * notice is dismissed). Same person still pending on a running instance: applied again. Anything
 * else under way: 409 instance_busy; someone changed it since `row` was read: 409 bill_to_changed
 * (every write is compare-and-set on the value read, so a stale read can't skip the passkey check).
 * Audited as `instance.bill_to_set` with `{ from, to }` (user ids; null = nobody). The person
 * chosen is emailed when it is someone other than the admin who chose them.
 */
export async function changeBillTo(env: Env, row: InstanceRow, next: string | null, actorId: string): Promise<BillToResult> {
  const from = row.bill_to_user ?? null;
  const same = from === next;
  const changedMeanwhile = async (): Promise<boolean> => {
    const now = await env.DB.prepare(`SELECT bill_to_user FROM instances WHERE id = ?`).bind(row.id).first<{ bill_to_user: string | null }>();
    return !now || (now.bill_to_user ?? null) !== from;
  };
  if (same && !(row.bill_to_pending && row.status === 'running')) {
    if (await changedMeanwhile()) throw new HTTPException(409, { message: 'bill_to_changed' });
    if (row.bill_to_cleared_at) {
      await env.DB.prepare(`UPDATE instances SET bill_to_cleared_at = NULL WHERE id = ? AND bill_to_user IS ?`).bind(row.id, from).run();
    }
    return 'unchanged';
  }
  const now = Date.now();
  const set = `bill_to_user = ?, bill_to_pending = 1, bill_to_cleared_at = NULL, updated_at = ?`;
  let result: BillToResult;
  const run = await env.DB.prepare(
    `UPDATE instances SET ${set}, pending_op = 'reconfigure' WHERE id = ? AND status = 'running' AND pending_op IS NULL AND bill_to_user IS ?`,
  )
    .bind(next, now, row.id, from)
    .run();
  if (run.meta.changes) {
    try {
      await startOp(env, { op: 'reconfigure', instanceId: row.id, actorId });
    } catch (err) {
      // Not started: release the claim; the choice stays saved and pending.
      await env.DB.prepare(`UPDATE instances SET pending_op = NULL WHERE id = ? AND pending_op = 'reconfigure'`).bind(row.id).run();
      throw err;
    }
    result = 'applying';
  } else {
    const saved = await env.DB.prepare(
      `UPDATE instances SET ${set} WHERE id = ? AND status IN ('suspended', 'stopped') AND pending_op IS NULL AND bill_to_user IS ?`,
    )
      .bind(next, now, row.id, from)
      .run();
    if (!saved.meta.changes) throw new HTTPException(409, { message: (await changedMeanwhile()) ? 'bill_to_changed' : 'instance_busy' });
    result = 'saved';
  }
  if (!same) {
    await auditOrgSafe(env, row.org_id, {
      actorId, actorScope: 'tenant', action: 'instance.bill_to_set', targetType: 'instance', targetId: row.id,
      details: { from, to: next, ...(result === 'saved' ? { appliesOnStart: true } : {}) },
    });
    if (next && next !== actorId) await tellPersonCharged(env, row, next);
  }
  return result;
}

/** Best effort: the person a tenant admin made pay for background work hears about it. */
async function tellPersonCharged(env: Env, row: InstanceRow, userId: string): Promise<void> {
  try {
    const person = await billToPerson(env, userId);
    if (!person?.email) return;
    const name = await decryptDisplayName(env, row);
    const url = instanceUrl(env, hostFor(env, row.slug));
    await deps().sendEmail(env, {
      to: person.email,
      subject: `You now pay for background work on ${name}`,
      text:
        `A tenant admin chose you to pay for background work on the Worca instance ${name} (${url}). ` +
        `Work nobody started themselves, such as automations on git events and schedules nobody edited, now uses the model keys you saved on its key page. ` +
        `If that is a mistake, ask a tenant admin of your org to change it on the instance page.`,
    });
  } catch (err) {
    console.error(JSON.stringify({ at: 'instances.billTo.tell', instanceId: row.id, message: (err as Error).message }));
  }
}
