/**
 * What each limited platform role may do, route by route.
 *
 * The platform's own staff used to be one thing: a full administrator, who
 * may do everything to every customer. These are three narrower jobs. They
 * are values of `staff.role`, not a flag beside `super_admin`, on purpose: a
 * flag that an older version did not know would have been ignored, and the
 * person would have had everything. See `staffAsKept` for the rest of what
 * keeps them out of a server that has been put back to one.
 *
 * The table below names every signed-in route there is. middleware/
 * platform-gate.js reads it on each request from somebody with one of these
 * roles, and a route that is not in it is refused, so a feature added without
 * a thought for them is closed to them rather than open.
 * test/platform-roles.test.js walks the running router and fails until it is
 * added.
 *
 * The rules the table follows, for whoever adds the next line:
 *
 *   Read every "may read" as "will read, and may repeat". Nobody here hears a
 *   recording or a voicemail, opens a fax, reads a text message, or is shown a
 *   password, a PIN, a key or a file with one in it.
 *
 *   Nothing that would lead there either: not the address a voicemail or a
 *   fax is sent to, not a login's email address, password or role, not who may
 *   read a number's texts, and not a whole-account export.
 *
 *   Nobody here deletes an account, a person, a line, a phone or a number,
 *   buys a number, sets a price or a tax rate, or touches staff logins.
 *
 *   Nor reads or changes what the platform holds at a phone maker or what it
 *   calls a customer there, or a customer's tax number and the forms with it.
 *   Support still tells a maker about one phone, which is running phones.
 *
 *   Who a customer's callers are is private by federal rule. Support and
 *   Billing may look, to answer a customer; Read-only may not.
 *
 *   In doubt, F.
 */

/** The roles, as the staff page and the label by somebody's name say them. */
export const PLATFORM_ROLES = {
  platform_support: {
    letter: 'S',
    label: 'Support',
    can: "Runs customers' phone systems. No money changes, no listening, no passwords.",
  },
  platform_billing: {
    letter: 'B',
    label: 'Billing',
    can: 'Invoices, payments, refunds, credits and tax reports. No phone settings.',
  },
  platform_readonly: {
    letter: 'R',
    label: 'Read-only',
    can: 'Looks at settings, health and money. No customer calls or contacts, and changes nothing.',
  },
};

export const isLimitedRole = (role) => Object.hasOwn(PLATFORM_ROLES, role ?? '');

/**
 * How one of these logins is kept in `staff.status` while it is on.
 *
 * Not 'active', because of a server that is put back to a version from before
 * these roles. That one finds staff on no reseller's book with a role it has
 * no rank for, and lets them do on its Staff page whatever a full
 * administrator may, down to making one. It does refuse any login that is not
 * 'active', so there these people cannot sign in at all. `staffAsKept` puts the
 * usual word back, and everything else in this version reads that.
 */
const ON = 'limited';
export const statusToKeep = (role, status) => (isLimitedRole(role) && status === 'active' ? ON : status);
export const staffAsKept = (row) => (row && row.status === ON && isLimitedRole(row.role) ? { ...row, status: 'active' } : row);

/**
 * Who may use each route: S for Support, B for Billing, R for Read-only, F for
 * nobody but a full administrator. `+` means only some of the fields it takes,
 * named in FIELDS. `!` means that looking is written in the activity log: a
 * page being opened leaves no other trace, and these show who called whom or
 * a customer's papers.
 */
export const POLICY = {
  // compliance
  'GET /api/compliance': 'SR',
  'POST /api/compliance/verify': 'F',

  // legal
  'GET /api/legal/pending': 'SBR',
  'GET /api/legal/notice': 'SBR',
  'POST /api/legal/accept': 'SBR',
  'GET /api/legal/accounts': 'SBR',
  'GET /api/legal/accounts.csv': 'B',
  'GET /api/legal/acceptances.csv': 'B',
  'GET /api/legal/terms': 'SBR',
  'POST /api/legal/terms/publish': 'F',

  // dashboard
  'GET /api/dashboard': 'SBR',

  // resellers
  'GET /api/resellers': 'SBR',
  'GET /api/resellers/:id': 'SBR',
  'POST /api/resellers': 'F',
  'PATCH /api/resellers/:id': 'F',
  'PUT /api/resellers/:id/house': 'F',
  'DELETE /api/resellers/:id': 'F',

  // tenants
  'GET /api/tenants/:id/export.zip': 'F',
  'GET /api/tenants/:id/toll-guard': 'SR',
  'PATCH /api/tenants/:id/toll-guard': 'S',
  'POST /api/tenants/:id/toll-guard/unblock': 'S',
  'POST /api/tenants/:id/toll-guard/total/unblock': 'S',
  'GET /api/tenants': 'SBR',
  'GET /api/tenants/:id': 'SBR',
  'POST /api/tenants': 'F',
  'POST /api/tenants/:id/telnyx-connection': 'F',
  'PATCH /api/tenants/:id': 'SB+',
  'POST /api/tenants/:id/cancel': 'F',
  'POST /api/tenants/:id/reactivate': 'F',
  'POST /api/tenants/:id/trunk': 'F',
  'GET /api/tenants/:id/deletion': 'F',
  'DELETE /api/tenants/:id': 'F',
  'GET /api/tenants/:id/hours': 'SR',
  'PUT /api/tenants/:id/hours': 'S',
  'POST /api/tenants/:id/holidays': 'S',
  'DELETE /api/tenants/:id/holidays/:holidayId': 'S',
  'POST /api/tenants/:id/night-mode': 'S',
  'GET /api/tenants/:id/tax-exemption': 'B',
  'PUT /api/tenants/:id/tax-exemption': 'B',
  'POST /api/tenants/:id/tax-exemption/certificate': 'B',
  'GET /api/tenants/:id/tax-exemption/certificate': 'B',

  // calling-limits
  'GET /api/calling-limits': 'SR',
  'PUT /api/calling-limits': 'F',

  // test-calls
  'GET /api/test-calls': 'SR',
  'PUT /api/test-calls': 'F',
  'POST /api/test-calls/try-again': 'S',
  'POST /api/test-calls/remote-password': 'F',

  // users
  'GET /api/users': 'SBR',
  'GET /api/users/personal-portal': 'F',
  'PUT /api/users/personal-portal': 'F',
  'PUT /api/users/personal-portal/:userId': 'F',
  'POST /api/users': 'S+',
  'POST /api/users/:id/welcome': 'S',
  'PATCH /api/users/:id': 'S+',
  'POST /api/users/:id/reset-password': 'F',
  'GET /api/users/:id/authenticator-reset': 'F',
  'POST /api/users/:id/authenticator-reset': 'F',
  'GET /api/users/:id/deletion': 'S',
  'DELETE /api/users/:id': 'F',
  // An account's staff directory (routes/staff-directory.js). Support may
  // switch it off, as a reseller may; every other change is the account's own
  // administrator's. Who is waiting, and what the directory asked about whom,
  // are named by email, so they are F.
  'GET /api/staff-directory': 'SR',
  'PUT /api/staff-directory': 'F',
  'DELETE /api/staff-directory': 'S',
  'POST /api/staff-directory/tokens': 'F',
  'DELETE /api/staff-directory/tokens/:id': 'F',
  'GET /api/staff-directory/groups': 'SR',
  'PUT /api/staff-directory/groups/:id': 'F',
  'GET /api/staff-directory/waiting': 'F',
  'POST /api/staff-directory/waiting/:personId': 'F',
  'GET /api/staff-directory/people': 'SR',
  'POST /api/staff-directory/people/:id/unmanage': 'F',
  'GET /api/staff-directory/log': 'F',

  // staff
  'GET /api/staff': 'F',
  'POST /api/staff': 'F',
  'POST /api/staff/:id/welcome': 'F',
  'PATCH /api/staff/:id': 'F',
  'POST /api/staff/:id/reset-password': 'F',
  'GET /api/staff/:id/authenticator-reset': 'F',
  'POST /api/staff/:id/authenticator-reset': 'F',
  'DELETE /api/staff/:id': 'F',

  // people
  'GET /api/people/:id': 'SBR',
  'POST /api/people/:id/service': 'S',
  'POST /api/people/:id/subscription': 'SB',
  'DELETE /api/people/:id/subscription': 'SB',
  'DELETE /api/people/:id/service': 'F',

  // endpoint-users
  'GET /api/endpoint-users': 'SR',
  'GET /api/endpoint-users/candidates': 'SR',
  'POST /api/endpoint-users': 'S',
  'PATCH /api/endpoint-users/:userId': 'S',
  'DELETE /api/endpoint-users/:userId': 'F',

  // extensions
  'GET /api/extensions': 'SR',
  'GET /api/extensions/:id/devices': 'SR',
  'GET /api/extensions/feature-codes': 'SR',
  'PUT /api/extensions/feature-codes': 'S',
  'GET /api/extensions/assignment-targets': 'SR',
  'POST /api/extensions': 'S+',
  'PATCH /api/extensions/:id': 'S+',
  'DELETE /api/extensions/:id': 'F',

  // dids
  'GET /api/dids': 'SBR',
  'GET /api/dids/idle': 'SBR',
  'POST /api/dids/sync': 'S',
  'GET /api/dids/carrier': 'SR',
  'POST /api/dids/carrier/claim': 'F',
  'POST /api/dids': 'F',
  'GET /api/dids/available': 'S',
  'POST /api/dids/order': 'F',
  'PATCH /api/dids/:id': 'S+',
  'DELETE /api/dids/:id': 'F',

  // routing
  'GET /api/routing/:resource': 'SR',
  'POST /api/routing/:resource': 'S+',
  'PATCH /api/routing/:resource/:id': 'S+',
  'GET /api/routing/ring-groups/:id/mailbox': 'SR',
  'GET /api/routing/ring-groups/:id/agents': 'SR',
  'GET /api/routing/ring-groups/:id/stats': 'SR',
  'GET /api/routing/paging-groups/:id/pages': 'S',
  'GET /api/routing/ivrs/:id/mailbox': 'SR',
  'GET /api/routing/ivrs/:id/stats': 'SR',
  'POST /api/routing/ai-receptionists/:id/sync': 'S',
  'GET /api/routing/ai-receptionists/telnyx/templates': 'S',
  'GET /api/routing/ai-receptionists/telnyx/templates/:assistantId': 'S',
  'GET /api/routing/ai-receptionists/telnyx/catalog': 'SR',
  'GET /api/routing/ai-receptionists/telnyx/voices': 'SR',
  'POST /api/routing/ai-receptionists/:id/chat': 'F',
  'DELETE /api/routing/:resource/:id': 'F',

  // queues
  'GET /api/queues/options': 'SR',
  'GET /api/queues/monitoring': 'SR',
  'PUT /api/queues/monitoring': 'F',
  'GET /api/queues': 'SR',
  'GET /api/queues/export.csv': 'S!',
  'GET /api/queues/:id/export.csv': 'S!',
  'GET /api/queues/:id': 'SR',
  'GET /api/queues/:id/stats': 'SR',
  'GET /api/queues/:id/live': 'S',
  'POST /api/queues/:id/monitor': 'F',
  'GET /api/queues/:id/calls': 'S!',
  'POST /api/queues': 'S+',
  'PATCH /api/queues/:id': 'S+',
  'DELETE /api/queues/:id': 'F',
  'POST /api/queues/:id/members': 'S',
  'DELETE /api/queues/:id/members/:extensionId': 'S',
  'PUT /api/queues/:id/members/:extensionId/pause': 'S',

  // media
  'GET /api/media': 'SR',
  'POST /api/media': 'S',
  'GET /api/media/settings': 'SR',
  'PUT /api/media/settings': 'S',
  'GET /api/media/:id/audio': 'S',
  'DELETE /api/media/:id': 'F',

  // call-blocks
  'GET /api/call-blocks': 'S',
  'POST /api/call-blocks': 'S',
  'PATCH /api/call-blocks/:id': 'S',
  'DELETE /api/call-blocks/:id': 'S',

  // spam
  'GET /api/spam': 'S',
  'PUT /api/spam/settings': 'S',
  'POST /api/spam/numbers': 'S+',
  'DELETE /api/spam/numbers/:id': 'F',

  // contacts
  'GET /api/contacts': 'S',
  'POST /api/contacts': 'S',
  'PATCH /api/contacts/:id': 'S',
  'DELETE /api/contacts/:id': 'S',

  // cdrs
  'GET /api/cdrs': 'SB!',
  'GET /api/cdrs/timeseries': 'SB',
  'GET /api/cdrs/summary': 'SB',
  'GET /api/cdrs/top-extensions': 'SB',
  'GET /api/cdrs/export': 'F',
  'GET /api/cdrs/reports': 'SR',
  'POST /api/cdrs/reports': 'F',
  'PATCH /api/cdrs/reports/:id': 'F',
  'DELETE /api/cdrs/reports/:id': 'F',
  'POST /api/cdrs/reports/:id/send': 'F',

  // billing
  'GET /api/billing/plans': 'SBR',
  'POST /api/billing/plans/:id/resell': 'F',
  'POST /api/billing/plans': 'F',
  'PATCH /api/billing/plans/:id': 'F',
  'DELETE /api/billing/plans/:id': 'F',
  'GET /api/billing/reseller-plans': 'BR',
  'GET /api/billing/reseller-earnings': 'BR',
  'GET /api/billing/invoices.csv': 'BR',
  'GET /api/billing/invoices': 'SBR',
  'GET /api/billing/invoices/:id': 'SBR',
  'POST /api/billing/invoices/generate': 'B',
  'GET /api/billing/schedule': 'SBR',
  'POST /api/billing/invoices/issue': 'B',
  'POST /api/billing/invoices/delete': 'F',
  'DELETE /api/billing/invoices/:id': 'F',
  'GET /api/billing/payouts': 'BR',
  'GET /api/billing/payouts/statements/:id': 'BR',
  'POST /api/billing/payouts/run': 'B',
  'POST /api/billing/payouts/statements/:id/paid': 'B',
  'GET /api/billing/card-payments': 'SBR',
  'POST /api/billing/invoices/:id/checkout': 'F',
  'POST /api/billing/payment-methods/setup': 'F',
  'POST /api/billing/checkout/confirm': 'F',
  'PUT /api/billing/autopay': 'B',
  'POST /api/billing/invoices/:id/charge': 'B',
  'POST /api/billing/invoices/:id/send': 'B',
  'POST /api/billing/payments/:id/refund': 'B',
  'POST /api/billing/invoices/:id/pay': 'B',
  'POST /api/billing/invoices/:id/void': 'B',
  'POST /api/billing/invoices/:id/keep-as-credit': 'B',
  'GET /api/billing/charges': 'SBR',
  'POST /api/billing/charges': 'B+',
  'DELETE /api/billing/charges/:id': 'B',
  'GET /api/billing/credits': 'SBR',
  'POST /api/billing/credits': 'B',
  'POST /api/billing/credits/:id/return': 'B',
  'POST /api/billing/credits/:id/returns/:returnId/undo': 'B',
  'POST /api/billing/payments/:id/undo': 'B',
  'POST /api/billing/invoices/:id/apply-credit': 'B',
  'GET /api/billing/invoices/:id/usage.csv': 'B!',
  'GET /api/billing/invoices/:id/pdf': 'SBR',
  'GET /api/billing/proration': 'BR',
  'GET /api/billing/proration/preview': 'BR',
  'PUT /api/billing/proration': 'F',
  'GET /api/billing/collections/settings': 'BR',
  'PUT /api/billing/collections/settings': 'F',
  'GET /api/billing/collections/account': 'SBR',
  'PUT /api/billing/collections/account/:tenantId/restriction': 'B',
  'GET /api/billing/usage': 'SBR',
  'GET /api/billing/payment-methods': 'SBR',
  'POST /api/billing/payment-methods': 'F',
  'DELETE /api/billing/payment-methods/:id': 'B',
  'GET /api/billing/payments': 'SBR',

  // quotes
  'GET /api/quotes': 'SBR',
  'GET /api/quotes/options': 'BR',
  'POST /api/quotes/reminders/run': 'B',
  'GET /api/quotes/:id': 'BR',
  'GET /api/quotes/:id/proposal': 'BR',
  'POST /api/quotes': 'B',
  'PATCH /api/quotes/:id': 'B',
  'POST /api/quotes/:id/status': 'B',
  'POST /api/quotes/:id/email': 'B',
  'POST /api/quotes/:id/link': 'B',
  'POST /api/quotes/:id/convert': 'F',
  'DELETE /api/quotes/:id': 'F',

  // e911
  'GET /api/e911/coverage': 'SR',
  'GET /api/e911/calls': 'S',
  'GET /api/e911/text-recipients': 'S',
  'PUT /api/e911/text-recipients': 'S',
  'GET /api/e911/tests': 'SR',
  'GET /api/e911/leftovers': 'SR',
  'POST /api/e911/leftovers/:id/remove': 'S',
  'GET /api/e911/dark-phones': 'SR',
  'POST /api/e911/dark-phones/settle': 'S',
  'GET /api/e911': 'SR',
  'GET /api/e911/:deviceId': 'SR',
  'PUT /api/e911/:deviceId': 'S',
  'DELETE /api/e911/:deviceId': 'F',
  'POST /api/e911/:deviceId/tests': 'S',
  'POST /api/e911/:deviceId/validate': 'S',
  'GET /api/e911/:deviceId/carrier': 'SR',
  'POST /api/e911/:deviceId/register': 'S',
  // The site's address on one of its phones, which PUT would let them type.
  'POST /api/e911/:deviceId/site-address': 'S',
  'POST /api/e911/reregister-flagged': 'S',

  // caller-id
  'GET /api/caller-id': 'SR',
  'GET /api/caller-id/numbers': 'SR',
  'PUT /api/caller-id/default': 'S',
  'PUT /api/caller-id/numbers/:didId': 'S',
  'POST /api/caller-id/numbers/:didId/publish': 'S',
  'POST /api/caller-id/numbers/:didId/refresh': 'S',
  'DELETE /api/caller-id/numbers/:didId': 'S',

  // resources
  'GET /api/resources': 'SR',
  'GET /api/resources/options': 'SR',
  'GET /api/resources/next-number': 'S',
  'POST /api/resources': 'S+',
  'PATCH /api/resources/fax/:id': 'S+',
  'DELETE /api/resources/fax/:id': 'F',
  'GET /api/resources/fax-messages': 'F',
  'POST /api/resources/fax-messages': 'F',
  'POST /api/resources/fax-messages/:id/refresh': 'F',
  'POST /api/resources/fax-messages/:id/redeliver': 'F',
  'POST /api/resources/fax-messages/:id/document-token': 'F',

  // porting
  'GET /api/porting': 'SR',
  'GET /api/porting/status': 'SR',
  'POST /api/porting/refresh': 'S',
  'GET /api/porting/port-outs': 'SR',
  'GET /api/porting/:id': 'SR',
  'POST /api/porting': 'S',
  'PATCH /api/porting/:id': 'S',
  'POST /api/porting/:id/numbers': 'S',
  'DELETE /api/porting/:id/numbers/:numberId': 'S',
  'POST /api/porting/:id/check-portability': 'S',
  'POST /api/porting/:id/prepare': 'S',
  'GET /api/porting/:id/loa': 'S!',
  'POST /api/porting/:id/documents': 'S',
  'POST /api/porting/:id/documents/:kind': 'S',
  'GET /api/porting/:id/documents/:documentId': 'S!',
  'DELETE /api/porting/:id/documents/:documentId': 'S',
  'POST /api/porting/:id/submit': 'S',
  'POST /api/porting/:id/reopen': 'S',
  'POST /api/porting/:id/refresh': 'S',
  'POST /api/porting/:id/cancel': 'S',

  // devices
  'GET /api/devices/codecs': 'SR',
  'GET /api/devices': 'SR',
  'GET /api/devices/:id/credentials': 'F',
  'GET /api/devices/:id/setup-code': 'F',
  'POST /api/devices/:id/setup-code': 'F',
  'DELETE /api/devices/:id/setup-code': 'F',
  'POST /api/devices': 'S',
  'PATCH /api/devices/:id': 'S',
  'POST /api/devices/:id/regenerate-secret': 'F',
  'DELETE /api/devices/:id': 'F',
  'GET /api/devices/:id/keys': 'SR',
  'PUT /api/devices/:id/keys': 'S',

  // mobile
  'GET /api/mobile/config': 'F',
  'PATCH /api/mobile/settings': 'F',
  'POST /api/mobile/enroll': 'F',
  'POST /api/mobile/push-token': 'F',
  'DELETE /api/mobile/push-token': 'F',
  'POST /api/mobile/logout': 'F',
  'POST /api/mobile/push-test': 'F',
  'GET /api/mobile/location': 'F',
  'PUT /api/mobile/location': 'F',
  'GET /api/mobile/app-update': 'F',
  'GET /api/mobile/app-update/apk': 'F',
  'GET /api/mobile/texting': 'F',
  'GET /api/mobile/texting/:didId/conversations': 'F',
  'GET /api/mobile/texting/:didId/conversations/:peer': 'F',
  'POST /api/mobile/texting/:didId/messages': 'F',
  'GET /api/mobile/texting/media/:id': 'F',

  // provisioning
  'GET /api/provisioning/test-phones/catalogue': 'SR',
  'GET /api/provisioning/test-phones': 'S',
  'POST /api/provisioning/test-phones': 'S',
  'DELETE /api/provisioning/test-phones/:id(\\d+)': 'S',
  'POST /api/provisioning/test-phones/rehearse/device/:id(\\d+)': 'S',
  'POST /api/provisioning/test-phones/rehearse/template': 'S',
  'POST /api/provisioning/test-phones/matrix': 'S',
  'POST /api/provisioning/test-phones/sessions': 'F',
  'GET /api/provisioning/test-phones/sessions/:sid': 'F',
  'POST /api/provisioning/test-phones/sessions/:sid/unplug': 'F',
  'POST /api/provisioning/test-phones/sessions/:sid/answer': 'F',
  'POST /api/provisioning/test-phones/sessions/:sid/hangup': 'F',
  'POST /api/provisioning/test-phones/sessions/:sid/dial': 'F',
  'GET /api/provisioning/models': 'SR',
  'POST /api/provisioning/models': 'F',
  'PATCH /api/provisioning/models/:id': 'F',
  'DELETE /api/provisioning/models/:id': 'F',
  'POST /api/provisioning/models/:id/copy': 'F',
  'GET /api/provisioning/server': 'SR',
  'POST /api/provisioning/server/token': 'F',
  'DELETE /api/provisioning/server/token': 'F',
  'PATCH /api/provisioning/server': 'S',
  'GET /api/provisioning/phonebook': 'SR',
  'PUT /api/provisioning/phonebook': 'S',
  'GET /api/provisioning/devices/:id': 'F',
  'GET /api/provisioning/devices/:id/file': 'F',
  'POST /api/provisioning/devices/:id/open': 'S',
  'POST /api/provisioning/devices/:id/close': 'S',
  'POST /api/provisioning/devices/:id/credentials': 'F',
  'GET /api/provisioning/account-credentials': 'F',
  'POST /api/provisioning/account-credentials': 'F',
  'DELETE /api/provisioning/account-credentials': 'F',
  'GET /api/provisioning/redirect-account': 'F',
  'PUT /api/provisioning/redirect-account': 'F',
  'POST /api/provisioning/redirect-account/test': 'F',
  // The name of the customer's profile in the operator's own Poly console.
  'GET /api/provisioning/poly-profile': 'F',
  'PUT /api/provisioning/poly-profile': 'F',
  'GET /api/provisioning/vendor-console': 'SR',
  'POST /api/provisioning/devices/:id/redirect': 'S',
  'DELETE /api/provisioning/devices/:id/redirect': 'S',
  'POST /api/provisioning/redirect/bulk': 'S',
  'POST /api/provisioning/devices/:id/push': 'S',
  'POST /api/provisioning/devices/:id/reboot': 'S',
  'GET /api/provisioning/bundle': 'F',
  'GET /api/provisioning/status': 'SR',
  'POST /api/provisioning/preview': 'F',
  'POST /api/provisioning/models/:id/restore': 'F',

  // recordings
  'GET /api/recordings': 'F',
  'GET /api/recordings/summary': 'SR',
  'GET /api/recordings/people': 'F',
  'GET /api/recordings/settings': 'SR',
  'PUT /api/recordings/settings': 'F',
  'GET /api/recordings/:id': 'F',
  'POST /api/recordings/:id/playback-token': 'F',
  'POST /api/recordings/:id/transcribe': 'F',
  'GET /api/recordings/:id/download': 'F',
  'PUT /api/recordings/:id/hold': 'F',
  'DELETE /api/recordings/:id': 'F',
  'POST /api/recordings/sweep': 'F',
  'GET /api/recordings/archive/usage': 'SR',
  'PUT /api/recordings/archive/settings': 'F',
  'POST /api/recordings/:id/restore': 'F',

  // voicemail
  'GET /api/voicemail/boxes': 'SR',
  'PUT /api/voicemail/boxes/:id': 'S+',
  'GET /api/voicemail/boxes/:id/removal': 'S',
  'DELETE /api/voicemail/boxes/:id': 'F',
  'POST /api/voicemail/boxes/:id/unlock': 'S',
  'GET /api/voicemail/boxes/:id/pin': 'F',
  'GET /api/voicemail/boxes/:id/greetings': 'SR',
  'POST /api/voicemail/boxes/:id/greetings/:kind': 'S',
  'DELETE /api/voicemail/boxes/:id/greetings/:kind': 'S',
  'POST /api/voicemail/boxes/:id/greetings/:kind/playback-token': 'F',
  'GET /api/voicemail': 'F',
  'GET /api/voicemail/summary': 'SR',
  'GET /api/voicemail/:id': 'F',
  'POST /api/voicemail/:id/playback-token': 'F',
  'POST /api/voicemail/:id/unread': 'F',
  'POST /api/voicemail/:id/redeliver': 'F',
  'POST /api/voicemail/:id/transcribe': 'F',
  'POST /api/voicemail/:id/folder/:folder': 'F',
  'POST /api/voicemail/:id/forward': 'F',
  'DELETE /api/voicemail/:id': 'F',
  'POST /api/voicemail/sync': 'S',

  // platform
  'GET /api/platform/carrier-comparisons': 'B',
  'POST /api/platform/carrier-comparisons': 'B',
  'PUT /api/platform/carrier-comparisons/automatic': 'F',
  'GET /api/platform/carrier-comparisons/:id': 'B',
  'GET /api/platform/carrier-comparisons/:id/calls.csv': 'B',
  'GET /api/platform/filings': 'SBR',
  'POST /api/platform/filings/dates': 'B',
  'PATCH /api/platform/filings/dates/:id': 'B',
  'POST /api/platform/filings/dates/:id/filed': 'B',
  'DELETE /api/platform/filings/dates/:id': 'B',
  'POST /api/platform/filings/outages': 'SB',
  'PATCH /api/platform/filings/outages/:id': 'SB',
  'DELETE /api/platform/filings/outages/:id': 'SB',
  'GET /api/platform/filings/outages.csv': 'SBR',
  'GET /api/platform/filings/subscribers.csv': 'F',
  'GET /api/platform/directory': 'SBR',
  'PUT /api/platform/directory': 'F',
  'GET /api/platform/call-traces': 'F',
  'POST /api/platform/call-traces': 'F',
  'POST /api/platform/call-traces/:id/stop': 'F',
  'GET /api/platform/call-traces/:id': 'F',
  'DELETE /api/platform/call-traces/:id': 'F',
  'GET /api/platform/log-shipping': 'F',
  'PUT /api/platform/log-shipping': 'F',
  'POST /api/platform/log-shipping/test': 'F',
  'GET /api/platform/connectors': 'F',
  'PUT /api/platform/connectors/:provider': 'F',
  'GET /api/platform/trunks': 'SR',
  'POST /api/platform/trunks': 'F',
  'PATCH /api/platform/trunks/:id': 'F',
  'DELETE /api/platform/trunks/:id': 'F',
  'GET /api/platform/rate-decks': 'BR',
  'PUT /api/platform/rate-decks/:id': 'F',
  'GET /api/platform/rate-decks/:id/rates': 'BR',
  'POST /api/platform/rate-decks/:id/rates': 'F',
  'DELETE /api/platform/rate-decks/:id/rates/:rateId': 'F',
  'POST /api/platform/rate-decks/:id/rerate': 'F',
  'GET /api/platform/call-tax': 'BR',
  'GET /api/platform/tax-rates': 'BR',
  'PUT /api/platform/tax-rates/:state': 'F',
  'GET /api/platform/tax-surcharges': 'BR',
  'GET /api/platform/tax-places': 'BR',
  'PUT /api/platform/tax-surcharges/:id': 'F',
  'POST /api/platform/tax-surcharges': 'F',
  'DELETE /api/platform/tax-surcharges/:id': 'F',
  'GET /api/platform/inbound-channels': 'SBR',
  'PUT /api/platform/inbound-channels': 'F',
  'POST /api/platform/voice-billing/sweep': 'B',
  'GET /api/platform/ceiling-hits': 'SBR',
  'GET /api/platform/tax-report': 'BR',
  'GET /api/platform/tax-report.csv': 'BR',
  'GET /api/platform/tax-report.tar': 'BR',
  'GET /api/platform/form-499': 'BR',
  'GET /api/platform/form-499.csv': 'BR',
  'GET /api/platform/providers': 'SR',
  'GET /api/platform/agreements': 'SBR',
  'GET /api/platform/email-templates': 'SR',
  'GET /api/platform/agreements/:slug': 'SBR',

  // trust
  'GET /api/trust/traceback': 'S!',
  'GET /api/trust/traceback.csv': 'S!',
  'GET /api/trust/unusual-calls': 'S',
  'PUT /api/trust/unusual-calls/email': 'F',
  'PUT /api/trust/unusual-calls/:id': 'S',
  'GET /api/trust/dno': 'SR',
  'POST /api/trust/dno': 'F',
  'POST /api/trust/dno/import': 'F',
  'DELETE /api/trust/dno/:id': 'F',
  'GET /api/trust/settings': 'SR',
  'PUT /api/trust/settings': 'F',
  'GET /api/trust/signups': 'SBR',
  'GET /api/trust/kyc/:tenantId': 'S',
  'PUT /api/trust/kyc/:tenantId': 'S',
  'POST /api/trust/kyc/:tenantId/verify': 'F',

  // branding
  'GET /api/branding': 'SR',
  'PUT /api/branding': 'F',
  'PUT /api/branding/favicon': 'F',
  'DELETE /api/branding/favicon': 'F',
  'PUT /api/branding/resellers/:id/logo': 'F',
  'DELETE /api/branding/resellers/:id/logo': 'F',
  'GET /api/branding/resellers/:id': 'SR',
  'PUT /api/branding/resellers/:id/domain': 'F',

  // maintenance
  'GET /api/maintenance/current': 'SBR',
  'GET /api/maintenance': 'SR',
  'POST /api/maintenance': 'F',
  'DELETE /api/maintenance/:id': 'F',

  // onboarding
  'GET /api/onboarding/checklist': 'SBR',
  'GET /api/onboarding/import/template.csv': 'S',
  'GET /api/onboarding/import/columns': 'S',
  'POST /api/onboarding/import/preview': 'S',
  'POST /api/onboarding/import/apply': 'F',
  'GET /api/onboarding/import/jobs/:id': 'F',
  'GET /api/onboarding/options': 'SBR',
  'PUT /api/onboarding/options': 'F',

  // reseller-programme
  'GET /api/reseller-programme/:resellerId/agreements': 'BR',
  'POST /api/reseller-programme/:resellerId/agreements': 'F',
  'GET /api/reseller-programme/statements/:id.:format(csv|pdf)': 'BR',
  'GET /api/reseller-programme/:resellerId/wholesale': 'BR',
  'GET /api/reseller-programme/:resellerId/money': 'B',
  'PUT /api/reseller-programme/:resellerId/payout-details': 'F',
  'DELETE /api/reseller-programme/:resellerId/payout-details/held': 'F',
  'POST /api/reseller-programme/:resellerId/payout-details/:detailsId/reveal': 'F',
  'POST /api/reseller-programme/:resellerId/tax-form': 'F',
  'POST /api/reseller-programme/:resellerId/tax-form/:formId/open': 'F',
  'DELETE /api/reseller-programme/:resellerId/tax-form/:formId': 'F',
  'PUT /api/reseller-programme/:resellerId/statement-emails': 'F',
  'GET /api/reseller-programme/:resellerId/export.zip': 'F',

  // support
  'GET /api/support/requests': 'SB',
  'POST /api/support/requests': 'SB',
  'GET /api/support/requests/:id': 'SB',
  'POST /api/support/requests/:id/messages': 'SB',
  'PATCH /api/support/requests/:id': 'SB',
  'GET /api/support/articles': 'SBR',
  'GET /api/support/articles/:slug': 'SBR',
  'GET /api/support/settings': 'SR',
  'PUT /api/support/settings': 'F',

  // integrations
  'GET /api/integrations': 'SR',
  'POST /api/integrations/keys': 'F',
  'DELETE /api/integrations/keys/:id': 'S',
  'POST /api/integrations/webhooks': 'F',
  'PUT /api/integrations/webhooks/:id': 'F',
  'POST /api/integrations/webhooks/:id/secret': 'F',
  'POST /api/integrations/webhooks/:id/test': 'S',
  'GET /api/integrations/webhooks/:id/deliveries': 'F',
  'DELETE /api/integrations/webhooks/:id': 'F',

  // connected services
  //
  // Connecting one, and what it is told, is the customer's to choose: it sends
  // who rang them to another company. Support can end one, as it can end an
  // API key, for a customer who asks or a service that should not have it
  // (docs/platform-roles.md). Nobody here sees what opens one.
  'GET /api/connectors': 'SR',
  // The Teams app: whether there is one, and the file itself. Nothing secret in either.
  'GET /api/connectors/teams': 'SR',
  'GET /api/connectors/teams-app.zip': 'SR',
  'GET /api/connectors/calendar-apps': 'F',
  'PUT /api/connectors/calendar-apps/:provider': 'F',
  'POST /api/connectors/:provider/start': 'F',
  'POST /api/connectors/finish': 'F',
  'POST /api/connectors/confirm': 'F',
  'POST /api/connectors/:provider/address': 'F',
  'PUT /api/connectors/:id': 'F',
  'DELETE /api/connectors/:id': 'S',
  'POST /api/connectors/:id/test': 'F',
  'GET /api/connectors/:id/activity': 'F',
  'POST /api/connectors/:id/activity/:job/retry': 'F',
  'GET /api/connectors/:id/people': 'F',
  'PUT /api/connectors/:id/people': 'F',

  // browsers that place calls
  //
  // One's own are a person's, and staff have none. Switching it on for an
  // account lets every person there keep a key to their calls in a browser,
  // which is the customer's to decide, and a code is that key. Support can end
  // one browser, for a laptop that was lost; switching the whole of it off is
  // the customer's too, as it ends everybody's at once.
  'GET /api/calling-browsers': 'F',
  'POST /api/calling-browsers/code': 'F',
  'DELETE /api/calling-browsers/:id': 'F',
  'GET /api/calling-browsers/account': 'SR',
  'PUT /api/calling-browsers/account': 'F',
  'POST /api/calling-browsers/account/code': 'F',
  'DELETE /api/calling-browsers/account/:id': 'S',

  // organisation
  'GET /api/organisation/sites': 'SR',
  'POST /api/organisation/sites': 'S',
  'PUT /api/organisation/sites/:id': 'S',
  'DELETE /api/organisation/sites/:id': 'F',
  'GET /api/organisation/departments': 'SR',
  'POST /api/organisation/departments': 'S',
  'PUT /api/organisation/departments/:id': 'S',
  'DELETE /api/organisation/departments/:id': 'F',
  'PUT /api/organisation/people': 'S',
  'PUT /api/organisation/people/:userId': 'S',
  'PUT /api/organisation/devices': 'S',
  'PUT /api/organisation/devices/:deviceId': 'S',
  'POST /api/organisation/contacts': 'S',
  'POST /api/organisation/contacts/import': 'S',
  'PUT /api/organisation/contacts/:id': 'S',
  'DELETE /api/organisation/contacts/:id': 'S',
  'GET /api/organisation/directory': 'S',
  'GET /api/organisation/directory.csv': 'F',

  // conferences
  'GET /api/conferences': 'SR',
  'POST /api/conferences': 'S+',
  'PUT /api/conferences/:id': 'S+',
  'DELETE /api/conferences/:id': 'F',

  // softphone
  'GET /api/softphone': 'F',
  'POST /api/softphone/start': 'F',
  'POST /api/softphone/notice': 'F',
  'POST /api/softphone/browser': 'F',
  'GET /api/softphone/settings': 'SR',
  'PUT /api/softphone/settings': 'S',
  'PUT /api/softphone/people/:userId': 'S',

  // my
  'GET /api/my': 'F',
  'GET /api/my/phones': 'F',
  'GET /api/my/ring-notice': 'F',
  'PUT /api/my/ring-notice': 'F',
  'GET /api/my/teams-presence': 'F',
  'PUT /api/my/teams-presence': 'F',
  // A person's own calendar: theirs to connect, and nobody of the platform's.
  'GET /api/my/calendars': 'F',
  'POST /api/my/calendars': 'F',
  'POST /api/my/calendars/finish': 'F',
  'DELETE /api/my/calendars/:id': 'F',

  // live
  'GET /api/live/stream': 'F',

  // texting
  'GET /api/texting': 'SR',
  'GET /api/texting/numbers/:id/conversations': 'F',
  'GET /api/texting/numbers/:id/conversations/:peer': 'F',
  'POST /api/texting/numbers/:id/messages': 'F',
  'GET /api/texting/media/:id': 'F',
  'GET /api/texting/setup': 'SR',
  'PUT /api/texting/setup': 'F',
  'PUT /api/texting/brand': 'F',
  'POST /api/texting/brand/code': 'F',
  'POST /api/texting/brand/code/confirm': 'F',
  'POST /api/texting/campaigns': 'S',
  'PUT /api/texting/campaigns/:id': 'S',
  'DELETE /api/texting/campaigns/:id': 'F',
  'PUT /api/texting/numbers/:id': 'S+',
  // The toll-free form has the customer's tax number in it, and what it says
  // is what the carrier is told about them.
  'GET /api/texting/numbers/:id/tollfree-form': 'F',
  'PUT /api/texting/numbers/:id/tollfree-form': 'F',
  'GET /api/texting/opt-outs': 'S',
  'POST /api/texting/opt-outs': 'S',
  'PUT /api/texting/platform': 'F',
  'POST /api/texting/platform/opt-outs/undo': 'F',
  'GET /api/texting/platform/messaging-profiles': 'F',
  'POST /api/texting/platform/brand/:action': 'F',
  'POST /api/texting/platform/campaigns/:id/:action': 'F',
  'POST /api/texting/platform/numbers/:id/:action': 'F',
  'GET /api/texting/platform/numbers/:id/tollfree-requests': 'F',

  // team chat. Nobody of the platform's reads it, a full administrator
  // included: routes/chat.js refuses every login that is not the account's own.
  'GET /api/chat/me': 'F',
  'GET /api/chat/people': 'F',
  'GET /api/chat/sync': 'F',
  'GET /api/chat/channels': 'F',
  'GET /api/chat/conversations': 'F',
  'POST /api/chat/conversations': 'F',
  'GET /api/chat/conversations/:id': 'F',
  'PATCH /api/chat/conversations/:id': 'F',
  'PATCH /api/chat/conversations/:id/me': 'F',
  'POST /api/chat/conversations/:id/join': 'F',
  'POST /api/chat/conversations/:id/leave': 'F',
  'GET /api/chat/conversations/:id/members': 'F',
  'POST /api/chat/conversations/:id/members': 'F',
  'DELETE /api/chat/conversations/:id/members/:userId': 'F',
  'GET /api/chat/conversations/:id/messages': 'F',
  'POST /api/chat/conversations/:id/messages': 'F',
  'POST /api/chat/conversations/:id/read': 'F',
  'POST /api/chat/conversations/:id/typing': 'F',
  'GET /api/chat/messages/:id': 'F',
  'PATCH /api/chat/messages/:id': 'F',
  'DELETE /api/chat/messages/:id': 'F',
  'PUT /api/chat/messages/:id/reactions/:reaction': 'F',
  'DELETE /api/chat/messages/:id/reactions/:reaction': 'F',
  'GET /api/chat/conversations/:id/files': 'F',
  'POST /api/chat/conversations/:id/files': 'F',
  'PUT /api/chat/files/:id/parts/:n': 'F',
  'POST /api/chat/files/:id/done': 'F',
  'GET /api/chat/files/:id': 'F',
  'DELETE /api/chat/files/:id': 'F',
  'POST /api/chat/search': 'F',
  // The switches, how long something can be changed, and how much is kept.
  'GET /api/chat/settings': 'SR',
  'PUT /api/chat/settings': 'F',
  'PUT /api/chat/platform': 'F',
  // Who was ever in it, holds, and erasing somebody. Copies are the account's alone.
  'GET /api/chat/records': 'F',
  'GET /api/chat/records/people/:id': 'F',
  'POST /api/chat/records/people/:id/erase': 'F',
  'POST /api/chat/holds': 'F',
  'POST /api/chat/holds/:id/release': 'F',
  'POST /api/chat/exports': 'F',
  'GET /api/chat/exports/:id/parts/:n': 'F',
  'DELETE /api/chat/exports/:id': 'F',

  // presence. Nobody of the platform's is shown who is available either.
  'GET /api/presence': 'F',
  'PUT /api/presence/me': 'F',
  'POST /api/presence/active': 'F',
  'GET /api/presence/settings': 'SR',
  'PUT /api/presence/settings': 'F',

  // hotdesk
  'GET /api/hotdesk': 'SR',
  'PUT /api/hotdesk/settings': 'S',
  'PUT /api/hotdesk/phones/:id': 'S',
  'POST /api/hotdesk/phones/:id/sign-out': 'S',
  'DELETE /api/hotdesk/locks/:number': 'S',

  // schedules
  'GET /api/schedules': 'SR',
  'GET /api/schedules/now': 'SR',
  'GET /api/schedules/applies': 'SR',
  'POST /api/schedules': 'S',
  'PUT /api/schedules/assign': 'S',
  'PUT /api/schedules/:id': 'S',
  'DELETE /api/schedules/:id': 'S',
  'PUT /api/schedules/:id/hours': 'S',
  'POST /api/schedules/:id/holidays': 'S',
  'DELETE /api/schedules/:id/holidays/:holidayId': 'S',
  'POST /api/schedules/:id/override': 'S',

  // system
  'GET /api/system/status': 'SBR',
  'GET /api/system/parked': 'S',
  'GET /api/system/channels': 'S',
  'GET /api/system/registrations': 'SR',
  'POST /api/system/originate': 'F',
  'GET /api/system/originate/:id': 'F',
  'POST /api/system/channels/:uniqueid/hangup': 'S',
  'POST /api/system/channels/:uniqueid/record': 'F',
  'POST /api/system/channels/:uniqueid/record/stop': 'F',
  'POST /api/system/channels/:uniqueid/record/pause': 'F',
  'POST /api/system/channels/:uniqueid/record/resume': 'F',
  'POST /api/system/reload': 'F',
  'GET /api/system/config/:kind': 'F',
  'GET /api/system/audit': 'S',
  'GET /api/system/audit/state': 'SR',
  'GET /api/system/security/bans': 'SR',
  'GET /api/system/watchdog': 'SR',
  'GET /api/system/mail': 'SR',
  'GET /api/system/mail/returned': 'S',
  'PUT /api/system/mail/amazon-topic': 'F',
  'POST /api/system/mail/returned/:id/clear': 'S',
  'POST /api/system/mail/test': 'S',
  'POST /api/system/security/unban': 'S',
  'GET /api/system/quality': 'SR',

  // app
  'GET /api/app/sip-credentials': 'F',
};

const LINE = [
  'number', 'display_name', 'outbound_cid', 'voicemail_enabled', 'call_forward', 'dnd', 'forward_busy', 'forward_noanswer',
  'forward_unavailable', 'followme_to', 'followme_seconds', 'simring_to', 'forward_confirm', 'ring_timeout', 'timezone', 'status',
];
// Not `record_calls`: whether a customer's calls are recorded is theirs to say.
const QUEUE = [
  'name', 'number', 'description', 'strategy', 'timeout', 'retry', 'wrapup_time', 'ring_in_use', 'autofill', 'member_delay',
  'penalty_limit', 'music_class', 'join_announce', 'announce_position', 'announce_position_limit', 'announce_hold_time',
  'announce_frequency', 'min_announce_frequency', 'announce_round_seconds', 'periodic_announce', 'periodic_announce_frequency',
  'agent_announce', 'report_hold_time', 'max_wait', 'max_callers', 'join_empty', 'leave_when_empty', 'service_level', 'weight',
  'overflow_type', 'overflow_id', 'autopause', 'autopause_delay', 'status',
];
// Not the PINs that let somebody into the room.
const ROOM = ['number', 'name', 'wait_for_host', 'max_members', 'announce_count', 'enabled'];
// Ring groups, menus, receptionists, pickup, park and paging groups in one.
// Not `assistant_id` or `agent_settings`: those are what the receptionist may
// send to other people's servers while it talks to a caller.
const ROUTING = [
  'name', 'number', 'strategy', 'options', 'menu_timeout', 'ring_time', 'ring_timeout_enabled', 'max_waiting', 'wrap_up_seconds',
  'members', 'fallback_type', 'fallback_id', 'greeting', 'timeout', 'invalid_retries', 'direct_dial', 'digit_timeout', 'repeat_digit',
  'timeout_dest', 'invalid_dest', 'instructions', 'voice', 'language', 'max_seconds', 'fallback_dest', 'unresolved_dest', 'status',
  'park_ext', 'start_slot', 'slots', 'return_type', 'return_id', 'no_answer_type', 'no_answer_id', 'music_class', 'duplex',
  'skip_busy', 'announce',
];

/**
 * The fields a route marked `+` takes from each role. Anything else in the
 * request is refused by name. `tenant_id` may always be sent to a POST, where
 * it says which customer the new thing is for. On a change it would move what
 * exists to another customer, so there it is refused like the rest.
 */
export const FIELDS = {
  'PATCH /api/tenants/:id': {
    S: ['phone', 'timezone', 'emergency_notify', 'operator_type', 'operator_id', 'max_hops', 'hop_limit_type', 'hop_limit_id',
      'after_hours_type', 'after_hours_id'],
    B: ['phone', 'address', 'billing_email', 'billing_state', 'billing_county', 'billing_city'],
  },
  // Not prices, owner or status.
  'PATCH /api/dids/:id': { S: ['label', 'destination_type', 'destination_id'] },
  // A new line may be somebody's. Moving a line that exists is not here,
  // because its mailbox and its recordings go with it.
  'POST /api/extensions': { S: [...LINE, 'user_id', 'assigned_type', 'assigned_id', 'assigned_value'] },
  'PATCH /api/extensions/:id': { S: LINE },
  'POST /api/queues': { S: QUEUE },
  'PATCH /api/queues/:id': { S: QUEUE },
  'POST /api/conferences': { S: ROOM },
  'PUT /api/conferences/:id': { S: ROOM },
  'POST /api/routing/:resource': { S: ROUTING },
  'PATCH /api/routing/:resource/:id': { S: ROUTING },
  // Not where a received fax is sent.
  'POST /api/resources': { S: ['kind', 'name', 'number', 'did_id', 'fax_mode', 'vendor', 'model', 'mac_address'] },
  'PATCH /api/resources/fax/:id': { S: ['name', 'did_id', 'header', 'status'] },
  // Not the list every customer shares.
  'POST /api/spam/numbers': { S: ['e164', 'level', 'reason'] },
  // Not `people`: who may read a number's messages.
  'PUT /api/texting/numbers/:id': { S: ['texting', 'campaign_id'] },
  // No password: the server makes one that nobody is shown (routes/users.js).
  'POST /api/users': { S: ['name', 'email', 'role', 'status'] },
  'PATCH /api/users/:id': { S: ['name', 'status'] },
  // Not the PIN, nor anything that decides where a message goes or how long it is kept.
  'PUT /api/voicemail/boxes/:id': { S: ['name', 'say_caller_id', 'timezone', 'max_messages', 'max_seconds'] },
  // Not `wholesale_cents`, which is a price.
  'POST /api/billing/charges': { B: ['tenant_id', 'description', 'unit_cents', 'quantity', 'taxable'] },
};

/** Where a field may be sent, but only with one of these values. */
export const VALUES = {
  'POST /api/users': { role: ['customer_user'] },
};

/** Taken out of the answer besides everything `isSecretKey` finds, and from whom. */
export const HIDDEN = {
  // An account's last few calls, with both numbers. The totals stay, and the
  // call history is a page of its own, where looking is written down.
  'GET /api/dashboard': { SBR: ['recent_calls'] },
  // A template can have a phone's own administrator password typed into it.
  'GET /api/provisioning/models': { SR: ['template'] },
  // Whose login at the maker a phone is under, and where that account is.
  'GET /api/provisioning/vendor-console': { SR: ['vendor_owner', 'base_url'] },
  // A web address that takes messages is often the only key to where it leads.
  'GET /api/integrations': { SR: ['url'] },
};

/** The allowed routes that answer with a file. From any other, only JSON leaves. */
export const FILES = new Set([
  'GET /api/billing/invoices.csv',
  'GET /api/billing/invoices/:id/pdf',
  'GET /api/billing/invoices/:id/usage.csv',
  'GET /api/tenants/:id/tax-exemption/certificate',
  'GET /api/legal/accounts.csv',
  'GET /api/legal/acceptances.csv',
  'GET /api/platform/tax-report.csv',
  'GET /api/platform/tax-report.tar',
  'GET /api/platform/form-499.csv',
  'GET /api/platform/agreements/:slug',
  'GET /api/platform/carrier-comparisons/:id/calls.csv',
  'GET /api/platform/filings/outages.csv',
  'GET /api/reseller-programme/statements/:id.:format(csv|pdf)',
  'GET /api/reseller-programme/:resellerId/wholesale',
  'GET /api/onboarding/import/template.csv',
  // The Teams app for a customer: their portal's name and address, nothing secret.
  'GET /api/connectors/teams-app.zip',
  'GET /api/porting/:id/loa',
  'GET /api/porting/:id/documents/:documentId',
  'GET /api/queues/export.csv',
  'GET /api/queues/:id/export.csv',
  'GET /api/media/:id/audio',
  'GET /api/trust/traceback.csv',
  'GET /api/system/audit',
]);

/**
 * Signed out, or signed in by a token of their own, so not behind the gate.
 * Written down so that the test notices a new one and somebody asks what a
 * limited role gets from it. Each was looked at: they are open to the world,
 * are about nobody but the person signed in, or read the staff row themselves
 * and refuse a role they do not know (`withinTenancy`, `configRouter`).
 */
export const OUTSIDE_THE_GATE = new Set([
  'POST /api/webhooks/telnyx',
  'POST /api/webhooks/payments',
  'POST /api/auth/login',
  'POST /api/auth/mfa/setup',
  'POST /api/auth/mfa/enable',
  'POST /api/auth/mfa/verify',
  'POST /api/auth/mfa/sms/start',
  'POST /api/auth/mfa/sms/confirm',
  'POST /api/auth/mfa/sms/send',
  'POST /api/auth/mfa/sms/remove',
  'GET /api/auth/devices',
  'DELETE /api/auth/devices/:id',
  'POST /api/auth/devices/forget-all',
  'POST /api/auth/mfa/disable',
  'POST /api/auth/logout',
  'GET /api/auth/sessions',
  'POST /api/auth/sessions/end-others',
  'POST /api/auth/app/login',
  'POST /api/auth/mobile/login',
  'POST /api/auth/mobile/verify',
  'POST /api/auth/forgot-password',
  'GET /api/auth/set-password/:token',
  'POST /api/auth/set-password',
  'GET /api/auth/me',
  'PUT /api/auth/timezone',
  'POST /api/auth/change-password',
  'GET /api/auth/demo-accounts',
  'GET /api/recordings/:id/audio',
  'GET /api/voicemail/:id/audio',
  'GET /api/voicemail/boxes/:id/greetings/:kind/audio',
  'GET /api/resources/fax-messages/:id/document',
  'GET /api/texting-media/:id',
  'GET /api/quotes/public/:token',
  'POST /api/quotes/public/:token/answer',
  'GET /api/brand',
  'GET /api/brand/favicon',
  'GET /api/brand/reseller-logo/:id',
  'GET /api/signup',
  'POST /api/signup',
  'POST /api/signup/confirm',
  'GET /api/sso/start',
  'GET /api/sso/callback',
  'POST /api/sso/exchange',
  'POST /api/sso/app-password',
  'POST /api/sso/saml/:publicId/acs',
  'GET /api/sso/saml/:publicId/metadata',
  'GET /api/connectors/go',
  'GET /api/connectors/callback',
  'POST /api/click/connect',
  'GET /api/click/extension.zip',
  'GET /api/click/me',
  'DELETE /api/click/me',
  'POST /api/click/call',
  'GET /api/click/call/:call',
  'GET /api/click/stream',
  'GET /teams',
  'GET /teams/numbers.js',
  'GET /api/status',
  'GET /prov/_check',
  'GET /prov/:token/:file',
  'POST /api/mobile/wake-receipt',
  'POST /api/mail-webhooks/amazon',
  'POST /api/mail-webhooks/telnyx',
  'GET /api/health',
  'GET /api/auth/mfa/backup-codes',
  'POST /api/auth/mfa/backup-codes',
  'GET /api/brand/icon.svg',
  'GET /api/notices',
  'GET /prov/app/:code',
  'GET /prov/:token/:mac/:key/phonebook.xml',
  'POST /prov/:token/:mac/:key/phonebook.xml',
  'GET /^(?!\\/api).*',
  'GET /site.webmanifest',
  'GET /api/sso/config',
  'POST /api/sso/config/test',
  'PUT /api/sso/config',
  'DELETE /api/sso/config',
  // An account's staff directory, with a directory token and nothing else
  // (routes/scim.js). No staff session opens them.
  'GET /scim/v2/ServiceProviderConfig',
  'GET /scim/v2/ResourceTypes',
  'GET /scim/v2/ResourceTypes/:id',
  'GET /scim/v2/Schemas',
  'GET /scim/v2/Schemas/:id',
  'GET /scim/v2/Users',
  'GET /scim/v2/Users/:id',
  'POST /scim/v2/Users',
  'PUT /scim/v2/Users/:id',
  'PATCH /scim/v2/Users/:id',
  'DELETE /scim/v2/Users/:id',
  'GET /scim/v2/Groups',
  'GET /scim/v2/Groups/:id',
  'POST /scim/v2/Groups',
  'PUT /scim/v2/Groups/:id',
  'PATCH /scim/v2/Groups/:id',
  'DELETE /scim/v2/Groups/:id',
]);

/** `/api/tenants/` and `/api/tenants` are one route. */
export const routeName = (method, path) => `${method} ${path.length > 1 ? path.replace(/\/$/, '') : path}`;

/** What the table says about a route for a role, or null for no. */
export function decisionFor(name, role) {
  const line = Object.hasOwn(POLICY, name) ? POLICY[name] : null;
  const { letter } = PLATFORM_ROLES[role] ?? {};
  if (!line || !letter || !line.includes(letter)) return null;
  return {
    name,
    fields: line.includes('+') ? (FIELDS[name]?.[letter] ?? []) : null,
    values: VALUES[name] ?? {},
    logged: line.includes('!'),
    file: FILES.has(name),
    hidden: Object.entries(HIDDEN[name] ?? {}).flatMap(([letters, keys]) => (letters.includes(letter) ? keys : [])),
  };
}

/** The first field of a request this decision does not allow, or null. */
export function fieldRefused(decision, body) {
  if (!decision.fields || body == null) return null;
  if (typeof body !== 'object' || Array.isArray(body)) return 'this';
  for (const [key, value] of Object.entries(body)) {
    if (key === 'tenant_id' && decision.name.startsWith('POST ')) continue;
    if (!decision.fields.includes(key)) return key;
    if (decision.values[key] && !decision.values[key].includes(value)) return key;
  }
  return null;
}

/**
 * Names whose value is a secret wherever it turns up. A flag about one
 * (`has_pin: true`) is not, and neither is an empty one.
 *
 * With them a customer's tax number, by the name a toll-free form has for it,
 * the platform's own sign-in at a phone maker, and what a customer's profile
 * is called in its Poly console, which is on every account's row.
 */
const SECRET_KEY =
  /^(?:.*_)?(?:password|passwd|secret|token|pin|private_key|api_key|passphrase|credentials|password_hash|backup_codes|account_number|routing_number|ein|ssn|tax_id|id_value|registration_number|access_key|access_key_id|login_name|poly_profile|poly_profile_login)$/i;
export const isSecretKey = (key) => SECRET_KEY.test(key);

/** The address a phone fetches its settings from is as good as the line's password. */
const ADDRESSES = /(\/prov\/)[A-Za-z0-9_-]{8,}|(\/set-password\/)[A-Za-z0-9_-]{8,}/g;

/** An answer without its secrets: `{ value, removed }`. */
export function withoutSecrets(value, hidden = []) {
  let removed = false;
  const text = JSON.stringify(value, (key, v) => {
    if (v != null && v !== '' && typeof v !== 'boolean' && (isSecretKey(key) || hidden.includes(key))) {
      removed = true;
      return undefined;
    }
    if (typeof v !== 'string') return v;
    return v.replace(ADDRESSES, (_all, prov, set) => {
      removed = true;
      return `${prov ?? set}(hidden)`;
    });
  });
  return { value: text === undefined ? undefined : JSON.parse(text), removed };
}

/**
 * What a row of the activity log leaves out because it is hidden on the page it
 * belongs to: by what the row is about, or by what was done.
 */
const HIDDEN_IN_LOG = { webhook: ['url'] };
const HIDDEN_IN_LOG_ACTION = { 'provisioning.poly_profile_saved': ['profile'] };
const hiddenInLog = (row) => HIDDEN_IN_LOG[row.entity] ?? HIDDEN_IN_LOG_ACTION[row.action];

/**
 * A row of the activity log as a limited role reads it. What was changed is
 * JSON kept as text, so its secrets are not found by looking at the row.
 */
export function logRowForLimitedRole(row) {
  let detail;
  try {
    detail = JSON.parse(row.detail);
  } catch {
    // Words, and nothing says what is in them.
    return { ...row, detail: hiddenInLog(row) ? '' : withoutSecrets(row.detail).value };
  }
  return { ...row, detail: JSON.stringify(withoutSecrets(detail, hiddenInLog(row)).value) };
}

/** The rows with something left out so, which a search must not find by what that is: SQL on an `audit_log` alias. */
const quoted = (names) => Object.keys(names).map((n) => `'${n}'`).join(', ');
export const HIDDEN_IN_LOG_ROWS = `a.entity IN (${quoted(HIDDEN_IN_LOG)}) OR a.action IN (${quoted(HIDDEN_IN_LOG_ACTION)})`;

/**
 * What the portal is told about a limited login, so it can leave out what the
 * server would refuse. Read from the same table, so the two cannot disagree.
 */
export function platformView(role) {
  const { letter, label, can } = PLATFORM_ROLES[role];
  const allowed = Object.keys(POLICY).filter((name) => POLICY[name].includes(letter));
  return {
    role,
    label,
    can,
    may: allowed,
    fields: Object.fromEntries(allowed.filter((name) => FIELDS[name]?.[letter]).map((name) => [name, FIELDS[name][letter]])),
  };
}
