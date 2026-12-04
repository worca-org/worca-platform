// The CLI's few direct Cloudflare API calls: the ones wrangler has no command for (custom hostnames
// of a Cloudflare for SaaS zone, D81). Everything else goes through wrangler (wrangler.mjs).
//
// WORCA_CLOUDFLARE names a module exporting `fetch` (and optionally `resolveCname`) used in place of
// the real ones, which is how the tests put a recording fake in Cloudflare's place.
import { resolveCname as dnsResolveCname } from 'node:dns/promises';
import { pathToFileURL } from 'node:url';

export const API_BASE = 'https://api.cloudflare.com/client/v4';

async function override() {
  const file = process.env.WORCA_CLOUDFLARE;
  return file ? import(pathToFileURL(file).href) : null;
}

/** A Cloudflare API error: the HTTP status and Cloudflare's own codes and messages (never the token). */
export class CloudflareError extends Error {
  constructor(method, path, status, errors) {
    const detail = (errors ?? []).map((e) => `${e.code}: ${e.message}`).join('; ') || `HTTP ${status}`;
    super(`Cloudflare API ${method} ${path.replace(/\?.*$/, '')} failed: ${detail}`);
    this.status = status;
    this.errors = errors ?? [];
  }
}

/**
 * A minimal client: `api.get(path)`, `post`, `put`, `delete`; each resolves to the `result` of
 * Cloudflare's envelope or throws CloudflareError. `token` is an API token (CLOUDFLARE_API_TOKEN).
 */
export async function cloudflareApi(token) {
  const fake = await override();
  const doFetch = fake?.fetch ?? globalThis.fetch;
  const request = async (method, path, body) => {
    const res = await doFetch(`${API_BASE}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try {
      json = await res.json();
    } catch {}
    if (!res.ok || !json?.success) throw new CloudflareError(method, path, res.status, json?.errors);
    return json.result;
  };
  return {
    get: (path) => request('GET', path),
    post: (path, body) => request('POST', path, body),
    put: (path, body) => request('PUT', path, body),
    patch: (path, body) => request('PATCH', path, body),
    delete: (path) => request('DELETE', path),
  };
}

/**
 * CNAME targets of `host` as public DNS sees them: { targets, code }. `code` is the resolver's error
 * when there are none: ENOTFOUND (no record yet) or ENODATA (a name without a CNAME, e.g. an A
 * record, which is what a proxied CNAME on another Cloudflare zone looks like from outside).
 */
export async function resolveCname(host) {
  const fake = await override();
  try {
    return { targets: (await (fake?.resolveCname ?? dnsResolveCname)(host)).map((t) => t.toLowerCase().replace(/\.$/, '')), code: null };
  } catch (e) {
    return { targets: [], code: e?.code ?? 'ERROR' };
  }
}
