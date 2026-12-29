/** What opens under the extension's button. All it does is ask the worker, but for the two things only a press here may do: read which site this is, and ask the browser to allow it. */
const $ = (id) => document.getElementById(id);
const local = chrome.storage.local;
const { pretty } = self.CallingNumbers;
const send = (message) => chrome.runtime.sendMessage(message);
const say = (text, bad = false) => {
  $('status').textContent = text ?? '';
  $('status').className = bad ? 'bad' : '';
};
$('name').textContent = chrome.runtime.getManifest().name;

let tab = null;
let site = null;

async function draw() {
  const had = await local.get(['token', 'person', 'account', 'phones', 'phone', 'notices', 'recent', 'ended', 'portal']);
  $('connected').hidden = !had.token;
  $('connect').hidden = Boolean(had.token);
  $('who').textContent = had.token ? `${had.person}, ${had.account}` : 'This browser is not connected to a phone system.';
  if (!had.token && had.ended) say(had.ended, true);
  if (!had.token) return;

  const phones = had.phones ?? [];
  $('with').hidden = phones.length < 2;
  $('phone').replaceChildren(new Option('Whichever phone is on', ''), ...phones.map((p) => new Option(new Set(phones.map((o) => o.line)).size > 1 ? `${p.label}, line ${p.line}` : p.label, p.id, false, p.id === had.phone)));
  if (!phones.length) say('No phone is set up for you, so there is nothing to ring.', true);
  $('notices').checked = Boolean(had.notices);

  $('recent').hidden = !had.recent?.length;
  $('calls').replaceChildren(...(had.recent ?? []).map(({ number, at }) => {
    const again = Object.assign(document.createElement('button'), { className: 'plain', textContent: pretty(number) });
    again.addEventListener('click', () => call(number));
    const when = Object.assign(document.createElement('span'), { className: 'quiet', textContent: new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) });
    const row = Object.assign(document.createElement('li'), { className: 'row' });
    row.append(again, when);
    return row;
  }));

  // The address of the page in front, which the browser tells only because the button was pressed. Its host is shown here and goes nowhere.
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let url = null;
  try { url = new URL(tab?.url ?? ''); } catch { /* a page of the browser's own */ }
  const usable = Boolean(url && /^https?:$/.test(url.protocol));
  const portal = usable && url.origin === had.portal;
  site = usable && !portal ? `${url.origin}/*` : null;
  $('site').textContent = portal ? 'In the portal, press the button beside a number.' : usable ? url.host : 'The browser lets no extension onto this page.';
  $('once').hidden = $('always-label').hidden = !site;
  $('always').checked = Boolean(site && await chrome.permissions.contains({ origins: [site] }));
}

async function call(number) {
  say(`Calling ${pretty(number)}…`);
  const said = await send({ call: number });
  say(said.text, !said.ok);
  draw();
}

$('call').addEventListener('submit', (e) => {
  e.preventDefault();
  if ($('number').value.trim()) call($('number').value);
});
$('connect').addEventListener('click', () => { chrome.tabs.create({ url: 'connect.html' }); close(); });
$('clear').addEventListener('click', async () => { await local.remove('recent'); draw(); });
$('phone').addEventListener('change', () => local.set({ phone: Number($('phone').value) || null }));
$('notices').addEventListener('change', () => send({ notices: $('notices').checked }));

$('once').addEventListener('click', async () => {
  try {
    const target = { tabId: tab.id, allFrames: true };
    await chrome.scripting.insertCSS({ target, files: ['page.css'] });
    await chrome.scripting.executeScript({ target, files: ['numbers.js', 'page.js'] });
    say('The numbers on this page are underlined now. Press one to call it.');
  } catch {
    say('The browser lets no extension onto this page.', true);
  }
});

$('always').addEventListener('change', async () => {
  if (!$('always').checked) {
    await chrome.permissions.remove({ origins: [site] });
    say('Off for this site. It stops when the page is loaded again.');
    return draw();
  }
  // The browser's own question closes this window, so the worker goes on from there (permissions.onAdded).
  chrome.storage.session.set({ wanted: tab.id });
  const yes = await chrome.permissions.request({ origins: [site] }).catch(() => false);
  if (yes) say('On for this site, now and whenever you open it.');
  else chrome.storage.session.remove('wanted');
  draw();
});

$('disconnect').addEventListener('click', async () => {
  const said = await send({ disconnect: true });
  await draw();
  say(said.text || 'Disconnected. Its key is no longer worth anything.', Boolean(said.text));
});

chrome.storage.session.onChanged.addListener(({ status }) => { if (status?.newValue) say(status.newValue.text); });
draw().then(async () => {
  const { status } = await chrome.storage.session.get('status');
  if (status?.at > Date.now() - 30_000) say(status.text);
  // Phones come and go, and whoever it belongs to may have been renamed.
  const { token } = await local.get('token');
  if (token) await send({ refresh: true });
  if (token) draw();
});
