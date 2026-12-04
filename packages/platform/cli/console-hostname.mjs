// The console on a Cloudflare for SaaS custom hostname (D81, docs/deploy.md "The console on a custom
// hostname"): `console: { via: 'custom-hostname', target }` in an environment of worca.config.ts.
// The console's hostname lives in the operator's own DNS (any provider, any Cloudflare account); the
// instance zone serves it as one of its custom hostnames, and a Worker route on that zone sends it to
// the control plane (cli/deployment.mjs routes()).
//
// `setup` runs ensureConsoleHostname() before it deploys. Every step finds what exists first:
//   1. the target record <target>.<instanceDomain> (proxied AAAA 100::, originless: the route answers)
//   2. the zone's fallback origin = that target (fails with a pointer when Cloudflare for SaaS is off)
//   3. the custom hostname, TXT ownership + delegated DCV (certificate renewals need no DNS changes)
//   4. the records for the other DNS, then a wait until hostname and certificate are active
//   5. a replaced hostname (appOrigin changed) is deleted only once the new one is active
// State goes into worca.resources.json (environments.<env>.consoleHostname), so a run that times out
// resumes where it stopped.
import { CloudflareError, cloudflareApi, resolveCname } from './cloudflare.mjs';
import { writeResources } from './deployment.mjs';

const DEFAULT_TIMEOUT_S = 600;
const DEFAULT_POLL_S = 15;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const seconds = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

/** Whether an environment serves its console on a custom hostname. */
export const usesCustomHostname = (envConfig) => envConfig.console?.via === 'custom-hostname';

/** The names involved: the console's host, the instance zone, and the CNAME target in it. */
export function consoleNames(envConfig) {
  const host = new URL(envConfig.appOrigin).hostname.toLowerCase();
  const zone = envConfig.instanceDomain.toLowerCase();
  return { host, zone, target: `${envConfig.console.target}.${zone}` };
}

/** The token setup's own API calls use; wrangler's OAuth login can't manage custom hostnames. */
export function requireApiToken(envConfig) {
  if (!usesCustomHostname(envConfig)) return null;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) {
    throw new Error(
      'console.via is "custom-hostname": set CLOUDFLARE_API_TOKEN to the deploy token, with SSL and Certificates: Edit, DNS: Edit, ' +
        'Zone: Read and Workers Routes: Edit on the instance zone (docs/deploy.md, "Tokens and their scopes")',
    );
  }
  return token;
}

export const isActive = (ch) => ch?.status === 'active' && ch?.ssl?.status === 'active';

/** The records the operator adds at the DNS that holds the console's hostname. */
export function recordsFor(names, ch, dcvUuid) {
  const out = [{ name: names.host, type: 'CNAME', value: names.target, note: 'DNS only, not proxied' }];
  const own = ch?.ownership_verification;
  if (own?.name && own?.value) out.push({ name: own.name, type: (own.type ?? 'txt').toUpperCase(), value: own.value, note: 'hostname ownership' });
  if (dcvUuid) out.push({ name: `_acme-challenge.${names.host}`, type: 'CNAME', value: `${names.host}.${dcvUuid}.dcv.cloudflare.com`, note: 'certificate validation, delegated: renewals need nothing more' });
  return out;
}

function printRecords(records, ch) {
  const w = (k) => Math.max(...records.map((r) => r[k].length), k.length);
  const [wn, wt] = [w('name'), w('type')];
  console.log('\n  Add these records at the DNS of the console\'s hostname (once; keep them):\n');
  console.log(`    ${'Name'.padEnd(wn)}  ${'Type'.padEnd(wt)}  Value`);
  for (const r of records) console.log(`    ${r.name.padEnd(wn)}  ${r.type.padEnd(wt)}  ${r.value}    (${r.note})`);
  const txt = (ch?.ssl?.validation_records ?? []).filter((v) => v.txt_name && v.txt_value);
  if (txt.length) {
    console.log('\n  If that DNS can\'t hold a CNAME at _acme-challenge, add this TXT record instead of it (it changes at every');
    console.log('  certificate renewal, so delegated validation is the one to prefer):');
    for (const v of txt) console.log(`    ${v.txt_name}  TXT  ${v.txt_value}`);
  }
  console.log('\n  If that DNS is also on Cloudflare, the CNAME must be DNS only (grey cloud): a proxied one is routed by its');
  console.log('  target and reaches the gate, which answers "not found".');
}

/** What public DNS shows for the console's hostname; warns when it can't reach the console. */
async function checkCname(names) {
  const { targets, code } = await resolveCname(names.host);
  if (targets.includes(names.target)) return console.log(`  DNS: ${names.host} is a CNAME to ${names.target}`);
  if (targets.length) return console.log(`  !! DNS: ${names.host} points at ${targets.join(', ')}, not ${names.target}`);
  if (code === 'ENODATA') {
    return console.log(`  !! DNS: ${names.host} answers without a CNAME. If its zone is on Cloudflare, make the record DNS only (not proxied).`);
  }
  console.log(`  DNS: ${names.host} has no CNAME yet`);
}

async function findOrCreateTarget(api, zoneId, names) {
  const found = await api.get(`/zones/${zoneId}/dns_records?name=${encodeURIComponent(names.target)}`);
  if (found.length) {
    console.log(`  target ${names.target}: found (${found[0].type})`);
    if (!found.some((r) => r.proxied)) console.log(`  !! ${names.target} is not proxied: turn the proxy on, or the console's hostname can't reach the Worker route`);
    return false;
  }
  await api.post(`/zones/${zoneId}/dns_records`, {
    type: 'AAAA',
    name: names.target,
    content: '100::',
    proxied: true,
    comment: 'worca-platform: the console custom hostname target; a Worker route answers it (D81)',
  });
  console.log(`  target ${names.target}: created (proxied AAAA 100::, no origin behind it)`);
  return true;
}

async function ensureFallbackOrigin(api, zoneId, names) {
  let current = null;
  try {
    current = (await api.get(`/zones/${zoneId}/custom_hostnames/fallback_origin`))?.origin ?? null;
  } catch {} // none set yet, or Cloudflare for SaaS off: the PUT below tells which
  if (current === names.target) return console.log(`  fallback origin: ${current}`);
  if (current) {
    throw new Error(
      `the fallback origin of ${names.zone} is ${current}, not ${names.target}. setup doesn't overwrite a fallback origin it ` +
        `didn't set: change it in the dashboard (SSL/TLS → Custom Hostnames), or set console.target to "${current.replace(`.${names.zone}`, '')}" if that is the target`,
    );
  }
  try {
    await api.put(`/zones/${zoneId}/custom_hostnames/fallback_origin`, { origin: names.target });
  } catch (e) {
    throw new Error(
      `couldn't set the fallback origin of ${names.zone}. Cloudflare for SaaS must be enabled on that zone first (dashboard → ` +
        `${names.zone} → SSL/TLS → Custom Hostnames → Enable; the Free plan includes 100 custom hostnames), and the token needs ` +
        `SSL and Certificates: Edit on it. Then run setup again.\n  ${e.message}`,
    );
  }
  console.log(`  fallback origin: set to ${names.target}`);
}

async function findHostname(api, zoneId, hostname) {
  const list = await api.get(`/zones/${zoneId}/custom_hostnames?hostname=${encodeURIComponent(hostname)}`);
  return list.find((h) => h.hostname === hostname) ?? null;
}

/** Deletes replaced hostnames; a 404 means someone already did. Returns the ones still left. */
async function retire(api, zoneId, list) {
  const left = [];
  for (const old of list) {
    try {
      await api.delete(`/zones/${zoneId}/custom_hostnames/${old.id}`);
      console.log(`  removed the replaced custom hostname ${old.hostname}`);
    } catch (e) {
      if (e instanceof CloudflareError && e.status === 404) continue;
      console.log(`  !! couldn't remove the replaced custom hostname ${old.hostname}: ${e.message}`);
      left.push(old);
    }
  }
  return left;
}

/**
 * Brings the console's custom hostname of `env` to active, or as far as it gets before the timeout.
 * Resolves to { status: 'active' | 'pending' | 'unused', records }. `resources` is updated and written.
 */
export async function ensureConsoleHostname(dir, { config, env, resources }) {
  const e = config.environments[env];
  const saved = resources.environments[env]?.consoleHostname;
  if (!usesCustomHostname(e)) {
    if (saved) {
      console.log(`  console.via is "zone": the custom hostname ${saved.hostname} of ${e.instanceDomain} is no longer used.`);
      console.log('  Delete it (dashboard → SSL/TLS → Custom Hostnames) once the console answers on its own zone, then remove');
      console.log(`  environments.${env}.consoleHostname from worca.resources.json.`);
    }
    return { status: 'unused', records: [] };
  }
  const names = consoleNames(e);
  const api = await cloudflareApi(requireApiToken(e));

  const zone = (await api.get(`/zones?name=${encodeURIComponent(names.zone)}`)).find((z) => z.name === names.zone);
  if (!zone) throw new Error(`no zone ${names.zone} for this token: the instance domain must be a zone of the platform's account`);
  const zoneId = zone.id;

  await findOrCreateTarget(api, zoneId, names);
  await ensureFallbackOrigin(api, zoneId, names);

  let ch = await findHostname(api, zoneId, names.host);
  if (ch) console.log(`  custom hostname ${names.host}: found (${ch.status}, certificate ${ch.ssl?.status ?? 'unknown'})`);
  else {
    // TXT is the validation method delegated DCV builds on: with the _acme-challenge CNAME in place,
    // Cloudflare places the TXT records itself, at issuance and at every renewal.
    ch = await api.post(`/zones/${zoneId}/custom_hostnames`, { hostname: names.host, ssl: { method: 'txt', type: 'dv' } });
    console.log(`  custom hostname ${names.host}: created`);
  }

  // A changed appOrigin: the hostname it replaces stays until this one is active.
  const retiring = [...(saved?.retiring ?? [])];
  if (saved?.id && saved.id !== ch.id && !retiring.some((r) => r.id === saved.id)) retiring.push({ hostname: saved.hostname, id: saved.id });
  const save = (status, left = retiring) => {
    resources.environments[env] = {
      ...resources.environments[env],
      consoleHostname: { hostname: names.host, id: ch.id, target: names.target, zoneId, status, ...(left.length ? { retiring: left } : {}) },
    };
    writeResources(dir, resources);
  };
  save(isActive(ch) ? 'active' : 'pending');

  let records = [];
  if (!isActive(ch)) {
    // The create answer may lack the verification records; Cloudflare adds them shortly after.
    ch = (await api.get(`/zones/${zoneId}/custom_hostnames/${ch.id}`)) ?? ch;
    const dcv = (await api.get(`/zones/${zoneId}/dcv_delegation/uuid`))?.uuid;
    records = recordsFor(names, ch, dcv);
    printRecords(records, ch);
    await checkCname(names);
    const timeoutS = seconds(process.env.WORCA_HOSTNAME_TIMEOUT_S, DEFAULT_TIMEOUT_S);
    const pollMs = seconds(process.env.WORCA_HOSTNAME_POLL_S, DEFAULT_POLL_S) * 1000;
    const deadline = Date.now() + timeoutS * 1000;
    console.log(`\n  waiting up to ${timeoutS}s for ${names.host} and its certificate to become active…`);
    while (!isActive(ch) && Date.now() < deadline) {
      await sleep(pollMs);
      ch = (await api.get(`/zones/${zoneId}/custom_hostnames/${ch.id}`)) ?? ch;
    }
  }
  if (!isActive(ch)) {
    const errors = [...(ch.verification_errors ?? []), ...(ch.ssl?.validation_errors ?? []).map((v) => v.message)].filter(Boolean);
    console.log(`  custom hostname ${names.host}: still ${ch.status}, certificate ${ch.ssl?.status ?? 'unknown'}${errors.length ? ` (${errors.join('; ')})` : ''}`);
    console.log('  Not ready yet: the rest of setup goes on; run `npm run setup` again once the records are in, it resumes here.');
    save('pending');
    return { status: 'pending', records };
  }
  console.log(`  custom hostname ${names.host}: active, certificate active`);
  save('active', await retire(api, zoneId, retiring));
  return { status: 'active', records };
}
