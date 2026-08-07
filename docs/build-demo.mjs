import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolved from this file, so the script works from any checkout and any cwd.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.join(HERE, 'screenshots');
const OUT = path.join(HERE, 'demo.html');

const STANDALONE = process.argv.includes('--standalone');
const outFlag = process.argv.indexOf('--out');
if (STANDALONE && outFlag === -1) {
  console.error('--standalone requires --out <path> for the single-file copy');
  process.exit(1);
}
const OUT_FILE = STANDALONE ? path.resolve(process.argv[outFlag + 1]) : OUT;

// The repo copy links screenshots relatively; the shareable copy inlines them
// so the page works as a single file with no directory beside it.
const img = (file) =>
  STANDALONE
    ? `data:image/png;base64,${fs.readFileSync(path.join(SHOTS, file)).toString('base64')}`
    : `screenshots/${file}`;

const CONSOLES = [
  {
    id: 'platform',
    key: 'platform',
    eyebrow: 'super_admin',
    name: 'Platform operator',
    lede:
      'You run the switch. Every reseller, every customer account, every channel currently up — plus the wholesale machinery underneath: carrier trunks, rate decks, and the platform plans resellers are allowed to sell.',
    scope: ['3 resellers', '8 customer accounts', '159 extensions', '~21,000 call records'],
    login: 'super@platform.demo.com',
    shots: [
      ['02-superadmin-dashboard.png', 'Platform overview', 'Recurring revenue, billed-versus-collected across twelve periods, call volume for the whole switch, and which accounts are in arrears.'],
      ['03-superadmin-resellers.png', 'Resellers', 'Each partner’s customer count, subscribed users, the agreement they earn under and what they have collected. Deleting a reseller is refused while they still have customers.'],
      ['04-superadmin-customers.png', 'Every customer account', 'The full book across all resellers. “Manage PBX” drops you inside that account’s extensions and routing without changing who you are.'],
      ['05-superadmin-live-calls.png', 'Live calls', 'Channels currently up, refreshed every three seconds, with endpoint registration state and device type. Hang up a channel or reload PJSIP from here.'],
      ['06-superadmin-rates.png', 'Rate decks', 'Per-minute pricing by dialled prefix, longest match wins. Editing a deck can re-price historical calls in place.'],
      ['07-superadmin-invoices.png', 'Invoices', 'The whole platform’s billing book, and the button that runs the monthly job.'],
      ['08-superadmin-audit.png', 'Activity log', 'Who changed what, including every time somebody revealed a SIP password.'],
    ],
  },
  {
    id: 'reseller',
    key: 'reseller',
    eyebrow: 'reseller_admin',
    name: 'Reseller',
    lede:
      'The same application, narrowed to the accounts this partner sold. Northwind cannot see Beacon’s customers, their numbers, their calls or their invoices — and the API returns 404 rather than 403, so it never even confirms those accounts exist.',
    scope: ['4 customer accounts', '26 subscribed users', '19 numbers, 6 spare', 'Own branding + own plans'],
    login: 'admin@northwind.demo.com',
    shots: [
      ['09-reseller-dashboard.png', 'Reseller overview', 'Their book only. Monthly recurring revenue with what their own earning agreement leaves them, and customers ranked by usage.'],
      ['10-reseller-customers.png', 'Their customers', 'Create an account, pick the plan new users default onto, set a concurrent-call cap, and create the customer’s first administrator in the same step.'],
      ['11-reseller-numbers.png', 'DID inventory', 'Numbers they hold, assigned or spare. Assigning a number to a customer is a reseller action; where it rings afterwards is the customer’s.'],
      ['25-reseller-porting.png', 'Number porting', 'Numbers moving in from other carriers, and where each order has got to — with the losing carrier’s account details that have to match theirs exactly, the full event trail, and the rejection reason spelled out when one comes back refused.'],
      ['12-reseller-plans.png', 'Plans and how they earn', 'Two different things on one page. Above: the per-user subscriptions they sell — platform plans they may resell as-is, plus their own, each one all-inclusive with no minute cap. Below: the agreement deciding what they keep — a discount off list, a markup they set, a flat margin per user, or a share of what is collected.'],
    ],
  },
  {
    id: 'customer',
    key: 'customer',
    eyebrow: 'customer_admin',
    name: 'Customer',
    lede:
      'What the business that bought phone service actually uses. It wears their provider’s branding, not yours — the sidebar here reads “Northwind Voice” because that is who sold them the service.',
    scope: ['1 account', '24 extensions', '27 devices', 'Self-service billing'],
    login: 'admin@acme.demo.com',
    shots: [
      ['13-customer-dashboard.png', 'Their dashboard', 'Calls today, missed calls, how many desk phones are actually registered, and what this month is going to cost.'],
      ['14-customer-extensions.png', 'Extensions', 'Add a seat, set call forwarding and do-not-disturb, and pull the SIP credentials for provisioning a handset — a separate, audited fetch that never appears in the list view.'],
      ['23-customer-devices.png', 'Devices', 'The things that register: desk phones, softphones, mobile apps. One person can hold several and they all ring together on their line. The SIP credential belongs to the device, so a lost laptop is revoked on its own.'],
      ['24-customer-emergency.png', 'Emergency calling', 'A dispatchable location per device, because a desk phone at the office and a softphone at home are two different places. The page names every device that would reach 911 carrying no address.'],
      ['15-customer-routing.png', 'Call routing', 'Ring groups, queues and the “press 1 for sales” menu builder. Extensions, groups, queues and IVRs share one numbering space, so nothing can silently shadow anything else.'],
      ['16-customer-call-history.png', 'Call history', 'Every CDR they are entitled to, filterable, with answer rate and cost per call.'],
      ['17-customer-billing.png', 'Billing', 'What the bill is made of — one line per plan, priced by how many people hold it — plus statements, and paying the overdue one with the card on file. Minutes are shown but never charged.'],
      ['18-customer-settings.png', 'Settings', 'Including the Asterisk configuration their clicks actually generate — the real pjsip.conf and dialplan, read-only.'],
    ],
  },
];

const EXTRA = [
  ['01-login.png', 'One sign-in page, four doors', 'Demo mode puts one-click logins for each role on the sign-in page. Turn DEMO_MODE off and they disappear.'],
  ['19-customer-dashboard-dark.png', 'Dark mode', 'Both themes are stepped for their own surface rather than inverted — the chart hues change value between them so contrast holds either way.'],
];

const shotCard = (c, [file, title, caption]) => `
        <figure class="shot" data-key="${c.key}">
          <button class="shot-frame" type="button" data-title="${title.replace(/"/g, '&quot;')}">
            <img src="${img(file)}" alt="${title}" loading="lazy" />
          </button>
          <figcaption>
            <h4>${title}</h4>
            <p>${caption}</p>
          </figcaption>
        </figure>`;

const consoleSection = (c) => `
      <section class="console" id="${c.id}" data-key="${c.key}">
        <header class="console-head">
          <p class="eyebrow"><span class="key-dot" data-key="${c.key}"></span>${c.eyebrow}</p>
          <h2>${c.name}</h2>
          <p class="lede">${c.lede}</p>
          <ul class="scope">
            ${c.scope.map((s) => `<li>${s}</li>`).join('\n            ')}
          </ul>
          <p class="signin">Sign in as <code>${c.login}</code> <span>·</span> password <code>demo1234</code></p>
        </header>
        <div class="shots">${c.shots.map((s) => shotCard(c, s)).join('')}
        </div>
      </section>`;

const html = `<title>PhoneSystem — a walkthrough of the three consoles</title>
<style>
  :root {
    color-scheme: light;
    --paper:      #f6f7f9;
    --surface:    #ffffff;
    --surface-2:  #eef0f4;
    --ink:        #12151b;
    --ink-2:      #4a515e;
    --ink-3:      #7b8492;
    --line:       #dfe3ea;
    --accent:     #4338ca;
    --accent-ink: #4338ca;
    --k-platform: #2a78d6;
    --k-reseller: #c2521f;
    --k-customer: #12805a;
    --shadow:     0 1px 2px rgba(18,21,27,.05), 0 12px 28px -18px rgba(18,21,27,.35);

    --display: 'Iowan Old Style', 'Palatino Linotype', Palatino, 'Book Antiqua', Georgia, serif;
    --sans: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    --mono: ui-monospace, 'SF Mono', SFMono-Regular, Menlo, 'Cascadia Mono', Consolas, monospace;
  }

  @media (prefers-color-scheme: dark) {
    :root:where(:not([data-theme='light'])) {
      color-scheme: dark;
      --paper:      #0e1116;
      --surface:    #161a21;
      --surface-2:  #1d222a;
      --ink:        #eef1f6;
      --ink-2:      #a8b1bf;
      --ink-3:      #79828f;
      --line:       #2a303a;
      --accent:     #8b93ff;
      --accent-ink: #a5abff;
      --k-platform: #3987e5;
      --k-reseller: #e2683a;
      --k-customer: #1fa87a;
      --shadow:     0 1px 2px rgba(0,0,0,.4), 0 16px 34px -20px rgba(0,0,0,.8);
    }
  }
  :root[data-theme='dark'] {
    color-scheme: dark;
    --paper:      #0e1116;
    --surface:    #161a21;
    --surface-2:  #1d222a;
    --ink:        #eef1f6;
    --ink-2:      #a8b1bf;
    --ink-3:      #79828f;
    --line:       #2a303a;
    --accent:     #8b93ff;
    --accent-ink: #a5abff;
    --k-platform: #3987e5;
    --k-reseller: #e2683a;
    --k-customer: #1fa87a;
    --shadow:     0 1px 2px rgba(0,0,0,.4), 0 16px 34px -20px rgba(0,0,0,.8);
  }

  * { box-sizing: border-box; }

  body {
    margin: 0;
    background: var(--paper);
    color: var(--ink);
    font-family: var(--sans);
    font-size: 17px;
    line-height: 1.65;
    -webkit-font-smoothing: antialiased;
  }

  .wrap { max-width: 1140px; margin: 0 auto; padding: 0 24px; }
  .prose { max-width: 68ch; }

  h1, h2, h3 { font-family: var(--display); font-weight: 600; text-wrap: balance; letter-spacing: -.012em; }
  h1 { font-size: clamp(2.1rem, 5vw, 3.1rem); line-height: 1.1; margin: 0 0 .5rem; }
  h2 { font-size: clamp(1.6rem, 3.4vw, 2.15rem); line-height: 1.15; margin: 0 0 .5rem; }
  h3 { font-size: 1.28rem; line-height: 1.25; margin: 0 0 .4rem; }
  h4 { font-family: var(--sans); font-size: .95rem; font-weight: 650; margin: 0 0 .25rem; letter-spacing: -.005em; }
  p { margin: 0 0 1rem; }
  a { color: var(--accent-ink); }

  .eyebrow {
    font-family: var(--mono);
    font-size: .72rem;
    letter-spacing: .14em;
    text-transform: uppercase;
    color: var(--ink-3);
    display: flex; align-items: center; gap: .55rem;
    margin: 0 0 .6rem;
  }
  .key-dot { width: .5rem; height: .5rem; border-radius: 50%; background: var(--ink-3); flex: none; }
  [data-key='platform'] .key-dot, .key-dot[data-key='platform'] { background: var(--k-platform); }
  [data-key='reseller'] .key-dot, .key-dot[data-key='reseller'] { background: var(--k-reseller); }
  [data-key='customer'] .key-dot, .key-dot[data-key='customer'] { background: var(--k-customer); }

  code {
    font-family: var(--mono);
    font-size: .85em;
    background: var(--surface-2);
    padding: .12em .38em;
    border-radius: 4px;
  }

  /* ------------------------------------------------------------- masthead */
  .masthead { padding: clamp(3rem, 8vw, 5.5rem) 0 2rem; }
  .masthead .lede { font-size: 1.16rem; color: var(--ink-2); max-width: 62ch; }
  .masthead .kicker {
    font-family: var(--mono); font-size: .74rem; letter-spacing: .16em;
    text-transform: uppercase; color: var(--ink-3); margin: 0 0 1rem;
  }

  /* The access model, stated as containment. */
  .model {
    display: grid; gap: 1px; background: var(--line);
    border: 1px solid var(--line); border-radius: 10px; overflow: hidden;
    margin: 2.25rem 0 0; grid-template-columns: repeat(3, 1fr);
  }
  @media (max-width: 720px) { .model { grid-template-columns: 1fr; } }
  .model > div { background: var(--surface); padding: 1.1rem 1.15rem; }
  .model dt {
    font-family: var(--mono); font-size: .7rem; letter-spacing: .12em;
    text-transform: uppercase; color: var(--ink-3);
    display: flex; align-items: center; gap: .5rem; margin-bottom: .45rem;
  }
  .model dd { margin: 0; font-size: .93rem; color: var(--ink-2); line-height: 1.5; }
  .model strong { color: var(--ink); font-weight: 600; }

  /* --------------------------------------------------------------- switch */
  .switch-bar {
    position: sticky; top: 0; z-index: 20;
    background: color-mix(in srgb, var(--paper) 88%, transparent);
    backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--line);
    margin-top: 3rem;
  }
  .switch {
    display: flex; gap: .3rem; flex-wrap: wrap; align-items: center;
    padding: .55rem 0;
  }
  .switch-label {
    font-family: var(--mono); font-size: .7rem; letter-spacing: .12em;
    text-transform: uppercase; color: var(--ink-3); margin-right: .6rem;
  }
  .switch button {
    font: inherit; font-size: .88rem; font-weight: 550;
    display: inline-flex; align-items: center; gap: .5rem;
    padding: .42rem .85rem; border-radius: 999px;
    border: 1px solid var(--line); background: var(--surface); color: var(--ink-2);
    cursor: pointer; transition: background .15s, color .15s, border-color .15s;
  }
  .switch button:hover { border-color: var(--ink-3); color: var(--ink); }
  .switch button[aria-pressed='true'] { background: var(--ink); color: var(--paper); border-color: var(--ink); }
  .switch button[aria-pressed='true'] .key-dot { box-shadow: 0 0 0 2px color-mix(in srgb, var(--paper) 40%, transparent); }
  .switch button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

  /* ------------------------------------------------------------- consoles */
  .console { padding: 3.5rem 0 1rem; scroll-margin-top: 4rem; }
  .console + .console { border-top: 1px solid var(--line); }
  .console-head { max-width: 68ch; }
  .console-head .lede { color: var(--ink-2); font-size: 1.05rem; }

  .scope {
    list-style: none; display: flex; flex-wrap: wrap; gap: .4rem;
    padding: 0; margin: 1.1rem 0 1rem;
  }
  .scope li {
    font-family: var(--mono); font-size: .74rem; font-variant-numeric: tabular-nums;
    padding: .22rem .6rem; border: 1px solid var(--line); border-radius: 999px;
    color: var(--ink-2); background: var(--surface);
  }
  .signin { font-size: .86rem; color: var(--ink-3); }
  .signin span { opacity: .5; margin: 0 .15rem; }

  .shots { display: grid; gap: 2.5rem; margin-top: 2.25rem; }
  .shot { margin: 0; display: grid; gap: .75rem; }
  .shot-frame {
    display: block; width: 100%; padding: 0; cursor: zoom-in;
    background: var(--surface); border: 1px solid var(--line);
    border-radius: 10px; overflow: hidden; box-shadow: var(--shadow);
    transition: transform .18s ease, box-shadow .18s ease;
  }
  .shot-frame:hover { transform: translateY(-2px); }
  .shot-frame:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
  .shot-frame img { display: block; width: 100%; height: auto; }
  .shot figcaption { max-width: 68ch; }
  .shot figcaption p { color: var(--ink-2); font-size: .95rem; margin: 0; }

  /* ---------------------------------------------------------------- notes */
  .notes { padding: 3.5rem 0; border-top: 1px solid var(--line); }
  .note-grid { display: grid; gap: 1px; background: var(--line); border: 1px solid var(--line);
               border-radius: 10px; overflow: hidden; grid-template-columns: repeat(2, 1fr); margin-top: 1.75rem; }
  @media (max-width: 720px) { .note-grid { grid-template-columns: 1fr; } }
  .note-grid > div { background: var(--surface); padding: 1.3rem 1.35rem; }
  .note-grid p { font-size: .95rem; color: var(--ink-2); margin: 0; }

  pre {
    font-family: var(--mono); font-size: .85rem; line-height: 1.7;
    background: var(--surface); border: 1px solid var(--line);
    border-radius: 10px; padding: 1.1rem 1.25rem; overflow-x: auto;
    color: var(--ink);
  }
  pre .c { color: var(--ink-3); }

  table { border-collapse: collapse; width: 100%; font-size: .92rem; }
  .table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); }
  th, td { text-align: left; padding: .7rem .9rem; border-bottom: 1px solid var(--line); }
  th { font-family: var(--mono); font-size: .7rem; letter-spacing: .1em; text-transform: uppercase; color: var(--ink-3); font-weight: 500; }
  tr:last-child td { border-bottom: 0; }
  td code { background: none; padding: 0; color: var(--accent-ink); }

  footer { padding: 2.5rem 0 4rem; color: var(--ink-3); font-size: .87rem; border-top: 1px solid var(--line); }

  /* -------------------------------------------------------------- lightbox */
  dialog.lightbox {
    border: 0; padding: 0; background: transparent; max-width: 96vw; max-height: 96vh;
    color: var(--ink);
  }
  dialog.lightbox::backdrop { background: rgba(8,10,14,.82); backdrop-filter: blur(3px); }
  dialog.lightbox img { display: block; max-width: 96vw; max-height: 86vh; border-radius: 8px; }
  dialog.lightbox .bar {
    display: flex; justify-content: space-between; align-items: center; gap: 1rem;
    padding: .6rem .2rem; font-size: .85rem; color: #d8dde6;
  }
  dialog.lightbox button {
    font: inherit; background: none; border: 0; color: #d8dde6; cursor: pointer;
    padding: .2rem .5rem; border-radius: 6px;
  }
  dialog.lightbox button:hover { background: rgba(255,255,255,.12); }

  .is-hidden { display: none !important; }

  @media (prefers-reduced-motion: reduce) {
    * { transition: none !important; animation: none !important; }
    .shot-frame:hover { transform: none; }
  }
</style>

<div class="wrap">
  <header class="masthead">
    <p class="kicker">Working demo · built on the PhoneSystem repo</p>
    <h1>One phone system, three different jobs</h1>
    <p class="lede">
      A React portal and Node/SQLite API for running Asterisk as a wholesale platform. The same
      application serves the operator who runs the switch, the resellers who sell it under their own
      brand, and the businesses that actually answer the phones. What changes between them is not the
      feature list — it is what the data layer will let them see.
    </p>

    <dl class="model">
      <div data-key="platform">
        <dt><span class="key-dot"></span>Platform</dt>
        <dd><strong>Everything.</strong> All resellers, all accounts, the whole switch, carrier trunks and wholesale rates.</dd>
      </div>
      <div data-key="reseller">
        <dt><span class="key-dot"></span>Reseller</dt>
        <dd><strong>Their book only.</strong> The customers they sold — never another partner’s, in any list, report or invoice.</dd>
      </div>
      <div data-key="customer">
        <dt><span class="key-dot"></span>Customer</dt>
        <dd><strong>One account.</strong> Their extensions, numbers, call routing, call history and their own bill.</dd>
      </div>
    </dl>
  </header>
</div>

<div class="switch-bar">
  <div class="wrap">
    <div class="switch" role="group" aria-label="Choose which console to view">
      <span class="switch-label">Show me</span>
      <button type="button" data-filter="all" aria-pressed="true">All three</button>
      <button type="button" data-filter="platform" aria-pressed="false"><span class="key-dot" data-key="platform"></span>Platform</button>
      <button type="button" data-filter="reseller" aria-pressed="false"><span class="key-dot" data-key="reseller"></span>Reseller</button>
      <button type="button" data-filter="customer" aria-pressed="false"><span class="key-dot" data-key="customer"></span>Customer</button>
    </div>
  </div>
</div>

<div class="wrap">
  <main>
${CONSOLES.map(consoleSection).join('\n')}

    <section class="notes">
      <div class="prose">
        <p class="eyebrow">Two more things</p>
        <h2>Signing in, and the dark half</h2>
      </div>
      <div class="shots" style="margin-top:2rem">
${EXTRA.map((s) => shotCard({ key: 'all' }, s)).join('')}
      </div>
    </section>

    <section class="notes">
      <div class="prose">
        <p class="eyebrow">How the isolation works</p>
        <h2>One rule, written once</h2>
        <p>
          Every request carries a scope describing what the caller may touch. Routes ask that scope for a
          SQL predicate, or call <code>assertTenant()</code>; none of them re-derive the rule, so there is
          exactly one place to get it right.
        </p>
      </div>

      <pre><span class="c">// server/src/middleware/scope.js</span>
tenantFilter(column) {
  if (isSuper)    return { sql: '1=1', params: [] };
  if (isReseller) return {
    sql: &#96;&#36;{column} IN (SELECT id FROM tenants WHERE reseller_id = ?)&#96;,
    params: [resellerId],
  };
  return { sql: &#96;&#36;{column} = ?&#96;, params: [tenantId] };
}</pre>

      <div class="note-grid">
        <div>
          <h3>404, not 403</h3>
          <p>Reading another tenant returns “not found”. A 403 would confirm the account exists, which is
             itself a leak when your customers are each other’s competitors.</p>
        </div>
        <div>
          <h3>Ignored, not rejected</h3>
          <p>A customer passing <code>?tenantId=</code> for somebody else gets their own data back. They are
             pinned to their account rather than argued with.</p>
        </div>
        <div>
          <h3>Money in integers</h3>
          <p>Cents for balances, millicents per minute for call rates, so sub-cent pricing survives the
             arithmetic and rounds exactly once — on the invoice.</p>
        </div>
        <div>
          <h3>A plan belongs to a person</h3>
          <p>Each user holds one all-inclusive subscription; the account's bill is the sum of them. No
             minute allowance, no overage, no cap — a usage line never reaches an invoice.</p>
        </div>
        <div>
          <h3>Nobody promotes themselves</h3>
          <p>You cannot create a login with more access than your own, and a reseller cannot edit the
             platform’s rate decks or plans.</p>
        </div>
      </div>
    </section>

    <section class="notes">
      <div class="prose">
        <p class="eyebrow">Run it yourself</p>
        <h2>Three commands</h2>
        <p>
          No PBX required. The simulated Asterisk driver starts and ends calls on its own, so the live-call
          screen moves and call records accumulate while you watch. Point it at a real switch by setting
          <code>ASTERISK_DRIVER=ami</code>.
        </p>
      </div>

      <pre>npm install     <span class="c"># both workspaces</span>
npm run seed    <span class="c"># 3 resellers, 8 customers, ~21,000 call records</span>
npm run demo    <span class="c"># builds the SPA, serves everything on :4000</span></pre>

      <div class="prose" style="margin-top:2rem">
        <h3>Demo logins</h3>
        <p>All use the password <code>demo1234</code>. Sign in as the reseller and then the platform admin
           to watch the same screens widen — that contrast is the demo.</p>
      </div>

      <div class="table-wrap" style="margin-top:1rem">
        <table>
          <thead>
            <tr><th>Role</th><th>Email</th><th>Sees</th></tr>
          </thead>
          <tbody>
            <tr><td>Platform admin</td><td><code>super@platform.demo.com</code></td><td>Everything</td></tr>
            <tr><td>Reseller admin</td><td><code>admin@northwind.demo.com</code></td><td>Northwind’s 4 customers</td></tr>
            <tr><td>Reseller admin</td><td><code>admin@beacon.demo.com</code></td><td>Beacon’s 3 customers</td></tr>
            <tr><td>Customer admin</td><td><code>admin@acme.demo.com</code></td><td>Acme Manufacturing only</td></tr>
            <tr><td>Customer user</td><td><code>user@acme.demo.com</code></td><td>Acme, self-service only</td></tr>
          </tbody>
        </table>
      </div>
    </section>
  </main>

  <footer>
    <p>
      28 tests run against the real HTTP surface with a throwaway database — cross-tenant reads, privilege
      escalation, numbering collisions, idempotent invoicing, double payment and the generated Asterisk
      config. Two genuine bugs were caught that way and fixed: extensions could shadow a ring group’s
      number, and blank optional fields failed validation when creating an account.
    </p>
    <p>Branch <code>claude/asterisk-multi-tenant-portal-vsa6j5</code> · screenshots are of the running app, not mockups.</p>
  </footer>
</div>

<dialog class="lightbox">
  <div class="bar"><span class="caption"></span><button type="button" class="close">Close ✕</button></div>
  <img alt="" />
</dialog>

<script>
  // Console filter: the page demonstrates the product's own idea by doing it.
  const buttons = document.querySelectorAll('.switch button');
  const consoles = document.querySelectorAll('.console');

  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const filter = btn.dataset.filter;
      buttons.forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
      consoles.forEach((section) => {
        section.classList.toggle('is-hidden', filter !== 'all' && section.dataset.key !== filter);
      });
      if (filter !== 'all') {
        document.getElementById(filter)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  });

  // Lightbox
  const dialog = document.querySelector('dialog.lightbox');
  const dialogImg = dialog.querySelector('img');
  const dialogCaption = dialog.querySelector('.caption');

  document.querySelectorAll('.shot-frame').forEach((frame) => {
    frame.addEventListener('click', () => {
      dialogImg.src = frame.querySelector('img').src;
      dialogImg.alt = frame.dataset.title;
      dialogCaption.textContent = frame.dataset.title;
      dialog.showModal();
    });
  });

  dialog.querySelector('.close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
</script>
`;

fs.writeFileSync(OUT_FILE, html);
console.log(`wrote ${OUT_FILE} — ${(fs.statSync(OUT_FILE).size / 1024 / 1024).toFixed(2)} MB`);
