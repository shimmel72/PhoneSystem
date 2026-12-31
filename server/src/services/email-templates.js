import {
  PLATFORM_BRAND,
  brandFrom,
  renderEmail,
  escapeHtml,
  escapeMultiline,
  p,
  greeting,
  facts,
  keyFact,
  button,
  linkLine,
  badge,
  callout,
  quote,
  dataTable,
  subheading,
  signature,
  COLORS,
} from '../lib/email-layout.js';

/**
 * Every email the portal sends, one function per reason.
 *
 * Each returns the message as the mail drivers take it: `to`, `subject`, a
 * plain-text `text` body and an HTML `html` body, plus attachments where
 * there are any. The two bodies say the same things. Text is what a screen
 * reader, a watch, a ticketing system and a spam filter read, and it is the
 * body every test pins; HTML is what a person sees, laid out the way the
 * portal is (lib/email-layout.js). Neither is derived from the other,
 * because a layout that is a text body with tags around it is a layout
 * tuned for nothing -- so each reason gets its own: credentials set large
 * enough to copy from across a desk, a transcript set apart as something
 * somebody said, a quote as a table with one button, an alert in the red
 * the portal uses for things that need a person now.
 *
 * Nothing in here reads the database. The services that send gather the
 * facts and hand them over as plain data, which is what lets the preview
 * (scripts/email-preview.mjs and the Email templates page) render every
 * one of these with sample data and no switch behind it.
 */

const baseUrl = () => (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');

const nl = (lines) => `${lines.join('\n')}\n`;

// ---------------------------------------------------------------- welcome ---

/**
 * An account has been made for somebody.
 *
 * Carries the temporary password the administrator typed, when the email
 * is sent at creation -- the operator's choice: a login nobody can use is
 * no login, and the person it is for has to be told somehow. Said to be
 * temporary, and the link to set their own is beside it. A welcome sent
 * again later has no password to carry (only its hash is kept), so it
 * carries the link, or says where the password comes from. Never a
 * voicemail PIN; see services/user-welcome.js. `linkDays` is how long the
 * link lasts, in days.
 */
export function welcomeEmail(user, { tenant = null, invitedBy = '', link = null, linkDays = 7, password = '', brand = PLATFORM_BRAND } = {}) {
  const base = baseUrl();
  const where = tenant?.name ? `${tenant.name}'s phone system` : `the ${brand.name} portal`;
  const whereHtml = tenant?.name
    ? `${escapeHtml(tenant.name)}'s phone system`
    : `the ${escapeHtml(brand.name)} portal`;

  const lines = [
    `Hello ${user.name},`,
    '',
    invitedBy
      ? `${invitedBy} has created an account for you on ${where}.`
      : `An account has been created for you on ${where}.`,
    '',
    `Sign in with:  ${user.email}`,
  ];

  if (password) {
    lines.push(
      `Password:      ${password}`,
      '',
      'This password is temporary. Change it from your profile once you are in.',
    );
    if (base) lines.push(`Portal:        ${base}`);
  }

  if (link) {
    lines.push(
      '',
      password ? 'Or set a password of your own here:' : 'Set your password here:',
      '',
      `  ${link}`,
      '',
      // Both facts, because each answers a question somebody would otherwise
      // have to ask: how long they have, and what happens if they sit on it.
      `The link works once and expires in ${linkDays} days. If it stops working, ask`,
      `${invitedBy || 'whoever set up your account'} to send another.`,
    );
  } else if (!password) {
    // No link is possible when the platform does not know its own address.
    // Saying where the password comes from is better than leaving somebody to
    // work out that the email is missing something.
    if (base) lines.push(`Portal:        ${base}`);
    lines.push(
      '',
      'Your password is not in this email — email is not a safe place to put one.',
      invitedBy
        ? `Ask ${invitedBy} for it, and change it once you are in.`
        : 'Ask whoever set up your account for it, and change it once you are in.',
    );
    if (!base) {
      lines.push(
        '',
        'They can also tell you the address to sign in at, which is not set on this system.',
      );
    }
  }

  const asker = invitedBy ? escapeHtml(invitedBy) : 'whoever set up your account';
  const body = [
    greeting(user.name),
    p(
      invitedBy
        ? `<strong>${escapeHtml(invitedBy)}</strong> has created an account for you on ${whereHtml}.`
        : `An account has been created for you on ${whereHtml}.`,
    ),
    facts([
      ['Sign in with', user.email],
      ...(password ? [['Temporary password', password, { mono: true }]] : []),
      ...((!link || password) && base ? [['Portal', base]] : []),
    ]),
    password
      ? p('This password is temporary. Change it from your profile once you are in.', { size: 14 })
      : '',
    link
      ? [
          button(link, password ? 'Set a password of your own' : 'Set your password', { color: brand.color }),
          linkLine(link),
          p(
            `The link works once and expires in <strong>${linkDays} days</strong>. If it stops working, ask ${asker} to send another.`,
            { muted: true, size: 14 },
          ),
        ].join('')
      : password
        ? ''
        : callout(
          'info',
          `Your password is not in this email &mdash; email is not a safe place to put one. Ask ${asker} for it, and change it once you are in.` +
            (base ? '' : ' They can also tell you the address to sign in at, which is not set on this system.'),
        ),
  ].join('');

  return {
    to: user.email,
    subject: `Your account on ${where}`,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject: `Your account on ${where}`,
      preheader: password ? `Sign in as ${user.email} with the temporary password inside.` : link ? 'Set your password to get started.' : `Sign in as ${user.email}.`,
      eyebrow: 'Your account',
      title: 'Welcome aboard',
      context: tenant?.name ?? '',
      body,
      footer: `You are receiving this because an account was created for ${escapeHtml(user.email)}.`,
    }),
  };
}

// ------------------------------------------------------------ phone ready ---

/**
 * The phone is set up: what to sign in as, the extension, the number, the
 * voicemail PIN. Sent once, when service actually exists.
 */
export function phoneReadyEmail(user, ext, pin, did, { tenant = null, brand = PLATFORM_BRAND, password = '' } = {}) {
  const base = baseUrl();
  const text = [
    `Hello ${user.name},`,
    '',
    'Your phone service is set up. Here is what you need:',
    '',
    `  Sign in with:   ${user.email}`,
    `  Password:       ${password || 'the one from your welcome email, or the one you chose since'}`,
    `  Extension:      ${ext.number}`,
    ...(did ? [`  Direct number:  ${did}`] : []),
    `  Voicemail PIN:  ${pin}`,
    '',
    'Your email address and password sign you in to the portal and to the',
    'mobile and desktop apps. Colleagues reach you by dialling your extension.',
    'The PIN is what you enter when checking messages from a handset -- it is',
    'not your password, and you can change it from your profile at any time.',
    ...(did ? [] : ['', 'You have no direct number yet, so calls from outside cannot reach', 'you directly. Ask your administrator if you need one.']),
  ].join('\n');

  const body = [
    greeting(user.name),
    p('Your phone service is set up. Here is what you need:'),
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 6px"><tr>
      <td style="width:50%;padding-right:6px;vertical-align:top">${keyFact('Extension', ext.number)}</td>
      <td style="width:50%;padding-left:6px;vertical-align:top">${keyFact('Voicemail PIN', pin)}</td>
    </tr></table>`,
    facts([
      ['Sign in with', user.email],
      password
        ? ['Password', password, { mono: true }]
        : ['Password', 'The one from your welcome email, or the one you chose since'],
      ['Direct number', did || ''],
    ]),
    p(
      'Your email address and password sign you in to the portal and to the mobile and desktop apps. Colleagues reach you by dialling your extension. The PIN is what you enter when checking messages from a handset. It is not your password, and you can change it from your profile at any time.',
      { size: 14 },
    ),
    did
      ? ''
      : callout('warning', 'You have no direct number yet, so calls from outside cannot reach you directly. Ask your administrator if you need one.'),
    base ? button(`${base}/profile`, 'Open your profile', { color: brand.color }) : '',
  ].join('');

  return {
    to: user.email,
    subject: `Your phone is ready -- extension ${ext.number}`,
    text,
    html: renderEmail({
      brand,
      subject: `Your phone is ready -- extension ${ext.number}`,
      preheader: `Extension ${ext.number}${did ? `, ${did}` : ''}. Your sign-in details are inside.`,
      eyebrow: 'Phone service',
      title: 'Your phone is ready',
      context: tenant?.name ?? '',
      body,
      footer: `Keep this message somewhere private: it carries your ${password ? 'password and ' : ''}voicemail PIN.`,
    }),
  };
}

// --------------------------------------------------------- forgot password ---

/**
 * Somebody asked for a link to choose a new password, from the sign-in page.
 *
 * Says that this address asked, not that the person did: the form is public,
 * and the honest description of what happened is that somebody typed this
 * address into it. Somebody who did not ask is told that ignoring it is
 * safe, because it is -- the password stays as it was until the link is used.
 *
 * `which` names the sign-in when one address holds two (a staff login and a
 * login on a customer account): each gets its own email and its own link, and
 * the person has to be able to tell which is which. `minutes` is how long the
 * link lasts. The link is the only secret in the message; nothing else here
 * could be used to sign in.
 */
export function passwordResetEmail(account, { link, minutes = 30, which = '', tenant = null, brand = PLATFORM_BRAND } = {}) {
  const where = which || (tenant?.name ? `your sign-in for ${tenant.name}'s phone system` : `your ${brand.name} sign-in`);
  const lines = [
    `Hello ${account.name},`,
    '',
    `Somebody asked to reset the password for ${where},`,
    'using this email address on the sign-in page. To choose a new password, open',
    'this link:',
    '',
    `  ${link}`,
    '',
    `The link works once and expires in ${minutes} minutes. Asking again sends a new`,
    'link and stops this one working.',
    '',
    'After you choose a password you will be taken to sign in as usual, including',
    'two-step sign-in if your account has it.',
    '',
    'If you did not ask for this, you can ignore this email: your password has not',
    'changed and will not change unless the link is used.',
  ];

  const body = [
    greeting(account.name),
    p(`Somebody asked to reset the password for ${escapeHtml(where)}, using this email address on the sign-in page.`),
    button(link, 'Choose a new password', { color: brand.color }),
    linkLine(link),
    p(
      `The link works once and expires in <strong>${escapeHtml(String(minutes))} minutes</strong>. Asking again sends a new link and stops this one working.`,
      { muted: true, size: 14 },
    ),
    p('After you choose a password you will be taken to sign in as usual, including two-step sign-in if your account has it.', { size: 14 }),
    callout('info', 'If you did not ask for this, you can ignore this email: your password has not changed and will not change unless the link is used.'),
  ].join('');

  const subject = 'Reset your password';
  return {
    to: account.email,
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: `A link to choose a new password. It expires in ${minutes} minutes.`,
      eyebrow: 'Your account',
      title: 'Reset your password',
      context: tenant?.name ?? '',
      body,
      footer: `You are receiving this because a password reset was asked for ${escapeHtml(account.email)}.`,
    }),
  };
}

// ---------------------------------------------------- sign-in change notices ---

/**
 * What each change notice says.
 *
 * Kept here, as words, so the wording can be edited in one place without
 * touching the code that decides when a notice is sent. `what` is the
 * sentence that says what changed; none of them carries the new value,
 * because a notice that repeated a new password, a new number or a new
 * address would hand it to whoever reads the old inbox -- which, when the
 * change was not the account holder's, is exactly the wrong person.
 *
 * The FCC's CPNI rules (47 CFR 64.2010(f)) are why these exist: a customer
 * is told at once when a password, a backup way of signing in, or an address
 * of record is created or changed, without the changed data in the notice.
 */
export const ACCOUNT_CHANGES = {
  password: {
    subject: 'Your password was changed',
    what: 'The password for your sign-in was changed.',
  },
  // A welcome link used for the first time. Created rather than changed, and
  // worded so, but told all the same: the rules cover a password being
  // created, and a welcome email read by the wrong person is how an account
  // gets taken before its owner ever signs in.
  password_set: {
    subject: 'A password was set for your sign-in',
    what: 'A password was chosen for your sign-in, using the link in your welcome email.',
  },
  mfa_on: {
    subject: 'Two-step sign-in was turned on',
    // Turning it on always makes a fresh set of backup codes, which replaces
    // any set made earlier with a phone for codes -- so the notice says so.
    what: 'Two-step sign-in with an authenticator app was turned on for your sign-in. A new set of backup codes was made with it; any backup codes you had before no longer work.',
  },
  mfa_off: {
    subject: 'Two-step sign-in was turned off',
    what: 'Two-step sign-in with an authenticator app was turned off for your sign-in. Any browsers that were remembered for it will be asked for a code again.',
  },
  mfa_reset: {
    subject: 'Two-step sign-in was reset',
    what: 'Two-step sign-in was reset for your sign-in. The authenticator app that was set up no longer works, and a new one is set up at the next sign-in.',
  },
  // The same reset, told to the other administrators.
  mfa_reset_other: {
    subject: 'Two-step sign-in was reset for somebody else',
    what: 'Two-step sign-in was reset for another person’s sign-in. Their authenticator app no longer works, and they set up a new one the next time they sign in. This notice goes to the other administrators, so that a reset nobody asked for is seen.',
  },
  sms_added: {
    subject: 'A phone for sign-in codes was added',
    what: 'A mobile number was added to your sign-in for receiving sign-in codes by text message.',
  },
  sms_removed: {
    subject: 'A phone for sign-in codes was removed',
    what: 'The mobile number for receiving sign-in codes by text message was removed from your sign-in.',
  },
  backup_codes: {
    subject: 'New backup codes were made',
    what: 'New backup codes were made for your sign-in. Any backup codes you had before no longer work.',
  },
  email: {
    subject: 'Your sign-in email address was changed',
    what: 'The email address you sign in with was changed. This notice is sent to the old address and to the new one.',
  },
  billing_email: {
    subject: 'The billing email address was changed',
    what: 'The billing contact email address for this account was changed. This notice is sent to the old address and to the new one.',
  },
  address: {
    subject: 'The postal address on the account was changed',
    what: 'The postal address on record for this account was changed.',
  },
  // Single sign-on of a customer account, set up, changed or switched off
  // (routes/sso.js). Told to every administrator but the one who did it, with
  // who it was: whoever runs the identity provider it trusts can sign in as
  // anybody on the account and read what they can, and nothing else would
  // tell them.
  sso_on: {
    subject: 'Single sign-on was set up for your account',
    what: 'Single sign-on was set up for this account. Whoever runs the identity provider it trusts can now sign in to the portal as the people on the account whose email is in its domains, and read what they can: their voicemail, recordings and team chat.',
  },
  sso_changed: {
    subject: 'Single sign-on for your account was changed',
    what: 'Single sign-on for this account was changed. Whoever runs the identity provider it trusts can sign in to the portal as the people on the account whose email is in its domains, and read what they can: their voicemail, recordings and team chat.',
  },
  sso_off: {
    subject: 'Single sign-on for your account was switched off',
    what: 'Single sign-on for this account was switched off. People sign in with their passwords, as before it was set up.',
  },
  // The account's staff directory, switched on, changed or switched off
  // (routes/staff-directory.js). Told like single sign-on: whoever controls
  // it decides who has a login here, and can switch everybody off.
  directory_on: {
    subject: 'A staff directory was connected to your account',
    what: 'A staff directory (Microsoft Entra ID or Okta) was switched on for this account. Whoever holds one of its tokens can now add people to the account and switch them off.',
  },
  directory_changed: {
    subject: 'The staff directory for your account was changed',
    what: 'The staff directory for this account was changed. Whoever holds one of its tokens can add people to the account and switch them off.',
  },
  // The operator no longer offers the staff directory and SAML sign-in to the
  // account (routes/staff-directory.js): the rows say which of them stopped.
  directory_closed: {
    subject: 'Your provider stopped the staff directory or SAML sign-in for your account',
    what: 'Your provider no longer makes the staff directory and SAML single sign-on available to this account. What stopped is below.',
  },
  directory_off: {
    subject: 'The staff directory for your account was switched off',
    what: 'The staff directory for this account was switched off. Its tokens no longer work. Nobody was switched off or removed: people stay as they are, and are added and removed in the portal again.',
  },
  // A login became an administrator of a customer account: made as one,
  // promoted, or switched back on (routes/users.js). Told to the account's
  // other administrators whoever did it: an administrator can set up single
  // sign-on and ask for a copy of every conversation in team chat, and a
  // reseller or the platform that makes one with a password of its own
  // choosing would otherwise be the only one who knows.
  admin_added: {
    subject: 'Somebody was given administrator access to your account',
    what: 'A login on this account was given administrator access. An administrator can add and change logins, set up single sign-on, and ask for a copy of every conversation in team chat.',
  },
  // A copy of team chat was asked for (routes/chat.js). The one way an
  // administrator reads conversations they are not in, so the others hear of it
  // at once rather than when they next open the Copies list.
  chat_copy: {
    subject: 'A copy of team chat was asked for',
    what: 'A copy of team chat on this account was asked for. It holds what was written in the conversations it covers, including ones the person who asked is not in, and only they can download it, for a week.',
  },
};

/** Who changed single sign-on, by name and address, and in which role: it is told to the account's administrators only. */
const SSO_CHANGES = new Set(['sso_on', 'sso_changed', 'sso_off']);
/** The notices that name who did it, sent to an account's administrators only; what the footer says each is sent for. */
const NAMED = {
  sso_on: 'when somebody changes how its people sign in',
  sso_changed: 'when somebody changes how its people sign in',
  sso_off: 'when somebody changes how its people sign in',
  directory_on: 'when somebody changes its staff directory',
  directory_changed: 'when somebody changes its staff directory',
  directory_off: 'when somebody changes its staff directory',
  directory_closed: 'when somebody changes its staff directory',
  admin_added: 'when somebody is given administrator access to it',
  chat_copy: 'when somebody asks for a copy of its team chat',
};

/**
 * One of the notices above, to one recipient.
 *
 * `by` is already worded in general terms ("you", "an administrator of your
 * account", "your provider's support staff") -- never a name, which a notice
 * sent to an old address would be giving away -- and `when` is already in the
 * reader's time zone. `support` is who to tell if it was not them. The
 * notices in NAMED are the exception: they go to the account's administrators
 * only, and `by` names the person.
 *
 * For single sign-on, `signsInAt` is the identity provider's host, `offered`
 * whether the sign-in page offers it, and `secondStep` whether the portal's
 * own second step is left to the identity provider (skip_mfa), which is what
 * decides whether people with an authenticator can be signed in as too.
 * `more` is further [label, value] rows, for the other named notices.
 */
export function accountChangeEmail({ to, name = '', change, whose = '', when, by, support = '', tenant = null, brand = PLATFORM_BRAND, signsInAt = '', offered = null, secondStep = null, more = [] }) {
  const words = ACCOUNT_CHANGES[change] ?? { subject: 'Your sign-in details were changed', what: 'Your sign-in details were changed.' };
  const base = baseUrl();
  const sso = SSO_CHANGES.has(change);
  const named = Object.hasOwn(NAMED, change);
  // A named notice goes to the administrators, so "your administrator" is the
  // reader: the provider is who is left to tell, and who to ask who did it.
  const tell = support || (named ? 'your provider’s support team' : 'your administrator or your provider’s support team');
  const where = base ? ` (${base}/settings?tab=account)` : '';
  // An address change sends reset links to the new address from now on, so
  // somebody reading this at the old one cannot fix it themselves: they are
  // sent to a person. Everyone else can lock the door first and then say so.
  const notMe = sso
    ? change === 'sso_off'
      ? `If you did not ask for this and want it back, set it up again under Settings, Account, Single sign-on${where}, and tell ${tell} straight away.`
      : `If you did not ask for this, switch it off now: open Settings, then Account, then Single sign-on${where}, turn off “Offer single sign-on” and save, or press Remove. Then tell ${tell} straight away, and ask who made this change.`
    : change === 'directory_closed'
      ? `This is not something an administrator can switch on again. Ask ${tell} why, and whether it can be made available again.`
    : change.startsWith('directory_')
      ? change === 'directory_off'
        ? `If you did not ask for this, switch it on again under Settings, Account, Staff directory${where}, and tell ${tell} straight away.`
        : `If you did not ask for this, switch it off now: open Settings, then Account, then Staff directory${where}, and press Switch off. Then tell ${tell} straight away, and ask who made this change.`
    : change === 'admin_added'
      ? `If you do not know why this was done, switch that login off now on the Users page${base ? ` (${base}/users)` : ''}, and tell ${tell} straight away.`
    : change === 'chat_copy'
      ? `Who asked, why and for what is under Settings, then Calls, then Team chat, then Copies${base ? ` (${base}/settings?tab=calls)` : ''}, where any administrator can delete it. If you do not know why it was asked for, ask the person who did, and tell ${tell}.`
    : change === 'billing_email' || change === 'address'
      ? `If you did not expect this, contact ${tell} straight away.`
      : change === 'mfa_reset_other'
        ? `If you do not know why this was done, ask that person now, by telephone. If they do not know either, somebody may be trying to use their sign-in: reset their password, and contact ${tell} straight away.`
      : change === 'email'
        ? `If this was not you, contact ${tell} straight away so the address can be put back.`
        : base
          ? `If this was not you, reset your password now with "Forgot password?" on the sign-in page (${base}/login), and tell ${tell} straight away.`
          : `If this was not you, change your password now, or ask ${tell} to reset it, and tell them straight away.`;

  // Closed by the operator, it was never the reader's to ask for.
  const fine = change === 'directory_closed'
    ? ''
    : named
    ? 'If you asked for this, there is nothing more to do.'
    : whose ? 'If you asked for this or did it yourself, there is nothing more to do.' : 'If this was you, there is nothing more to do.';
  // Left to the identity provider, it can sign in as the people who have an
  // authenticator here as well: that is the setting that reaches everybody.
  const also = sso && change !== 'sso_off' && secondStep !== null
    ? secondStep
      ? ' The second step is left to the identity provider, so that includes the people who have an authenticator here.'
      : ' People who have an authenticator here are still asked for its code.'
    : '';
  const what = `${words.what}${also}`;
  const rows = [
    ...(sso && signsInAt ? [[change === 'sso_off' ? 'It went to' : 'Signs in through', signsInAt]] : []),
    ...(sso && offered !== null ? [['On the sign-in page', offered ? 'Offered' : 'Not offered']] : []),
    ...(sso && change !== 'sso_off' && secondStep !== null ? [['Second step', secondStep ? 'Left to the identity provider' : 'Asked here as usual']] : []),
    ...more,
  ];

  const lines = [
    name ? `Hello ${name},` : 'Hello,',
    '',
    what,
    '',
    ...(whose ? [`Whose:       ${whose}`] : []),
    `When:        ${when}`,
    `Changed by:  ${by}`,
    // In line with the rows above where the label fits, and never run into its value.
    ...rows.map(([k, v]) => `${`${k}:`.padEnd(Math.max(13, k.length + 2))}${v}`),
    '',
    ...(fine ? [fine] : []),
    notMe,
  ];

  const body = [
    greeting(name),
    p(escapeHtml(what)),
    facts([
      ...(whose ? [['Whose', whose]] : []),
      ['When', when],
      ['Changed by', by],
      ...rows,
    ]),
    ...(fine ? [p(fine, { size: 14 })] : []),
    callout('warning', escapeHtml(notMe)),
  ].join('');

  return {
    to,
    subject: words.subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject: words.subject,
      preheader: `${words.what} ${when}.`,
      eyebrow: 'Security notice',
      title: words.subject,
      context: tenant?.name ?? '',
      body,
      footer: named
        ? `Sent to every administrator of ${escapeHtml(tenant?.name || 'the account')} ${NAMED[change]}.`
        : 'Sent whenever sign-in or contact details change, so that a change you did not make does not go unnoticed.',
    }),
  };
}

// -------------------------------------------------------------- voicemail ---

/**
 * Too many wrong voicemail PINs, and one way in is locked for a while
 * (services/mailbox-lock.js). To whoever's mailbox it is, or to the account's
 * administrators for one that is nobody's: `owner` says which. `door` is 'own'
 * for *97 on the mailbox's own phone, 'phone' for every other telephone.
 */
export function mailboxLockedEmail({ to, name = '', mailbox, boxName = '', account = '', owner = true, door, minutes, wrong, brand = PLATFORM_BRAND }) {
  const length = minutes < 60 ? `${minutes} minutes` : `${minutes / 60} hour${minutes === 60 ? '' : 's'}`;
  const which = owner ? `your voicemail (mailbox ${mailbox})` : `the voicemail of mailbox ${mailbox}${boxName ? ` (${boxName})` : ''}`;
  const subject = owner ? `Wrong PINs: your voicemail is locked for ${length}` : `Wrong PINs: mailbox ${mailbox} is locked for ${length}`;
  const own = door === 'own';
  const what = own
    ? `A wrong PIN was entered ${wrong} times in the last hour for ${which}, on ${owner ? 'your own phone' : 'its own phone'}. *97 on that phone is locked for ${length}.`
    : `A wrong PIN was entered ${wrong} times in the last hour for ${which}, from another telephone. Calling in for the messages from other telephones is locked for ${length}.`;
  const still = own
    ? 'No message is lost, and new ones are still taken.'
    : `*97 on ${owner ? 'your own phone' : 'the phone this mailbox belongs to'} still works. No message is lost, and new ones are still taken.`;
  const mine = owner
    ? 'If it was you, wait until it is over. An administrator of your account can lift it sooner, and can give the mailbox a new PIN.'
    : 'To lift it sooner, open Voicemail in the portal and choose "Let in again" beside the mailbox. Giving the mailbox a new PIN lifts it too.';
  const notMine = `If ${owner ? 'it was not you' : 'nobody at the account did it'}, somebody is guessing. A longer PIN, of six digits or more, stops them. If it goes on, each lock is longer, up to four hours, and you are not written to about every one.`;
  const lines = [name ? `Hello ${name},` : 'Hello,', '', what, '', still, '', mine, '', notMine];
  return {
    to,
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: what,
      eyebrow: 'Security notice',
      tone: 'warning',
      title: subject,
      context: account,
      body: [greeting(name), p(escapeHtml(what)), p(escapeHtml(still)), p(escapeHtml(mine), { size: 14 }), callout('warning', escapeHtml(notMine))].join(''),
      footer: owner ? 'Sent because this is your mailbox.' : `Sent to the administrators of ${escapeHtml(account || 'your account')}, because this mailbox is nobody’s own.`,
    }),
  };
}

/**
 * A voicemail was left. `who`, `length` and `received` arrive already
 * worded (services/voicemail-delivery.js knows the mailbox's timezone and
 * how to name a caller); `phi` strips everything but the mailbox.
 */
export function voicemailEmail(
  msg,
  { who, length, received, attachable, attachment, reason, phi, tenant = null, brand = PLATFORM_BRAND },
) {
  const base = baseUrl();
  const boxName = msg.box_name || msg.mailbox;

  if (phi) {
    const lines = [
      `There is a new voicemail for ${boxName}.`,
      '',
      'This account is set to carry protected health information, so nothing about the caller or',
      'the message is sent by email. Sign in to hear it.',
    ];
    if (base) lines.push('', `${base}/voicemail`);
    const body = [
      p(`There is a new voicemail for <strong>${escapeHtml(boxName)}</strong>.`),
      callout(
        'info',
        'This account is set to carry protected health information, so nothing about the caller or the message is sent by email. Sign in to hear it.',
      ),
      base ? button(`${base}/voicemail`, 'Open voicemail', { color: brand.color }) : '',
    ].join('');
    return {
      to: msg.delivered_to,
      subject: `New voicemail for ${boxName}`,
      text: nl(lines),
      html: renderEmail({
        brand,
        subject: `New voicemail for ${boxName}`,
        preheader: 'Sign in to hear it.',
        eyebrow: 'Voicemail',
        title: 'New voicemail',
        context: tenant?.name ?? '',
        body,
        footer: `Sent to the address on the ${escapeHtml(boxName)} mailbox.`,
      }),
      attachments: [],
    };
  }

  const lines = [
    `A voicemail was left for ${boxName}.`,
    '',
    `From:     ${who}`,
    `Length:   ${length}`,
    `Received: ${received}`,
  ];
  if (msg.called_number) lines.splice(4, 0, `Called:   ${msg.called_number}`);
  if (msg.transcript) {
    lines.push('', 'What they said, as best a machine could make out:', '', msg.transcript);
  }
  if (!attachable) {
    lines.push('', reason, 'The message is in the portal, and on your phone.');
  }
  if (base) lines.push('', `Voicemail: ${base}/voicemail`);

  const body = [
    p(`A voicemail was left for <strong>${escapeHtml(boxName)}</strong>.`),
    facts([
      ['From', who],
      ['Length', length],
      ['Called', msg.called_number || ''],
      ['Received', received],
    ]),
    msg.transcript ? quote(msg.transcript, { label: 'What they said, as best a machine could make out' }) : '',
    attachable
      ? p(`The recording is attached${attachment?.filename ? ` as <span style="font-family:ui-monospace,Menlo,monospace;font-size:13px">${escapeHtml(attachment.filename)}</span>` : ''}.`, { muted: true, size: 13 })
      : callout('neutral', `${escapeHtml(reason)} The message is in the portal, and on your phone.`),
    base ? button(`${base}/voicemail`, 'Open voicemail', { color: brand.color }) : '',
  ].join('');

  return {
    to: msg.delivered_to,
    subject: `Voicemail from ${who} — ${length}`,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject: `Voicemail from ${who} — ${length}`,
      preheader: msg.transcript ? String(msg.transcript).slice(0, 140) : `${length} from ${who}.`,
      eyebrow: 'Voicemail',
      title: `Voicemail from ${who}`,
      context: tenant?.name ?? '',
      body,
      footer: `Sent to the address on the ${escapeHtml(boxName)} mailbox.`,
    }),
    attachments: attachable ? [attachment] : [],
  };
}

/** Somebody forwarded a voicemail on, by hand, to an address of their choosing. */
export function voicemailForwardEmail(
  msg,
  { to, who, length, received, by, boxName, attachment, tenant = null, brand = PLATFORM_BRAND },
) {
  const lines = [
    `${by} has forwarded you a voicemail.`,
    '',
    `From:     ${who}`,
    `Length:   ${length}`,
    `Received: ${received}`,
    `Mailbox:  ${boxName}`,
  ];
  if (msg.transcript) {
    lines.push('', 'What they said, as best a machine could make out:', '', msg.transcript);
  }

  const body = [
    p(`<strong>${escapeHtml(by)}</strong> has forwarded you a voicemail.`),
    facts([
      ['From', who],
      ['Length', length],
      ['Received', received],
      ['Mailbox', boxName],
    ]),
    msg.transcript ? quote(msg.transcript, { label: 'What they said, as best a machine could make out' }) : '',
    p(`The recording is attached${attachment?.filename ? ` as <span style="font-family:ui-monospace,Menlo,monospace;font-size:13px">${escapeHtml(attachment.filename)}</span>` : ''}.`, { muted: true, size: 13 }),
  ].join('');

  return {
    to,
    subject: `Fwd: voicemail from ${who} — ${length}`,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject: `Fwd: voicemail from ${who} — ${length}`,
      preheader: `${by} forwarded a ${length} message from ${who}.`,
      eyebrow: 'Forwarded voicemail',
      title: `Voicemail from ${who}`,
      context: tenant?.name ?? '',
      body,
      footer: `Forwarded by ${escapeHtml(by)}. Reply to them, not to this address.`,
    }),
    attachments: [attachment],
  };
}

// -------------------------------------------------------------------- fax ---

/** A fax arrived. `received` is already worded. */
export function faxEmail(msg, { received, attachable, attachment, bytes, tenant = null, brand = PLATFORM_BRAND }) {
  const base = baseUrl();
  const pages = msg.pages === 1 ? '1 page' : `${msg.pages || 0} pages`;
  const line = msg.line_name || msg.to_number || 'your fax line';
  const lines = [
    `A fax arrived on ${line}.`,
    '',
    `From:   ${msg.from_number || 'unknown'}`,
    `To:     ${msg.to_number || ''}`,
    `Pages:  ${msg.pages || 0}`,
    `Received: ${received}`,
  ];
  if (!attachable) {
    lines.push(
      '',
      `The document is ${(bytes / 1024 / 1024).toFixed(1)} MB, too large to attach, so it is not on this message.`,
      'It is in the fax log in the portal.',
    );
  }
  if (base) lines.push('', `Fax log: ${base}/resources`);

  const body = [
    p(`A fax arrived on <strong>${escapeHtml(line)}</strong>.`),
    facts([
      ['From', msg.from_number || 'unknown'],
      ['To', msg.to_number || ''],
      ['Pages', String(msg.pages || 0)],
      ['Received', received],
    ]),
    attachable
      ? p(`The document is attached${attachment?.filename ? ` as <span style="font-family:ui-monospace,Menlo,monospace;font-size:13px">${escapeHtml(attachment.filename)}</span>` : ''}.`, { muted: true, size: 13 })
      : callout(
          'warning',
          `The document is ${(bytes / 1024 / 1024).toFixed(1)} MB, too large to attach, so it is not on this message. It is in the fax log in the portal.`,
        ),
    base ? button(`${base}/resources`, 'Open the fax log', { color: brand.color }) : '',
  ].join('');

  return {
    to: msg.delivered_to,
    subject: `Fax from ${msg.from_number || 'unknown'} — ${pages}`,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject: `Fax from ${msg.from_number || 'unknown'} — ${pages}`,
      preheader: `${pages} on ${line}.`,
      eyebrow: 'Fax',
      title: `Fax from ${msg.from_number || 'unknown'}`,
      context: tenant?.name ?? '',
      body,
      footer: `Sent to the delivery address on ${escapeHtml(line)}.`,
    }),
    attachments: attachable ? [attachment] : [],
  };
}

// ----------------------------------------------------------------- quotes ---

export const dollars = (cents) =>
  `${cents < 0 ? '-' : ''}$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The reseller's brand as a proposal carries it: name, contact, and their colour. */
const sellerBrand = (from) =>
  from?.provider === 'reseller'
    ? brandFrom(
        { brand_name: from?.name, brand_color: from?.color, support_email: from?.email, support_phone: from?.phone },
        { fallback: from?.name || 'Your provider' },
      )
    : PLATFORM_BRAND;

/**
 * The quote a prospect receives. Built from proposalFor(), so it cannot
 * carry a wholesale price or a margin figure even by accident.
 */
export function quoteEmail(proposal) {
  const brand = sellerBrand(proposal.from);
  const t = proposal.totals;
  const line = (i) =>
    `${i.description} — ${i.quantity} × ${dollars(i.unit_cents)}${i.recurring ? '/mo' : ''} = ${dollars(i.amount_cents)}${i.recurring ? '/mo' : ''}`;

  const text = [
    `${proposal.prospect_contact ? `${proposal.prospect_contact},` : 'Hello,'}`,
    '',
    `Here is the quote for ${proposal.prospect_name}, reference ${proposal.reference}.`,
    '',
    ...proposal.items.map((i) => `  ${line(i)}`),
    '',
    `  Monthly:  ${dollars(t.monthly_cents)}`,
    ...(t.tax?.known
      ? [
          `  ${t.tax.state} tax (${t.tax.tax_pct}%): ${dollars(t.tax.tax_cents)}`,
          ...(t.tax.e911_cents ? [`  911 fees (${t.seats} lines): ${dollars(t.tax.e911_cents)}`] : []),
          `  Monthly total: ${dollars(t.monthly_with_tax_cents)}`,
        ]
      : []),
    `  One-time: ${dollars(t.onetime_cents)}`,
    '',
    `${proposal.term_months} month term. ${
      t.tax?.known
        ? 'Tax and 911 fees are estimated from state rates and may vary by locality.'
        : 'Prices exclude taxes and regulatory fees.'
    }`,
    proposal.valid_until ? `This quote is valid until ${proposal.valid_until}.` : '',
    proposal.scope_note || '',
    proposal.notes ? `\n${proposal.notes}` : '',
    '',
    proposal.accept_url ? `To accept or decline, open:\n${proposal.accept_url}\n` : '',
    'Reply to this email with any questions.',
    '',
    proposal.from.name,
    [proposal.from.email, proposal.from.phone].filter(Boolean).join(' · '),
    '',
  ]
    .filter((l) => l !== null)
    .join('\n');

  const mo = `<span style="color:${COLORS.faint};font-weight:400">/mo</span>`;
  const rows = proposal.items.map((i) => [
    escapeHtml(i.description),
    String(i.quantity),
    `${dollars(i.unit_cents)}${i.recurring ? mo : ''}`,
    `<strong>${dollars(i.amount_cents)}</strong>${i.recurring ? mo : ''}`,
  ]);

  const totalRow = (label, value, { strong = false, muted = false } = {}) =>
    `<tr>
      <td style="padding:6px 0;font-size:14px;color:${muted ? COLORS.muted : COLORS.body}">${label}</td>
      <td style="padding:6px 0;font-size:${strong ? 17 : 14}px;text-align:right;font-weight:${strong ? 700 : 600};color:${COLORS.text};white-space:nowrap">${value}</td>
    </tr>`;
  const totals = `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:6px 0 18px">
    ${totalRow('Monthly', dollars(t.monthly_cents), { strong: !t.tax?.known })}
    ${
      t.tax?.known
        ? totalRow(`${escapeHtml(t.tax.state)} tax (${escapeHtml(String(t.tax.tax_pct))}%)`, dollars(t.tax.tax_cents), { muted: true }) +
          (t.tax.e911_cents ? totalRow(`911 fees (${t.seats} lines)`, dollars(t.tax.e911_cents), { muted: true }) : '') +
          totalRow('Monthly total', dollars(t.monthly_with_tax_cents), { strong: true })
        : ''
    }
    ${totalRow('One-time', dollars(t.onetime_cents))}
  </table>`;

  const body = [
    greeting(proposal.prospect_contact),
    p(`Here is the quote for <strong>${escapeHtml(proposal.prospect_name)}</strong>, reference <span style="font-family:ui-monospace,Menlo,monospace;white-space:nowrap">${escapeHtml(proposal.reference)}</span>.`),
    dataTable(
      [
        { label: 'Item' },
        { label: 'Qty', align: 'right', width: '8%' },
        { label: 'Unit', align: 'right', width: '18%' },
        { label: 'Amount', align: 'right', width: '20%' },
      ],
      rows,
      { margin: '8px 0 4px' },
    ),
    totals,
    p(
      `${proposal.term_months} month term. ${
        t.tax?.known
          ? 'Tax and 911 fees are estimated from state rates and may vary by locality.'
          : 'Prices exclude taxes and regulatory fees.'
      }${proposal.valid_until ? ` This quote is valid until <strong>${escapeHtml(proposal.valid_until)}</strong>.` : ''}`,
      { muted: true, size: 13 },
    ),
    proposal.scope_note ? p(escapeHtml(proposal.scope_note), { muted: true, size: 13 }) : '',
    proposal.notes ? p(escapeMultiline(proposal.notes), { size: 14 }) : '',
    proposal.accept_url ? button(proposal.accept_url, 'Review and accept', { color: brand.color }) + linkLine(proposal.accept_url) : '',
    p('Reply to this email with any questions.', { size: 14 }),
    signature(proposal.from),
  ].join('');

  return {
    to: proposal.prospect_email,
    subject: `Quote ${proposal.reference} for ${proposal.prospect_name}`,
    // The envelope stays whatever MAIL_FROM is -- sending as the reseller's
    // own domain would fail their SPF and land the quote in a spam folder.
    // The display name and Reply-To are theirs, so an answer reaches them.
    replyTo: proposal.from.email || undefined,
    text,
    html: renderEmail({
      brand,
      subject: `Quote ${proposal.reference} for ${proposal.prospect_name}`,
      preheader: `${dollars(t.monthly_cents)} a month${proposal.valid_until ? `, valid until ${proposal.valid_until}` : ''}.`,
      eyebrow: 'Quote',
      title: `Quote ${proposal.reference}`,
      context: `Prepared for ${proposal.prospect_name}`,
      body,
      footer: `Sent by ${escapeHtml(proposal.from.name)} to ${escapeHtml(proposal.prospect_email || '')}.`,
    }),
  };
}

/** A nudge before the quote lapses. `when` is 'today', 'tomorrow' or 'in N days'. */
export function quoteReminderEmail(quote, proposal, { when }) {
  const brand = sellerBrand(proposal.from);
  const t = proposal.totals;
  const text = [
    `${quote.prospect_contact ? `${quote.prospect_contact},` : 'Hello,'}`,
    '',
    `A quick reminder that quote ${quote.reference} for ${quote.prospect_name} expires ${when}, on ${quote.valid_until}.`,
    '',
    `Monthly:  ${dollars(t.monthly_cents)}`,
    `One-time: ${dollars(t.onetime_cents)}`,
    '',
    proposal.accept_url ? `To accept or decline:\n${proposal.accept_url}\n` : '',
    'If you need more time, reply and we will send an updated quote.',
    '',
    proposal.from.name,
    [proposal.from.email, proposal.from.phone].filter(Boolean).join(' · '),
    '',
  ].join('\n');

  const urgent = when === 'today' || when === 'tomorrow';
  const body = [
    greeting(quote.prospect_contact),
    p(
      `A quick reminder that quote <span style="font-family:ui-monospace,Menlo,monospace;white-space:nowrap">${escapeHtml(quote.reference)}</span> for <strong>${escapeHtml(quote.prospect_name)}</strong> expires <strong>${escapeHtml(when)}</strong>, on ${escapeHtml(quote.valid_until)}.`,
    ),
    callout(urgent ? 'warning' : 'info', `${badge(urgent ? 'warning' : 'info', `Expires ${when}`)}&nbsp; After ${escapeHtml(quote.valid_until)} the prices in it are no longer held.`),
    facts([
      ['Monthly', dollars(t.monthly_cents)],
      ['One-time', dollars(t.onetime_cents)],
    ]),
    proposal.accept_url ? button(proposal.accept_url, 'Review and accept', { color: brand.color }) + linkLine(proposal.accept_url) : '',
    p('If you need more time, reply and we will send an updated quote.', { size: 14 }),
    signature(proposal.from),
  ].join('');

  return {
    to: quote.prospect_email,
    replyTo: proposal.from.email || undefined,
    subject: `Reminder: quote ${quote.reference} expires ${when}`,
    text,
    html: renderEmail({
      brand,
      subject: `Reminder: quote ${quote.reference} expires ${when}`,
      preheader: `${dollars(t.monthly_cents)} a month, held until ${quote.valid_until}.`,
      eyebrow: 'Quote reminder',
      title: `Quote ${quote.reference} expires ${when}`,
      context: `Prepared for ${quote.prospect_name}`,
      body,
      footer: `Sent by ${escapeHtml(proposal.from.name)} to ${escapeHtml(quote.prospect_email || '')}.`,
    }),
  };
}

/** Tells the seller the prospect answered. `quote` is detailFor()'s shape. */
export function quoteDecisionEmail(quote, { brand = PLATFORM_BRAND } = {}) {
  const base = baseUrl();
  const accepted = quote.status === 'accepted';
  const t = quote.totals;
  const lines = [
    `${quote.prospect_name} ${accepted ? 'accepted' : 'declined'} ${quote.reference}.`,
    '',
    `Answered by: ${quote.decided_by_name || 'unknown'}`,
    `From:        ${quote.decided_ip || 'unknown'}`,
    '',
    `Monthly:  ${dollars(t.monthly_cents)}${t.tax?.known ? ` + ${dollars(t.tax.total_cents)} ${t.tax.state} tax` : ''}`,
    `One-time: ${dollars(t.onetime_cents)}`,
    `Seats:    ${t.seats}`,
    '',
    accepted
      ? 'Open the quote in the portal to turn it into an account.'
      : 'Nothing further happens automatically.',
    '',
  ];

  const body = [
    p(
      `${badge(accepted ? 'good' : 'neutral', accepted ? 'Accepted' : 'Declined')}&nbsp;&nbsp;<strong>${escapeHtml(quote.prospect_name)}</strong> ${accepted ? 'accepted' : 'declined'} <span style="font-family:ui-monospace,Menlo,monospace;white-space:nowrap">${escapeHtml(quote.reference)}</span>.`,
    ),
    facts([
      ['Answered by', quote.decided_by_name || 'unknown'],
      ['From', quote.decided_ip || 'unknown'],
      ['Monthly', `${dollars(t.monthly_cents)}${t.tax?.known ? ` + ${dollars(t.tax.total_cents)} ${t.tax.state} tax` : ''}`],
      ['One-time', dollars(t.onetime_cents)],
      ['Seats', String(t.seats)],
    ]),
    accepted
      ? [
          p('Open the quote in the portal to turn it into an account.', { size: 14 }),
          base ? button(`${base}/quotes`, 'Open the quote') : '',
        ].join('')
      : callout('neutral', 'Nothing further happens automatically.'),
  ].join('');

  return {
    to: quote.support_email,
    subject: `${accepted ? 'Accepted' : 'Declined'}: ${quote.reference} — ${quote.prospect_name}`,
    text: lines.join('\n'),
    html: renderEmail({
      brand,
      subject: `${accepted ? 'Accepted' : 'Declined'}: ${quote.reference} — ${quote.prospect_name}`,
      preheader: `${quote.decided_by_name || 'Somebody'} answered ${quote.reference}.`,
      eyebrow: 'Quote answered',
      title: `${quote.prospect_name} ${accepted ? 'accepted' : 'declined'} the quote`,
      context: quote.reference,
      body,
      tone: accepted ? 'good' : null,
      footer: 'Sent to the support address on your reseller account.',
    }),
  };
}

// ---------------------------------------------------------- ceiling alert ---

/**
 * An account hit its outbound ceiling. `window` is recentHits()'s shape,
 * `cap` outboundCeiling()'s or null. To the people who run the switch, so
 * it speaks as the platform.
 */
export function ceilingAlertEmail({ name, tenantId, window, cap, cooldownMinutes }) {
  const base = baseUrl();
  const ceiling = cap?.ceiling ?? window.ceiling;
  const lines = [
    `${name} has hit its outbound call ceiling.`,
    '',
    `Refused calls:  ${window.hits} in the last ${window.window_minutes} minutes`,
    `Ceiling:        ${ceiling} simultaneous outbound calls`,
    `First refusal:  ${window.first_at ?? 'unknown'}`,
    `Most recent:    ${window.last_at ?? 'unknown'}`,
  ];
  if (cap) lines.push(`Why that many:  ${cap.reason}`);

  if (window.numbers.length) {
    lines.push('', 'Numbers dialled when calls were refused:');
    for (const n of window.numbers) lines.push(`  ${n.n.toString().padStart(5)}  ${n.dialled}`);
  }

  lines.push(
    '',
    'This means one of two things, and they want opposite responses:',
    '',
    '  Fraud. A compromised extension dialling out. The giveaways are a high',
    '  count in a short window, numbers nobody at this account would call, and',
    '  refusals outside working hours. Suspend the account or the extension',
    '  before raising anything.',
    '',
    '  A ceiling set too low. The account has genuinely grown into it. The',
    '  giveaway is a modest count during business hours, dialling ordinary',
    '  numbers. Raise max_channels on the account.',
    '',
    'Raising the ceiling while it is the first case is the expensive mistake,',
    'so check the numbers above before touching it.',
  );
  if (base) lines.push('', `Account:  ${base}/customers/${tenantId}`);

  lines.push(
    '',
    `No further email about this account for ${cooldownMinutes} minutes; refusals in the`,
    'meantime are still recorded and will be counted in the next one.',
  );

  const body = [
    p(`<strong>${escapeHtml(name)}</strong> has hit its outbound call ceiling.`),
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 6px"><tr>
      <td style="width:50%;padding-right:6px;vertical-align:top">${keyFact('Refused calls', `${window.hits}`)}</td>
      <td style="width:50%;padding-left:6px;vertical-align:top">${keyFact('Ceiling', `${ceiling}`)}</td>
    </tr></table>`,
    facts([
      ['Window', `last ${window.window_minutes} minutes`],
      ['First refusal', window.first_at ?? 'unknown'],
      ['Most recent', window.last_at ?? 'unknown'],
      ['Why that many', cap?.reason ?? ''],
    ]),
    window.numbers.length
      ? subheading('Numbers dialled when calls were refused') +
        dataTable(
          [{ label: 'Refused', align: 'right', width: '18%' }, { label: 'Number', pad: '16px' }],
          window.numbers.map((n) => [`<strong>${n.n}</strong>`, `<span style="font-family:ui-monospace,Menlo,monospace;white-space:nowrap">${escapeHtml(n.dialled)}</span>`]),
        )
      : '',
    subheading('This means one of two things, and they want opposite responses'),
    callout(
      'critical',
      'A compromised extension dialling out. The giveaways are a high count in a short window, numbers nobody at this account would call, and refusals outside working hours. Suspend the account or the extension before raising anything.',
      { title: 'Fraud' },
    ),
    callout(
      'warning',
      'The account has genuinely grown into it. The giveaway is a modest count during business hours, dialling ordinary numbers. Raise max_channels on the account.',
      { title: 'A ceiling set too low' },
    ),
    p('Raising the ceiling while it is the first case is the expensive mistake, so check the numbers above before touching it.', { size: 14 }),
    base ? button(`${base}/customers/${tenantId}`, 'Open the account', { color: '#b91c1c' }) : '',
    p(
      `No further email about this account for ${cooldownMinutes} minutes; refusals in the meantime are still recorded and will be counted in the next one.`,
      { muted: true, size: 13 },
    ),
  ].join('');

  return {
    // "Refused" rather than "warning": a subject line that says what happened
    // survives being read in a notification preview.
    subject: `${name}: ${window.hits} outbound call(s) refused at the ceiling`,
    text: nl(lines),
    html: renderEmail({
      brand: PLATFORM_BRAND,
      subject: `${name}: ${window.hits} outbound call(s) refused at the ceiling`,
      preheader: `${window.hits} refused in ${window.window_minutes} minutes against a ceiling of ${ceiling}.`,
      eyebrow: 'Outbound ceiling',
      tone: 'critical',
      title: `${window.hits} outbound call${window.hits === 1 ? '' : 's'} refused`,
      context: name,
      body,
      footer: 'Sent to the reseller support address and the platform alert address.',
    }),
  };
}

// ------------------------------------------------------------- toll alert ---

/**
 * An account's international and premium calling has reached its warning
 * threshold, or passed its daily limit (services/toll-guard.js). To the people
 * who run the switch -- the reseller's support address and the platform's
 * alert address -- like the ceiling alert, and for the same reason: the
 * customer cannot act on it and may be the one whose phone is compromised.
 */
export function tollAlertEmail({ name, tenantId, usage, limits, level, blocked = false }) {
  const base = baseUrl();
  const money = `$${(usage.cost_cents / 100).toFixed(2)}`;
  const limitMoney = limits.limit_cents > 0 ? `$${(limits.limit_cents / 100).toFixed(2)}` : 'no limit';
  const limitMinutes = limits.limit_minutes > 0 ? `${limits.limit_minutes} minutes` : 'no limit';
  const over = level === 'limit';
  // Refused by the switch or never connected: said apart, because they are not
  // calls the account has made.
  const tried = usage.failed ? ` ${usage.failed} more did not go through.` : '';
  const subject = blocked
    ? `${name}: international calling blocked after passing its daily limit`
    : over
      ? `${name}: past its daily international calling limit`
      : `${name}: ${limits.alert_percent}% of its daily international calling limit`;
  const what = blocked
    ? 'International and premium calling on this account has been switched off until somebody unblocks it. Domestic calls and 911, 933, 988 and 711 are not affected.'
    : over
      ? 'Nothing has been blocked: automatic blocking is off for this account. Calls to international and premium numbers continue.'
      : 'Nothing has been blocked. You will be emailed again if it passes the limit today.';
  const lines = [
    `${name} has made ${usage.calls} international or premium call(s) today (${usage.day}).${tried}`,
    '',
    `Talk time:  ${usage.minutes} minutes (limit ${limitMinutes})`,
    `Cost:       ${money} (limit ${limitMoney})`,
    '',
    what,
    '',
    'Fraud looks like calls at night or at weekends, to countries nobody at the account calls,',
    'from one phone. If that is what this is, suspend the account or the phone first.',
    ...(blocked ? ['', 'To unblock: open Accounts, Edit beside the account, International calling limit, Unblock.'] : []),
  ];
  if (base) lines.push('', `Account: ${base}/customers/${tenantId}`);
  const body = [
    p(`<strong>${escapeHtml(name)}</strong> has made ${usage.calls} international or premium call${usage.calls === 1 ? '' : 's'} today (${escapeHtml(usage.day)}).${escapeHtml(tried)}`),
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 6px"><tr>
      <td style="width:50%;padding-right:6px;vertical-align:top">${keyFact('Talk time', `${usage.minutes} min`)}</td>
      <td style="width:50%;padding-left:6px;vertical-align:top">${keyFact('Cost', money)}</td>
    </tr></table>`,
    facts([
      ['Daily limit, time', limitMinutes],
      ['Daily limit, cost', limitMoney],
      ['Blocked', blocked ? 'Yes' : 'No'],
    ]),
    callout(blocked ? 'critical' : 'warning', escapeHtml(what)),
    p('Fraud looks like calls at night or at weekends, to countries nobody at the account calls, from one phone. If that is what this is, suspend the account or the phone first.', { size: 14 }),
    base ? button(`${base}/customers/${tenantId}`, 'Open the account', { color: '#b91c1c' }) : '',
  ].join('');
  return {
    subject,
    text: nl(lines),
    html: renderEmail({
      brand: PLATFORM_BRAND,
      subject,
      preheader: `${usage.minutes} minutes, ${money} of international and premium calling today.`,
      eyebrow: 'International calling',
      tone: blocked || over ? 'critical' : 'warning',
      title: blocked ? 'International calling blocked' : over ? 'Daily limit passed' : 'Approaching the daily limit',
      context: name,
      body,
      footer: 'Sent to the reseller support address and the platform alert address.',
    }),
  };
}

/**
 * The same for the limit on every outside call (services/spend-guard.js), to
 * the same people. `limits.chosen` says which figure somebody picked: a figure
 * the platform worked out for itself is called that, so that whoever reads it
 * knows it may simply be low.
 */
export function spendAlertEmail({ name, tenantId, usage, limits, over, blocked = false }) {
  const base = baseUrl();
  const money = `$${(usage.cost_cents / 100).toFixed(2)}`;
  const said = (value, chosen, show) => (value > 0 ? `${show(value)}${chosen ? '' : ', a starting figure nobody has changed yet'}` : 'no limit');
  const limitMoney = said(limits.limit_cents, limits.chosen.cents, (v) => `$${(v / 100).toFixed(2)}`);
  const limitMinutes = said(limits.limit_minutes, limits.chosen.minutes, (v) => `${v} minutes`);
  const subject = blocked
    ? `${name}: calls to outside numbers stopped after passing the daily limit`
    : over
      ? `${name}: past its daily limit on outside calls`
      : `${name}: ${limits.alert_percent}% of its daily limit on outside calls`;
  const what = blocked
    ? 'Calls to outside numbers from this account are refused until somebody lets them go on. 911, 933, 988, 711, toll-free numbers and extensions are not affected, and callers still get through, except where a call is sent on to an outside number. The account’s administrators have been emailed that calls out are stopped.'
    : over
      ? 'Nothing has been stopped, and calls to outside numbers continue.'
      : 'Nothing has been stopped. You will be emailed again if it passes the limit today.';
  const sentOn = usage.sent_on
    ? ` ${usage.sent_on} of them ${usage.sent_on === 1 ? 'was somebody' : 'were people'} ringing in and being sent on to an outside number.`
    : '';
  const looks = 'It may be a busy day, and then the account needs a higher limit. Fraud looks like calls at night or at weekends, one after another, from one phone. If that is what this is, change the password of that phone first.';
  const where = 'Open Accounts, Edit beside the account, Limit on all outside calls.';
  const lines = [
    `${name} has made ${usage.calls} call(s) to outside numbers today (${usage.day}).${sentOn}`,
    '',
    `Talk time:  ${usage.minutes} minutes (limit ${limitMinutes})`,
    `Cost:       ${money} (limit ${limitMoney})`,
    '',
    what,
    '',
    looks,
    '',
    `To ${blocked ? 'let the calls go on, or to ' : ''}change the limit: ${where}`,
  ];
  if (base) lines.push('', `Account: ${base}/customers/${tenantId}`);
  const body = [
    p(`<strong>${escapeHtml(name)}</strong> has made ${usage.calls} call${usage.calls === 1 ? '' : 's'} to outside numbers today (${escapeHtml(usage.day)}).${escapeHtml(sentOn)}`),
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 6px"><tr>
      <td style="width:50%;padding-right:6px;vertical-align:top">${keyFact('Talk time', `${usage.minutes} min`)}</td>
      <td style="width:50%;padding-left:6px;vertical-align:top">${keyFact('Cost', money)}</td>
    </tr></table>`,
    facts([
      ['Daily limit, time', escapeHtml(limitMinutes)],
      ['Daily limit, cost', escapeHtml(limitMoney)],
      ['Outside calls stopped', blocked ? 'Yes' : 'No'],
    ]),
    callout(blocked ? 'critical' : 'warning', escapeHtml(what)),
    p(escapeHtml(looks), { size: 14 }),
    p(escapeHtml(`To ${blocked ? 'let the calls go on, or to ' : ''}change the limit: ${where}`), { size: 14 }),
    base ? button(`${base}/customers/${tenantId}`, 'Open the account', { color: '#b91c1c' }) : '',
  ].join('');
  return {
    subject,
    text: nl(lines),
    html: renderEmail({
      brand: PLATFORM_BRAND,
      subject,
      preheader: `${usage.minutes} minutes, ${money} of calls to outside numbers today.`,
      eyebrow: 'Outside calls',
      tone: blocked || over ? 'critical' : 'warning',
      title: blocked ? 'Outside calls stopped' : over ? 'Daily limit passed' : 'Approaching the daily limit',
      context: name,
      body,
      footer: 'Sent to the reseller support address and the platform alert address.',
    }),
  };
}

/** To an account's own administrators, when its calls to outside numbers are stopped by that limit. */
export function callsStoppedEmail({ to, name = '', account = '', support = '', brand = PLATFORM_BRAND }) {
  const subject = 'Your calls to outside numbers have been stopped';
  const what = `More outside calls have been made from ${account || 'your account'} today than its daily limit allows, so calls to outside numbers are stopped until your provider has looked at it.`;
  const still = '911, 933, 988 and 711 still connect, and so do toll-free numbers and your own extensions. People can still ring you, and voicemail still answers. A call that is sent on to an outside number does not go there until calls are let through again: an extension that forwards, or rings a mobile phone, uses its own phones or its voicemail, and a menu option that leads outside turns the caller away.';
  const act = `If your people were making those calls, tell your provider and they can let them go on${support ? `: ${support}` : ''}. If nobody was, somebody may have the password of one of your phones, and your provider needs to know that too.`;
  const lines = [name ? `Hello ${name},` : 'Hello,', '', what, '', still, '', act];
  return {
    to,
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: 'Emergency calls still work, and people can still ring you.',
      eyebrow: 'Calling',
      tone: 'critical',
      title: 'Outside calls are stopped',
      context: account,
      body: [greeting(name), p(escapeHtml(what)), callout('good', escapeHtml(still), { title: 'Still working' }), p(escapeHtml(act))].join(''),
      footer: `Sent to the administrators of ${escapeHtml(account || 'your account')}.`,
    }),
  };
}

/** The same for a CRM, which is told of calls: `again` while what happens waits for them, `stopped` when it does not. */
const CRM_STOPPED = {
  again: (service, name) => ({
    subject: `Connect ${service} again`,
    what: `${service} no longer lets your phone system in${name ? ` for ${name}` : ''}, so calls are not written there at the moment. Usually our app was removed in ${service}, or whoever approved it has left.`,
    act: 'To go on, open Settings, then Integrations, and press Connect again. Calls wait three days for that and are written then. After three days they are not. They are in the portal as always.',
  }),
  stopped: (service, name) => ({
    subject: `Calls are no longer written to ${service}`,
    what: `${service} has turned down everything your phone system wrote there lately${name ? ` for ${name}` : ''}, so it has stopped trying. Usually our app was not given a permission it needs.`,
    act: 'To start again, open Settings, then Integrations, and connect it again. What happened in between is not written later. It is in the portal as always.',
  }),
};

/** To an account's administrators, when a service they connected takes no more notices (services/connectors/). */
export function connectionStoppedEmail({ to, account = '', service, name = '', link = '', support = '', crm = '', brand = PLATFORM_BRAND }) {
  const ofCrm = crm && CRM_STOPPED[crm](service, name);
  const subject = ofCrm ? ofCrm.subject : `Notices to ${service} have stopped`;
  const what = ofCrm ? ofCrm.what : `${service} no longer takes notices from your phone system${name ? ` for ${name}` : ''}, so nobody there is told of missed calls, voicemail, texts or faxes. Usually the channel was archived or deleted, or our app was removed in ${service}.`;
  const act = ofCrm ? ofCrm.act : `To start them again, open Settings, then Integrations, and connect the channel again. If you have mended it in ${service}, press Send a test there instead: when it arrives, notices go on. What happened in between is not sent later. It is in the portal as always.`;
  const lines = ['Hello,', '', what, '', act, ...(link ? ['', link] : []), ...(support ? ['', `Questions: ${support}`] : [])];
  return {
    to,
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: `Calls are not affected. ${service} is not told of them.`,
      eyebrow: 'Integrations',
      tone: 'warning',
      title: `${service} is not told any more`,
      context: account,
      body: [greeting(''), p(escapeHtml(what)), p(escapeHtml(act)), ...(link ? [button(link, 'Open Integrations', { color: brand.color })] : [])].join(''),
      footer: `Sent to the administrators of ${escapeHtml(account || 'your account')}.`,
    }),
  };
}

/**
 * To an account's administrators, when switching off a login or a line left
 * phones that make emergency calls only.
 */
export function phonesKeptEmail({ to, account = '', who, phones = [], support = '', brand = PLATFORM_BRAND }) {
  const base = baseUrl();
  const one = phones.length === 1;
  const named = phones.slice(0, 20).map((d) => (d.line ? `${d.label} (extension ${d.line})` : d.label));
  if (phones.length > 20) named.push(`and ${phones.length - 20} more`);
  const subject = one ? `${phones[0].label} now makes emergency calls only` : `${phones.length} phones now make emergency calls only`;
  const why = `${who} was switched off. ${one ? 'This phone was' : 'These phones were'} on it, or belonged with it:`;
  const still = `${one ? 'It can' : 'They can'} still call 911, 933, 988 and 711, exactly as before. Any other number is answered by a recording, and nobody can ring ${one ? 'it' : 'them'} except to call back after an emergency call.`;
  const act = `If people still use ${one ? 'this phone' : 'one of them'}, move it to somebody whose line is in service: open Devices, choose the phone, and choose a person. If a phone has been unplugged, nothing is needed.`;
  const lines = ['Hello,', '', why, '', ...named.map((n) => `  - ${n}`), '', still, '', act, ...(base ? ['', `${base}/devices`] : []), ...(support ? ['', `Questions: ${support}`] : [])];
  return {
    to,
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: `${who} was switched off.`,
      eyebrow: 'Phones',
      tone: 'warning',
      title: one ? 'A phone now makes emergency calls only' : 'Some phones now make emergency calls only',
      context: account,
      body: [
        p(escapeHtml(why)),
        `<ul>${named.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>`,
        callout('good', escapeHtml(still), { title: 'Still working' }),
        p(escapeHtml(act)),
        base ? button(`${base}/devices`, 'Open Devices', { color: brand.color }) : '',
      ].join(''),
      footer: `Sent to the administrators of ${escapeHtml(account || 'your account')}.`,
    }),
  };
}

/**
 * The account's staff directory asked for something that waits for an
 * administrator (services/directory.js): to switch off the only one there is,
 * or to switch off more people at once than it may by itself. `kind` is
 * 'last_admin' or 'many_leaving'; `people` the names, at most twenty shown.
 */
export function directoryWaitingEmail({ to, account = '', kind, people = [], support = '', brand = PLATFORM_BRAND }) {
  const base = baseUrl();
  const named = people.slice(0, 20);
  if (people.length > 20) named.push(`and ${people.length - 20} more`);
  const last = kind === 'last_admin';
  // An administrator the directory switched off and has now sent back: never
  // switched on by the directory alone, so one of the others is asked.
  const back = kind === 'admin_back';
  const subject = last ? 'Your staff directory asked to switch off your only administrator'
    : back ? 'Your staff directory asked to switch an administrator back on' : 'Your staff directory asked to switch off many people at once';
  const why = last
    ? `Your staff directory asked to switch off ${people[0] ?? 'an administrator'}, who is the only administrator of the account or the one it may never switch off. Their login is still on, so that somebody can still run the account; their phones now make emergency calls only.`
    : back ? `Your staff directory asked to switch ${people[0] ?? 'an administrator'} back on. It switched their login off before. An administrator's login is never switched on by the directory alone, so it is still off.`
      : `Your staff directory asked to switch off more people within an hour than it may by itself. These people are still on, and wait for an administrator:`;
  const act = last
    ? 'Make somebody else an administrator on the Users page; the directory’s request is then carried out by itself within the hour. If the login should stay, change the person in your directory instead.'
    : back ? 'If you expected this, open Settings, then Account, then Staff directory, and under Waiting for you choose Switch on. If you did not, leave the login off and check who changed the person in your directory.'
      : 'Open Settings, then Account, then Staff directory, and under Waiting for you choose whether to switch them off. If your directory sent this by mistake, fix it there first: until you choose, nobody listed here is switched off.';
  const where = base ? `${base}/settings?tab=account` : '';
  const lines = ['Hello,', '', why, '', ...(last || back ? [] : [...named.map((n) => `  - ${n}`), '']), act, ...(where ? ['', where] : []), ...(support ? ['', `Questions: ${support}`] : [])];
  return {
    to,
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: subject,
      eyebrow: 'Staff directory',
      tone: 'warning',
      title: subject,
      context: account,
      body: [
        p(escapeHtml(why)),
        last || back ? '' : `<ul>${named.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>`,
        p(escapeHtml(act)),
        where ? button(where, 'Open Staff directory', { color: brand.color }) : '',
      ].join(''),
      footer: `Sent to the administrators of ${escapeHtml(account || 'your account')}.`,
    }),
  };
}

/**
 * SAML sign-on of an account needs an administrator (routes/sso.js, the daily
 * check): the provider's certificate is about to run out, its metadata gave a
 * new certificate that was added, or its metadata now names another Entity ID
 * or sign-in address, which is not taken without them. `rows` are [label,
 * value] pairs: a date, a fingerprint, an address the provider published.
 */
export function ssoAttentionEmail({ to, account = '', kind, rows = [], support = '', brand = PLATFORM_BRAND }) {
  const base = baseUrl();
  const words = {
    cert_expiring: {
      subject: 'The certificate for single sign-on is about to expire',
      what: 'The certificate your identity provider signs sign-ins with is about to expire. Once your provider stops using it, people cannot sign in through single sign-on until the new one is added here. Passwords keep working.',
      act: 'In your identity provider, make a new signing certificate. Then open Settings, then Account, then Single sign-on, and add it beside the old one (or press Fetch metadata if the card has your provider’s metadata address). Keep the old one until your provider has changed over.',
    },
    cert_added: {
      subject: 'A new certificate was added to single sign-on',
      what: 'Your identity provider’s metadata published a new signing certificate, and it was added beside the ones already there. Whoever holds its key can sign in to the portal as the people on the account whose email is in its domains.',
      act: 'If your provider did not just change its certificate, remove this one now under Settings, Account, Single sign-on, and tell your provider’s support team.',
    },
    metadata_changed: {
      subject: 'Your identity provider’s metadata changed',
      what: 'Your identity provider’s metadata now gives a different Entity ID or sign-in address from the one set up here. It was not taken: single sign-on goes on as it was set up.',
      act: 'If your provider changed it, open Settings, then Account, then Single sign-on, and press Fetch metadata to take it. If not, ask your provider who changed it.',
    },
    people_created: {
      subject: 'New logins were made at first sign-in',
      what: 'Single sign-on made a login for these people the first time they signed in, because your identity provider vouched for them. Each is an ordinary person on the account: no line, no number, no plan, nothing on the bill, and never an administrator.',
      act: 'To stop one of them, switch their login off on the Users page. To stop new ones being made, open Settings, then Account, then Single sign-on, and untick “Create a login for anybody your provider vouches for”.',
    },
  }[kind];
  if (!words) throw new Error(`unknown single sign-on notice ${kind}`);
  const where = base ? `${base}/settings?tab=account` : '';
  const lines = [
    'Hello,',
    '',
    words.what,
    '',
    ...rows.map(([k, v]) => `${`${k}:`.padEnd(Math.max(13, k.length + 2))}${v}`),
    '',
    words.act,
    ...(where ? ['', where] : []),
    ...(support ? ['', `Questions: ${support}`] : []),
  ];
  return {
    to,
    subject: words.subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject: words.subject,
      preheader: words.subject,
      eyebrow: 'Single sign-on',
      tone: 'warning',
      title: words.subject,
      context: account,
      body: [p(escapeHtml(words.what)), facts(rows), p(escapeHtml(words.act)), where ? button(where, 'Open Single sign-on', { color: brand.color }) : ''].join(''),
      footer: `Sent to the administrators of ${escapeHtml(account || 'your account')}.`,
    }),
  };
}

// ------------------------------------------------------------ call report ---

/** Seconds as "3 h 12 min", "4 min", "0 min": talk time in a summary, not a stopwatch. */
const talkTime = (seconds) => {
  const minutes = Math.round((Number(seconds) || 0) / 60);
  const h = Math.floor(minutes / 60);
  return h ? `${h} h ${minutes % 60} min` : `${minutes} min`;
};

/**
 * The scheduled call summary an account administrator asked for: the totals
 * for one finished day, week or month, and the busiest lines. To the
 * account's own administrators, in its reseller's brand. `summary` is
 * services/call-reports.js summarisePeriod()'s shape.
 */
export function callReportEmail({ account, frequency, period, summary, timezone = 'UTC', brand = PLATFORM_BRAND }) {
  const base = baseUrl();
  const kind = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' }[frequency] ?? 'Call';
  const rate = summary.calls ? `${Math.round((summary.answered / summary.calls) * 100)}%` : '—';
  const subject = `${kind} call summary for ${account}: ${period.label}`;
  const lines = [
    `${kind} call summary for ${account}`,
    `Period: ${period.label} (${timezone})`,
    '',
    `Calls:            ${summary.calls}`,
    `  Inbound:        ${summary.inbound}`,
    `  Outbound:       ${summary.outbound}`,
    `  Internal:       ${summary.internal}`,
    `Answered:         ${summary.answered} (${rate})`,
    `Missed inbound:   ${summary.missed_inbound}`,
    `Talk time:        ${talkTime(summary.talk_seconds)}`,
  ];
  if (summary.busiest.length) {
    lines.push('', 'Busiest lines:');
    for (const l of summary.busiest) {
      lines.push(`  ${l.line.padEnd(8)} ${String(l.calls).padStart(5)} calls  ${talkTime(l.talk_seconds).padStart(12)}  ${l.missed} missed  ${l.name}`);
    }
  }
  if (base) lines.push('', `Call history: ${base}/calls`);
  lines.push('', 'An administrator of the account set this report up. It can be changed or turned off on the Call history page.');

  const body = [
    p(`Calls on <strong>${escapeHtml(account)}</strong> for ${escapeHtml(period.label)} (${escapeHtml(timezone)}).`),
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 6px"><tr>
      <td style="width:33%;padding-right:6px;vertical-align:top">${keyFact('Calls', `${summary.calls}`)}</td>
      <td style="width:33%;padding:0 3px;vertical-align:top">${keyFact('Answered', rate)}</td>
      <td style="width:33%;padding-left:6px;vertical-align:top">${keyFact('Talk time', talkTime(summary.talk_seconds))}</td>
    </tr></table>`,
    facts([
      ['Inbound', `${summary.inbound}`],
      ['Outbound', `${summary.outbound}`],
      ['Internal', `${summary.internal}`],
      ['Missed inbound', `${summary.missed_inbound}`],
    ]),
    summary.busiest.length
      ? subheading('Busiest lines') +
        dataTable(
          [{ label: 'Line' }, { label: 'Name' }, { label: 'Calls', align: 'right' }, { label: 'Talk time', align: 'right' }, { label: 'Missed', align: 'right' }],
          summary.busiest.map((l) => [escapeHtml(l.line), escapeHtml(l.name), `${l.calls}`, escapeHtml(talkTime(l.talk_seconds)), `${l.missed}`]),
        )
      : p('No calls were made or received on any line in this period.', { muted: true }),
    base ? button(`${base}/calls`, 'Open call history') : '',
  ].join('');

  return {
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: `${summary.calls} calls, ${rate} answered, ${talkTime(summary.talk_seconds)} talk time.`,
      eyebrow: `${kind} call summary`,
      title: `${summary.calls} call${summary.calls === 1 ? '' : 's'}, ${period.label}`,
      context: account,
      body,
      footer: 'An administrator of the account set this report up. It can be changed or turned off on the Call history page.',
    }),
  };
}

// ------------------------------------------------------------ 911 notice ---

/**
 * Somebody dialled 911: the on-site notice Kari's Law requires.
 *
 * Read on a phone by somebody who has to get up and open a door, so the
 * subject carries the whole of it -- that it happened and which extension --
 * and the body is who, where, and when in the account's own time. `when` is
 * already worded. `test` is a 933 call, the carrier's read-back test, and
 * says so before anything else in the subject, the title and the first
 * line, because the one thing this must never do is send somebody running
 * for nothing.
 *
 * The last paragraph says which path sent it. The switch sends a notice of
 * its own where it can, as the way out that does not depend on the portal,
 * and two messages about one call would otherwise read as two calls.
 */
export function emergencyNoticeEmail({
  test = false, account = '', who = '', extension = '', device = '', callerId = '', location = '',
  registered = true, when = '', brand = PLATFORM_BRAND,
}) {
  const base = baseUrl();
  const from = extension ? `extension ${extension}` : 'a phone on your system';
  const person = who ? `${who}${extension ? ` (extension ${extension})` : ''}` : from;
  const subject = test
    ? `TEST ONLY: 911 alert check from ${from} (933 was dialled, not 911)`
    : `911 CALL PLACED from ${from}${who ? ` (${who})` : ''}`;
  const opening = test
    ? 'THIS IS A TEST. Somebody dialled 933, the 911 test number, from your phone system. Nobody called 911 and there is nothing to do.'
    : 'A 911 call was placed from your phone system.';
  const action = test
    ? 'This is the notice you would receive if 911 were dialled. If the details below are right, the on-site alert is working.'
    : 'Someone should meet the responders and direct them to this location.';
  const unregistered =
    'This phone has no registered emergency location, so no address went to the 911 centre with the call. ' +
    'Register it in the portal under Emergency (E911).';
  const paths =
    'Sent by the phone system portal as the call was placed. The phone switch sends a notice of its own ' +
    'where it can, as a backup that does not depend on the portal -- a second message at the same time, ' +
    'marked as sent by the switch, is about this same call, not another one.';

  const rows = [
    ['Who', who],
    ['Extension', extension],
    ['Phone', device],
    ['Location', registered ? location : 'NO REGISTERED LOCATION'],
    ['Time', when],
    ['Name sent to 911', callerId],
  ];
  const lines = [
    opening,
    '',
    ...rows.filter((r) => r[1]).map(([label, value]) => `  ${`${label}:`.padEnd(18)}${value}`),
    '',
    action,
  ];
  if (!registered) lines.push('', `WARNING: ${unregistered}`);
  if (base) lines.push('', `Emergency calling in the portal: ${base}/emergency`);
  lines.push('', paths);

  const body = [
    callout(test ? 'warning' : 'critical', escapeHtml(opening), { title: test ? 'Test only' : '911 was dialled' }),
    facts(rows),
    p(escapeHtml(action)),
    registered ? '' : callout('warning', escapeHtml(unregistered), { title: 'No registered location' }),
    base ? button(`${base}/emergency`, 'Open Emergency calling', { color: test ? brand.color : '#b91c1c' }) : '',
    p(escapeHtml(paths), { muted: true, size: 13 }),
  ].join('');

  return {
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: test ? 'A test of the 911 alert. Nobody called 911.' : `${person}. ${registered ? location : 'No registered location.'}`,
      eyebrow: test ? '911 alert test' : '911 call',
      tone: test ? 'warning' : 'critical',
      title: test ? `Test: 911 alert from ${from}` : `911 was dialled from ${from}`,
      context: account,
      body,
      footer: `Sent to the on-site 911 alert address for ${escapeHtml(account || 'your account')}, as Kari's Law requires.`,
    }),
  };
}

/**
 * 911 was dialled and nobody on site could be told. To the people who run
 * the platform, so it speaks as the platform -- the account's own people are
 * the ones the notice did not reach.
 *
 * `reason` is what went wrong in a sentence, `fix` what to do about it. On a
 * 933 test the gap is the same and the urgency is not, and the subject says
 * which this is.
 */
export function emergencyNoticeGapEmail({
  test = false, account = '', tenantId, who = '', extension = '', device = '', location = '', registered = true,
  when = '', target = '', path = 'none', reason = '', fix = '', cooldownMinutes = 60,
}) {
  const base = baseUrl();
  const from = extension ? `extension ${extension}` : 'one of its phones';
  const subject = test
    ? `TEST (933): ${account} has no working on-site 911 notice`
    : `${account}: 911 was dialled and nobody on site was told`;
  const opening = test
    ? `Somebody at ${account} dialled 933, the 911 test number, and the on-site notice that a real 911 call would have sent did not go out.`
    : `A 911 call was placed at ${account} and the on-site notice Kari's Law requires did not go out.`;
  const tried =
    path === 'email' ? `Email to ${target}` : path === 'extension' ? `Ringing extension ${target}` : 'Nothing: the account has no alert target';
  const meaning = test
    ? 'Nobody was in danger. A real 911 call from this account would have the same result until this is fixed.'
    : 'The call itself was not held up by this: the notice is sent beside the call, not before it. Whether the call connected is not something this message can say -- a 911 call the switch could not connect is reported in a message of its own. What did not happen is anybody at the site being told, so there may be nobody at the door to meet the responders.';
  const rows = [
    ['Account', account],
    ['Dialled from', who ? `${who} (${from})` : from],
    ['Phone', device],
    ['Location', registered ? location : 'no registered location'],
    ['Time', when],
    ['Notice attempted', tried],
    ['What went wrong', reason],
  ];
  const quiet =
    `No further email about ${test ? 'tests' : '911 calls'} on this account for ${cooldownMinutes} minutes; ` +
    'every call is still recorded on its Emergency page.';

  const lines = [
    opening,
    '',
    ...rows.filter((r) => r[1]).map(([label, value]) => `  ${`${label}:`.padEnd(18)}${value}`),
    '',
    meaning,
  ];
  if (fix) lines.push('', `To fix it: ${fix}`);
  if (base) lines.push('', `Account:  ${base}/customers/${tenantId}`);
  lines.push('', quiet);

  const body = [
    callout(test ? 'warning' : 'critical', escapeHtml(opening), { title: test ? 'Found by a test' : 'Nobody on site was told' }),
    facts(rows),
    p(escapeHtml(meaning)),
    fix ? callout('neutral', escapeHtml(fix), { title: 'To fix it' }) : '',
    base ? button(`${base}/customers/${tenantId}`, 'Open the account', { color: '#b91c1c' }) : '',
    p(escapeHtml(quiet), { muted: true, size: 13 }),
  ].join('');

  return {
    subject,
    text: nl(lines),
    html: renderEmail({
      brand: PLATFORM_BRAND,
      subject,
      preheader: reason,
      eyebrow: test ? '911 notice test' : '911 notice not delivered',
      tone: test ? 'warning' : 'critical',
      title: test ? 'The on-site 911 notice is not working' : 'A 911 call told nobody on site',
      context: account,
      body,
      footer: 'Sent to the reseller support address and the platform alert address.',
    }),
  };
}

/**
 * 911 was dialled -- or 933, to test it -- and the switch could not connect
 * the call. To the people who run the platform, because this is theirs to
 * fix: the road from the switch to the carrier, not anything the account can
 * change.
 *
 * The first production server placed no emergency call at all for as long as
 * it had been up, and nobody knew: the on-site notice went out, the portal
 * recorded it as sent, and the phone showed "Not Found". This is the message
 * that would have said so on the first test.
 *
 * `reason` is what the switch reported, in words; `fix` what to do about it.
 * A real 911 call says so in capitals and is sent every time. A 933 test is
 * the same fault found safely, and says that instead.
 *
 * `retried` is the other thing the switch reports about the call itself: the
 * carrier refused it as the phone is registered, and the switch offered it
 * again as an unregistered caller. It is the same message to the same people
 * with different words at the top -- and never the words DID NOT CONNECT,
 * because at the moment it is sent nobody knows that. If that last attempt
 * fails as well, this message is followed by the one that says so.
 */
export function emergencyCallFailedEmail({
  test = false, account = '', tenantId, who = '', extension = '', device = '', location = '', registered = true,
  when = '', reason = '', fix = '', cooldownMinutes = 60, retried = false,
}) {
  const base = baseUrl();
  const from = extension ? `extension ${extension}` : 'one of its phones';
  const words = retried
    ? {
        subject: test
          ? `TEST (933): ${account} -- the carrier REFUSED the 911 test call as registered`
          : `${account}: A 911 CALL WAS REFUSED AS REGISTERED and offered again without its address`,
        opening: test
          ? `Somebody at ${account} dialled 933, the 911 test number, and the carrier refused the call as that phone is registered. The phone switch offered it again as an unregistered caller. A real 911 call from that phone would go the same way.`
          : `A 911 call was placed at ${account} and the carrier REFUSED IT AS THE PHONE IS REGISTERED. The phone switch offered it again as an unregistered caller, with the phone's callback number and no address.`,
        meaning: test
          ? 'Nobody was in danger. This is a failed test even if the carrier then answered: until it is fixed, a 911 call from this phone reaches a centre that does not know where the caller is, or nobody at all.'
          : 'If that last attempt connected, whoever dialled is speaking to a national centre that was not given their address and has to ask for it; if it did not, a second message follows this one within moments. Either way, ring the account now and make sure the responders know where to go.',
        callout: test ? 'Found by a test' : 'Refused as registered',
        eyebrow: test ? '911 test call refused as registered' : '911 call refused as registered',
        title: test ? 'The 911 test call was refused as registered' : 'A 911 call was refused as registered',
        each: 'Every 911 call the carrier refuses as registered is emailed, with no limit',
      }
    : {
        subject: test
          ? `TEST (933): ${account} -- the 911 test call DID NOT CONNECT`
          : `${account}: A 911 CALL DID NOT CONNECT`,
        opening: test
          ? `Somebody at ${account} dialled 933, the 911 test number, and the phone switch could not connect the call. A real 911 call from that phone would fail the same way.`
          : `A 911 call was placed at ${account} and THE CALL DID NOT CONNECT. The phone switch tried and could not reach the emergency service.`,
        meaning: test
          ? 'Nobody was in danger. Until this is fixed, treat 911 from this account as not working, and tell the account so.'
          : 'Whoever dialled reached nobody by this phone system. Ring the account now, by another line, and make sure they have got through to the emergency service some other way.',
        callout: test ? 'Found by a test' : 'The call did not connect',
        eyebrow: test ? '911 test call failed' : '911 call failed',
        title: test ? 'The 911 test call did not connect' : 'A 911 call did not connect',
        each: 'Every 911 call that does not connect is emailed, with no limit',
      };
  const { subject, opening, meaning } = words;
  const rows = [
    ['Account', account],
    ['Dialled from', who ? `${who} (${from})` : from],
    ['Phone', device],
    ['Location', registered ? location : 'no registered location'],
    ['Time', when],
    ['What the switch said', reason],
  ];
  const quiet = test
    ? `No further email about failed tests on this account for ${cooldownMinutes} minutes; every one is still recorded on its Emergency page.`
    : `${words.each}; each is recorded on the account's Emergency page.`;

  const lines = [
    opening,
    '',
    ...rows.filter((r) => r[1]).map(([label, value]) => `  ${`${label}:`.padEnd(22)}${value}`),
    '',
    meaning,
  ];
  if (fix) lines.push('', `To fix it: ${fix}`);
  if (base) lines.push('', `Account:  ${base}/customers/${tenantId}`);
  lines.push('', quiet);

  const body = [
    callout(test ? 'warning' : 'critical', escapeHtml(opening), { title: words.callout }),
    facts(rows),
    p(escapeHtml(meaning)),
    fix ? callout('neutral', escapeHtml(fix), { title: 'To fix it' }) : '',
    base ? button(`${base}/customers/${tenantId}`, 'Open the account', { color: '#b91c1c' }) : '',
    p(escapeHtml(quiet), { muted: true, size: 13 }),
  ].join('');

  return {
    subject,
    text: nl(lines),
    html: renderEmail({
      brand: PLATFORM_BRAND,
      subject,
      preheader: reason,
      eyebrow: words.eyebrow,
      tone: test ? 'warning' : 'critical',
      title: words.title,
      context: account,
      body,
      footer: 'Sent to the reseller support address and the platform alert address.',
    }),
  };
}

/**
 * Phones whose 911 call would carry no address, and an account where nobody on
 * site would be told of one (services/e911-missing.js). To the account's
 * administrators in their provider's name, and to whoever sells to the account
 * in the platform's: `audience` is 'account' or 'provider'.
 *
 * `fresh` is how many are new since the last message; `weekly` says this is
 * the reminder that goes out while any are left.
 */
export function e911MissingEmail({
  to, audience = 'account', account = '', tenantId, phones = [], total = 0, fresh = 0, weekly = false, problem = '', brand = PLATFORM_BRAND,
}) {
  const base = baseUrl();
  const provider = audience === 'provider';
  const n = phones.length;
  const count = `${n} phone${n === 1 ? '' : 's'}`;
  const has = n === 1 ? 'has' : 'have';
  const subject = n
    ? `${weekly ? 'Reminder: ' : ''}${count} at ${account} ${has} no 911 address`
    : `${weekly ? 'Reminder: ' : ''}Nobody at ${account} would be told of a 911 call`;
  const opening = n
    ? `${count} of the ${total} in service at ${account} ${has} no 911 address registered with the carrier. A 911 call from ${
        n === 1 ? 'it' : 'any of them'} would connect, and the dispatcher would not be told where it came from.`
    : `Every phone in service at ${account} has a 911 address, but nobody on site would be told if somebody dialled 911.`;
  const alert = problem
    ? `${n ? 'Also: ' : ''}${problem.charAt(0).toUpperCase()}${problem.slice(1)}. The law asks for somebody on site to be told, so that they can meet the responders at the door.`
    : '';
  const fix = [
    n ? 'Open Emergency (E911), choose Register beside each phone, type the address it is used at, and press "Save & register with carrier".' : '',
    problem ? 'On the same page, fill in "Send the alert to" with an email address somebody on site reads, or an extension with a desk phone on it.' : '',
  ].filter(Boolean).join(' ');
  const shown = phones.slice(0, 25);
  const more = n > shown.length ? `And ${n - shown.length} more, on the Emergency page.` : '';
  const whose = (x) => [x.who, x.extension ? `extension ${x.extension}` : ''].filter(Boolean).join(', ');
  const news = fresh && fresh < n ? `${fresh} of them ${fresh === 1 ? 'is' : 'are'} new since the last message.` : '';
  const stops = 'You are sent this when a phone is found without an address, and once a week while any is left. It stops by itself when they are all put right.';
  const link = provider ? `${base}/customers/${tenantId}` : `${base}/emergency`;

  const lines = [opening, ''];
  for (const x of shown) lines.push(`  - ${x.label}${whose(x) ? ` (${whose(x)})` : ''}: ${x.reason}`);
  if (shown.length) lines.push('');
  if (more) lines.push(more, '');
  if (news) lines.push(news, '');
  if (alert) lines.push(alert, '');
  lines.push(`To fix it: ${fix}`);
  if (base) lines.push('', `${provider ? 'Account' : 'Emergency calling in the portal'}: ${link}`);
  lines.push('', stops);

  const body = [
    callout('critical', escapeHtml(opening), { title: n ? 'No 911 address' : 'Nobody on site is told' }),
    shown.length
      ? dataTable([{ label: 'Phone' }, { label: 'Whose', pad: '12px' }, { label: 'What is missing', pad: '12px' }], shown.map((x) => [x.label, whose(x), x.reason].map(escapeHtml)))
      : '',
    more ? p(escapeHtml(more)) : '',
    news ? p(escapeHtml(news)) : '',
    n && alert ? callout('warning', escapeHtml(alert), { title: 'Nobody on site is told' }) : alert ? p(escapeHtml(alert)) : '',
    callout('neutral', escapeHtml(fix), { title: 'To fix it' }),
    base ? button(link, provider ? 'Open the account' : 'Open Emergency calling', { color: brand.color }) : '',
    p(escapeHtml(stops), { muted: true, size: 13 }),
  ].join('');

  return {
    to,
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: opening,
      eyebrow: '911 readiness',
      tone: 'critical',
      title: n ? `${count} without a 911 address` : 'Nobody on site is told of a 911 call',
      context: account,
      body,
      footer: provider
        ? 'Sent to whoever looks after this account, and to its administrators.'
        : `Sent to the administrators of ${escapeHtml(account || 'your account')}.`,
    }),
  };
}

/**
 * 911 calls the portal was not told about when they were placed, found later
 * in the switch's own records (services/late-emergency.js). To the account's
 * alert address, and with `operator` to the people who run the platform.
 *
 * It must not read as a call happening now, so LATE NOTICE and the time of
 * the call come first everywhere. One message for all of an account's calls.
 */
export function lateEmergencyEmail({ account = '', tenantId, calls = [], operator = false, brand = PLATFORM_BRAND }) {
  const base = baseUrl();
  const one = calls.length === 1 ? calls[0] : null;
  const from = (c) => (c.extension ? `extension ${c.extension}` : 'a phone the portal cannot name');
  const about = operator ? `${account}: ` : '';
  const subject = one
    ? `LATE NOTICE: ${about}911 was dialled from ${from(one)} on ${one.when}`
    : `LATE NOTICE: ${about}911 was dialled ${calls.length} times while the portal was not listening`;
  const opening =
    `This is not happening now. 911 was dialled ${one ? '' : `${calls.length} times `}from ` +
    `${operator ? account : 'your phone system'}${one ? ` on ${one.when}` : ''}, and the phone system portal was not listening ` +
    `to the phone switch at the time, so it sent no notice. It found ${one ? 'the call' : 'the calls'} afterwards in the switch's own records.`;
  const action = operator
    ? 'Check with the account that whoever dialled got the help they needed. The address shown is the one on file now; the ' +
      'record does not say which address went to the 911 centre.'
    : 'If you already know about this, there is nothing to do: the phone switch sends a notice of its own where it can, and may ' +
      'have told you at the time. If you do not, find out who dialled and whether they got the help they needed.';
  const shown = calls.slice(0, 20);
  const more = calls.length > shown.length ? `And ${calls.length - shown.length} more, on the Emergency page.` : '';
  const rows = (c) => [
    ['Time', c.when],
    ['Who', c.who],
    ['Extension', c.extension],
    ['Phone', c.device],
    ['Address on file', c.location || 'none'],
    ['The call', c.outcome],
  ];
  const link = operator ? `${base}/customers/${tenantId}` : `${base}/emergency`;

  const lines = [opening, ''];
  for (const c of shown) {
    lines.push(...rows(c).filter((r) => r[1]).map(([label, value]) => `  ${`${label}:`.padEnd(18)}${value}`), '');
  }
  if (more) lines.push(more, '');
  lines.push(action);
  if (base) lines.push('', `${operator ? 'Account' : 'Emergency calling in the portal'}: ${link}`);

  const body = [
    callout('warning', escapeHtml(opening), { title: 'Late notice' }),
    ...shown.map((c) => facts(rows(c))),
    more ? p(escapeHtml(more)) : '',
    p(escapeHtml(action)),
    base ? button(link, operator ? 'Open the account' : 'Open Emergency calling', { color: brand.color }) : '',
  ].join('');

  return {
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: 'This is not happening now. The portal found the call afterwards.',
      eyebrow: '911 call, late notice',
      tone: 'warning',
      title: one ? `911 was dialled from ${from(one)}` : `911 was dialled ${calls.length} times`,
      context: account,
      body,
      footer: operator
        ? 'Sent to the reseller support address and the platform alert address.'
        : `Sent to the on-site 911 alert address for ${escapeHtml(account || 'your account')}.`,
    }),
  };
}

// ------------------------------------------------------------------- test ---

// ------------------------------------------------------------- invoices ---

const day = (iso) =>
  iso
    ? new Date(`${String(iso).slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' })
    : '';

/**
 * An invoice has been issued. Two versions of one message:
 *
 *   due        nothing is set to pay it; here is the amount and where to pay
 *   paid       the card on file was charged; this is what it was for
 *
 * `invoice` is the row with its `items`; `card` is { brand, last4 } or null.
 * `payUrl` is the invoice in the portal, where it is paid from.
 */
export function invoiceEmail(
  invoice,
  { tenant, brand = PLATFORM_BRAND, payUrl = '', paid = false, card = null, canPay = true, remittance = '', attachment = null } = {},
) {
  const total = dollars(invoice.total_cents);
  const cardName = card ? `${String(card.brand || 'card').toUpperCase()} ending ${card.last4}` : '';
  const headline = paid
    ? `Invoice ${invoice.number} for ${total} has been paid${cardName ? ` with the ${cardName}` : ''}.`
    : `Invoice ${invoice.number} for ${total} is due ${day(invoice.due_date)}.`;
  const period = `${day(invoice.period_start)} to ${day(invoice.period_end)}`;
  const lines = [
    `Hello ${tenant?.name ?? ''},`.replace(' ,', ','),
    '',
    headline,
    '',
    // An invoice names who is billing. The header does, as a logo; this is
    // the same in words, for a copy that is printed, forwarded or filed.
    `Billed by: ${brand.name}`,
    `Service period: ${period}`,
    ...(invoice.items ?? []).map((i) => `  ${i.description}: ${dollars(i.amount_cents)}`),
    `  Taxes and surcharges: ${dollars(invoice.tax_cents)}`,
    `Total: ${total}`,
    '',
  ];
  // Only where a card can in fact be taken. A portal that records payments
  // made some other way must not tell its customers to pay it by card.
  const how = canPay ? 'You can pay it by card from the invoice in the portal.' : 'The invoice is in the portal.';
  if (paid) lines.push('Nothing further is needed. The invoice is in the portal if you want a copy.');
  else lines.push(how);
  // How to pay, in the platform's words, and the PDF -- only where the
  // collection settings ask for them (services/billing-settings.js), so an
  // invoice email sent without them reads exactly as it always did.
  if (remittance && !paid) lines.push('', 'How to pay:', remittance);
  if (attachment) lines.push('', `The invoice is attached as ${attachment.filename}.`);
  if (payUrl) lines.push('', payUrl);

  const body = [
    greeting(tenant?.name),
    p(`${badge(paid ? 'good' : 'neutral', paid ? 'Paid' : 'Due')}&nbsp;&nbsp;${escapeHtml(headline)}`),
    dataTable(
      [{ label: 'For', align: 'left' }, { label: 'Amount', align: 'right' }],
      [
        ...(invoice.items ?? []).map((i) => [escapeHtml(i.description), dollars(i.amount_cents)]),
        ['Taxes and surcharges', dollars(invoice.tax_cents)],
        [`<strong>Total</strong>`, `<strong>${total}</strong>`],
      ],
    ),
    facts([
      ['Invoice', invoice.number],
      ['Billed by', brand.name],
      ['Service period', period],
      [paid ? 'Paid with' : 'Due', paid ? cardName || 'card on file' : day(invoice.due_date)],
    ]),
    paid
      ? p('Nothing further is needed.', { size: 14 })
      : p(how, { size: 14 }),
    remittance && !paid ? callout('neutral', escapeMultiline(remittance), { title: 'How to pay' }) : '',
    attachment ? p(`The invoice is attached as ${escapeHtml(attachment.filename)}.`, { muted: true, size: 13 }) : '',
    payUrl ? button(payUrl, paid || !canPay ? 'View the invoice' : 'View and pay') : '',
  ].join('');

  const subject = paid ? `Paid: invoice ${invoice.number} — ${total}` : `Invoice ${invoice.number} — ${total} due ${day(invoice.due_date)}`;
  return {
    ...(attachment ? { attachments: [attachment] } : {}),
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: headline,
      eyebrow: paid ? 'Payment received' : 'Invoice',
      title: paid ? `${total} paid` : `${total} due ${day(invoice.due_date)}`,
      context: invoice.number,
      body,
      tone: paid ? 'good' : null,
      footer: `Sent to the billing contact for ${escapeHtml(tenant?.name ?? 'your account')}.`,
    }),
  };
}

/**
 * The card on file was refused for an invoice. Says what was tried, what
 * the bank said, and whether it will be tried again -- and that paying from
 * the invoice settles it either way.
 */
export function paymentFailedEmail(invoice, { tenant, brand = PLATFORM_BRAND, payUrl = '', card = null, reason = '', retryOn = '' } = {}) {
  const total = dollars(invoice.total_cents);
  const cardName = card ? `${String(card.brand || 'card').toUpperCase()} ending ${card.last4}` : 'card on file';
  const next = retryOn
    ? `We will try the card again on ${day(retryOn)}.`
    : 'We will not try this card again for this invoice.';
  const lines = [
    `Hello ${tenant?.name ?? ''},`.replace(' ,', ','),
    '',
    `We could not charge the ${cardName} for invoice ${invoice.number} (${total}).`,
    ...(reason ? ['', `The card's bank said: ${reason}`] : []),
    '',
    next,
    'You can pay the invoice with any card, or replace the card on file, from Billing in the portal.',
    ...(payUrl ? ['', payUrl] : []),
  ];
  const body = [
    greeting(tenant?.name),
    p(`${badge('critical', 'Payment failed')}&nbsp;&nbsp;We could not charge the <strong>${escapeHtml(cardName)}</strong> for invoice <span style="white-space:nowrap">${escapeHtml(invoice.number)}</span>.`),
    facts([
      ['Invoice', invoice.number],
      ['Amount', total],
      ['Due', day(invoice.due_date)],
      ...(reason ? [['The bank said', reason]] : []),
    ]),
    callout(retryOn ? 'neutral' : 'critical', escapeHtml(next)),
    p('You can pay the invoice with any card, or replace the card on file, from Billing in the portal.', { size: 14 }),
    payUrl ? button(payUrl, 'Pay the invoice') : '',
  ].join('');
  const subject = `Payment failed: invoice ${invoice.number} — ${total}`;
  return {
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: `We could not charge the ${cardName}.`,
      eyebrow: 'Billing',
      title: 'Your payment did not go through',
      context: invoice.number,
      body,
      tone: 'critical',
      footer: `Sent to the billing contact for ${escapeHtml(tenant?.name ?? 'your account')}.`,
    }),
  };
}

/**
 * An invoice is past due and still not paid: one of the reminders the
 * collection settings schedule, each sent once.
 *
 * `daysLate` is how far past the due date it is; `balanceCents` what is
 * still owed on it. Two things it may also say, each only when it is so:
 * that a late fee will be added on a given day (`lateFee`: { amount, on }),
 * and -- the notice -- that the account's outgoing calls will be restricted
 * on a given day (`restrictOn`). The notice says plainly that 911 and the
 * other emergency numbers, and calls coming in, are not affected, because a
 * customer reading "your calling will be restricted" must not think they
 * will be unable to reach help.
 */
export function invoiceReminderEmail(
  invoice,
  { tenant, brand = PLATFORM_BRAND, payUrl = '', daysLate = 0, balanceCents = 0, remittance = '', attachment = null, lateFee = null, restrictOn = '' } = {},
) {
  const owed = dollars(balanceCents);
  const late = `${daysLate} day${daysLate === 1 ? '' : 's'}`;
  const headline = `Invoice ${invoice.number} was due ${day(invoice.due_date)} and ${owed} is still owed on it.`;
  const restrictLine = restrictOn
    ? `If it is not paid by ${day(restrictOn)}, outgoing calls from your phones will be restricted from that day until it is. ` +
      'Calls to 911 and the other emergency and relay numbers (933, 988, 711) will still connect, and people can still ring you and leave voicemail, but a call that you send on to an outside number will not go there.'
    : '';
  const feeLine = lateFee ? `A late fee of ${dollars(lateFee.amount_cents)} will be added to your next invoice if it is still unpaid on ${day(lateFee.on)}.` : '';
  const lines = [
    `Hello ${tenant?.name ?? ''},`.replace(' ,', ','),
    '',
    headline,
    `It is ${late} past due.`,
    '',
    `Billed by: ${brand.name}`,
    `Invoice: ${invoice.number}`,
    `Total: ${dollars(invoice.total_cents)}`,
    `Still owed: ${owed}`,
    ...(restrictLine ? ['', restrictLine] : []),
    ...(feeLine ? ['', feeLine] : []),
    '',
    'If you have paid it in the last few days, thank you, and please ignore this reminder.',
    ...(remittance ? ['', 'How to pay:', remittance] : []),
    ...(attachment ? ['', `The invoice is attached as ${attachment.filename}.`] : []),
    ...(payUrl ? ['', payUrl] : []),
  ];
  const body = [
    greeting(tenant?.name),
    p(`${badge(restrictOn ? 'critical' : 'warning', restrictOn ? 'Final notice' : 'Past due')}&nbsp;&nbsp;${escapeHtml(headline)}`),
    facts([
      ['Invoice', invoice.number],
      ['Billed by', brand.name],
      ['Was due', day(invoice.due_date)],
      ['Past due', late],
      ['Still owed', owed],
    ]),
    restrictLine ? callout('critical', escapeHtml(restrictLine), { title: `Outgoing calls will be restricted on ${day(restrictOn)}` }) : '',
    feeLine ? callout('warning', escapeHtml(feeLine)) : '',
    p('If you have paid it in the last few days, thank you, and please ignore this reminder.', { size: 14 }),
    remittance ? callout('neutral', escapeMultiline(remittance), { title: 'How to pay' }) : '',
    attachment ? p(`The invoice is attached as ${escapeHtml(attachment.filename)}.`, { muted: true, size: 13 }) : '',
    payUrl ? button(payUrl, 'View the invoice') : '',
  ].join('');
  const subject = restrictOn
    ? `Final notice: invoice ${invoice.number} — ${owed} past due`
    : `Reminder: invoice ${invoice.number} — ${owed} past due`;
  return {
    ...(attachment ? { attachments: [attachment] } : {}),
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: headline,
      eyebrow: restrictOn ? 'Final notice' : 'Payment reminder',
      title: `${owed} past due`,
      context: invoice.number,
      body,
      tone: restrictOn ? 'critical' : 'warning',
      footer: `Sent to the billing contact for ${escapeHtml(tenant?.name ?? 'your account')}.`,
    }),
  };
}

/**
 * Outgoing calls on the account have been restricted for non-payment.
 *
 * Leads with what still works, because the person reading it may be the one
 * who has to reach help today: 911 and the other emergency and relay numbers
 * connect, people can ring in, voicemail answers. Then what is owed and
 * that paying it lifts the restriction by itself.
 */
export function callingRestrictedEmail({ tenant, brand = PLATFORM_BRAND, balanceCents = 0, invoices = [], payUrl = '', remittance = '' } = {}) {
  const owed = dollars(balanceCents);
  const stillWorks =
    'Calls to 911 and the other emergency and relay numbers (933, 988, 711) still connect. People can still ring you, and voicemail still answers. A call that you send on to an outside number does not go there until the restriction is lifted.';
  const lift = 'Paying what is overdue lifts the restriction by itself, usually within the hour; there is nothing else to do.';
  const lines = [
    `Hello ${tenant?.name ?? ''},`.replace(' ,', ','),
    '',
    `Outgoing calls from your phones have been restricted because ${owed} is overdue.`,
    '',
    stillWorks,
    '',
    lift,
    ...(invoices.length ? ['', 'Overdue:', ...invoices.map((i) => `  ${i.number}, due ${day(i.due_date)}: ${dollars(i.balance_cents)}`)] : []),
    ...(remittance ? ['', 'How to pay:', remittance] : []),
    ...(payUrl ? ['', payUrl] : []),
  ];
  const body = [
    greeting(tenant?.name),
    p(`${badge('critical', 'Restricted')}&nbsp;&nbsp;Outgoing calls from your phones have been restricted because <strong>${owed}</strong> is overdue.`),
    callout('good', escapeHtml(stillWorks), { title: 'Still working' }),
    p(escapeHtml(lift), { size: 14 }),
    invoices.length
      ? dataTable(
          [{ label: 'Invoice', align: 'left' }, { label: 'Was due', align: 'left' }, { label: 'Owed', align: 'right' }],
          invoices.map((i) => [escapeHtml(i.number), day(i.due_date), dollars(i.balance_cents)]),
        )
      : '',
    remittance ? callout('neutral', escapeMultiline(remittance), { title: 'How to pay' }) : '',
    payUrl ? button(payUrl, 'View your invoices') : '',
  ].join('');
  const subject = `Outgoing calls restricted — ${owed} overdue`;
  return {
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: 'Emergency calls still work, and people can still ring you.',
      eyebrow: 'Billing',
      title: 'Outgoing calls are restricted',
      context: tenant?.name ?? '',
      body,
      tone: 'critical',
      footer: `Sent to the billing contact for ${escapeHtml(tenant?.name ?? 'your account')}.`,
    }),
  };
}

/**
 * A customer's tax exemption certificate runs out soon.
 *
 * To whoever collects the account's tax -- the reseller who sold it and the
 * platform -- not to the customer: it is the provider who has to ask for the
 * renewed certificate, and who is answerable for tax left off a bill without
 * one. Says what stops being exempted, and when, so the reader can decide
 * whether to chase it today.
 */
export function taxCertificateExpiringEmail({
  account, certificateNumber, state, expiresOn, daysLeft, covers = [], link = '', brand = PLATFORM_BRAND,
}) {
  const list = covers.length > 1 ? `${covers.slice(0, -1).join(', ')} and ${covers.at(-1)}` : covers[0] ?? 'tax';
  const when = daysLeft <= 0 ? 'today' : `in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`;
  const headline = `The tax exemption certificate for ${account} expires ${when}, on ${day(expiresOn)}.`;
  const after =
    `Invoices made after that day charge ${account} ${list} again. Ask the customer for their renewed certificate, ` +
    'then record it on the account (Customers, Edit, Tax exemption) with its new expiry date.';
  const lines = [
    headline,
    '',
    `Certificate: ${certificateNumber} (${state})`,
    `Exempts: ${list}`,
    '',
    after,
    ...(link ? ['', link] : []),
  ];
  const body = [
    p(`${badge('warning', 'Expiring')}&nbsp;&nbsp;${escapeHtml(headline)}`),
    facts([
      ['Account', account],
      ['Certificate', `${certificateNumber} (${state})`],
      ['Exempts', list],
      ['Expires', day(expiresOn)],
    ]),
    p(escapeHtml(after), { size: 14 }),
    link ? button(link, 'Open customer accounts') : '',
  ].join('');
  const subject = `Tax exemption certificate for ${account} expires ${day(expiresOn)}`;
  return {
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: `After that, invoices for ${account} are taxed in full.`,
      eyebrow: 'Billing',
      title: 'A tax exemption certificate is expiring',
      context: account,
      body,
      tone: 'warning',
      footer: 'Sent to the reseller who sold the account and the platform’s alert address, once per certificate.',
    }),
  };
}

/** What happens when a term is up, in one sentence. */
const termAfter = (renews) =>
  renews ? `renews by itself for ${renews} month${renews === 1 ? '' : 's'}` : 'does not renew by itself';

/** What a month's comparison with the carrier found, or that it could not be made. To the operator. */
export function carrierComparisonEmail({ month, findings, error = '', link = '' }) {
  const name = new Date(`${month}-01T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const headline = error
    ? `The calls of ${name} could not be compared with Telnyx’s records after three tries.`
    : `The calls of ${name} were compared with Telnyx’s records, and ${findings.length === 1 ? 'one thing does' : `${findings.length} things do`} not match.`;
  const after = 'No call record and no bill was changed.';
  const subject = error ? `Calls of ${name} not compared with Telnyx` : `Calls of ${name}: differences from Telnyx’s records`;
  return {
    subject,
    text: nl([headline, '', ...(error ? [error] : findings.map((f) => `- ${f}`)), '', after, ...(link ? ['', link] : [])]),
    html: renderEmail({
      brand: PLATFORM_BRAND,
      subject,
      preheader: headline,
      eyebrow: 'Carrier check',
      title: error ? 'Calls were not compared' : 'Calls do not match',
      body: [
        p(escapeHtml(headline)),
        ...(error ? [p(escapeHtml(error))] : findings.map((f) => p(escapeHtml(f)))),
        p(escapeHtml(after), { size: 14 }),
        link ? button(link, 'Open the comparison') : '',
      ].join(''),
      tone: 'warning',
    }),
  };
}

/** Filing dates the operator confirmed, 30 and 7 days before each, and once when one has gone by. */
export function filingsDueEmail({ filings, link = '' }) {
  const left = (f) => (f.daysLeft < 0 ? 'the day has passed' : f.daysLeft === 0 ? 'today' : `in ${f.daysLeft} day${f.daysLeft === 1 ? '' : 's'}`);
  const one = filings.length === 1 ? filings[0] : null;
  const headline = one
    ? `${one.name} ${one.daysLeft < 0 ? 'was' : 'is'} due on ${day(one.dueOn)} (${left(one)}).`
    : `${filings.length} filings are due soon or past due.`;
  const after = 'The portal files nothing. Once it is filed, write that down on the Filings page and the next date is set.';
  const subject = one ? `${one.name}: ${one.daysLeft < 0 ? 'was due' : 'due'} ${day(one.dueOn)}` : `${filings.length} filings due`;
  return {
    subject,
    text: nl([headline, '', ...filings.map((f) => `${f.name}: ${day(f.dueOn)}, ${left(f)}.${f.note ? ` ${f.note}` : ''}`), '', after, ...(link ? ['', link] : [])]),
    html: renderEmail({
      brand: PLATFORM_BRAND,
      subject,
      preheader: headline,
      eyebrow: 'Filings',
      title: one ? (one.daysLeft < 0 ? 'A filing date has passed' : 'A filing is due') : 'Filings are due',
      body: [
        p(escapeHtml(headline)),
        one
          ? (one.note ? p(escapeHtml(one.note)) : '')
          : dataTable([{ label: 'Filing' }, { label: 'Due' }, { label: '' }], filings.map((f) => [escapeHtml(f.name), day(f.dueOn), left(f)])),
        p(escapeHtml(after), { size: 14 }),
        link ? button(link, 'Open Filings') : '',
      ].join(''),
      tone: filings.some((f) => f.daysLeft < 0) ? 'warning' : 'info',
      footer: 'Sent to the platform’s alert address, for dates confirmed on the Filings page.',
    }),
  };
}

/** Accounts about to get their first bill on tax rates nobody has marked as checked. To the operator. */
export function uncheckedTaxEmail({ accounts, link = '' }) {
  const one = accounts.length === 1 ? accounts[0] : null;
  const headline = one
    ? `${one.account} is about to get its first invoice, and the tax for ${one.state} has not been marked as checked.`
    : `${accounts.length} accounts are about to get their first invoice on tax rates that have not been marked as checked.`;
  const after = 'The invoices go out on their day all the same. The rates that came with the portal are estimates: check them against a current source, then mark them as verified under Tax rates.';
  const subject = one ? `Tax for ${one.state} not checked: ${one.account}` : `Tax not checked for ${accounts.length} new accounts`;
  return {
    subject,
    text: nl([headline, '', ...accounts.map((a) => `${a.account} (${a.state}). Not checked: ${a.missing.join(', ')}.`), '', after, ...(link ? ['', link] : [])]),
    html: renderEmail({
      brand: PLATFORM_BRAND,
      subject,
      preheader: headline,
      eyebrow: 'Billing',
      title: 'Tax rates not checked',
      body: [
        p(escapeHtml(headline)),
        dataTable([{ label: 'Account' }, { label: 'State' }, { label: 'Not checked' }], accounts.map((a) => [escapeHtml(a.account), escapeHtml(a.state), escapeHtml(a.missing.join(', '))])),
        p(escapeHtml(after), { size: 14 }),
        link ? button(link, 'Open Tax rates') : '',
      ].join(''),
      tone: 'warning',
      footer: 'Sent to the platform’s alert address, once for each account and state.',
    }),
  };
}

/** Accounts whose calls of one day were unlike their last thirty. To the operator. */
export function unusualCallsEmail({ day: on, accounts, link = '' }) {
  const headline = `${accounts.length === 1 ? `${accounts[0].account} called` : `${accounts.length} accounts called`} in an unusual way on ${day(on)}.`;
  const after = 'No call was stopped and no account was changed. Look at the account’s calls, and ask the customer if they are not what you expect.';
  const subject = accounts.length === 1 ? `Unusual calling: ${accounts[0].account}` : `Unusual calling on ${accounts.length} accounts`;
  return {
    subject,
    text: nl([headline, '', ...accounts.flatMap((a) => [a.account, ...a.reasons.map((r) => `- ${r}`), '']), after, ...(link ? ['', link] : [])]),
    html: renderEmail({
      brand: PLATFORM_BRAND,
      subject,
      preheader: headline,
      eyebrow: 'Unusual calling',
      title: 'Unusual calling',
      body: [
        p(escapeHtml(headline)),
        dataTable([{ label: 'Account' }, { label: 'What was unusual' }], accounts.map((a) => [escapeHtml(a.account), a.reasons.map(escapeHtml).join('<br>')])),
        p(escapeHtml(after), { size: 14 }),
        link ? button(link, 'Open the list') : '',
      ].join(''),
      tone: 'warning',
      footer: 'Sent to the platform’s alert address. Days are counted in UTC. Turn it off under Traceback & trust.',
    }),
  };
}

/**
 * Contract terms nearly up, to whoever provides the accounts: everything one
 * address is due, in one message.
 */
export function contractsEndingEmail({ contracts, link = '', brand = PLATFORM_BRAND }) {
  const one = contracts.length === 1 ? contracts[0] : null;
  const inDays = (n) => `${n} day${n === 1 ? '' : 's'}`;
  const headline = one
    ? `The contract term for ${one.account} is up on ${day(one.endsOn)}, in ${inDays(one.daysLeft)}. It ${termAfter(one.renews)}.`
    : `${contracts.length} accounts have a contract term that is up within ${inDays(Math.max(...contracts.map((c) => c.daysLeft)))}.`;
  const after =
    'Nothing changes by itself on the day: the phones keep working and the account is billed as it is now. ' +
    'If the customer signs again, write down the new start and term on the account (Settings, Status and contract).';
  const lines = [
    headline,
    '',
    ...contracts.map((c) => `${c.account}: up on ${day(c.endsOn)}, in ${inDays(c.daysLeft)}. It ${termAfter(c.renews)}.`),
    '',
    after,
    ...(link ? ['', link] : []),
  ];
  const body = [
    p(escapeHtml(headline)),
    dataTable(
      [{ label: 'Account' }, { label: 'Term up on' }, { label: 'Days left', align: 'right' }, { label: 'Then' }],
      contracts.map((c) => [escapeHtml(c.account), day(c.endsOn), `${c.daysLeft}`, c.renews ? `Renews, ${c.renews} mo.` : 'Does not renew']),
    ),
    p(escapeHtml(after), { size: 14 }),
    link ? button(link, 'Open customer accounts') : '',
  ].join('');
  const subject = one
    ? `Contract term for ${one.account} is up on ${day(one.endsOn)}`
    : `${contracts.length} contract terms are nearly up`;
  return {
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: headline,
      eyebrow: 'Contracts',
      title: one ? 'A contract term is nearly up' : 'Contract terms are nearly up',
      context: one?.account ?? '',
      body,
      tone: 'info',
      footer: 'Sent to whoever provides the account, 90, 60 and 30 days before its term is up.',
    }),
  };
}

/** The same to the customer: the date, and the provider's own words. Only sent when the owner turned it on. */
export function contractCustomerEmail({ tenant, endsOn, renews = null, words = '', brand = PLATFORM_BRAND }) {
  const headline = `The current term of your phone service contract is up on ${day(endsOn)}. It ${termAfter(renews)}.`;
  const lines = [`Hello ${tenant?.name ?? ''},`.replace(' ,', ','), '', headline, '', words];
  const body = [
    greeting(tenant?.name),
    p(escapeHtml(headline)),
    callout('neutral', escapeMultiline(words)),
  ].join('');
  const subject = `Your phone service contract: term up on ${day(endsOn)}`;
  return {
    subject,
    text: nl(lines),
    html: renderEmail({
      brand,
      subject,
      preheader: headline,
      eyebrow: 'Your contract',
      title: `Your term is up on ${day(endsOn)}`,
      context: tenant?.name ?? '',
      body,
      footer: `Sent to the billing contact for ${escapeHtml(tenant?.name ?? 'your account')}.`,
    }),
  };
}

/** `December 2026` for `2026-12`. */
const monthName = (period) => new Date(`${period}-01T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });

/** A payout statement was issued, to the reseller it pays. Only sent where the operator turned it on. */
export function payoutStatementEmail({ reseller, number, period, totalCents, dueDate, paid = false, invoices = 0, link = '', brand = PLATFORM_BRAND }) {
  const total = `$${(totalCents / 100).toFixed(2)}`;
  const headline = `Your payout statement for ${monthName(period)} is ready: ${total}${invoices ? `, for ${invoices} invoice${invoices === 1 ? '' : 's'}` : ''}.`;
  const when = paid ? 'It has been marked as paid.' : `It is due ${day(dueDate)}, and is sent to the payout details on file for you.`;
  const where = 'The invoices behind the amount are on the Payouts page of the portal, where the statement can be downloaded.';
  const subject = `Payout statement ${number}: ${total}`;
  return {
    subject,
    text: nl([`Hello ${reseller},`, '', headline, when, '', where, ...(link ? ['', link] : [])]),
    html: renderEmail({
      brand,
      subject,
      preheader: headline,
      eyebrow: 'Payouts',
      title: `Your statement for ${monthName(period)}`,
      context: reseller,
      body: [
        greeting(reseller),
        p(escapeHtml(headline)),
        facts([['Statement', number], ['Amount', total], [paid ? 'Status' : 'Due', paid ? 'Paid' : day(dueDate)]]),
        p(escapeHtml(paid ? where : `${when} ${where}`), { size: 14 }),
        link ? button(link, 'Open payouts') : '',
      ].join(''),
      footer: 'Sent each time a payout statement is issued to you.',
    }),
  };
}

/**
 * Where a reseller's payouts are sent was changed. To the address that heard
 * about payouts before the change, so somebody whose sign-in was used by
 * somebody else finds out while nothing has been sent.
 */
export function payoutDetailsChangedEmail({ reseller, from = '', to, by = '', changedOn, holdUntil = null, cancelled = false, link = '', brand = PLATFORM_BRAND }) {
  const headline = `Where payouts to ${reseller} are sent was changed on ${day(changedOn)}${by ? `, by ${by}` : ''}.`;
  const hold = cancelled
    ? 'That change has since been cancelled, and payouts go where they did before.'
    : holdUntil
      ? `Nothing is to be sent to the new details before ${day(holdUntil)}.${from ? ' Until then payouts go where they did before.' : ''}`
      : 'The new details are in use now.';
  const wrong = `If nobody at ${reseller} asked for this, call us today, on a number you already have for us and not one from an email. Somebody else may be using your sign-in: change its password.`;
  const rows = [['Before', from || 'Nothing on file'], ['New', to], ...(holdUntil && !cancelled ? [['On hold until', day(holdUntil)]] : [])];
  const subject = `Payout details changed for ${reseller}`;
  return {
    subject,
    text: nl([headline, '', ...rows.map(([k, v]) => `${k}: ${v}`), '', hold, '', wrong, ...(link ? ['', link] : [])]),
    html: renderEmail({
      brand,
      subject,
      preheader: headline,
      eyebrow: 'Payouts',
      title: 'Payout details were changed',
      context: reseller,
      body: [
        p(escapeHtml(headline)),
        facts(rows),
        p(escapeHtml(hold)),
        callout('warning', escapeHtml(wrong)),
        link ? button(link, 'Open payouts') : '',
      ].join(''),
      tone: 'warning',
      footer: 'Always sent when payout details change: it cannot be turned off.',
    }),
  };
}

/** The message behind the "send a test" button. */
export function testEmail({ describe, sentAt, driver = '' }) {
  const text =
    `This is a test from the ${PLATFORM_BRAND.name} portal.\n\n` +
    `If you are reading it, mail is working: ${describe}.\n` +
    `Sent ${sentAt}.\n`;
  const body = [
    p(`This is a test from the ${escapeHtml(PLATFORM_BRAND.name)} portal.`),
    callout('good', `If you are reading it, mail is working.`),
    facts([
      ['Sent through', describe],
      ['Driver', driver],
      ['Sent', sentAt],
    ]),
    p('A server accepting a message is not the same as an inbox receiving it. If the text version arrived but this one looks wrong, the layout is the thing to look at; if neither arrived, the transport is.', { muted: true, size: 13 }),
  ].join('');
  return {
    subject: `${PLATFORM_BRAND.name} test message`,
    text,
    html: renderEmail({
      brand: PLATFORM_BRAND,
      subject: `${PLATFORM_BRAND.name} test message`,
      preheader: 'Mail from this portal is working.',
      eyebrow: 'Mail test',
      title: 'Mail is working',
      body,
      footer: 'Sent to yourself from the Settings page.',
    }),
  };
}
