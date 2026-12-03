# Deploying your own platform

How to run your own deployment of `@worca/platform`: the console, the control plane and the gate
on Cloudflare Workers, Worca instances on a compute provider (Railway built in). Plan for about an
hour, most of it account setup and DNS.

```sh
npm create @worca/platform my-platform   # answers: names, domains, ids (or flags, see below)
cd my-platform
npm run dev                              # try it locally first: fake providers, no accounts
npx wrangler login
npm run setup                            # Cloudflare resources, secrets, migrations, deploy
npm run admin -- you@example.com         # the first superadmin
npm run smoke -- --email you+smoke@example.com --inbox ./inbox.mjs   # one real instance, end to end
```

## Accounts

| Account | What for | Notes |
|---|---|---|
| **Cloudflare, Workers Paid** | The control plane, the gate, D1, KV, Durable Objects, Workflows | Workers Paid is required: Durable Objects and Workflows aren't on the free plan |
| **Two zones** on that account, **or one zone and a custom hostname** | One for the console (`app.example.com`), one for instances (`example-instances.net`). Or only the instance zone, with the console on a hostname kept in any other DNS ([below](#the-console-on-a-custom-hostname)) | Instances live at `<slug>.<instance domain>`. The console must not be on the instance domain: instances would be the same site as the console. The instance domain is the zone apex; the gate takes `*.<domain>`, the apex and `www` |
| **Railway, Pro** (or another compute provider) | One project per instance: Worca, its credential broker, cloudflared | A workspace only for this platform, with a workspace token. Hobby works for a trial; Pro for volumes over 5 GB and real customers |
| **Resend** | Sign-in codes, invitations, confirmations, newsletter | Verify the sender's domain (`mail.from` in `worca.config.ts`) before inviting anyone |

Optional: Cloudflare Turnstile (`TURNSTILE_SECRET`, `TURNSTILE_SITE_KEY`), Google and Microsoft
sign-in (client ids and secrets). Each switches on when its secrets are set (`npm run secrets -- set NAME`).

## Tokens and their scopes

| Token | Where | Scopes |
|---|---|---|
| Deploys | `npx wrangler login`, or `CLOUDFLARE_API_TOKEN` in CI | Account: Workers Scripts: Edit, D1: Edit, Workers KV Storage: Edit; Account Settings: Read. Zones (both): Zone: Read, DNS: Edit (custom domains), Workers Routes: Edit. Workers Scripts covers Durable Objects and Workflows; Workers Routes is a zone permission, not an account one. With the console on a custom hostname: `CLOUDFLARE_API_TOKEN` is required (setup manages the custom hostname itself), and the instance zone also needs SSL and Certificates: Edit; nothing on the console's own DNS |
| `CF_API_TOKEN` (control plane secret) | `npm run setup` asks | Account › Cloudflare Tunnel › Edit; Zone › DNS › Edit and Zone › Zone › Read on the **instance** zone only. Nothing else: it lives in the control plane. In particular no SSL and Certificates permission, even with the console on a custom hostname of that zone |
| `RAILWAY_TOKEN` | `npm run setup` asks | A workspace token of the platform's workspace (Railway: workspace settings → Tokens) |
| `RESEND_API_KEY` | `npm run setup` asks | Sending access, the sender's domain only |

`npm run setup` reads each credential from an environment variable of the same name, else asks;
skipped ones are listed at the end. `npm run secrets` shows what each Worker has.

## What setup does

1. Finds or creates the D1 database (`<name>-db-prod`; placed by `database.jurisdiction` or
   `database.location` in `worca.config.ts` when set, e.g. `{ jurisdiction: 'eu' }`) and two KV namespaces
   (`<name>-control-kv-prod`, `<name>-hosts-prod`); their ids go into `worca.resources.json`
   (commit it) and the wrangler configs.
2. Applies the migrations.
3. Generates the platform's own keys (`BETTER_AUTH_SECRET`, `MASTER_KEY`, `BLIND_INDEX_KEY`,
   `GATE_COOKIE_KEY`, `IDENTITY_SIGNING_JWK`, `SETUP_TOKEN`) only when neither `.secrets.env`
   nor the Worker has them, writes them to `.secrets.env` (mode 600, gitignored) first, then
   uploads them and the provider credentials over stdin.
4. Deploys the gate, then the control plane (its service binding needs the gate).

With the console on a custom hostname, it also sets that up before step 4
([below](#the-console-on-a-custom-hostname)).

Run it again whenever you like: it creates nothing that exists and regenerates no key.

**Keep `.secrets.env` in a password manager.** `MASTER_KEY` encrypts tenant data: without it no
backup of the database can be read (D36). The keys can't be read back from Cloudflare.

## The console on a custom hostname

By default the console's hostname is a Workers Custom Domain, so its zone (`example.com`) must be in
the platform's Cloudflare account, and the deploy token gets DNS edit on all of it. To keep that zone
where it is (another Cloudflare account, another DNS provider), serve the console as a [Cloudflare for
SaaS](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/) custom hostname
of the instance zone instead (D81):

```ts
environments: {
  prod: {
    appOrigin: 'https://platform.example.com',
    instanceDomain: 'example-instances.net',
    console: { via: 'custom-hostname', target: 'console' },   // default: { via: 'zone' }
  },
}
```

`target` is a label in the instance zone, `console.example-instances.net`: the name the console's
hostname points at. It can't be a reserved slug (`www`, `api`, `status`, `mail`) and becomes reserved
itself: no instance gets it, and the gate answers it with "not found". `appOrigin` still must not be
on the instance domain (D7).

Before the first `npm run setup` in this mode:

1. Enable Cloudflare for SaaS on the instance zone: dashboard → the zone → SSL/TLS → Custom
   Hostnames → Enable. Cloudflare has no API for this; the Free plan includes 100 custom hostnames.
2. Set `CLOUDFLARE_API_TOKEN` to the deploy token, with SSL and Certificates: Edit on the instance zone
   ([Tokens](#tokens-and-their-scopes)). `wrangler login` alone isn't enough: setup calls the
   custom hostname API itself.

`npm run setup` then, before it deploys:

1. Creates the target record `console.example-instances.net` (a proxied `AAAA 100::`: no origin is
   behind it, the Worker route answers first) and makes it the zone's fallback origin. It never
   overwrites a fallback origin it didn't set.
2. Creates the custom hostname `platform.example.com` with TXT ownership verification and delegated
   certificate validation (DCV), so renewals need no further DNS changes.
3. Prints the records to add at the DNS that holds `platform.example.com`, once:

   | Name | Type | Value |
   |---|---|---|
   | `platform.example.com` | CNAME, **DNS only** | `console.example-instances.net` |
   | `_cf-custom-hostname.platform.example.com` | TXT | the ownership token setup prints |
   | `_acme-challenge.platform.example.com` | CNAME | `platform.example.com.<id>.dcv.cloudflare.com`, as setup prints it |

   A DNS provider that can't put a CNAME at `_acme-challenge` can take the TXT value setup also prints,
   but that one changes at every renewal (about every 90 days). If that DNS is on Cloudflare too, the
   first record must be DNS only (grey cloud): proxied, Cloudflare routes it by its target, which
   reaches the gate and answers "not found". setup warns when public DNS shows no CNAME there.
4. Waits until the hostname and its certificate are active (`WORCA_HOSTNAME_TIMEOUT_S`, default 600
   seconds). If they aren't yet, setup goes on and says so; run it again once the records are in: it
   resumes from `worca.resources.json` (`environments.<env>.consoleHostname`) and creates nothing
   twice.
5. Deploys the control plane with a route on the instance zone, `platform.example.com/*`, instead of
   a Custom Domain. The gate keeps `*.example-instances.net/*`; the two never overlap.

Changing `appOrigin` later creates the new custom hostname and deletes the old one only once the new
one is active. Going back to `{ via: 'zone' }` leaves the custom hostname in place; setup reminds you
to delete it.

Sign-in mail can come from a subdomain of the instance domain (`mail.from` on, say,
`mail.example-instances.net`; `mail` is a reserved slug, so no instance can have that name), so the
console's own zone needs no records for the platform at all. A deployment that keeps its instance
domain free of mail (D11) sends from the main domain instead; its SPF and DKIM records then go into
that DNS by hand, like the three records above.

Zone settings of the instance zone (WAF, rate limiting, security level) now apply to the console's
traffic as well ([Security](security.md#the-console-on-a-custom-hostname)).

## Costs

- Cloudflare Workers Paid: the monthly minimum covers a small deployment; Durable Object and
  Workflow usage beyond the included amounts is billed by use. Zones can stay on the Free plan.
- Railway: the plan fee plus each instance's CPU, memory and volume. Instances idle-suspend after
  24 hours without use, which is most of the saving.
- Resend: the free tier covers a small deployment's sign-in and notice mail.

Check each provider's current pricing; these change.

## Two things to know before you open it to others

**Railway's terms.** Railway's Acceptable Use Policy forbids "reselling compute resources". A
platform that gives each customer a dedicated instance can look like that. Sell Worca as a
product (seats, instances, features), not vCPU and memory, and ask Railway support to confirm in
writing that your use is fine on your plan before you take customers. Or use another compute
provider (docs/providers.md).

**The Public Suffix List (D12).** Until your instance domain is on the [Public Suffix
List](https://publicsuffix.org/submit/), browsers treat all instances as one site: only the gate
keeps their cookies and storage apart. Request it as soon as the domain is registered (it needs
more than two years of registration left and takes weeks to months to reach browsers).

## Day to day

| | |
|---|---|
| `npm run deploy` | after editing `worca.config.ts`: migrations, gate, control plane. `-- --dry-run` bundles only |
| `npm run upgrade` | the latest `@worca/platform`, its changes, then deploy. `-- --tag rc` for release candidates |
| `npm run smoke` | one instance end to end. Locally: `-- --env dev` against `npm run dev`. Deployed: `-- --email … --inbox ./inbox.mjs`, a module exporting `getMail(to)` that reads that address's mail (your mail provider's API); it creates a real instance and deletes it |
| `npm run secrets -- set NAME` | put one secret on the Worker that reads it (and keep it in `.secrets.env`) |
| `npm run configure` | regenerate the wrangler configs only |

## Creating a deployment in CI

Every question has a flag and an environment variable; `--yes` never asks:

```sh
npm create @worca/platform my-platform -- --yes \
  --instance-domain example-instances.net --app-origin https://app.example.com \
  --account-id <32 hex> --zone-id <32 hex> --compute railway --railway-workspace <id> \
  --mail-from 'Example <no-reply@example.com>' --features newsletter,accessRequests,tiers
```

`npm create @worca/platform -- --help` lists them with their variables (`WORCA_APP_ORIGIN`, …).
In an existing deployment folder, `--repair` writes only the files that are missing.
