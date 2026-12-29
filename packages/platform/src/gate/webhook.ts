// GitHub's webhook (D84): the only request that reaches an instance without a session. Its signature
// is checked first, by the control plane, which holds the secret; everything unsigned gets the same
// 404. A delivery with work in it wakes a suspended instance (docs/instance-lifecycle.md "Webhooks").
import type { HostEntry } from '../shared/contracts';
import { gateStub } from './config';
import type { Env } from './env';
import { forward } from './forward';
import { jsonResponse } from './pages';

/** worca's route. Only this exact spelling skips the session check. */
export const GITHUB_WEBHOOK_PATH = '/api/ingress/github';
/** worca's own limit for a delivery. Bytes. */
export const MAX_WEBHOOK_BODY = 1_048_576;

/** The deliveries worca acts on (its webhookEvents); any other would wake an instance for nothing. */
const WORK: Record<string, readonly string[]> = {
  issues: ['opened', 'labeled', 'reopened'],
  pull_request: ['opened', 'ready_for_review', 'labeled', 'synchronize', 'reopened'],
  issue_comment: ['created'],
};

export function isGithubWebhook(request: Request): boolean {
  return request.method === 'POST' && new URL(request.url).pathname === GITHUB_WEBHOOK_PATH;
}

export function hasWork(event: string, body: Uint8Array): boolean {
  const actions = Object.hasOwn(WORK, event) ? WORK[event]! : null;
  if (!actions) return false;
  let payload: { action?: unknown; issue?: { pull_request?: unknown } } | null;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return false;
  }
  if (typeof payload?.action !== 'string' || !actions.includes(payload.action)) return false;
  return event !== 'issue_comment' || !payload.issue?.pull_request; // worca reads comments on issues only
}

/** The body, or null when it is larger than `max`. */
async function readBody(request: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get('content-length')) > max) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    for await (const chunk of request.body as ReadableStream<Uint8Array>) {
      size += chunk.byteLength;
      if (size > max) return null;
      chunks.push(chunk);
    }
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

export async function handleGithubWebhook(request: Request, env: Env, host: string, entry: HostEntry | null): Promise<Response> {
  const notFound = () => jsonResponse(404, { error: 'not_found' });
  const signature = request.headers.get('x-hub-signature-256') ?? '';
  if (entry?.kind !== 'worca' || !/^sha256=[0-9a-f]{64}$/.test(signature)) return notFound();
  const body = await readBody(request, MAX_WEBHOOK_BODY);
  if (!body) return jsonResponse(413, { error: 'too_large' });
  if (!(await env.CONTROL.verifyGithubWebhook(entry.instanceId, signature, body.buffer))) return notFound();

  const work = hasWork(request.headers.get('x-github-event') ?? '', body);
  const status = await gateStub(env, entry.instanceId).webhook(entry.instanceId, work);
  switch (status) {
    case 'running':
      return forward(new Request(request.url, { method: 'POST', headers: request.headers, body }), host, entry, null, env);
    case 'suspended':
      // Not kept: worca reads what it missed from GitHub when it starts.
      return jsonResponse(202, { ok: true, waking: work });
    case 'creating':
    case 'upgrading':
    case 'stopped':
      return jsonResponse(503, { error: `instance_${status}`, status });
    default:
      return notFound();
  }
}
