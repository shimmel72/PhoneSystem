#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Writes every email the portal sends, rendered with sample data, as HTML
 * files you can open in a browser.
 *
 *   npm run email-preview                 -> ./email-previews/
 *   npm run email-preview -- --out /tmp/x
 *
 * Nothing is sent and nothing is read from the database: the templates are
 * composed from plain data (server/src/services/email-templates.js), and
 * the samples are in email-samples.js beside them. Set PUBLIC_BASE_URL to
 * see the links as they would really be. The Email templates page in the
 * portal shows the same set, in a reseller's brand if you pick one.
 */

const args = process.argv.slice(2);
const outArg = args.includes('--out') ? args[args.indexOf('--out') + 1] : 'email-previews';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(outArg);

const { renderSamples } = await import(path.join(root, 'server', 'src', 'services', 'email-samples.js'));
const { escapeHtml } = await import(path.join(root, 'server', 'src', 'lib', 'email-layout.js'));

fs.mkdirSync(out, { recursive: true });
const samples = renderSamples();

for (const s of samples) {
  fs.writeFileSync(path.join(out, `${s.slug}.html`), s.html);
  fs.writeFileSync(path.join(out, `${s.slug}.txt`), `To: ${s.to}\nSubject: ${s.subject}\n\n${s.text}`);
}

// An index that shows them all on one page, each in its own frame, so the
// set can be looked over without opening fourteen tabs.
const cards = samples
  .map(
    (s) => `<section>
  <h2>${escapeHtml(s.title)} <small>${escapeHtml(s.slug)}.html</small></h2>
  <p><b>To:</b> ${escapeHtml(s.audience)} &middot; <b>When:</b> ${escapeHtml(s.when)}</p>
  <p><b>Subject:</b> ${escapeHtml(s.subject)}${s.attachments.length ? ` &middot; <b>Attached:</b> ${s.attachments.map(escapeHtml).join(', ')}` : ''}</p>
  <iframe src="${s.slug}.html" title="${escapeHtml(s.title)}"></iframe>
</section>`,
  )
  .join('\n');

fs.writeFileSync(
  path.join(out, 'index.html'),
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Email templates</title>
<style>
  body{font-family:Inter,ui-sans-serif,system-ui,sans-serif;background:#f7f7f6;color:#0f172a;margin:0;padding:24px}
  h1{font-size:22px;margin:0 0 4px} .lead{color:#64748b;margin:0 0 24px}
  section{margin:0 0 36px} h2{font-size:16px;margin:0 0 6px} h2 small{color:#94a3b8;font-weight:400;font-size:12px;margin-left:8px}
  p{margin:0 0 6px;font-size:13px;color:#334155}
  iframe{width:100%;max-width:720px;height:760px;border:1px solid #e2e8f0;border-radius:12px;background:#f7f7f6;margin-top:8px}
</style></head><body>
<h1>Email templates</h1>
<p class="lead">${samples.length} messages, rendered with sample data. Each is also written beside this file as HTML and as the plain-text part.</p>
${cards}
</body></html>`,
);

console.log(`Wrote ${samples.length} templates to ${out}. Open ${path.join(out, 'index.html')} in a browser.`);
