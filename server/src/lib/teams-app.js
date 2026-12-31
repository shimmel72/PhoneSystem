import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db/index.js';
import { HttpError } from './http.js';
import { zipFiles } from './zip.js';

/**
 * The app for Microsoft Teams: one tab, at /teams, where somebody types a
 * number and their own phone calls it. docs/teams.md.
 *
 * The tab is a key of the same kind as the browser extension's
 * (lib/calling-browsers.js), made with a code from the portal, and opens what
 * that opens and nothing else: a call from a phone of the person's own, and
 * who is ringing them. A call from the tab is the click to call every page of
 * the portal places (lib/click-call.js): never 911 or another short number,
 * never on a colleague's line, under the same limits.
 *
 * /teams is the one page of the portal that another site may show inside its
 * own, and only Microsoft's hosts for Teams and Office may (FRAMERS). Every
 * other address keeps refusing to be framed (middleware/throttle.js).
 *
 * Nothing of it is there until the platform's owner has registered this portal
 * in Microsoft Entra and switched it on (services/connectors/providers/microsoft.js):
 * the page does not open, the app cannot be downloaded and no page mentions it.
 *
 * The files of the page are in `teams/` at the top of the project, as they are
 * served: nothing is built and nothing is fetched from elsewhere. Microsoft's own
 * library for a page inside Teams is there, as Microsoft publishes it.
 */

export const TEAMS_DIR = path.resolve(import.meta.dirname, '../../../teams');

/**
 * Who may show the tab inside a page of theirs, from Microsoft's page on tabs
 * ("Requirements for building tabs", December 2026): Teams, the Microsoft 365
 * app and Outlook, and the one name all of them are moving to. Their test
 * hosts are left out.
 */
export const FRAMERS = [
  'https://teams.microsoft.com',
  'https://*.teams.microsoft.com',
  'https://*.cloud.microsoft',
  'https://*.microsoft365.com',
  'https://*.office.com',
  'https://outlook.office.com',
  'https://outlook.office365.com',
];

/** The registration of this portal in Microsoft Entra, where the owner has made it and switched it on; or null. */
export function teamsApp() {
  const app = db.prepare("SELECT client_id, client_secret, enabled FROM connector_apps WHERE provider = 'microsoft' AND tenant_id IS NULL").get();
  return app?.enabled && app.client_id && app.client_secret ? { id: app.client_id } : null;
}

const oneLine = (s, most) => String(s ?? '').replace(/[\p{C}\p{Z}]+/gu, ' ').trim().slice(0, most).trim();

/**
 * The Teams app as Teams takes it: a manifest and two pictures, in a zip file
 * an administrator of the customer's Teams uploads. `address` is the portal's,
 * which the tab is opened at.
 */
export function teamsAppZip({ name, address, color = '' }) {
  const app = teamsApp();
  if (!app) throw new HttpError(404, 'There is no app for Microsoft Teams on this portal.');
  let url;
  try {
    url = new URL(address);
  } catch {
    url = null;
  }
  // Teams opens nothing else, and the tab would be the address of somebody's laptop.
  if (url?.protocol !== 'https:' || url.port || url.pathname !== '/' || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname)) {
    throw new HttpError(409, 'Teams can only open the tab at the portal’s own https address, and this portal has not been told it. Ask your provider.');
  }
  const brand = oneLine(name, 30) || 'Calling';
  const home = url.origin;
  const manifest = {
    $schema: 'https://developer.microsoft.com/json-schemas/teams/v1.17/MicrosoftTeams.schema.json',
    manifestVersion: '1.17',
    version: '1.0.0',
    id: app.id,
    developer: { name: oneLine(name, 32) || url.hostname, websiteUrl: home, privacyUrl: home, termsOfUseUrl: home },
    name: { short: brand, full: oneLine(`${brand} calling`, 100) },
    description: {
      short: 'Call a number from your own phone, and see who is calling.',
      full:
        'Type a number and your own desk phone or app rings; pick it up, and the number is called, as if you had dialled it there. ' +
        'While the tab is open it also shows who is calling you. Your administrator gives you a code to connect it the first time. ' +
        'It never dials 911 or another emergency number: dial those on the phone itself.',
    },
    icons: { color: 'color.png', outline: 'outline.png' },
    accentColor: /^#[0-9a-f]{6}$/i.test(color) ? color : '#3B82F6',
    staticTabs: [{ entityId: 'calls', name: 'Calls', contentUrl: `${home}/teams`, websiteUrl: `${home}/teams`, scopes: ['personal'] }],
    validDomains: [url.hostname],
  };
  const word = brand.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return {
    name: `${word ? `${word}-` : ''}teams-app.zip`,
    data: zipFiles([
      { name: 'manifest.json', data: `${JSON.stringify(manifest, null, 2)}\n` },
      { name: 'color.png', data: fs.readFileSync(path.join(TEAMS_DIR, 'color.png')) },
      { name: 'outline.png', data: fs.readFileSync(path.join(TEAMS_DIR, 'outline.png')) },
    ]),
  };
}

/** Whether the files of the tab are on this server: an install from before them has none. */
export const tabFilesHere = () => fs.existsSync(path.join(TEAMS_DIR, 'tab.html'));
