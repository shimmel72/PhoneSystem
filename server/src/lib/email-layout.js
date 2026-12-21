/**
 * The look of every email the portal sends.
 *
 * One layout, so a voicemail notification, a quote and a welcome message are
 * recognisably from the same place as the portal they link to: the same type,
 * the same card on the same warm grey, the same blue for the one thing to
 * click and the same rule under the heading -- blue through cyan into orange,
 * as it sits under every page title in the app. The content of each message
 * is composed in services/email-templates.js; this file only knows how
 * things look.
 *
 * Written for mail clients, which is a different medium from a browser and a
 * worse one. Everything is a table with its styles inline, because Gmail
 * strips <style> blocks and Outlook renders with a Word engine that has never
 * heard of flexbox, gradients or border-radius on anything but a cell. So the
 * gradient rule is three coloured cells, the wordmark is coloured text rather
 * than the SVG mark (inline SVG and data: images are both blocked by the
 * clients that matter), and nothing here depends on a font being installed:
 * Inter is asked for first, as the portal does, and the system face is what
 * most people will see.
 *
 * Two brands can be over the door. The platform's own, for anything that
 * speaks as the operator -- alerts to the people who run the switch, the
 * test message, accounts on the platform itself. And a reseller's, for
 * anything their customers receive: a white-labelled reseller's customer has
 * never heard of Skyway and should not learn the name from a voicemail. The
 * sidebar in the app makes the same choice the same way, and the two should
 * never disagree.
 */

// The portal's palette, by the names index.css gives them.
export const COLORS = {
  text: '#0f172a', // slate-900
  body: '#334155', // slate-700
  muted: '#64748b', // slate-500
  faint: '#94a3b8', // slate-400
  border: '#e2e8f0', // slate-200
  hairline: '#f1f5f9', // slate-100
  surface: '#f7f7f6', // the portal's page background
  card: '#ffffff',
  brand: '#2563eb', // brand-600, the button blue
  brand500: '#3b82f6', // the blue in the logo
  cyan: '#22d3ee', // brandcyan-400
  accent: '#f5871f', // accent-500, the orange of the S
};

/** Badge and callout tones, the same four the app's Badge component has. */
export const TONES = {
  neutral: { bg: '#f1f5f9', fg: '#334155', edge: '#cbd5e1' },
  info: { bg: '#eff6ff', fg: '#1d4ed8', edge: '#93c5fd' },
  good: { bg: '#ecfdf5', fg: '#047857', edge: '#6ee7b7' },
  warning: { bg: '#fffbeb', fg: '#92400e', edge: '#fcd34d' },
  critical: { bg: '#fef2f2', fg: '#b91c1c', edge: '#fca5a5' },
};

export const FONT = "'Inter', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
export const MONO = "ui-monospace, 'SF Mono', 'Cascadia Mono', Menlo, Consolas, monospace";

export const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Escaped, with the line breaks of the original kept -- for notes and transcripts. */
export const escapeMultiline = (s) => escapeHtml(s).replace(/\r?\n/g, '<br>');

// ----------------------------------------------------------------- brands ---

/**
 * What the platform is called to the people it bills and writes to.
 *
 * The operator's own company name: it heads every email the platform sends
 * as itself, and is the "billed by" on an invoice. PLATFORM_NAME in
 * server/.env changes it. Read when asked for, not once at start, so it
 * does not matter whether this module loads before the environment does.
 */
export const platformName = () =>
  chosenPlatformName() || String(process.env.PLATFORM_NAME ?? '').trim().slice(0, 60) || 'Cloud Pathway';

/**
 * The name the operator chose under Settings → Branding, which outranks
 * PLATFORM_NAME. Supplied by lib/brand.js when the server loads it, rather
 * than imported here, so that this module stays free of the database and
 * the email preview script can render without one.
 */
let chosenPlatformName = () => '';
/** The name chosen under Settings → Branding, or '' when none is. */
export const chosenName = () => chosenPlatformName();
export function useChosenPlatformName(source) {
  chosenPlatformName = () => {
    try {
      return String(source() ?? '').trim().slice(0, 60);
    } catch {
      return '';
    }
  };
}

/** The platform speaking as itself. */
export const PLATFORM_BRAND = Object.freeze({
  get name() {
    return platformName();
  },
  platform: true,
  color: COLORS.brand,
  support_email: '',
  support_phone: '',
});

/**
 * Whose name goes over the door, from a resellers row (or anything with the
 * same four columns).
 *
 * `fallback` is what to call an unbranded reseller: 'Skyway' where the reader
 * is staff who know the portal by that name, or the reseller's own company
 * name where the reader is their customer and must not meet the platform's.
 * An empty brand_name with the platform fallback is the platform brand
 * itself -- the same rule the sidebar follows, so an email and the portal it
 * links to always agree about who sent it.
 */
export function brandFrom(row, { fallback = platformName() } = {}) {
  const name = String(row?.brand_name ?? '').trim() || String(fallback ?? '').trim();
  // The platform's own name, however it got there -- the house reseller is
  // often called by it, or by the portal's -- is the platform's wordmark,
  // not an initial in a square.
  if (!name || name.toLowerCase() === 'skyway' || name.toLowerCase() === platformName().toLowerCase()) return PLATFORM_BRAND;
  return {
    name,
    platform: false,
    color: safeColor(row?.brand_color) || COLORS.brand,
    support_email: String(row?.support_email ?? '').trim(),
    support_phone: String(row?.support_phone ?? '').trim(),
  };
}

/** Only a hex colour is allowed into a style attribute. */
export function safeColor(value) {
  const v = String(value ?? '').trim();
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(v) ? v : '';
}

// --------------------------------------------------------------- building ---

/** A table that is only there for layout. */
const table = (inner, attrs = '') =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0" ${attrs}>${inner}</table>`;

/** A paragraph of body text. */
export function p(html, { muted = false, size = 15, margin = '0 0 14px' } = {}) {
  const color = muted ? COLORS.muted : COLORS.body;
  return `<p style="margin:${margin};font-size:${size}px;line-height:1.6;color:${color}">${html}</p>`;
}

/** The first line: who it is to. */
export const greeting = (name) => p(`${escapeHtml(name ? `Hello ${name},` : 'Hello,')}`, { size: 15 });

/**
 * Label-and-value rows, the way the app lays out a profile or a device:
 * the label quiet on the left, the fact on the right.
 */
export function facts(rows, { margin = '4px 0 18px' } = {}) {
  const body = rows
    .filter((r) => r && r[1] !== null && r[1] !== undefined && r[1] !== '')
    .map(
      ([label, value, opts = {}]) => `<tr>
        <td style="padding:9px 14px 9px 0;border-bottom:1px solid ${COLORS.hairline};font-size:13px;color:${COLORS.muted};white-space:nowrap;vertical-align:top">${escapeHtml(label)}</td>
        <td style="padding:9px 0;border-bottom:1px solid ${COLORS.hairline};font-size:14px;color:${COLORS.text};font-weight:500;vertical-align:top;${opts.mono ? `font-family:${MONO};letter-spacing:.06em;` : ''}">${opts.raw ? value : escapeHtml(value)}</td>
      </tr>`,
    )
    .join('');
  return table(body, `width="100%" style="margin:${margin}"`);
}

/**
 * One fact made large: an extension number, a PIN. The thing somebody will
 * copy onto a sticky note, set so it can be read across a desk.
 */
export function keyFact(label, value) {
  return table(
    `<tr><td style="padding:14px 18px;background:${COLORS.hairline};border-radius:10px">
      <div style="font-size:11px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:${COLORS.muted}">${escapeHtml(label)}</div>
      <div style="margin-top:4px;font-family:${MONO};font-size:24px;font-weight:600;letter-spacing:.08em;color:${COLORS.text}">${escapeHtml(value)}</div>
    </td></tr>`,
    'width="100%" style="margin:0 0 12px"',
  );
}

/** The one thing to click. Table-based so Outlook gives it a shape. */
export function button(href, label, { color = COLORS.brand, margin = '6px 0 22px' } = {}) {
  return table(
    `<tr><td style="border-radius:8px;background:${safeColor(color) || COLORS.brand}">
      <a href="${escapeHtml(href)}" style="display:inline-block;padding:11px 20px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px">${escapeHtml(label)}</a>
    </td></tr>`,
    `style="margin:${margin}"`,
  );
}

/** The link spelled out under a button, for the clients and people that need it. */
export function linkLine(href) {
  return `<p style="margin:-10px 0 20px;font-size:12px;line-height:1.5;color:${COLORS.faint};word-break:break-all">${escapeHtml(href)}</p>`;
}

/** A pill, the app's Badge. */
export function badge(tone, text) {
  const t = TONES[tone] ?? TONES.neutral;
  return `<span style="display:inline-block;padding:3px 10px;border-radius:999px;background:${t.bg};color:${t.fg};font-size:12px;font-weight:600;white-space:nowrap">${escapeHtml(text)}</span>`;
}

/**
 * A boxed aside with a coloured edge, for the thing that is not the message
 * but changes how to read it: a warning, a reason, what happens next.
 */
export function callout(tone, html, { title = '' } = {}) {
  const t = TONES[tone] ?? TONES.neutral;
  return table(
    `<tr><td style="padding:12px 16px;background:${t.bg};border-left:4px solid ${t.edge};border-radius:0 8px 8px 0;font-size:14px;line-height:1.55;color:${t.fg}">
      ${title ? `<div style="font-weight:600;margin-bottom:4px">${escapeHtml(title)}</div>` : ''}${html}
    </td></tr>`,
    'width="100%" style="margin:4px 0 18px"',
  );
}

/** What somebody said, set apart from what the system says. */
export function quote(text, { label = '' } = {}) {
  return table(
    `<tr><td style="padding:14px 18px;background:${COLORS.surface};border-left:3px solid ${COLORS.brand500};border-radius:0 8px 8px 0">
      ${label ? `<div style="font-size:11px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:${COLORS.muted};margin-bottom:6px">${escapeHtml(label)}</div>` : ''}
      <div style="font-size:15px;line-height:1.65;color:${COLORS.text}">${escapeMultiline(text)}</div>
    </td></tr>`,
    'width="100%" style="margin:4px 0 18px"',
  );
}

/**
 * Columns of data: quote lines, numbers dialled. `columns` are
 * `{ label, align, width }`; cells arrive already as HTML.
 */
export function dataTable(columns, rows, { margin = '4px 0 18px' } = {}) {
  const head = columns
    .map(
      (c) => `<th style="padding:0 0 8px${c.pad ? ` ${c.pad}` : ''}${c.align === 'right' ? ';text-align:right' : ';text-align:left'};font-size:11px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:${COLORS.muted};border-bottom:1px solid ${COLORS.border}${c.width ? `;width:${c.width}` : ''}">${escapeHtml(c.label)}</th>`,
    )
    .join('');
  const body = rows
    .map(
      (cells) =>
        `<tr>${cells
          .map(
            (cell, i) =>
              `<td style="padding:9px 0;border-bottom:1px solid ${COLORS.hairline};font-size:14px;color:${COLORS.text};vertical-align:top${columns[i]?.align === 'right' ? ';text-align:right;white-space:nowrap' : ''}${columns[i]?.pad ? `;padding-left:${columns[i].pad}` : ''}">${cell}</td>`,
          )
          .join('')}</tr>`,
    )
    .join('');
  return table(`<thead><tr>${head}</tr></thead><tbody>${body}</tbody>`, `width="100%" style="margin:${margin};border-collapse:collapse"`);
}

/** A small heading inside the card. */
export const subheading = (text) =>
  `<h2 style="margin:22px 0 8px;font-size:15px;font-weight:600;color:${COLORS.text}">${escapeHtml(text)}</h2>`;

/** A thin rule between parts of a message. */
export const rule = () => `<hr style="border:0;border-top:1px solid ${COLORS.border};margin:20px 0">`;

/** Who sent it, as the sign-off of a letter -- the reseller's name and how to reach them. */
export function signature({ name, email = '', phone = '' }) {
  const contact = [
    email ? `<a href="mailto:${escapeHtml(email)}" style="color:${COLORS.brand};text-decoration:none">${escapeHtml(email)}</a>` : '',
    phone ? escapeHtml(phone) : '',
  ]
    .filter(Boolean)
    .join(`<span style="color:${COLORS.faint}"> &middot; </span>`);
  return `<p style="margin:22px 0 0;font-size:14px;line-height:1.6;color:${COLORS.body}">
    <strong style="color:${COLORS.text}">${escapeHtml(name)}</strong>${contact ? `<br>${contact}` : ''}
  </p>`;
}

// ----------------------------------------------------------------- header ---

/**
 * The name over the door, as the sidebar shows it.
 *
 * The platform's wordmark is SKY in the logo's blue and WAY in its orange,
 * with the wide tracking that makes it recognisable -- the gradient the app
 * paints across SKY cannot survive a mail client, so the blue is solid. A
 * reseller gets what their sidebar gives them: their initial in a square of
 * their colour, and their name beside it.
 */
function wordmark(brand) {
  if (brand.platform) {
    // Two colours, split where the name splits: between its words, or down
    // the middle of a single one, the way SKY and WAY are in the logo.
    const name = brand.name.trim().toUpperCase();
    const space = name.indexOf(' ');
    const cut = space > 0 ? space : Math.ceil(name.length / 2);
    const first = escapeHtml(name.slice(0, cut));
    const rest = escapeHtml(name.slice(cut));
    return `<span style="font-size:19px;font-weight:600;letter-spacing:.18em;white-space:nowrap"><span style="color:${COLORS.brand}">${first}</span><span style="color:${COLORS.accent}">${rest}</span></span>`;
  }
  const initial = escapeHtml((brand.name.trim()[0] || '?').toUpperCase());
  return table(
    `<tr>
      <td style="width:30px;height:30px;border-radius:8px;background:${brand.color};color:#ffffff;font-size:15px;font-weight:700;text-align:center;vertical-align:middle;line-height:30px">${initial}</td>
      <td style="padding-left:10px;font-size:17px;font-weight:600;color:${COLORS.text};white-space:nowrap">${escapeHtml(brand.name)}</td>
    </tr>`,
  );
}

/**
 * The rule under every page title in the app -- blue, cyan, orange -- as
 * three cells, since a gradient will not render. A reseller's rule is their
 * colour alone, the way their sidebar is.
 */
function brandRule(brand) {
  const cells = brand.platform
    ? [COLORS.brand500, COLORS.cyan, COLORS.accent]
    : [brand.color];
  const width = `${Math.round(100 / cells.length)}%`;
  return table(
    `<tr>${cells.map((c) => `<td style="height:4px;width:${width};background:${c};font-size:0;line-height:0">&nbsp;</td>`).join('')}</tr>`,
    'width="100%" style="border-radius:12px 12px 0 0;overflow:hidden"',
  );
}

// ------------------------------------------------------------------- page ---

/**
 * The whole message.
 *
 * `eyebrow` is the small capitals above the title that say what kind of
 * message this is before the title says what it is about ("Voicemail",
 * "Quote"). `preheader` is the line a phone shows after the subject, hidden
 * in the body itself. `context`, top right, names whose phone system this
 * concerns when the reader has more than one. `footer` explains why they
 * are receiving it; the brand's support contact follows automatically.
 */
export function renderEmail({
  brand = PLATFORM_BRAND,
  subject = '',
  preheader = '',
  eyebrow = '',
  title,
  context = '',
  body,
  footer = '',
  tone = null,
}) {
  const eyebrowHtml = eyebrow
    ? `<div style="font-size:11px;font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:${tone ? (TONES[tone] ?? TONES.neutral).fg : COLORS.muted};margin-bottom:6px">${escapeHtml(eyebrow)}</div>`
    : '';
  const support = [
    brand.support_email
      ? `<a href="mailto:${escapeHtml(brand.support_email)}" style="color:${COLORS.muted};text-decoration:underline">${escapeHtml(brand.support_email)}</a>`
      : '',
    brand.support_phone ? escapeHtml(brand.support_phone) : '',
  ]
    .filter(Boolean)
    .join(' &middot; ');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(subject || title)}</title>
</head>
<body style="margin:0;padding:0;background:${COLORS.surface};-webkit-text-size-adjust:100%">
${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;font-size:1px;line-height:1px">${escapeHtml(preheader)}${'&nbsp;&zwnj;'.repeat(30)}</div>` : ''}
${table(
  `<tr><td align="center" style="padding:32px 16px 40px">
    ${table(
      `<tr><td style="padding:0 6px 16px">
        ${table(
          `<tr>
            <td style="vertical-align:middle">${wordmark(brand)}</td>
            <td style="vertical-align:middle;text-align:right;font-size:12px;color:${COLORS.muted}">${escapeHtml(context)}</td>
          </tr>`,
          'width="100%"',
        )}
      </td></tr>
      <tr><td>
        ${table(
          `<tr><td style="padding:0">${brandRule(brand)}</td></tr>
           <tr><td style="padding:26px 32px 30px;font-family:${FONT}">
             ${eyebrowHtml}
             <h1 style="margin:0 0 16px;font-size:21px;line-height:1.3;font-weight:600;letter-spacing:-.01em;color:${COLORS.text}">${escapeHtml(title)}</h1>
             ${body}
           </td></tr>`,
          `width="100%" style="background:${COLORS.card};border:1px solid ${COLORS.border};border-radius:12px;border-collapse:separate"`,
        )}
      </td></tr>
      <tr><td style="padding:18px 8px 0;font-size:12px;line-height:1.6;color:${COLORS.muted};text-align:center">
        ${footer ? `<div>${footer}</div>` : ''}
        <div style="margin-top:${footer ? 6 : 0}px">${escapeHtml(brand.name)}${support ? ` &middot; ${support}` : ''}</div>
      </td></tr>`,
      `width="600" style="width:100%;max-width:600px;font-family:${FONT}"`,
    )}
  </td></tr>`,
  'width="100%" style="background:' + COLORS.surface + '"',
)}
</body>
</html>`;
}
