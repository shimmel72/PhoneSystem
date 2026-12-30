/**
 * The tab of the Teams app. It holds a key of the same kind as the browser
 * extension's (server/src/lib/calling-browsers.js), made with a code from the
 * portal, and uses it for the same few things: who it is for, a call from one
 * of that person's own phones, how that call went, and who is ringing them.
 * Everything else here refuses it.
 *
 * The key is kept in this page's own storage, which is this portal's inside
 * Teams and no one else's. Where Teams or the browser does not keep it, the
 * person types a new code. The page has no sound: a call happens on the
 * person's own phone, and leaving the tab ends nothing.
 */
(() => {
  const $ = (id) => document.getElementById(id);
  const { numberToCall, asksFirst, pretty } = self.CallingNumbers;
  const KEPT = 'teams-tab';
  const RECENT = 20;

  // ------------------------------------------------------------ storage ---

  let memory = {};
  let keeps = true;
  function kept() {
    try {
      return JSON.parse(localStorage.getItem(KEPT) || '{}') || {};
    } catch {
      keeps = false;
      return memory;
    }
  }
  function keep(changes) {
    const now = { ...kept(), ...changes };
    memory = now;
    try {
      localStorage.setItem(KEPT, JSON.stringify(now));
    } catch {
      keeps = false;
    }
    return now;
  }

  const say = (text, bad = false) => {
    $('status').textContent = text ?? '';
    $('status').className = bad ? 'bad' : '';
  };

  // ------------------------------------------------------------- Teams ---

  /**
   * Teams wants to hear from the page, or it shows an error in its place. Its
   * colours are followed; outside Teams, the person's own setting is.
   */
  function theme(name) {
    document.documentElement.classList.remove('default', 'dark', 'contrast');
    if (['default', 'dark', 'contrast'].includes(name)) document.documentElement.classList.add(name);
  }
  if (window.parent !== window && self.microsoftTeams) {
    const { app } = self.microsoftTeams;
    app.initialize()
      .then(() => app.getContext())
      .then((context) => {
        theme(context?.app?.theme);
        app.registerOnThemeChangeHandler(theme);
      })
      .catch(() => { /* Opened inside something that is not Teams: the page works all the same. */ });
  }

  // ------------------------------------------------------------ portal ---

  /** Asks the portal with the key. Throws an Error with words to show; `ended` where the key opens nothing any more. */
  async function ask(path, { method = 'GET', body } = {}) {
    const { token } = kept();
    if (!token) throw Object.assign(new Error('Connect this tab first.'), { ended: true });
    let res;
    try {
      res = await fetch(`/api/click${path}`, {
        method,
        credentials: 'omit',
        cache: 'no-store',
        headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error('Your phone system cannot be reached right now. Dial on your phone instead.');
    }
    const answer = await res.json().catch(() => ({}));
    if (res.ok) return answer.data;
    const said = typeof answer.error === 'string' ? answer.error : `Your phone system answered with an error (${res.status}).`;
    if (res.status === 401) forget(said, token);
    throw Object.assign(new Error(said), { ended: res.status === 401 });
  }

  /** Lets go of the key. `why` where it was not the person who did it here. */
  function forget(why = '', unless = null) {
    if (unless && kept().token !== unless) return;
    stopListening();
    keep({ token: '', person: '', account: '', phones: [], phone: null, ended: why });
    draw();
    if (why) say(why, true);
  }

  // ---------------------------------------------------------- drawing ---

  function draw() {
    const had = kept();
    $('connect').hidden = Boolean(had.token);
    $('connected').hidden = !had.token;
    $('who').textContent = had.token ? `${had.person}, ${had.account}` : 'Not connected to a phone yet.';
    if (!had.token) return;
    const phones = had.phones ?? [];
    $('with').hidden = phones.length < 2;
    const lines = new Set(phones.map((p) => p.line)).size;
    $('phone').replaceChildren(
      new Option('Whichever phone is on', ''),
      ...phones.map((p) => new Option(lines > 1 ? `${p.label}, line ${p.line}` : p.label, p.id, false, p.id === had.phone)),
    );
    const recent = had.recent ?? [];
    $('recent').hidden = !recent.length;
    $('calls').replaceChildren(...recent.map(({ number, at }) => {
      const again = Object.assign(document.createElement('button'), { type: 'button', className: 'plain', textContent: pretty(number) });
      again.setAttribute('aria-label', `Call ${pretty(number)} again`);
      again.addEventListener('click', () => press(number));
      const when = Object.assign(document.createElement('span'), {
        className: 'quiet', textContent: new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }),
      });
      const row = Object.assign(document.createElement('li'), { className: 'row' });
      row.append(again, when);
      return row;
    }));
  }

  // ------------------------------------------------------------ calls ---

  const wait = (ms) => new Promise((done) => { setTimeout(done, ms); });

  function remember(number) {
    const { recent = [] } = kept();
    keep({ recent: [{ number, at: Date.now() }, ...recent.filter((r) => r.number !== number)].slice(0, RECENT) });
  }

  async function call(number) {
    say(`Calling ${pretty(number)}…`);
    try {
      const { phone } = kept();
      const placed = await ask('/call', { method: 'POST', body: { to: number, ...(phone ? { device_id: phone } : {}) } });
      remember(number);
      draw();
      say(placed.message, placed.success === false);
      if (placed.call_id && placed.state === 'ringing') follow(placed.call_id, number);
    } catch (err) {
      say(err.message, true);
    }
  }

  /** What became of it, while the person's own phone rings, which it does for 25 seconds. */
  async function follow(id, number) {
    const until = Date.now() + 40_000;
    while (Date.now() < until) {
      await wait(1500);
      try {
        const now = await ask(`/call/${encodeURIComponent(id)}`);
        if (now.state === 'ringing') continue;
        return say(now.state === 'answered' ? `Calling ${pretty(number)} on your phone.` : now.message, now.state !== 'answered');
      } catch {
        return; // It rings all the same, and they hear it.
      }
    }
  }

  let asking = null;
  /** A number abroad, or one the caller pays extra for, is asked about first: what was pasted is not always what was meant. */
  function press(number) {
    $('ask').hidden = true;
    if (!asksFirst(number)) return call(number);
    asking = number;
    $('ask-text').textContent = `${pretty(number)} is abroad or costs extra. Call it?`;
    $('ask').hidden = false;
    $('ask-yes').focus();
  }
  $('ask-yes').addEventListener('click', () => {
    $('ask').hidden = true;
    if (asking) call(asking);
    asking = null;
  });
  $('ask-no').addEventListener('click', () => {
    $('ask').hidden = true;
    asking = null;
    say('Not called.');
  });

  $('call').addEventListener('submit', (e) => {
    e.preventDefault();
    const typed = $('number').value.trim();
    if (!typed) return;
    const number = numberToCall(typed);
    if (!number) return say('Enter a whole number, with its area code. Dial 911 and other short numbers on the phone itself.', true);
    press(number);
  });
  $('phone').addEventListener('change', () => keep({ phone: Number($('phone').value) || null }));
  $('clear').addEventListener('click', () => { keep({ recent: [] }); draw(); });

  // -------------------------------------------------------- connecting ---

  $('connect').addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = $('connect').querySelector('button');
    button.disabled = true;
    say('Connecting…');
    try {
      const res = await fetch('/api/click/connect', {
        method: 'POST', credentials: 'omit', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: $('code').value, name: 'Microsoft Teams' }), signal: AbortSignal.timeout(20_000),
      }).catch(() => { throw new Error('Your phone system cannot be reached right now. Try again in a minute.'); });
      const { data, error } = await res.json().catch(() => ({}));
      if (!res.ok || !data?.token) throw new Error(typeof error === 'string' ? error : 'That did not work. Ask for a new code.');
      keep({ token: data.token, person: data.person, account: data.account, phones: data.phones, phone: null, ended: '' });
      $('code').value = '';
      draw();
      say(keeps ? `Connected, for ${data.person}.` : `Connected, for ${data.person}. Teams does not let this tab keep it, so you will need a new code next time.`);
      listen();
    } catch (err) {
      say(err.message, true);
    }
    button.disabled = false;
  });

  $('disconnect').addEventListener('click', async () => {
    // Ended at the portal first. If that cannot be, it is thrown away here all the same.
    const told = await ask('/me', { method: 'DELETE' }).then(() => true, (err) => Boolean(err.ended));
    forget();
    say(told ? 'Disconnected. Its key is no longer worth anything.' : 'Your phone system could not be told. End it there as well, under your settings.', !told);
  });

  // --------------------------------------------------- who is calling ---

  let stop = null;
  let failed = 0;
  let again = null;
  const rings = new Map();

  function stopListening() {
    clearTimeout(again);
    stop?.abort();
    stop = null;
    rings.clear();
    showRings();
  }

  function showRings() {
    $('ringing').hidden = !rings.size;
    $('rings').replaceChildren(...[...rings.values()].map((r) => {
      const contact = r.contacts?.length === 1 ? r.contacts[0] : null;
      const number = /\d{3}/.test(r.number ?? '') ? (r.direction === 'internal' ? r.number : pretty(r.number)) : '';
      const name = contact?.name || r.name;
      const item = document.createElement('li');
      item.append(Object.assign(document.createElement('strong'), { textContent: name || number || 'Hidden number' }));
      const more = [name && number, contact?.company, `your line ${r.line}${r.via ? `, through ${r.via.name}` : ''}`].filter(Boolean).join(' · ');
      item.append(Object.assign(document.createElement('span'), { textContent: more }));
      if (contact && /^https:\/\//.test(contact.link)) {
        const open = Object.assign(document.createElement('a'), { href: contact.link, target: '_blank', rel: 'noopener', textContent: ` Open in ${contact.service}` });
        item.append(open);
      }
      return item;
    }));
  }

  function heard(event, data) {
    if (event === 'hello') failed = 0;
    if (event === 'ring') {
      rings.clear();
      for (const r of data.ringing ?? []) rings.set(`${r.call} ${r.line}`, r);
      showRings();
    } else if (event === 'ring.contact') {
      const r = rings.get(`${data.call} ${data.line}`);
      if (r) {
        r.contacts = data.contacts;
        showRings();
      }
    }
  }

  /** Open while the tab is: who is ringing this person, as it happens. Reopened after a fault, more slowly each time. */
  async function listen() {
    const { token } = kept();
    if (!token || stop) return;
    const mine = new AbortController();
    stop = mine;
    let quiet;
    const alive = () => {
      clearTimeout(quiet);
      // The portal says something every twenty seconds. After a minute of nothing the line is dead.
      quiet = setTimeout(() => mine.abort(), 60_000);
    };
    failed += 1;
    try {
      alive();
      const res = await fetch('/api/click/stream', { credentials: 'omit', cache: 'no-store', signal: mine.signal, headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' } });
      if (res.status === 401) return forget((await res.json().catch(() => ({}))).error || 'This tab is not connected any more.', token);
      if (!res.ok) return;
      let rest = '';
      for await (const piece of res.body.pipeThrough(new TextDecoderStream())) {
        alive();
        const parts = (rest + piece).split('\n\n');
        rest = parts.pop();
        for (const part of parts) {
          const event = /^event: (.*)$/m.exec(part)?.[1];
          const data = /^data: (.*)$/m.exec(part)?.[1];
          if (event && data) heard(event, JSON.parse(data));
        }
      }
    } catch { /* gone: looked at again below */ } finally {
      clearTimeout(quiet);
      if (stop === mine) stop = null;
      rings.clear();
      showRings();
    }
    if (kept().token) again = setTimeout(listen, Math.min(1000 * 3 ** Math.min(failed, 4), 120_000));
  }

  // ------------------------------------------------------------ start ---

  draw();
  const { token, ended } = kept();
  if (!token && ended) say(ended, true);
  if (token) {
    // Phones come and go, and whoever it belongs to may have been renamed.
    ask('/me').then(({ person, account, phones }) => {
      const { phone } = kept();
      keep({ person, account, phones, phone: phones.some((p) => p.id === phone) ? phone : null });
      draw();
    }, (err) => say(err.message, true));
    listen();
  }
})();
