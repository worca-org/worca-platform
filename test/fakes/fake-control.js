// Stands in for the control plane's ControlRpc in gate unit tests. Behaviour is scripted by
// the test through `env.CONTROL.script({...})`; every call is recorded.
import { WorkerEntrypoint } from 'cloudflare:workers';

let calls = [];
let script = { codes: {}, renew: null };

export class FakeControlRpc extends WorkerEntrypoint {
  // codes: { [code]: CodeExchange & { host } }  renew: TokenRenewal | null
  async script(s) { script = { codes: {}, renew: null, ...s }; calls = []; }
  async exchangeCode(code, host) {
    calls.push(['exchangeCode', code, host]);
    const hit = script.codes[code];
    if (!hit || hit.host !== host) return null;
    delete script.codes[code];
    const { host: _h, ...rest } = hit;
    return rest;
  }
  async renewToken(input) { calls.push(['renewToken', input]); return script.renew; }
  async requestSuspend(instanceId) { calls.push(['requestSuspend', instanceId]); }
  // script.wakeFails: how many wake requests throw first
  async requestWake(instanceId, reason) {
    calls.push(['requestWake', instanceId, reason]);
    if (script.wakeFails > 0) { script.wakeFails -= 1; throw new Error('control plane down'); }
  }
  // script.webhookSecret: the signature is checked for real against it (D84)
  async verifyGithubWebhook(instanceId, signature, body) {
    calls.push(['verifyGithubWebhook', instanceId]);
    if (!script.webhookSecret) return false;
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(script.webhookSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, body));
    return signature === `sha256=${[...mac].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  }
  // script.wakePhase: 'starting' | 'waiting' | null (G1)
  async wakePhase(instanceId) { calls.push(['wakePhase', instanceId]); return script.wakePhase ?? null; }
  async calls() { return calls; }
}

export default { fetch() { return new Response('fake-control'); } };
