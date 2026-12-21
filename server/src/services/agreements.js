import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The agreements in docs/legal, served to the platform operator.
 *
 * They are files in the repository rather than rows in the database: a
 * contract is edited by a lawyer in a text editor and reviewed in a diff,
 * and the version a customer signed is the one in the commit of that day.
 * The portal reads them from disk on each request, so an edit pulled by
 * update.sh is live without a restart.
 *
 * Only the named documents are served, by a fixed slug. The route
 * takes a slug, not a path, so nothing outside this list can be read
 * through it.
 */

export const LEGAL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'legal');

export const AGREEMENTS = [
  {
    slug: 'master-service-agreement',
    title: 'Master Service Agreement',
    audience: 'Customer',
    summary:
      'The signed master contract for a customer that wants one above its orders: multi-site accounts, ' +
      'professional services, purchasing rules. Orders, Statements of Work and an SLA sit under it.',
  },
  {
    slug: 'customer-service-agreement',
    title: 'Customer Service Agreement',
    audience: 'Customer',
    summary:
      'The terms an end customer accepts with an order or a quote. The 911 notice and acknowledgement, ' +
      'acceptable use, recording consent and data terms. Applies through the MSA as its service schedule.',
  },
  {
    slug: 'reseller-agreement-co-op',
    title: 'Reseller Agreement: Co-Op',
    audience: 'Reseller',
    summary:
      'The platform is the customer’s provider and bills the customer. The reseller sets the price, at or ' +
      'above its buy price, and is paid the difference on what is collected: monthly, once the minimum is owed.',
  },
  {
    slug: 'reseller-agreement-revenue-share',
    title: 'Reseller Agreement: Revenue Share',
    audience: 'Reseller',
    summary:
      'The platform is the customer’s provider. The reseller sells and is paid a share of what is ' +
      'collected. Customer relations, billing and every FCC and state obligation stay with the platform.',
  },
  {
    slug: 'reseller-agreement-wholesale',
    title: 'Reseller Agreement: Wholesale',
    audience: 'Reseller',
    summary:
      'The reseller is its customers’ provider. It contracts, bills, supports and carries the FCC and ' +
      'state compliance of a voice service provider, and buys the platform at wholesale.',
  },
  // Drafts with bracketed blanks. Listed here so the operator can read them;
  // nothing in the portal shows them to a customer, and the check every
  // published document goes through (placeholdersIn in services/legal.js)
  // refuses any text that still has a blank in it.
  {
    slug: 'privacy-policy',
    title: 'Privacy Policy',
    audience: 'Customer',
    summary: 'What the platform holds about customers, their users and callers, why, who it is shared with, how long it is kept, and CPNI.',
  },
  {
    slug: 'acceptable-use-policy',
    title: 'Acceptable Use Policy',
    audience: 'Customer',
    summary: 'What the service may not be used for: illegal robocalls, spoofing, unregistered texting, fraud, false 911 calls; and what happens if it is.',
  },
  {
    slug: 'business-associate-agreement',
    title: 'Business Associate Agreement (template)',
    audience: 'Customer',
    summary: 'For a customer that is a HIPAA covered entity: permitted uses, safeguards, breach reporting, subcontractors and return of PHI.',
  },
];

function fileFor(slug) {
  const meta = AGREEMENTS.find((a) => a.slug === slug);
  return meta ? { meta, file: path.join(LEGAL_DIR, `${slug}.md`) } : null;
}

/** Every agreement, with whether its file is present and when it last changed. */
export function listAgreements() {
  return AGREEMENTS.map((meta) => {
    let stat = null;
    try {
      stat = fs.statSync(path.join(LEGAL_DIR, `${meta.slug}.md`));
    } catch {
      stat = null;
    }
    return {
      ...meta,
      available: Boolean(stat),
      updated_at: stat ? stat.mtime.toISOString() : null,
      bytes: stat ? stat.size : 0,
    };
  });
}

/** One agreement's text, or null when the slug is not one of ours or the file is missing. */
export function readAgreement(slug) {
  const found = fileFor(String(slug ?? ''));
  if (!found) return null;
  let text;
  try {
    text = fs.readFileSync(found.file, 'utf8');
  } catch {
    return null;
  }
  return { ...found.meta, markdown: text, updated_at: fs.statSync(found.file).mtime.toISOString() };
}
