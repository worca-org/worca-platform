# Changelog

## Unreleased

### Added

- GitHub webhooks wake a sleeping instance: a tenant admin stores the webhook's secret with the
  instance's git credentials, and GitHub's signed deliveries to
  `https://<instance>/api/ingress/github` pass the gate without a session. A delivery Worca acts on
  (issues, issue comments, pull requests) wakes a suspended instance, which catches up from GitHub
  as it starts, so instances that work on repository events no longer need "Keep running". Anything
  unsigned gets a 404. Off until a secret is stored; Worca gets it as `WORCA_GH_WEBHOOK_SECRET`,
  and once git settings are saved a value set by hand is replaced. No migration (D84,
  docs/instance-lifecycle.md "Webhooks").

## @worca/platform 1.0.0-rc.4, @worca/create-platform 1.0.0-rc.3

### Added

- The console on a Cloudflare for SaaS custom hostname (D81): `console: { via: 'custom-hostname',
  target: 'console' }` in an environment serves the console's hostname as a custom hostname of the
  instance zone, so the console's own zone can stay in another Cloudflare account or at another DNS
  provider. `npm run setup` creates the target record and fallback origin, the custom hostname with
  delegated certificate validation, prints the three records for the other DNS and waits
  (resumably); the control plane is attached by a route on the instance zone. The target label is
  reserved like `www`. Default `{ via: 'zone' }` is unchanged. docs/deploy.md, "The console on a
  custom hostname".
- `@worca/create-platform`: the option, commented out, in the generated `worca.config.ts`.
- Keep running: tenant admins can keep an instance from being suspended for lack of visits, for
  event-driven instances that receive no visits (they poll another service and act on their own).
  Off by default; switched on the instance page, audited, read-only for members and platform staff.
  It starts nothing: a suspended instance stays asleep until it is next opened or a scheduled run
  wakes it, a stopped one stays stopped. Migration `0033_keep_running.sql` (D82,
  docs/instance-lifecycle.md "Keep running").
- `Site.hostedName` (`siteOf`) and `brand.hosted` in the console: the hosted service inside a
  sentence, `serviceName` if set, else "hosted <productName>"; the shell carries it as
  `data-hosted`, server-rendered pages carry `data-product` for their scripts.
- Releases: a superadmin can publish a release candidate (`x.y.z-rc.N`) by hand, with the same
  image check. It is recorded as a candidate only (never the latest, offered to nobody), so
  deployments with automatic enrollment off, or with their own image builds (`images.worca`),
  can pin instances to candidates too. The console names the deployment's own image instead of
  `ghcr.io/worca-org/worca`.
- Who pays for background work: per instance, tenant admins pick the member who is charged for work
  no signed-in person started (automations on git events, schedules nobody edited, chat channels),
  sent to Worca as `WORCA_BROKER_SYSTEM_BILL_TO` (the person's sign-in address, lower-cased). Nobody
  by default: such runs stay refused until an admin picks someone. Picking someone else needs a
  passkey and emails them; applying restarts Worca like the other settings. When the person leaves
  the instance the choice clears, the variable is removed and the admins are told. Read-only for
  members. Migration `0034_background_bill_to.sql` (D83, docs/instance-lifecycle.md "Who pays for
  background work").

### Changed

- The config refuses an `appOrigin` on the instance domain (D7) in every environment; before, only
  `create-platform` checked it.
- The product name everywhere a deployment shows it: mail subjects and bodies (sign-in code,
  passkey, invitation, confirmations, sign-in reset, instance notices, access requests,
  newsletter), the sign-in, sign-out, invitation, link-invalid and confirmation pages, the gate's
  pages and the console's texts about the platform ("… support", "your … account") now say
  `branding.productName`, and the access-request texts `branding.serviceName`. Unset, they keep
  today's wording ("Worca", "hosted Worca"). Texts about the Worca software running in an
  instance (its versions, restarts, data) still say Worca (docs/branding.md).
- The passkey relying-party name and the auth `appName` are `branding.productName`.
- Git credentials: the GitHub App's private key no longer stays on screen. Pasted, or read from the
  .pem file with the new file picker, it shows as a "ready to save" row; Replace empties it.

### Docs

- docs/deploy.md: Workers Routes: Edit is a zone permission of the deploy token, not an account
  one; Workers Scripts covers Durable Objects and Workflows.

## @worca/platform 1.0.0-rc.2, @worca/create-platform 1.0.0-rc.2

- The repository moved to [worca-org/worca-platform](https://github.com/worca-org/worca-platform).
  Old links and clones redirect. Both packages publish from the new repository.

### Fixed

- Gate: the design preview of worca 1.19 loads on hosted instances. worca shows it in a sandboxed
  frame whose address is on the instance's own origin, and the gate added `frame-ancestors 'none'`
  and `X-Frame-Options: DENY` to every response, so the browser blocked it. Responses the gate
  forwards now get `frame-ancestors 'self'` and `SAMEORIGIN`: the instance's own origin can frame
  them, another instance can't. A response worca marks `X-Frame-Options: DENY` gets
  `frame-ancestors 'none'`, and the gate's own pages stay unframeable.

## @worca/platform 1.0.0-rc.1, @worca/create-platform 1.0.0-rc.1

The first release of the Worca platform as open source: the management platform behind hosted
Worca (control plane, gate, console, providers), packaged for anyone to deploy on Cloudflare.

### Packages

- `@worca/platform`: the control plane and gate Workers (`createControl`, `createGate`), the
  console, the D1 migrations, the compute and edge providers, the deployment CLI
  (`worca-platform`: `setup`, `deploy`, `dev`, `smoke`, `secrets`, `admin`, `upgrade`) and the
  portable smoke test (`@worca/platform/smoke`).
- `@worca/create-platform`: `npm create @worca/platform my-deploy` writes a deployment, asks for
  (or reads from flags and environment variables) its domains, Cloudflare ids, compute provider
  and mail sender, and installs it. `npm run setup` then creates the D1 database and KV
  namespaces, generates and uploads the secrets, applies the migrations and deploys both Workers.
  Re-running it changes nothing that exists.

### Configuration

- One typed, validated `worca.config.ts` per deployment: names, domains, mail, providers,
  branding, gate timings, optional modules, instance images and the D1 placement
  (`database.jurisdiction` / `database.location`).
- Optional modules, off by default: the newsletter, public access requests, and tiers (plans with
  instance and member limits, edited in the console). A module that is off answers 404 and is not
  shown in the console.
- Branding: product and service names, logo, mark, favicon, mail logos and colours from the
  deployment's `branding/` folder (docs/branding.md).

### Providers

- Compute providers describe themselves (sizes, regions, capacity, status, egress enforcement,
  settings fields the console renders) and are registered through `definePlatform`. Built in:
  `railway` and `fake`. Edge: `cloudflare` and `fake`. Conformance checks for third-party
  providers: `@worca/platform/testing` (docs/providers.md).

### Supported Worca versions

- Instances run `@worca/app` 1.9.0 or newer (the instance image the platform deploys).
