// This deployment's settings: edit here, then `npm run deploy` (it regenerates the wrangler
// configs). Every option: node_modules/@worca/platform/README.md and docs/deploy.md in the
// worca-platform repository.
import { defineConfig } from '@worca/platform';

export default defineConfig({
  name: {{NAME}},
  environments: {
    // Cloudflare: npm run setup, npm run deploy.
    prod: {
      appOrigin: {{APP_ORIGIN}},
      instanceDomain: {{INSTANCE_DOMAIN}},
      // The console as a Cloudflare for SaaS custom hostname of the instance zone, so its own zone can
      // stay in another account or at another DNS provider (docs/deploy.md, "The console on a custom
      // hostname"). Default: { via: 'zone' }, a Custom Domain on the console's zone in this account.
      // console: { via: 'custom-hostname', target: 'console' },
    },
    // Your machine: npm run dev, with the fake providers (no Cloudflare, no compute account).
    dev: {
      appOrigin: 'http://app.localhost:8787',
      instanceDomain: 'run.localhost',
      instanceScheme: 'http',
      instanceOriginSuffix: ':8798',
      local: true,
      providers: { compute: 'fake', edge: 'fake' },
      stubAdminUrl: 'http://127.0.0.1:9100',
    },
  },
  mail: { from: {{MAIL_FROM}} },
  providers: { compute: {{COMPUTE}}, edge: 'cloudflare' },
  features: {{FEATURES}},
  branding: {},
});
