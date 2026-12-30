import { PLATFORM_BRAND, brandFrom } from '../lib/email-layout.js';
import {
  welcomeEmail,
  phoneReadyEmail,
  passwordResetEmail,
  accountChangeEmail,
  mailboxLockedEmail,
  voicemailEmail,
  voicemailForwardEmail,
  faxEmail,
  quoteEmail,
  quoteReminderEmail,
  quoteDecisionEmail,
  ceilingAlertEmail,
  callReportEmail,
  tollAlertEmail,
  spendAlertEmail,
  callsStoppedEmail,
  connectionStoppedEmail,
  directoryWaitingEmail,
  ssoAttentionEmail,
  emergencyNoticeEmail,
  emergencyNoticeGapEmail,
  emergencyCallFailedEmail,
  lateEmergencyEmail,
  e911MissingEmail,
  invoiceEmail,
  paymentFailedEmail,
  invoiceReminderEmail,
  callingRestrictedEmail,
  taxCertificateExpiringEmail,
  carrierComparisonEmail,
  filingsDueEmail,
  uncheckedTaxEmail,
  unusualCallsEmail,
  contractsEndingEmail,
  contractCustomerEmail,
  payoutStatementEmail,
  payoutDetailsChangedEmail,
  testEmail,
} from './email-templates.js';

/**
 * Every email the portal sends, rendered with made-up data.
 *
 * For looking at. The templates are composed from plain data, so they can be
 * rendered without a switch, a mailbox or a mail server behind them -- which
 * is how the Email templates page in the portal and `npm run email-preview`
 * show what a customer will actually receive, in the brand they will
 * receive it in. Nothing here is sent anywhere.
 *
 * `brand` picks whose name is over the door: the platform's, or a reseller's
 * row from the database when the page wants to show the white label.
 */

const base = () => (process.env.PUBLIC_BASE_URL || 'https://portal.example.com').replace(/\/$/, '');

/** A reseller with a brand set, for the samples that go to a customer. */
const DEMO_RESELLER = {
  name: 'Northwind Communications',
  brand_name: 'Northwind Voice',
  brand_color: '#0f766e',
  support_email: 'support@northwindvoice.com',
  support_phone: '+1 800 555 0142',
};

export const SAMPLE_TEMPLATES = [
  {
    slug: 'welcome',
    title: 'Account created',
    audience: 'A new user or staff member',
    when: 'An administrator creates a login. Carries the temporary password they typed and a one-time link to set a different one.',
  },
  {
    slug: 'welcome-no-link',
    title: 'Account created, no link',
    audience: 'A new user, on a portal without PUBLIC_BASE_URL',
    when: 'A welcome sent again later: no password to carry (only its hash is kept), and here no link either because the portal does not know its own address.',
  },
  {
    slug: 'phone-ready',
    title: 'Phone ready',
    audience: 'A customer’s user',
    when: 'Service is switched on for a person: their sign-in for the portal and the apps, extension, direct number and voicemail PIN.',
  },
  {
    slug: 'password-reset',
    title: 'Forgot password link',
    audience: 'Whoever owns the address typed on the sign-in page',
    when: 'Somebody presses "Forgot password?" and enters an address that belongs to an active login. A one-time link to choose a new password, good for 30 minutes.',
  },
  {
    slug: 'notice-password',
    title: 'Password changed notice',
    audience: 'The person whose login it is',
    when: 'A password is changed: by the person, by an administrator, by support staff, or with a reset link. Also sent, worded for each, when a first password is chosen from a welcome link, when two-step sign-in is turned on or off, or when a phone for text codes is added or removed.',
  },
  {
    slug: 'notice-email',
    title: 'Sign-in email changed notice',
    audience: 'The old address and the new one',
    when: 'The email address a login signs in with is changed. The billing contact address on an account sends the same notice, worded for it, to its old and new address; a change of the account’s postal address is told to the billing contact.',
  },
  {
    slug: 'notice-sso',
    title: 'Single sign-on changed by somebody else',
    audience: 'Every administrator of the account',
    when: 'Single sign-on of the account is set up, changed or switched off, by anybody: its reseller, the platform or one of its administrators. Sent to every administrator but the one who did it. Says who, in which role, the identity provider’s host, and whether the second step is left to it. A login made an administrator, and a copy of team chat asked for, are told the same way.',
  },
  {
    slug: 'voicemail',
    title: 'Voicemail',
    audience: 'The mailbox’s delivery address',
    when: 'A message is left. Caller, length, transcript and the recording attached.',
  },
  {
    slug: 'voicemail-no-audio',
    title: 'Voicemail, recording not attached',
    audience: 'The mailbox’s delivery address',
    when: 'The mailbox is set not to email the recording, or it was too large to attach.',
  },
  {
    slug: 'voicemail-phi',
    title: 'Voicemail on a protected-health account',
    audience: 'The mailbox’s delivery address',
    when: 'An account marked as carrying PHI. Nothing about the caller or the message leaves the portal.',
  },
  {
    slug: 'voicemail-forward',
    title: 'Forwarded voicemail',
    audience: 'Whoever a user forwards a message to',
    when: 'A user forwards a recording from the portal to an address of their choosing.',
  },
  {
    slug: 'fax',
    title: 'Fax received',
    audience: 'The fax line’s delivery address',
    when: 'An inbound fax, converted to PDF and attached.',
  },
  {
    slug: 'quote',
    title: 'Quote',
    audience: 'A prospect, from the reseller',
    when: 'A reseller sends a quote. Items, totals, estimated tax and the accept link. A wholesale reseller\u2019s brand; otherwise the platform\u2019s, signed by the reseller.',
  },
  {
    slug: 'quote-reminder',
    title: 'Quote reminder',
    audience: 'A prospect, from the reseller',
    when: 'The quote is about to lapse: seven days and one day before.',
  },
  {
    slug: 'quote-accepted',
    title: 'Quote accepted',
    audience: 'The reseller’s support address',
    when: 'The prospect answered the quote. The declined version is the same message in grey.',
  },
  {
    slug: 'quote-declined',
    title: 'Quote declined',
    audience: 'The reseller’s support address',
    when: 'The prospect declined.',
  },
  {
    slug: 'ceiling-alert',
    title: 'Outbound ceiling hit',
    audience: 'The reseller’s support address and the platform alert address',
    when: 'An account is refused outbound calls at its ceiling. Fraud or a ceiling set too low; the email helps tell which.',
  },
  {
    slug: 'voicemail-locked',
    title: 'Voicemail locked after wrong PINs',
    audience: 'Whoever’s mailbox it is, or the account’s administrators for a shared one',
    when: 'Ten wrong voicemail PINs in an hour lock one way in for a while. Once for a run of locks, not for each.',
  },
  {
    slug: 'toll-alert',
    title: 'International calling limit',
    audience: 'The reseller’s support address and the platform alert address',
    when: 'An account reaches its alert threshold or passes its daily limit on international and premium calls, and if automatic blocking is on, when its international calling is switched off.',
  },
  {
    slug: 'outside-calls-alert',
    title: 'Limit on all outside calls',
    audience: 'The reseller’s support address and the platform alert address',
    when: 'An account reaches its alert threshold or passes its daily limit on every outside call, in minutes or in cost, and if blocking is on, when its outside calls are stopped.',
  },
  {
    slug: 'outside-calls-stopped',
    title: 'Outside calls stopped',
    audience: 'The account’s administrators',
    when: 'The daily limit on outside calls has stopped them. Only where somebody turned that blocking on.',
  },
  {
    slug: 'connection-stopped',
    title: 'Connected service stopped',
    audience: 'The account’s administrators',
    when: 'Slack answers that a channel somebody connected is gone, or that the app may not post there any more. Once, until it works again.',
  },
  {
    slug: 'directory-waiting',
    title: 'Staff directory waits for you',
    audience: 'The account’s administrators',
    when: 'The account’s staff directory asks to switch off its only administrator (once a day at most), or more people within an hour than it may by itself.',
  },
  {
    slug: 'sso-attention',
    title: 'Single sign-on needs an administrator',
    audience: 'Every administrator of the account',
    when: 'SAML sign-on of the account needs looking at: its certificate runs out in 30, 7 or 1 days, the provider’s metadata published a new certificate that was added, or the metadata names another Entity ID or sign-in address, which is not taken without an administrator.',
  },
  {
    slug: 'connection-again',
    title: 'Connect the CRM again',
    audience: 'The account’s administrators',
    when: 'HubSpot, or another service that is told of calls, no longer lets the portal in for an account that connected it. Once, until it is connected again.',
  },
  {
    slug: 'call-report',
    title: 'Scheduled call summary',
    audience: 'The account administrators chosen on the report',
    when: 'A daily, weekly or monthly call summary an administrator set up on the Call history page. None is sent until somebody adds one.',
  },
  {
    slug: 'e911-notice',
    title: '911 on-site notice',
    audience: 'The account’s on-site 911 alert address',
    when: 'Somebody dials 911. Who, from which extension and phone, the registered location and the time, as the call is placed.',
  },
  {
    slug: 'e911-notice-test',
    title: '911 on-site notice, 933 test',
    audience: 'The account’s on-site 911 alert address',
    when: 'Somebody dials 933, the 911 test number. The same notice, marked as a test throughout.',
  },
  {
    slug: 'e911-no-notice',
    title: '911 dialled, nobody on site told',
    audience: 'The reseller’s support address and the platform alert address',
    when: 'A 911 call (or a 933 test) on an account with no alert target, or whose notice could not be delivered.',
  },
  {
    slug: 'e911-missing',
    title: 'Phones with no 911 address',
    audience: 'The account’s administrators, and in the platform’s name the reseller’s support address',
    when: 'A phone in service has gone 15 minutes with no 911 address registered, or the on-site alert has nowhere to go. One message for the whole account, then once a week while anything is left.',
  },
  {
    slug: 'e911-late',
    title: '911 call found late',
    audience: 'The account’s on-site alert address, and in other words the reseller’s support address and the platform alert address',
    when: 'A 911 call was placed while the portal was not listening to the phone switch, and was found afterwards in the switch’s own records. Once for each call, and one message for all of an account’s calls.',
  },
  {
    slug: 'e911-call-failed',
    title: '911 call did not connect',
    audience: 'The reseller’s support address and the platform alert address',
    when: 'The phone switch could not connect a 911 call. Sent every time, with no cooldown. A failed 933 test sends the same message marked as a test, at most once per cooldown. The same message, worded for it, is sent when the carrier refuses a call as the phone is registered and the switch offers it again as an unregistered caller.',
  },
  {
    slug: 'invoice',
    title: 'Invoice issued',
    audience: 'The account’s billing contact',
    when: 'An invoice is issued to an account that is not on autopay. Sent with the next hourly run for one made automatically, the next morning for one made by hand.',
  },
  {
    slug: 'invoice-paid',
    title: 'Invoice paid by autopay',
    audience: 'The account’s billing contact',
    when: 'An invoice was issued and the card on file was charged for it.',
  },
  {
    slug: 'payment-failed',
    title: 'Card payment failed',
    audience: 'The account’s billing contact',
    when: 'Autopay tried the card on file and the bank refused it. Sent for each attempt; the last one says there will be no more.',
  },
  {
    slug: 'invoice-pdf',
    title: 'Invoice issued, with PDF',
    audience: 'The account’s billing contact',
    when: 'The same invoice email when "Email invoices with a PDF" is on in the collection settings: the invoice attached as a PDF, and the platform’s words on how to pay where the platform bills the account.',
  },
  {
    slug: 'invoice-reminder',
    title: 'Payment reminder',
    audience: 'The account’s billing contact',
    when: 'An invoice is still owed so many days after its due date (3, 10 and 20 by default), when reminders are on. Each is sent once; none once it is paid, credited or the account is cancelled.',
  },
  {
    slug: 'restriction-notice',
    title: 'Final notice before calling is restricted',
    audience: 'The account’s billing contact',
    when: 'Automatic restriction is on and an invoice is still owed so many days after its due date (30 by default). Says the day outgoing calls will be restricted, and that 911 and calls in are not affected.',
  },
  {
    slug: 'calling-restricted',
    title: 'Outgoing calls restricted',
    audience: 'The account’s billing contact',
    when: 'Outgoing calls were restricted for non-payment, by the automatic run after its notice, or by staff who chose to tell the customer.',
  },
  {
    slug: 'tax-certificate-expiring',
    title: 'Tax exemption certificate expiring',
    audience: 'The reseller’s support address and the platform alert address',
    when: 'An account’s tax exemption certificate expires within 30 days. Sent once per certificate; recording a renewed one with a new expiry date starts it again.',
  },
  {
    slug: 'carrier-comparison',
    title: 'Calls do not match the carrier’s records',
    audience: 'The platform’s alert address',
    when: 'Last month’s calls were compared with Telnyx’s records on the 3rd and something differed, or the comparison failed three times. Nothing is sent when they match.',
  },
  {
    slug: 'filings-due',
    title: 'Filing due',
    audience: 'The platform’s alert address',
    when: 'A date confirmed on the Filings page is 30 or 7 days away, or has passed without being written down as filed. Each once.',
  },
  {
    slug: 'unchecked-tax',
    title: 'First invoice on tax rates nobody has checked',
    audience: 'The platform’s alert address',
    when: 'An account in service that has never had an invoice is billed in a state whose tax is not marked as verified. Once for each account and state; the invoice goes out all the same.',
  },
  {
    slug: 'unusual-calls',
    title: 'Unusual calling',
    audience: 'The platform’s alert address',
    when: 'An account’s calls of the day before were unlike its last 30 days. One email a day at most, and an account that goes on the same way is not repeated.',
  },
  {
    slug: 'contracts-ending',
    title: 'Contract term nearly up',
    audience: 'The reseller’s support address, and the platform alert address where the platform provides the account',
    when: 'An account’s contract term is up in 90, 60 or 30 days. Each once; what one address is due is in one message.',
  },
  {
    slug: 'contract-customer',
    title: 'Contract term nearly up, to the customer',
    audience: 'The account’s billing contact',
    when: 'The same days, only when telling customers is turned on in the collection settings, in the words written there. Never to a wholesale reseller’s customers.',
  },
  {
    slug: 'payout-statement',
    title: 'Payout statement issued',
    audience: 'The reseller’s payout contact, or its administrators where it has none',
    when: 'A payout statement is issued, for a reseller with statement emails turned on (Payouts, inside the reseller). A link and no attachment.',
  },
  {
    slug: 'payout-details-changed',
    title: 'Payout details changed',
    audience: 'The payout contact from before the change, the reseller’s administrators and the platform alert address',
    when: 'Somebody changes where a reseller’s payouts are sent. Always sent. Nothing is to be paid to the new details for three days.',
  },
  {
    slug: 'mail-test',
    title: 'Mail test',
    audience: 'Whoever presses the button',
    when: 'The test message from the Settings page.',
  },
];

export function renderSample(slug, { brand = PLATFORM_BRAND, reseller = null } = {}) {
  const customerBrand = reseller ? brandFrom(reseller, { fallback: reseller.name }) : brand;
  const from = reseller ?? DEMO_RESELLER;
  const seller = {
    name: from.brand_name || from.name,
    email: from.support_email,
    phone: from.support_phone,
    color: from.brand_color,
    // The demo seller is on revenue share, so its quotes go out as the
    // platform; a reseller picked on the page is a wholesale one.
    provider: reseller !== null ? 'reseller' : 'platform',
  };
  const tenant = { id: 12, name: 'Acme Manufacturing' };
  const user = { name: 'Dana Reeves', email: 'dana@acme.example', tenant_id: 12 };
  const box = {
    mailbox: '1001',
    box_name: 'Dana Reeves',
    delivered_to: 'dana@acme.example',
    caller_id_num: '+12165550123',
    caller_id_name: 'Sam Vance',
    called_number: '+12165550100',
    duration: 47,
    received_at: '2026-10-05 14:12:00',
    transcript:
      'Hi Dana, it’s Sam from Lakeshore. The revised order came through and the quantities look right, ' +
      'but the delivery date still says the 14th and we need it by the 9th. Can you call me back this afternoon? Thanks.',
  };
  const proposal = {
    reference: 'Q-2026-0142',
    prospect_name: 'Meridian Dental Partners',
    prospect_contact: 'Erin Vasquez',
    prospect_email: 'erin@meridiandental.example',
    from: seller,
    valid_until: '2026-10-19',
    term_months: 36,
    notes: 'Installation is scheduled for the week after the port completes. Existing numbers are kept.',
    items: [
      { description: 'Business plan — per user', quantity: 14, unit_cents: 2995, amount_cents: 41930, recurring: true },
      { description: 'Yealink T54W desk phone', quantity: 14, unit_cents: 18900, amount_cents: 264600, recurring: false },
      { description: 'Fax line', quantity: 1, unit_cents: 1500, amount_cents: 1500, recurring: true },
      { description: 'Number port (per batch)', quantity: 1, unit_cents: 2500, amount_cents: 2500, recurring: false },
    ],
    totals: {
      monthly_cents: 43430,
      onetime_cents: 267100,
      seats: 14,
      tax: { known: true, state: 'OH', tax_pct: 7.25, tax_cents: 3149, e911_cents: 350, total_cents: 3499 },
      monthly_with_tax_cents: 46929,
    },
    accept_url: `${base()}/q/7f3c1a9e2b`,
  };
  const quoteRow = {
    ...proposal,
    reseller_id: 1,
    support_email: seller.email,
    decided_by_name: 'Erin Vasquez',
    decided_ip: '198.51.100.24',
  };
  const attachment = (filename) => ({ filename, content: Buffer.alloc(0) });

  switch (slug) {
    case 'welcome':
      return welcomeEmail(user, {
        tenant,
        invitedBy: 'Sam Vance',
        link: `${base()}/setup/9c0f7b2e4a6d`,
        linkDays: 7,
        password: 'Lakeshore-2026',
        brand: customerBrand,
      });
    case 'welcome-no-link':
      return welcomeEmail(user, { tenant, invitedBy: 'Sam Vance', link: null, linkDays: 7, brand: customerBrand });
    case 'phone-ready':
      return phoneReadyEmail(user, { number: '1001' }, '482917', '+1 216 555 0123', { tenant, brand: customerBrand, password: 'Lakeshore-2026' });
    case 'password-reset':
      return passwordResetEmail(user, {
        link: `${base()}/set-password?token=user.example.example`,
        minutes: 30,
        tenant,
        brand: customerBrand,
      });
    case 'notice-password':
      return accountChangeEmail({
        to: user.email,
        name: user.name,
        change: 'password',
        when: 'Mon, Oct 5, 2026, 10:12 AM EDT',
        by: 'an administrator of your account',
        support: customerBrand.support_email,
        tenant,
        brand: customerBrand,
      });
    case 'notice-email':
      return accountChangeEmail({
        to: 'dana.reeves@old-acme.example',
        name: user.name,
        change: 'email',
        when: 'Mon, Oct 5, 2026, 10:12 AM EDT',
        by: 'you',
        support: customerBrand.support_email,
        tenant,
        brand: customerBrand,
      });
    case 'notice-sso':
      return accountChangeEmail({
        to: user.email,
        name: tenant.name,
        change: 'sso_on',
        when: 'Mon, Oct 5, 2026, 10:12 AM EDT',
        by: `Jamie Chen (${seller.email}), an administrator at your provider`,
        support: customerBrand.support_email,
        tenant,
        brand: customerBrand,
        signsInAt: 'login.microsoftonline.com',
        offered: true,
        secondStep: false,
      });
    case 'voicemail':
      return voicemailEmail(box, {
        who: 'Sam Vance (+12165550123)',
        length: '0:47',
        received: 'Oct 5, 2026, 10:12 AM EDT',
        attachable: true,
        attachment: attachment('voicemail-12165550123-202610051412.wav'),
        reason: '',
        phi: false,
        tenant,
        brand: customerBrand,
      });
    case 'voicemail-no-audio':
      return voicemailEmail(box, {
        who: 'Sam Vance (+12165550123)',
        length: '0:47',
        received: 'Oct 5, 2026, 10:12 AM EDT',
        attachable: false,
        attachment: null,
        reason: 'This mailbox is set not to send the recording by email.',
        phi: false,
        tenant,
        brand: customerBrand,
      });
    case 'voicemail-phi':
      return voicemailEmail(
        { ...box, box_name: 'Front desk' },
        { who: '', length: '', received: '', attachable: false, attachment: null, reason: '', phi: true, tenant: { id: 7, name: 'Orion Health Partners' }, brand: customerBrand },
      );
    case 'voicemail-forward':
      return voicemailForwardEmail(box, {
        to: 'accounts@acme.example',
        who: 'Sam Vance (+12165550123)',
        length: '0:47',
        received: 'Oct 5, 2026, 10:12 AM EDT',
        by: 'Dana Reeves',
        boxName: 'Dana Reeves',
        attachment: attachment('voicemail-12165550123-202610051412.wav'),
        tenant,
        brand: customerBrand,
      });
    case 'fax':
      return faxEmail(
        {
          line_name: 'Main office fax',
          from_number: '+13125550177',
          to_number: '+12165550199',
          pages: 3,
          delivered_to: 'office@acme.example',
        },
        {
          received: 'Mon, 05 Oct 2026 14:20:11 GMT',
          attachable: true,
          attachment: attachment('fax-13125550177-202610051420.pdf'),
          bytes: 184_000,
          tenant,
          brand: customerBrand,
        },
      );
    case 'quote':
      return quoteEmail(proposal);
    case 'quote-reminder':
      return quoteReminderEmail(quoteRow, proposal, { when: 'tomorrow' });
    case 'quote-accepted':
      return quoteDecisionEmail({ ...quoteRow, status: 'accepted' }, { brand: reseller ? brandFrom(reseller) : PLATFORM_BRAND });
    case 'quote-declined':
      return quoteDecisionEmail({ ...quoteRow, status: 'declined' }, { brand: reseller ? brandFrom(reseller) : PLATFORM_BRAND });
    case 'ceiling-alert':
      return {
        to: `${seller.email}, alerts@skyway.example`,
        ...ceilingAlertEmail({
          name: 'Acme Manufacturing',
          tenantId: 12,
          window: {
            hits: 412,
            window_minutes: 60,
            first_at: '2026-10-05 02:14:08',
            last_at: '2026-10-05 03:11:52',
            ceiling: 20,
            numbers: [
              { dialled: '+2347012345678', n: 188 },
              { dialled: '+3706001234', n: 141 },
              { dialled: '+88216123456', n: 63 },
              { dialled: '+12125550999', n: 20 },
            ],
          },
          cap: { ceiling: 20, reason: '24 users, so 20 simultaneous outbound calls' },
          cooldownMinutes: 60,
        }),
      };
    case 'voicemail-locked':
      return mailboxLockedEmail({
        to: 'dana@acme.example', name: 'Dana Reeves', mailbox: '1001', account: tenant.name, door: 'phone', minutes: 15, wrong: 11, brand: customerBrand,
      });
    case 'toll-alert':
      return {
        to: `${seller.email}, alerts@skyway.example`,
        ...tollAlertEmail({
          name: 'Acme Manufacturing',
          tenantId: 12,
          usage: { day: '2026-10-05', calls: 37, minutes: 131.5, seconds: 7890, cost_cents: 5212 },
          limits: { limit_cents: 5000, limit_minutes: 120, alert_percent: 80, auto_block: true },
          level: 'limit',
          blocked: true,
        }),
      };
    case 'outside-calls-alert':
      return {
        to: `${seller.email}, alerts@skyway.example`,
        ...spendAlertEmail({
          name: 'Acme Manufacturing',
          tenantId: 12,
          usage: { day: '2026-10-05', calls: 412, sent_on: 3, minutes: 1640.5, seconds: 98430, cost_cents: 2210.4 },
          limits: { limit_cents: 5000, limit_minutes: 1500, alert_percent: 80, auto_block: false, chosen: { cents: false, minutes: true } },
          over: true,
        }),
      };
    case 'outside-calls-stopped':
      return callsStoppedEmail({ to: 'dana@acme.example', name: 'Dana Reeves', account: tenant.name, support: seller.email, brand: customerBrand });
    case 'connection-stopped':
      return connectionStoppedEmail({ to: 'dana@acme.example', account: tenant.name, service: 'Slack', name: '#front-desk', link: `${base()}/settings?tab=integrations`, support: seller.email, brand: customerBrand });
    case 'sso-attention':
      return ssoAttentionEmail({
        to: 'dana@acme.example',
        account: tenant.name,
        kind: 'cert_expiring',
        rows: [['Expires', 'Mon, Oct 12, 2026'], ['Certificate', 'Microsoft Azure Federated SSO Certificate'], ['Fingerprint', '3A:1F:…:9C']],
        support: seller.email,
        brand: customerBrand,
      });
    case 'directory-waiting':
      return directoryWaitingEmail({ to: 'dana@acme.example', account: tenant.name, kind: 'many_leaving', people: ['Sam Ortiz', 'Priya Natarajan', 'Lee Chen'], support: seller.email, brand: customerBrand });
    case 'connection-again':
      return connectionStoppedEmail({ to: 'dana@acme.example', account: tenant.name, service: 'HubSpot', name: 'acme.example', crm: 'again', link: `${base()}/settings?tab=integrations`, support: seller.email, brand: customerBrand });
    case 'call-report':
      return {
        to: 'owner@acme.example',
        ...callReportEmail({
          account: 'Acme Manufacturing',
          frequency: 'weekly',
          period: { key: 'weekly:2026-10-05', start: '2026-10-05', end: '2026-10-12', label: '2026-10-05 to 2026-10-11' },
          summary: {
            calls: 412, inbound: 268, outbound: 131, internal: 13, answered: 371, missed: 41, missed_inbound: 37,
            talk_seconds: 81_240,
            busiest: [
              { line: '101', name: 'Front desk', calls: 154, talk_seconds: 25_800, missed: 19 },
              { line: '204', name: 'Dana Reyes', calls: 88, talk_seconds: 21_300, missed: 6 },
              { line: '207', name: 'Sam Ortiz', calls: 61, talk_seconds: 14_020, missed: 4 },
            ],
          },
          timezone: 'America/New_York',
          brand: customerBrand,
        }),
      };
    case 'e911-notice':
    case 'e911-notice-test':
      return {
        to: 'frontdesk@acme.example',
        ...emergencyNoticeEmail({
          test: slug === 'e911-notice-test',
          account: tenant.name,
          who: 'Dana Reeves',
          extension: '1001',
          device: 'Desk phone',
          callerId: 'Acme Manufacturing - Dana Reeves',
          location: '1400 Carnegie Ave Suite 200 Cleveland OH 44115',
          when: 'Mon, Oct 5, 2026, 10:12:41 AM EDT',
          brand: customerBrand,
        }),
      };
    case 'e911-no-notice':
      return {
        to: `${seller.email}, alerts@skyway.example`,
        ...emergencyNoticeGapEmail({
          account: tenant.name,
          tenantId: tenant.id,
          who: 'Dana Reeves',
          extension: '1001',
          device: 'Desk phone',
          location: '1400 Carnegie Ave Suite 200 Cleveland OH 44115',
          when: 'Mon, Oct 5, 2026, 10:12:41 AM EDT',
          path: 'none',
          reason: 'No on-site alert is set, so a 911 call tells nobody at the site.',
          fix: 'Open Emergency (E911) for the account and fill in "Send the alert to" with an email address somebody on site reads, or an extension with a desk phone on it. Then dial 933 from one of its phones to prove the alert arrives.',
          cooldownMinutes: 60,
        }),
      };
    case 'e911-missing':
      return e911MissingEmail({
        to: 'owner@acme.example',
        account: tenant.name,
        tenantId: tenant.id,
        total: 14,
        fresh: 1,
        phones: [
          { label: 'Loading dock phone', who: '', extension: '1009', reason: 'shared device -- no holder to keep its location current' },
          { label: 'Dana Reeves softphone', who: 'Dana Reeves', extension: '1001', reason: 'address is not registered with the carrier yet' },
        ],
        problem: 'no on-site alert is set, so a 911 call tells nobody at the site',
        brand: customerBrand,
      });
    case 'e911-late':
      return {
        to: 'frontdesk@acme.example',
        ...lateEmergencyEmail({
          account: tenant.name,
          calls: [
            {
              when: 'Mon, Oct 5, 2026, 10:12:41 AM EDT',
              who: 'Dana Reeves',
              extension: '1001',
              device: 'Desk phone',
              location: '1400 Carnegie Ave Suite 200 Cleveland OH 44115',
              outcome: "The switch's record of this call says it was answered and lasted 3 min 5 s.",
            },
          ],
          brand: customerBrand,
        }),
      };
    case 'e911-call-failed':
      return {
        to: `${seller.email}, alerts@skyway.example`,
        ...emergencyCallFailedEmail({
          account: tenant.name,
          tenantId: tenant.id,
          who: 'Dana Reeves',
          extension: '1001',
          device: 'Desk phone',
          location: '1400 Carnegie Ave Suite 200 Cleveland OH 44115',
          when: 'Mon, Oct 5, 2026, 10:12:41 AM EDT',
          reason:
            'The switch has no emergency trunk it can use: telnyx-emergency is not installed on it, or the carrier is not answering it. ' +
            'The call never left the switch (CHANUNAVAIL, cause 3). This account has no carrier trunk of its own for the switch to try instead.',
          fix: 'On the server, run: sudo node scripts/asterisk-doctor.mjs -- its "Emergency calling" line says which road is missing and what to do.',
          cooldownMinutes: 60,
        }),
      };
    case 'invoice':
    case 'invoice-paid':
    case 'payment-failed': {
      const invoice = {
        number: 'INV-202611-0014',
        period_start: '2026-11-14',
        period_end: '2026-12-14',
        due_date: '2026-12-14',
        tax_cents: 5184,
        total_cents: 20159,
        items: [
          { description: 'Business - 5 users, all inclusive', amount_cents: 14975 },
        ],
      };
      const opts = { tenant, brand: customerBrand, payUrl: `${base()}/billing?invoice=214`, card: { brand: 'visa', last4: '4242' } };
      if (slug === 'payment-failed') {
        return { to: 'billing@lakeshore.example', ...paymentFailedEmail(invoice, { ...opts, reason: 'Your card has insufficient funds.', retryOn: '2026-11-17' }) };
      }
      return { to: 'billing@lakeshore.example', ...invoiceEmail(invoice, { ...opts, paid: slug === 'invoice-paid', card: slug === 'invoice-paid' ? opts.card : null }) };
    }
    case 'invoice-pdf':
    case 'invoice-reminder':
    case 'restriction-notice':
    case 'calling-restricted': {
      const invoice = {
        number: 'INV-202611-0014',
        period_start: '2026-11-14',
        period_end: '2026-12-14',
        due_date: '2026-12-14',
        tax_cents: 5184,
        total_cents: 20159,
        items: [{ description: 'Business - 5 users, all inclusive', amount_cents: 14975 }],
      };
      const remittance =
        'Pay by bank transfer to Example Communications LLC, First Example Bank, routing 000000000, account 0000000000.\n' +
        'Or post a cheque to 1400 Example Ave, Cleveland OH 44115.';
      const attachment = { filename: `${invoice.number}.pdf`, content: Buffer.from('%PDF-1.4 sample'), contentType: 'application/pdf' };
      const opts = { tenant, brand: customerBrand, payUrl: `${base()}/billing?invoice=214` };
      if (slug === 'invoice-pdf') {
        return { to: 'billing@lakeshore.example', ...invoiceEmail(invoice, { ...opts, canPay: false, remittance, attachment }) };
      }
      if (slug === 'calling-restricted') {
        return {
          to: 'billing@lakeshore.example',
          ...callingRestrictedEmail({ ...opts, balanceCents: 20159, invoices: [{ ...invoice, balance_cents: 20159 }], remittance }),
        };
      }
      return {
        to: 'billing@lakeshore.example',
        ...invoiceReminderEmail(invoice, {
          ...opts,
          daysLate: slug === 'restriction-notice' ? 30 : 10,
          balanceCents: 20159,
          remittance,
          attachment,
          ...(slug === 'restriction-notice'
            ? { restrictOn: '2027-01-20' }
            : { lateFee: { amount_cents: 1500, on: '2026-12-29' } }),
        }),
      };
    }
    case 'tax-certificate-expiring':
      return {
        to: `${seller.email}, alerts@skyway.example`,
        ...taxCertificateExpiringEmail({
          account: tenant.name,
          certificateNumber: 'STEC-B 0042917',
          state: 'OH',
          expiresOn: '2027-01-31',
          daysLeft: 30,
          covers: ['sales and communications tax'],
          link: `${base()}/customers`,
        }),
      };
    case 'carrier-comparison':
      return {
        to: 'alerts@skyway.example',
        ...carrierComparisonEmail({
          month: '2026-11',
          findings: [
            'Telnyx charged for 14 calls (52 minutes, $0.47) that are in no customer’s call history, so they were not billed.',
            'Outgoing calls cost $212.40 at Telnyx; the wholesale rates here put the same calls at $188.02. The rates on the Wholesale rates page are too low.',
          ],
          link: `${base()}/carrier-check`,
        }),
      };
    case 'filings-due':
      return {
        to: 'alerts@skyway.example',
        ...filingsDueEmail({
          filings: [
            { name: 'FCC Form 499-Q', dueOn: '2027-02-01', daysLeft: 7, note: 'Revenue by quarter, filed with USAC.' },
            { name: 'CPNI certification', dueOn: '2027-03-01', daysLeft: 30, note: 'Signed by an officer, for the calendar year before (47 CFR 64.2009(e)).' },
          ],
          link: `${base()}/filings`,
        }),
      };
    case 'unchecked-tax':
      return {
        to: 'alerts@skyway.example',
        ...uncheckedTaxEmail({ accounts: [{ account: 'Lakeside Dental', state: 'Texas', missing: ['tax rate and 911 fee'] }], link: `${base()}/tax` }),
      };
    case 'unusual-calls':
      return {
        to: 'alerts@skyway.example',
        ...unusualCallsEmail({
          day: '2026-12-15',
          accounts: [{
            account: 'Lakeside Dental',
            reasons: ['Called 412 different numbers in a day. Its busiest day of the last 30 was 38.', '11% of 430 calls were answered. 74% is usual for it.'],
          }],
          link: `${base()}/trust`,
        }),
      };
    case 'contracts-ending':
      return {
        to: `${seller.email}, alerts@skyway.example`,
        ...contractsEndingEmail({
          contracts: [
            { account: tenant.name, endsOn: '2027-03-15', daysLeft: 60, renews: 12 },
            { account: 'Lakeside Dental', endsOn: '2027-02-01', daysLeft: 18, renews: null },
          ],
          link: `${base()}/customers`,
        }),
      };
    case 'contract-customer':
      return {
        to: 'billing@acme.example',
        ...contractCustomerEmail({
          tenant,
          endsOn: '2027-03-15',
          renews: 12,
          words: 'The words you write in the collection settings appear here.',
          brand: customerBrand,
        }),
      };
    case 'payout-statement':
      return {
        to: seller.email,
        ...payoutStatementEmail({
          reseller: seller.name, number: 'PAY-202612-0004', period: '2026-12', totalCents: 41280, dueDate: '2026-12-31', invoices: 6,
          link: `${base()}/payouts`,
        }),
      };
    case 'payout-details-changed':
      return {
        to: seller.email,
        ...payoutDetailsChangedEmail({
          reseller: seller.name, from: 'Bank transfer (ACH), account ending 4417', to: 'Bank transfer (ACH), account ending 9082',
          by: seller.email, changedOn: '2026-12-10', holdUntil: '2026-12-13', link: `${base()}/payouts`,
        }),
      };
    case 'mail-test':
      return { to: 'you@example.com', ...testEmail({ describe: 'SES us-east-1', sentAt: '2026-10-05T14:30:00.000Z', driver: 'ses' }) };
    default:
      return null;
  }
}

/** All of them, in the order the catalogue lists them. */
export function renderSamples(opts) {
  return SAMPLE_TEMPLATES.map((t) => {
    const message = renderSample(t.slug, opts);
    return {
      ...t,
      to: message?.to ?? '',
      subject: message?.subject ?? '',
      text: message?.text ?? '',
      html: message?.html ?? '',
      attachments: (message?.attachments ?? []).map((a) => a.filename),
    };
  });
}
