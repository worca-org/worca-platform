// The product name everywhere a deployment shows it (docs/branding.md): mail subjects and bodies,
// server-rendered pages and instance notices say branding.productName / serviceName, and keep
// today's wording ("Worca", "hosted Worca") when the deployment sets neither.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  actionEmail, confirmActionEmail, noticeEmailHtml, orgInvitationEmail, passkeyAddedEmail, signInCodeEmail, signInResetEmail,
} from '../../../packages/platform/src/control/auth/email';
import { invitePage, messagePage, signInPage, signOutPage } from '../../../packages/platform/src/control/auth/pages';
import {
  accessConfirmEmail, accessDeclinedEmail, accessGrantedEmail, accessStaffNoticeEmail,
} from '../../../packages/platform/src/control/public/access-request-mail';
import { accessRequestPage } from '../../../packages/platform/src/control/public/access-requests';
import { newsletterPage } from '../../../packages/platform/src/control/public/newsletter';
import { confirmSubscriptionEmail, manageLinkEmail } from '../../../packages/platform/src/control/newsletter/mails';
import { automaticUpgradeMail } from '../../../packages/platform/src/control/instances/ops';
import { withdrawnMail } from '../../../packages/platform/src/control/instances/releases';
import { platformEgressHosts } from '../../../packages/platform/src/control/instances/egress';
import { notFoundPage, signedOutPage } from '../../../packages/platform/src/gate/pages';
import { productNameOf, siteOf, upperFirst } from '../../../packages/platform/src/shared/site';

const bare = { APP_ORIGIN: 'https://app.example.com', INSTANCE_DOMAIN: 'example.net' };
const DEFAULT = siteOf(bare);
const BRANDED = siteOf({ ...bare, PRODUCT_NAME: 'Example Cloud' });
const SERVICE = siteOf({ ...bare, PRODUCT_NAME: 'Example Cloud', SERVICE_NAME: 'Example Workspaces' });

/** Every mail a template builds, for one site. */
function mails(site: typeof DEFAULT) {
  return {
    signIn: signInCodeEmail('123456', site),
    passkey: passkeyAddedEmail(site),
    invitation: orgInvitationEmail({ orgName: 'Acme', inviterName: 'Ann', invitationId: 'inv1', site }),
    action: actionEmail('Title', 'Body', 'Go', 'https://app.example.com/x', site),
    confirm: confirmActionEmail({ label: 'Delete', summary: 'Delete it', link: 'https://app.example.com/c', site }),
    reset: signInResetEmail(site),
    accessConfirm: accessConfirmEmail('https://app.example.com/ar#t=x', site),
    accessGranted: accessGrantedEmail({ code: 'ABCD', expiresAt: 0, site }),
    accessDeclined: accessDeclinedEmail({ site }),
    accessStaff: accessStaffNoticeEmail({ fresh: 1, pending: 1, site }),
  };
}

describe('product name helpers', () => {
  it('productNameOf: PRODUCT_NAME, else Worca; upperFirst capitalises the hosted name', () => {
    expect(productNameOf({})).toBe('Worca');
    expect(productNameOf({ PRODUCT_NAME: '  ' })).toBe('Worca');
    expect(productNameOf({ PRODUCT_NAME: ' Example Cloud ' })).toBe('Example Cloud');
    expect(upperFirst(DEFAULT.hostedName)).toBe('Hosted Worca');
    expect(upperFirst(SERVICE.hostedName)).toBe('Example Workspaces');
  });
});

describe('mail', () => {
  it('without branding: today\'s wording', () => {
    const m = mails(DEFAULT);
    expect(m.signIn.subject).toBe('Your Worca sign-in code: 123456');
    expect(m.signIn.html).toContain('You asked to sign in to Worca.');
    expect(m.passkey.subject).toBe('A passkey was added to your Worca account');
    expect(m.invitation.subject).toBe('Ann invited you to Acme on Worca');
    expect(m.reset.subject).toBe('Your Worca sign-in was reset');
    expect(m.reset.text).toContain('contact Worca support right away');
    expect(m.action.html).toContain('activity on your Worca account');
    expect(m.accessConfirm.subject).toBe('Confirm your request for hosted Worca');
    expect(m.accessConfirm.html).toContain('Hosted Worca');
    expect(m.accessGranted.subject).toBe('Your access to hosted Worca');
    expect(m.accessDeclined.subject).toBe('Your request for hosted Worca');
    expect(m.accessStaff.subject).toBe('A new access request for hosted Worca');
    expect(m.accessStaff.html).toContain('You get this as a Worca superadmin.');
  });

  it('with productName: every subject and body says it, none says Worca', () => {
    const m = mails(BRANDED);
    expect(m.signIn.subject).toBe('Your Example Cloud sign-in code: 123456');
    expect(m.passkey.subject).toBe('A passkey was added to your Example Cloud account');
    expect(m.invitation.subject).toBe('Ann invited you to Acme on Example Cloud');
    expect(m.reset.subject).toBe('Your Example Cloud sign-in was reset');
    expect(m.reset.text).toContain('contact Example Cloud support right away');
    expect(m.accessConfirm.subject).toBe('Confirm your request for hosted Example Cloud');
    expect(m.accessConfirm.html).toContain('Hosted Example Cloud');
    expect(m.accessStaff.html).toContain('You get this as a Example Cloud superadmin.');
    for (const [name, mail] of Object.entries(m)) {
      expect(mail.subject, name).not.toContain('Worca');
      expect(mail.text, name).not.toContain('Worca');
      expect(mail.html.replace(/worca-logo-(light|dark)\.png/g, ''), name).not.toMatch(/worca/i);
    }
    expect(noticeEmailHtml({ subject: 's', text: 't', site: BRANDED })).not.toContain('Worca');
  });

  it('with serviceName: the access-request mails name the service as set', () => {
    const m = mails(SERVICE);
    expect(m.accessConfirm.subject).toBe('Confirm your request for Example Workspaces');
    expect(m.accessGranted.subject).toBe('Your access to Example Workspaces');
    expect(m.accessDeclined.text).toContain('your interest in Example Workspaces.');
    expect(m.accessStaff.subject).toBe('A new access request for Example Workspaces');
  });

  it('names are escaped in HTML', () => {
    const site = siteOf({ ...bare, PRODUCT_NAME: 'A <b>' });
    expect(signInResetEmail(site).html).toContain('A &lt;b&gt; support');
    expect(signInResetEmail(site).html).not.toContain('A <b>');
  });

  it('newsletter mail: the product name as the sender, release names untouched', () => {
    const e = { ...env, PRODUCT_NAME: 'Example Cloud' };
    const confirm = confirmSubscriptionEmail(e, { subscriberId: 's', token: 't', releases: 'minor', product: true });
    expect(confirm.subject).toBe('Confirm your subscription to Example Cloud news');
    const manage = manageLinkEmail(e, { subscriberId: 's', token: 't' });
    expect(manage.subject).toBe('Your Example Cloud newsletter settings');
    expect(manage.text).toContain('Choose what Example Cloud sends you');
    expect(manageLinkEmail({ ...env, PRODUCT_NAME: undefined }, { subscriberId: 's', token: 't' }).subject).toBe('Your Worca newsletter settings');
  });

  it('instance notices name the instance by the product; the version stays Worca\'s', () => {
    const row = { id: 'i1', org_id: 'o1' };
    const branded = { ...env, PRODUCT_NAME: 'Example Cloud' };
    expect(automaticUpgradeMail(branded, row, 'Main', 'https://main.example.net', '1.9.1', '1.9.2', false).subject).toBe('Example Cloud Main was updated to 1.9.2');
    expect(automaticUpgradeMail({ ...env, PRODUCT_NAME: undefined }, row, 'Main', 'https://main.example.net', '1.9.1', '1.9.2', false).subject).toBe('Worca Main was updated to 1.9.2');
    const rolledBack = automaticUpgradeMail(branded, row, 'Main', 'https://main.example.net', '1.9.0', '1.10.0', true);
    expect(rolledBack.subject).toBe('The automatic update of Example Cloud Main to 1.10.0 was rolled back');
    expect(rolledBack.text).toContain('how Worca stores its data'); // the software
    const withdrawn = withdrawnMail(branded, 'o1', '1.9.2', '1.9.3', 'a bug', [{ name: 'Main', url: 'u', page: 'p' }]);
    expect(withdrawn.subject).toMatch(/^Worca 1\.9\.2 was withdrawn/); // a version of the software
    expect(withdrawn.text).toContain('The Example Cloud platform withdrew version 1.9.2.');
    expect(platformEgressHosts(branded)[0]!.why).toBe('Example Cloud platform: heartbeats and sign-in keys');
  });
});

describe('pages', () => {
  const signIn = (site: typeof DEFAULT) => signInPage({ next: '/', google: false, microsoft: false, mode: 'open', site });

  it('without branding: today\'s wording', () => {
    expect(signIn(DEFAULT)).toContain('<h1>Sign in to Worca</h1>');
    expect(signOutPage(DEFAULT)).toContain('<h1>Sign out of Worca?</h1>');
    expect(invitePage({ invitationId: 'i', orgName: 'Acme', site: DEFAULT })).toContain('</strong> on Worca.');
    expect(accessRequestPage(DEFAULT)).toContain('your request for hosted Worca.');
    expect(newsletterPage(DEFAULT)).toContain('<h1 id="nl-title">Worca newsletter</h1>');
  });

  it('with productName: headings, body text and the scripts\' data-product', () => {
    expect(signIn(BRANDED)).toContain('<h1>Sign in to Example Cloud</h1>');
    expect(signOutPage(BRANDED)).toContain('<h1>Sign out of Example Cloud?</h1>');
    expect(messagePage('t', 'x', { href: '/', label: 'Go' }, { site: BRANDED })).toContain('data-product="Example Cloud"');
    for (const html of [
      signIn(BRANDED), signOutPage(BRANDED), invitePage({ invitationId: 'i', orgName: 'Acme', site: BRANDED }),
      accessRequestPage(BRANDED), newsletterPage(BRANDED),
    ]) {
      expect(html).not.toContain('Worca');
    }
    expect(newsletterPage(SERVICE)).toContain("what's new in Example Cloud and Example Workspaces");
    expect(accessRequestPage(SERVICE)).toContain('your request for Example Workspaces.');
    expect(signIn(siteOf({ ...bare, PRODUCT_NAME: 'A <b>' }))).toContain('<h1>Sign in to A &lt;b&gt;</h1>');
  });

  it('gate pages name the product for the platform, the account and the app link', async () => {
    const notFound = await notFoundPage(BRANDED, { host: 'x.example.net', appOrigin: 'https://app.example.com' }).text();
    expect(notFound).toContain('There is no Example Cloud instance');
    expect(notFound).toContain('find your instances in Example Cloud.');
    expect(notFound).toContain('>Open Example Cloud</a>');
    expect(notFound).not.toContain('Worca');
    expect(await signedOutPage(BRANDED).text()).toContain('Your Example Cloud account stays signed in.');
    expect(await notFoundPage(DEFAULT, { appOrigin: 'https://app.example.com' }).text()).toContain('>Open Worca</a>');
  });
});
