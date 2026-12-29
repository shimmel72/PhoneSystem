/**
 * On a page the person switched this on for, and on no other: numbers in the
 * text are underlined and can be pressed, and a `tel:` link calls.
 *
 * The page is read here and what is read stays here. The one thing that leaves
 * is the number a person pressed, to the worker and from there to their portal:
 * not the page, its address or its title, nor any number they did not press.
 *
 * Nothing in the page is changed. The underline is painted over the text (the
 * browser's own "highlights"), so a page that watches or saves its text finds it
 * as it was. A press goes to the page as well, as without this.
 *
 * What the page does by itself is not a press: `isTrusted` is only there for a
 * person's own click.
 */
(() => {
  if (self.callingExtensionHere) return;
  self.callingExtensionHere = true;

  const { numberInLink, numbersIn, pretty } = self.CallingNumbers;
  const NAME = 'calling-extension-numbers';
  const MOST_TEXTS = 5000;
  /** Where a number is something to type, to press or to run, and nobody's to underline. */
  const LEAVE = 'a,button,input,textarea,select,option,script,style,noscript,code,svg,[contenteditable]:not([contenteditable="false"]),[role="button"],[role="textbox"]';

  let ranges = [];
  let bubble = null;

  // ---------------------------------------------------- the underlines ---

  function look() {
    const found = [];
    const walk = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
    for (let n = 0; n < MOST_TEXTS && walk.nextNode(); n += 1) {
      const text = walk.currentNode;
      if (text.length < 8 || text.length > 20_000 || !/\d{3}/.test(text.data) || text.parentElement?.closest(LEAVE)) continue;
      for (const { index, length, number } of numbersIn(text.data)) {
        const range = new StaticRange({ startContainer: text, startOffset: index, endContainer: text, endOffset: index + length });
        found.push({ range, number });
      }
    }
    ranges = found;
    if (found.length) CSS.highlights.set(NAME, new Highlight(...found.map((f) => f.range)));
    else CSS.highlights.delete(NAME);
  }

  // Looked at again when the page changes, and the less often the longer a look
  // takes, so that a page that changes all the time does not get slow.
  let waiting = 0;
  let took = 0;
  function lookSoon() {
    if (waiting) return;
    waiting = setTimeout(() => {
      waiting = 0;
      if (document.hidden) return;
      const before = performance.now();
      look();
      took = performance.now() - before;
    }, Math.max(500, took * 30));
  }
  look();
  new MutationObserver(lookSoon).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  document.addEventListener('visibilitychange', () => document.hidden || lookSoon());

  /** The number under the pointer, by where it is on the screen. */
  function numberAt(x, y) {
    for (const { range, number } of ranges) {
      if (!range.startContainer.isConnected || range.endOffset > range.startContainer.length) continue;
      const live = document.createRange();
      live.setStart(range.startContainer, range.startOffset);
      live.setEnd(range.endContainer, range.endOffset);
      for (const r of live.getClientRects()) {
        // Still what it was: the page may have written over it since.
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return numbersIn(live.toString())[0]?.number === number ? number : null;
      }
    }
    return null;
  }

  // ------------------------------------------------------- a press ---

  document.addEventListener('click', (e) => {
    if (!e.isTrusted || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const path = e.composedPath();
    if (bubble && path.includes(bubble.host)) return;
    close();
    const link = path.find((el) => el instanceof Element && el.matches('a[href]'));
    if (link) {
      const at = /^tel:/i.test(link.getAttribute('href').trim()) && numberInLink(link.getAttribute('href').trim());
      // 911 and everything else that is not called from here stays what it was: a link the browser opens.
      if (!at) return;
      e.preventDefault();
      call(at.number, link.getBoundingClientRect(), at.extension);
      return;
    }
    if (path[0] instanceof Element && path[0].closest(LEAVE)) return;
    // Marking text ends with a click too.
    if (String(getSelection())) return;
    const number = numberAt(e.clientX, e.clientY);
    if (number) ask(number, { left: e.clientX, bottom: e.clientY + 8, top: e.clientY - 8 });
  }, true);

  async function call(number, where, extension = '') {
    const key = extension ? ` Key in ${extension} when they answer.` : '';
    show(where, `Calling ${pretty(number)}…`);
    try {
      const said = await chrome.runtime.sendMessage({ call: number });
      say(`${said?.text ?? 'It could not be placed.'}${said?.ok ? key : ''}`);
    } catch {
      // The extension was updated or taken away since this page was opened.
      say('Reload this page to call from it.');
    }
  }
  chrome.runtime.onMessage.addListener((m) => { if (m?.said) say(m.said); });

  // ----------------------------------------------- what is shown for it ---

  const STYLE = `
    :host { all: initial; }
    div { position: fixed; box-sizing: border-box; max-width: min(20rem, calc(100vw - 16px)); padding: 6px; border-radius: 10px;
      font: 14px/1.4 system-ui, sans-serif; color: #0f172a; background: #fff; border: 1px solid #cbd5e1; box-shadow: 0 6px 20px rgb(0 0 0 / .2); }
    p { margin: 4px 6px; }
    button { all: unset; box-sizing: border-box; cursor: pointer; padding: 7px 12px; border-radius: 7px; color: #fff; background: #1d4ed8; font-weight: 600; }
    button:hover { background: #1e40af; }
    button:focus-visible { outline: 2px solid #1d4ed8; outline-offset: 2px; }
    @media (prefers-color-scheme: dark) { div { color: #f5f5f5; background: #171717; border-color: #525252; } }
    @media (pointer: coarse) { button { padding: 12px 16px; } }`;

  function show(where, text) {
    close();
    const host = document.createElement('calling-extension');
    // Closed, and above everything the page has: the page neither reads it nor lies over it.
    const root = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(STYLE);
    root.adoptedStyleSheets = [sheet];
    const box = document.createElement('div');
    box.setAttribute('role', 'status');
    root.append(box);
    document.documentElement.append(host);
    host.popover = 'manual';
    host.showPopover();
    bubble = { host, box, where, timer: 0 };
    if (text) say(text);
    return box;
  }

  function place() {
    const { box, where } = bubble;
    const { width, height } = box.getBoundingClientRect();
    const under = where.bottom + 6 + height <= innerHeight;
    box.style.left = `${Math.max(8, Math.min(where.left, innerWidth - width - 8))}px`;
    box.style.top = `${Math.max(8, under ? where.bottom + 6 : where.top - height - 6)}px`;
  }

  function ask(number, where) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = `Call ${pretty(number)}`;
    button.addEventListener('click', (e) => { if (e.isTrusted) call(number, where); });
    show(where).append(button);
    place();
  }

  function say(text) {
    if (!bubble) return;
    const line = document.createElement('p');
    line.textContent = text;
    bubble.box.replaceChildren(line);
    place();
    clearTimeout(bubble.timer);
    bubble.timer = setTimeout(close, 12_000);
  }

  function close() {
    if (!bubble) return;
    clearTimeout(bubble.timer);
    bubble.host.remove();
    bubble = null;
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); }, true);
  addEventListener('scroll', () => { if (bubble && !bubble.timer) close(); }, { capture: true, passive: true });
})();
