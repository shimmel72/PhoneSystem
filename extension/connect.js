/** Connects this browser: a code from the portal goes in, and the key it is good for is put away. In a page of its own, because the browser's question about the address closes a popup. */
const $ = (id) => document.getElementById(id);
const say = (text, bad = false) => {
  $('status').textContent = text;
  $('status').className = bad ? 'bad' : '';
};
const HERE = /^(localhost|127\.0\.0\.1)$/;

/** The portal's address, however much of it was copied. Never one that anybody on the way could read. */
function addressOf(typed) {
  const url = new URL(/^[a-z]+:\/\//i.test(typed) ? typed : `https://${typed}`);
  if (url.protocol === 'https:' || (url.protocol === 'http:' && HERE.test(url.hostname))) return url.origin;
  throw new Error('no');
}

/** "Chrome on Windows", so that a person knows it again in the portal's list. */
function thisBrowser() {
  const about = navigator.userAgentData;
  const brand = about?.brands.map((b) => b.brand).filter((b) => !/not.?a.?brand|^chromium$/i.test(b)).pop()?.replace(/^(Google|Microsoft) /, '') ?? 'Chromium';
  return `${brand} on ${about?.platform || 'a computer'}`;
}

$('address').value = self.PORTAL.address;

async function connected() {
  const { token, person, notices, ended } = await chrome.storage.local.get(['token', 'person', 'notices', 'ended']);
  $('form').hidden = Boolean(token);
  $('done').hidden = !token;
  if (token) say(`This browser is connected, for ${person}.`);
  else say(ended ?? '', true);
  $('notices').checked = Boolean(notices);
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  let portal;
  try {
    portal = addressOf($('address').value.trim());
  } catch {
    return say('That is not the address of a portal. It starts with https://.', true);
  }
  // Asked straight from the press, or the browser does not ask.
  if (!await chrome.permissions.request({ origins: [`${portal}/*`] }).catch(() => false)) {
    return say('Without that, this browser cannot reach your portal. Press Connect again and allow it.', true);
  }
  const button = $('form').querySelector('button');
  button.disabled = true;
  say('Connecting…');
  try {
    const res = await fetch(`${portal}/api/click/connect`, {
      method: 'POST', credentials: 'omit', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: $('code').value, name: thisBrowser() }), signal: AbortSignal.timeout(20_000),
    }).catch(() => { throw new Error('Nothing answered at that address. Look at how it is written.'); });
    const { data, error } = await res.json().catch(() => ({}));
    if (!res.ok || !data?.token) throw new Error(typeof error === 'string' ? error : 'There is no portal at that address, or it does not offer this yet.');
    await chrome.storage.local.set({
      portal, token: data.token, person: data.person, account: data.account, phones: data.phones, phone: null, notices: false, ended: '',
    });
    $('code').value = '';
    await chrome.runtime.sendMessage({ connected: true });
    connected();
  } catch (err) {
    say(err.message, true);
  }
  button.disabled = false;
});
$('notices').addEventListener('change', () => chrome.runtime.sendMessage({ notices: $('notices').checked }));
// Ended in the portal, or by the popup, while this is open.
chrome.storage.local.onChanged.addListener(({ token }) => { if (token && !token.newValue) connected(); });
connected();
