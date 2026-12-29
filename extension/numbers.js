/**
 * Which writing is a telephone number, and which number may be called from
 * here. Used by the pages, by the worker and by the extension's own windows.
 *
 * The server decides again and has the last word (outsideNumber in
 * server/src/lib/click-call.js). This is so that nothing is offered that would
 * be refused, 911 above all: it is dialled on the phone in front of a person,
 * and never from here, in whatever form it is written.
 */
(() => {
  /** Area code and exchange as they are given out, so that neither is ever 911. */
  const AT_HOME = /^1?[2-9](?!11)\d\d[2-9](?!11)\d{6}$/;
  const worldwide = (d) => (d.startsWith('1') ? d.length === 11 && AT_HOME.test(d) : /^[2-9]\d{7,14}$/.test(d));

  /** The number to call, or null. Only a whole telephone number is one. */
  function numberToCall(text) {
    // The (0) of +44 (0)20 is for those who dial it from within that country.
    const typed = String(text ?? '').trim().replace(/^(\+\d{1,3}[ .-]?)\(0\)/, '$1');
    if (!/^\+?[\d\s().\u2010-\u2015-]+$/.test(typed)) return null;
    const digits = typed.replace(/\D/g, '');
    if (typed.startsWith('+')) return worldwide(digits) ? `+${digits}` : null;
    if (AT_HOME.test(digits)) return digits;
    return digits.startsWith('011') && worldwide(digits.slice(3)) ? digits : null;
  }

  /** What a `tel:` link calls, with the extension to key in, if it names one; or null. */
  function numberInLink(href) {
    let said;
    try {
      said = decodeURIComponent(/^tel:(?:\/\/)?(.*)$/i.exec(String(href ?? '').trim())?.[1] ?? '');
    } catch {
      return null;
    }
    // A number that only means something within somebody's own system.
    if (/;phone-context=/i.test(said) && !said.startsWith('+')) return null;
    const [, main, rest] = /^([^;,pwx]*)(.*)$/i.exec(said.replace(/\bext\.?/i, 'x')) ?? [];
    const number = numberToCall(main);
    if (!number) return null;
    const extension = /^(?:;x=|x\.?|[,pw]+)\s*(\d{1,8})/i.exec(rest)?.[1] ?? '';
    return { number, extension };
  }

  /**
   * Numbers written the way people write them. Digits that stand together
   * without a + are left alone: an order, a card or an account number looks the
   * same. Neither a date nor a card in groups of four has this shape, and what
   * goes on in digits before or after is part of something longer.
   */
  const WRITTEN = /(?<![\w.+$€£#/=-]|\d[ .-])(?:\+\d{1,3}(?:[ .-]?\(?\d{1,4}\)?){2,5}|(?:1[ .-]?)?(?:\(\d{3}\) ?|\d{3}[ .-])\d{3}[ .-]\d{4})(?!(?!x\d)[\w/=]|[ .-]?\d)/gi;

  /** Every number to call in a piece of text: where it starts, how long it is and what it calls. */
  function numbersIn(text) {
    const found = [];
    for (const m of String(text).matchAll(WRITTEN)) {
      const number = numberToCall(m[0]);
      if (number) found.push({ index: m.index, length: m[0].length, number });
    }
    return found;
  }

  /** In what a person marked by hand: that, if it is one, or the only one in it. */
  function numberInSelection(text) {
    const whole = numberToCall(text);
    if (whole) return whole;
    const all = new Set(numbersIn(text).map((n) => n.number));
    return all.size === 1 ? [...all][0] : null;
  }

  /** Behind +1 like a number at home, and billed as a call abroad; and numbers the caller pays extra for. */
  const FAR = new Set('242 246 264 268 284 345 441 473 649 658 664 721 758 767 784 809 829 849 868 869 876 900'.split(' '));
  const home = (number) => /^(?:\+?1|0111)?([2-9]\d\d)\d{7}$/.exec(number)?.[1] ?? '';

  /** Whether to ask first: a page can say anything of a number, and these can cost a lot. */
  const asksFirst = (number) => !home(number) || FAR.has(home(number));

  function pretty(number) {
    const d = number.replace(/\D/g, '');
    return home(number) ? `(${d.slice(-10, -7)}) ${d.slice(-7, -4)}-${d.slice(-4)}` : number;
  }

  self.CallingNumbers = { numberToCall, numberInLink, numbersIn, numberInSelection, asksFirst, pretty };
})();
