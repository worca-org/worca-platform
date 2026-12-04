// A recording stand-in for the Cloudflare API calls the CLI makes itself (cli/cloudflare.mjs), for the
// CLI tests: WORCA_CLOUDFLARE points here. Keeps zones, DNS records, the fallback origin and custom
// hostnames in FAKE_CLOUDFLARE_STATE (JSON) and appends every call (method + path, never the token).
//
// Knobs in the state file: `saas` (false: Cloudflare for SaaS is off, the fallback origin can't be
// set), `activateAfter` (a custom hostname turns active, certificate too, at its Nth read by id;
// unset: never), `cname` (host → CNAME targets public DNS shows) and `cnameCode` (host → resolver
// error code, e.g. ENODATA for a proxied record).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const FILE = process.env.FAKE_CLOUDFLARE_STATE;
const fresh = () => ({ zones: [{ id: 'zone-instances', name: 'example-instances.net' }], saas: true, dns: [], fallbackOrigin: null, hostnames: [], calls: [], cname: {}, cnameCode: {} });
const load = () => {
  if (!FILE) throw new Error('FAKE_CLOUDFLARE_STATE is not set');
  return existsSync(FILE) ? { ...fresh(), ...JSON.parse(readFileSync(FILE, 'utf8')) } : fresh();
};
const save = (s) => writeFileSync(FILE, JSON.stringify(s, null, 2));
const ok = (result) => new Response(JSON.stringify({ success: true, errors: [], messages: [], result }), { status: 200, headers: { 'content-type': 'application/json' } });
const fail = (status, code, message) => new Response(JSON.stringify({ success: false, errors: [{ code, message }], messages: [], result: null }), { status, headers: { 'content-type': 'application/json' } });

export async function fetch(url, init = {}) {
  const s = load();
  const u = new URL(url);
  const method = init.method ?? 'GET';
  const path = u.pathname.replace(/^\/client\/v4/, '');
  const body = init.body ? JSON.parse(init.body) : undefined;
  s.calls.push({ method, path: `${path}${u.search}`, auth: /^Bearer \S+$/.test(init.headers?.authorization ?? '') });
  const res = route(s, method, path, u.searchParams, body);
  save(s);
  return res;
}

function route(s, method, path, q, body) {
  let m;
  if (method === 'GET' && path === '/zones') return ok(s.zones.filter((z) => !q.get('name') || z.name === q.get('name')));
  if (!(m = path.match(/^\/zones\/([^/]+)(\/.*)$/))) return fail(404, 7003, 'no route');
  const [, zoneId, rest] = m;
  if (!s.zones.some((z) => z.id === zoneId)) return fail(404, 7003, 'Could not route to /zones: zone not found');
  if (rest === '/dns_records' && method === 'GET') return ok(s.dns.filter((r) => r.zoneId === zoneId && (!q.get('name') || r.name === q.get('name'))));
  if (rest === '/dns_records' && method === 'POST') {
    const rec = { id: randomUUID(), zoneId, ...body };
    s.dns.push(rec);
    return ok(rec);
  }
  if (rest === '/custom_hostnames/fallback_origin') {
    if (!s.saas) return fail(403, 1414, 'Cloudflare for SaaS is not enabled on this zone');
    if (method === 'GET') return s.fallbackOrigin ? ok({ origin: s.fallbackOrigin, status: 'active' }) : fail(404, 1551, 'No fallback origin found');
    if (method === 'PUT') {
      s.fallbackOrigin = body.origin;
      return ok({ origin: body.origin, status: 'initializing' });
    }
  }
  if (rest === '/dcv_delegation/uuid' && method === 'GET') return ok({ uuid: 'abc123def456' });
  if (rest === '/custom_hostnames' && method === 'GET') return ok(s.hostnames.filter((h) => !q.get('hostname') || h.hostname === q.get('hostname')).map(view));
  if (rest === '/custom_hostnames' && method === 'POST') {
    if (!s.saas) return fail(403, 1414, 'Cloudflare for SaaS is not enabled on this zone');
    if (s.hostnames.some((h) => h.hostname === body.hostname)) return fail(409, 1406, 'Duplicate custom hostname found.');
    const id = randomUUID();
    s.hostnames.push({ id, hostname: body.hostname, ssl: body.ssl, reads: 0, active: false });
    // Like Cloudflare, the create answer comes without the verification records.
    return ok({ id, hostname: body.hostname, status: 'pending', ssl: { status: 'initializing', method: body.ssl?.method } });
  }
  if ((m = rest.match(/^\/custom_hostnames\/([^/]+)$/))) {
    const h = s.hostnames.find((x) => x.id === m[1]);
    if (!h) return fail(404, 1436, 'The custom hostname was not found.');
    if (method === 'DELETE') {
      s.hostnames = s.hostnames.filter((x) => x.id !== h.id);
      return ok({ id: h.id });
    }
    if (method === 'GET') {
      h.reads += 1;
      if (s.activateAfter && h.reads >= s.activateAfter) h.active = true;
      return ok(view(h));
    }
  }
  return fail(405, 10000, `fake cloudflare: unsupported ${method} ${path}`);
}

function view(h) {
  return {
    id: h.id,
    hostname: h.hostname,
    status: h.active ? 'active' : 'pending',
    ownership_verification: { type: 'txt', name: `_cf-custom-hostname.${h.hostname}`, value: `own-${h.id.slice(0, 8)}` },
    ssl: {
      status: h.active ? 'active' : 'pending_validation',
      method: h.ssl?.method,
      type: h.ssl?.type,
      validation_records: h.active ? [] : [{ txt_name: `_acme-challenge.${h.hostname}`, txt_value: `dcv-${h.id.slice(0, 8)}` }],
    },
    verification_errors: h.active ? [] : ['custom hostname does not CNAME to this zone.'],
  };
}

export async function resolveCname(host) {
  const s = load();
  const code = s.cnameCode?.[host];
  if (code) throw Object.assign(new Error(`queryCname ${code} ${host}`), { code });
  const targets = s.cname?.[host];
  if (!targets) throw Object.assign(new Error(`queryCname ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  return targets;
}
