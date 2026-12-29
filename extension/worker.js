/**
 * The part of the extension that holds the key, and the only one that uses it.
 *
 * The key places calls from one person's own phones and hears who rings them.
 * It is kept where the pages a person visits cannot reach it, and goes to their
 * own portal and nowhere else. A page may ask for one thing, a call to a number,
 * and is looked at as if it lied (`fromPage`).
 *
 * The browser stops this script after half a minute without anything to do, and
 * starts it again when something happens. So nothing is remembered in a variable
 * that has to be there later: what lasts is in `storage.local`, and what is only
 * for now in `storage.session`, which is gone when the browser is closed.
 */
importScripts('numbers.js', 'portal.js');

const { numberToCall, numberInSelection, asksFirst, pretty } = self.CallingNumbers;
const local = chrome.storage.local;
const session = chrome.storage.session;
// Not for the scripts on the pages, which run beside whatever the page runs.
local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

const NAME = chrome.runtime.getManifest().name;
const RECENT = 5;

// ------------------------------------------------------------ the portal ---

/** Asks the portal. Throws an Error with words to show; `ended` where the key opens nothing any more. */
async function ask(path, { method = 'GET', body } = {}) {
  const { portal, token } = await local.get(['portal', 'token']);
  if (!token) throw Object.assign(new Error('Connect this browser to your phone system first. Press the extension’s button.'), { ended: true });
  let res;
  try {
    res = await fetch(`${portal}/api/click${path}`, {
      method,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error('Your phone system cannot be reached from here right now. Dial on your phone instead.');
  }
  const answer = await res.json().catch(() => ({}));
  if (res.ok) return answer.data;
  const said = typeof answer.error === 'string' ? answer.error : `Your phone system answered with an error (${res.status}).`;
  if (res.status === 401) await forget(said, token);
  throw Object.assign(new Error(said), { ended: res.status === 401 });
}

/** Lets go of the key and all that came with it. `why` where it was not the person who did it here. */
async function forget(why = '', unless = null) {
  const { portal, token } = await local.get(['portal', 'token']);
  // Somebody connected anew while the old key was being refused.
  if (unless && token !== unless) return;
  hangUp?.();
  await local.set({ ended: why });
  await local.remove(['token', 'person', 'account', 'phones', 'phone', 'recent']);
  await session.clear();
  await clearRings();
  await chrome.action.setBadgeText({ text: why ? '!' : '' });
  if (!why && portal) await chrome.permissions.remove({ origins: [`${portal}/*`] }).catch(() => {});
  await onSites();
}

// ------------------------------------------------------------- calls ---

const wait = (ms) => new Promise((done) => { setTimeout(done, ms); });

/** Tells whoever asked for a call: the page it was asked on, or a notice of the browser's own. The popup reads `status`. */
async function tell(text, from) {
  await session.set({ status: { text, at: Date.now() } });
  if (from?.tab) await chrome.tabs.sendMessage(from.tab, { said: text }, { frameId: from.frame }).catch(() => {});
  else if (from?.notice) await chrome.notifications.create('call', { type: 'basic', iconUrl: 'icons/128.png', title: NAME, message: text });
}

async function remember(number) {
  const { recent = [] } = await local.get('recent');
  await local.set({ recent: [{ number, at: Date.now() }, ...recent.filter((r) => r.number !== number)].slice(0, RECENT) });
}

/** Places a call. The person's own phone rings first, and nothing is dialled until they pick it up. */
async function call(number, from) {
  try {
    const { phone } = await local.get('phone');
    const placed = await ask('/call', { method: 'POST', body: { to: number, ...(phone ? { device_id: phone } : {}) } });
    await remember(number);
    await session.set({ status: { text: placed.message, at: Date.now() } });
    if (from?.notice) await tell(placed.message, from);
    if (placed.call_id && placed.state === 'ringing') follow(placed, number, from);
    return { ok: placed.success !== false, text: placed.message };
  } catch (err) {
    if (from?.notice) await tell(err.message, from);
    else await session.set({ status: { text: err.message, at: Date.now() } });
    return { ok: false, text: err.message };
  }
}

/** Asks what became of it while the phone rings, which it does for 25 seconds. */
async function follow({ call_id: id }, number, from) {
  const until = Date.now() + 40_000;
  while (Date.now() < until) {
    await wait(1500);
    try {
      const now = await ask(`/call/${encodeURIComponent(id)}`);
      if (now.state === 'ringing') continue;
      await tell(now.state === 'answered' ? `Calling ${pretty(number)} on your phone.` : now.message, from);
    } catch { /* it rings all the same, and they hear it */ }
    if (from?.notice) setTimeout(() => chrome.notifications.clear('call'), 8000);
    return;
  }
}

/**
 * A number that somebody pressed. One that can cost a lot is asked about first,
 * in a window of the extension's own: what a page writes over a number is not
 * always the number.
 */
async function press(number, from) {
  if (!asksFirst(number)) return call(number, from);
  const id = crypto.randomUUID();
  await session.set({ asking: { id, number, at: Date.now() } });
  await chrome.windows.create({ url: `confirm.html#${id}`, type: 'popup', width: 420, height: 320 });
  return { ok: false, text: `${pretty(number)} is abroad or costs extra. Say yes in the window that opened, and it is called.` };
}

/** From a script on a page. It can ask for a call and nothing else, and is not believed. */
async function fromPage(message, sender) {
  const number = numberToCall(message?.call);
  if (!number) return { ok: false, text: 'That number is not called from here.' };
  return press(number, { tab: sender.tab?.id, frame: sender.frameId });
}

const OWN = {
  call: ({ call: typed }) => {
    const number = numberToCall(typed);
    return number ? press(number) : { ok: false, text: 'Enter a whole number, with its area code. Dial 911 and other short numbers on the phone itself.' };
  },
  yes: async ({ yes }) => {
    const { asking } = await session.get('asking');
    if (asking?.id !== yes || asking.at < Date.now() - 300_000) return { ok: false, text: 'That was a while ago. Press the number again.' };
    await session.remove('asking');
    return call(asking.number);
  },
  connected: async () => {
    await chrome.action.setBadgeText({ text: '' });
    await onSites();
    stay();
    return { ok: true };
  },
  refresh: async () => {
    const { person, account, phones } = await ask('/me');
    const { phone } = await local.get('phone');
    await local.set({ person, account, phones, phone: phones.some((p) => p.id === phone) ? phone : null });
    return { ok: true };
  },
  notices: async ({ notices }) => {
    await local.set({ notices: Boolean(notices) });
    if (notices) stay();
    else {
      hangUp?.();
      await clearRings();
    }
    return { ok: true };
  },
  disconnect: async () => {
    // Ended there first. If that cannot be, it is thrown away here all the same.
    const told = await ask('/me', { method: 'DELETE' }).then(() => true, (err) => Boolean(err.ended));
    await forget();
    return { ok: true, text: told ? '' : 'Your phone system could not be told. End this browser there as well, under Settings.' };
  },
};

chrome.runtime.onMessage.addListener((message, sender, answer) => {
  if (sender.id !== chrome.runtime.id || !message) return false;
  // A page's script says the page's address here, never the extension's own.
  const own = sender.url?.startsWith(chrome.runtime.getURL(''));
  const doing = own ? OWN[Object.keys(message)[0]]?.(message) : fromPage(message, sender);
  Promise.resolve(doing).then((said) => answer(said ?? { ok: false }), (err) => answer({ ok: false, text: err.message }));
  return true;
});

// ----------------------------------------------- the right mouse button ---

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({ id: 'call', title: 'Call "%s"', contexts: ['selection'] });
  chrome.contextMenus.create({ id: 'link', title: 'Call this number', contexts: ['link'], targetUrlPatterns: ['tel:*'] }, () => void chrome.runtime.lastError);
  await onSites();
  if (reason === 'install' && !(await local.get('token')).token) chrome.tabs.create({ url: 'connect.html' });
});

chrome.contextMenus.onClicked.addListener((info) => {
  const number = info.menuItemId === 'link' ? self.CallingNumbers.numberInLink(info.linkUrl)?.number : numberInSelection(info.selectionText);
  if (number) return void press(number, { notice: true });
  tell('There is no whole telephone number in that. Dial 911 and other short numbers on the phone itself.', { notice: true });
});

// ------------------------------------------- the sites it is switched on for ---

/**
 * Runs on the sites a person said yes to and on no other. The list is what the
 * browser itself says was allowed, so taking a site away in the browser's own
 * settings is as good as doing it here.
 */
let sorting = Promise.resolve();
function onSites() {
  sorting = sorting.then(async () => {
    const [{ origins = [] }, { portal, token }] = [await chrome.permissions.getAll(), await local.get(['portal', 'token'])];
    const sites = token ? origins.filter((o) => o !== `${portal}/*`) : [];
    await chrome.scripting.unregisterContentScripts({ ids: ['pages'] }).catch(() => {});
    if (sites.length) {
      await chrome.scripting.registerContentScripts([
        { id: 'pages', matches: sites, js: ['numbers.js', 'page.js'], css: ['page.css'], allFrames: true, runAt: 'document_idle' },
      ]);
    }
  }).catch((err) => console.error(`The sites could not be set: ${err.message}`));
  return sorting;
}
chrome.permissions.onRemoved.addListener(onSites);
chrome.permissions.onAdded.addListener(async () => {
  await onSites();
  // The popup is gone by now: the browser's own question took its place.
  const { wanted } = await session.get('wanted');
  await session.remove('wanted');
  if (wanted) await showOn(wanted).catch(() => {});
});

async function showOn(tabId) {
  const target = { tabId, allFrames: true };
  await chrome.scripting.insertCSS({ target, files: ['page.css'] });
  await chrome.scripting.executeScript({ target, files: ['numbers.js', 'page.js'] });
}

// ------------------------------------------------------- who is calling ---

let open = null;
let hangUp = null;
let failed = 0;

/** Keeps the connection open while it is wanted. Called whenever there is a reason to look. */
async function stay() {
  if (open) return;
  const mine = {};
  open = mine;
  try {
    const { portal, token, notices } = await local.get(['portal', 'token', 'notices']);
    if (!token || !notices) return;
    await listen(portal, token);
  } catch { /* gone, or it never was: the clock below looks again */ } finally {
    if (open === mine) open = null;
    await clearRings();
  }
  const { token, notices } = await local.get(['token', 'notices']);
  if (token && notices && failed < 3) setTimeout(stay, 1000 * 3 ** failed);
}

async function listen(portal, token) {
  const stop = new AbortController();
  hangUp = () => stop.abort();
  // The portal says something every twenty seconds. After a minute of nothing the line is dead.
  let quiet;
  const heard = () => {
    clearTimeout(quiet);
    quiet = setTimeout(hangUp, 60_000);
  };
  failed += 1;
  try {
    heard();
    const res = await fetch(`${portal}/api/click/stream`, {
      credentials: 'omit', cache: 'no-store', redirect: 'error', signal: stop.signal, headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
    });
    if (res.status === 401) return await forget((await res.json().catch(() => ({}))).error || 'This browser is not connected any more.', token);
    if (!res.ok) return;
    let rest = '';
    for await (const piece of res.body.pipeThrough(new TextDecoderStream())) {
      heard();
      // Asking the browser for something is what counts as being busy; hearing something is not.
      await session.set({ heard: Date.now() });
      const parts = (rest + piece).split('\n\n');
      rest = parts.pop();
      for (const part of parts) {
        const event = /^event: (.*)$/m.exec(part)?.[1];
        const data = /^data: (.*)$/m.exec(part)?.[1];
        if (event === 'hello') failed = 0;
        if (event && data) await happened(event, JSON.parse(data));
      }
    }
  } finally {
    clearTimeout(quiet);
    hangUp = null;
  }
}

const idOf = (r) => `ring ${r.call} ${r.line}`;

async function happened(event, data) {
  if (event === 'ring') {
    const { rings = {} } = await session.get('rings');
    const now = Object.fromEntries(data.ringing.map((r) => [idOf(r), r]));
    await session.set({ rings: now });
    for (const id of Object.keys(rings)) if (!now[id]) await chrome.notifications.clear(id);
    for (const [id, r] of Object.entries(now)) if (!rings[id]) await chrome.notifications.create(id, notice(r));
  } else if (event === 'ring.contact') {
    const { rings = {} } = await session.get('rings');
    const r = rings[idOf(data)];
    if (!r) return;
    r.contacts = data.contacts;
    await session.set({ rings });
    await chrome.notifications.update(idOf(r), notice(r));
  }
}

/** The one place in their own system to open, if there is exactly one. */
const linkOf = (r) => (r.contacts?.length === 1 && /^https:\/\//.test(r.contacts[0].link) ? r.contacts[0] : null);

function notice(r) {
  const contact = r.contacts?.length === 1 ? r.contacts[0] : null;
  const number = /\d{3}/.test(r.number) ? (r.direction === 'internal' ? r.number : pretty(r.number)) : '';
  const name = contact?.name || r.name;
  return {
    type: 'basic',
    iconUrl: 'icons/128.png',
    title: name || number || 'Hidden number',
    message: [name && number, contact?.company, !contact && r.contacts?.length > 1 && r.contacts.map((c) => c.name).filter(Boolean).join(', ')].filter(Boolean).join('\n')
      || (r.direction === 'internal' ? 'A colleague is calling' : 'Is calling you'),
    contextMessage: `Your line ${r.line}${r.via ? `, through ${r.via.name}` : ''}`,
    // It stays while the phone rings and goes when it stops; the phone makes the sound.
    requireInteraction: true,
    silent: true,
    priority: 2,
    buttons: linkOf(r) ? [{ title: `Open in ${linkOf(r).service}` }] : [],
  };
}

async function clearRings() {
  const { rings = {} } = await session.get('rings');
  await session.remove('rings');
  for (const id of Object.keys(rings)) await chrome.notifications.clear(id);
}

chrome.notifications.onButtonClicked.addListener(async (id) => {
  const { rings = {} } = await session.get('rings');
  const link = rings[id] && linkOf(rings[id]);
  if (link) chrome.tabs.create({ url: link.link });
});

// Once a minute, for a computer that slept or a connection that went.
chrome.alarms.onAlarm.addListener(() => { failed = Math.min(failed, 2); stay(); });
chrome.runtime.onStartup.addListener(() => stay());
chrome.alarms.get('stay').then((a) => a ?? chrome.alarms.create('stay', { periodInMinutes: 1 }));
stay();
