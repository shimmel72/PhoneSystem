const TOKEN_KEY = 'phonesystem.token';

export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (t: string | null) => {
  if (!t) return localStorage.removeItem(TOKEN_KEY);
  localStorage.setItem(TOKEN_KEY, t);
  carryOnWith(t);
};

/**
 * The "don't ask me for a code on this browser" token.
 *
 * Kept separate from the session token and deliberately *not* cleared on sign
 * out -- that is the whole feature. Signing out and back in on your own laptop
 * should not mean typing a code again; what should is thirty days passing, and
 * the server decides that.
 *
 * It is not a credential on its own: it is sent with the password at sign-in
 * and opens nothing by itself. Somebody who reads it out of this browser's
 * storage still needs the password, which is exactly what they would need if
 * they had stolen the phone with the authenticator app on it.
 */
const DEVICE_KEY = 'phonesystem.device';

export const getDeviceToken = () => localStorage.getItem(DEVICE_KEY);
export const setDeviceToken = (t: string | null) =>
  t ? localStorage.setItem(DEVICE_KEY, t) : localStorage.removeItem(DEVICE_KEY);

/**
 * Which customer somebody was working in. Read and written by lib/tenant.tsx.
 *
 * The key lives here, beside the other things this browser remembers about a
 * session, so that signing out can forget it without auth.tsx having to import
 * the tenant module -- which imports auth.tsx, and a cycle between the two is
 * a bug waiting for a bundler to reorder something.
 *
 * What is stored carries *who* stored it. localStorage does not end when a
 * session does, and a bare tenant id here meant one reseller signing out and
 * another signing in on the same machine landed inside the first one's
 * customer. See the note in lib/tenant.tsx.
 */
export const WORKING_IN_KEY = 'phonesystem.workingin';

/**
 * Which reseller the platform operator is inside. Read and written by
 * lib/reseller.tsx; read here to send it on every request, so the server
 * narrows every list to that reseller's book rather than each screen
 * remembering to filter. Per tab, like the customer selection, and keyed by
 * who made it.
 */
export const VIEWING_RESELLER_KEY = 'phonesystem.reseller';

/** The header the server reads it from; see server/src/middleware/scope.js. */
const VIEWING_RESELLER_HEADER = 'x-reseller';

function viewingResellerHeader(): Record<string, string> {
  try {
    const raw = sessionStorage.getItem(VIEWING_RESELLER_KEY);
    if (!raw) return {};
    const id = Number(JSON.parse(raw)?.id);
    return Number.isInteger(id) && id > 0 ? { [VIEWING_RESELLER_HEADER]: String(id) } : {};
  } catch {
    return {};
  }
}

export function forgetTenantSelection() {
  try {
    sessionStorage.removeItem(WORKING_IN_KEY);
    sessionStorage.removeItem(VIEWING_RESELLER_KEY);
    // Where this used to live, and where a browser that has not been reloaded
    // since the change still has one sitting.
    localStorage.removeItem(WORKING_IN_KEY);
    // The keys that replaced. Somebody who has used the portal before has one
    // of these sitting in their browser, holding a selection made under the
    // old rules -- unkeyed, and therefore everybody's.
    localStorage.removeItem('phonesystem.tenant');
    localStorage.removeItem('phonesystem.entered');
  } catch {
    // A browser with storage blocked has nothing to forget.
  }
}

export class ApiError extends Error {
  status: number;
  details?: Record<string, string>;
  constructor(status: number, message: string, details?: Record<string, string>) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/**
 * A failure that says nothing about the request: the server, or the way to
 * it, was not there.
 *
 * A 5xx is the server failing or a proxy answering for a server that is not
 * up; a rejected fetch is no connection at all. Neither is an answer to what
 * was asked, and both are what a deploy looks like from a browser that was
 * open through it. Everything else -- 401, 403, 404, 422 -- is an answer, and
 * asking again would get the same one.
 *
 * Two things decide on this: whether a query is retried, and whether a
 * session is let go of. Both used to treat every failure alike, so a portal
 * restarting behind nginx signed everybody out and painted every tile red
 * before it had finished starting.
 */
export function isTransient(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 0 || err.status >= 500;
  // fetch itself threw: nothing reached a server.
  return err instanceof TypeError || (err as { name?: string })?.name === 'TypeError';
}

/**
 * ---------------------------------------------------------------------------
 * When the session is over
 * ---------------------------------------------------------------------------
 *
 * The page goes to the sign-in page, which stops the browser phone: it lives
 * in this page. So a call to 911, or one that may be 911 ringing back, keeps
 * the page where it is until the people on it hang up, whoever or whatever
 * ended the session. Then it goes.
 *
 * Two more things keep it when the session only ran out, or was signed out in
 * another tab: an ordinary call, and the half hour after a 911 call in which
 * the dispatcher may ring back. They do not when somebody ended the session, or
 * pressed Sign out here.
 *
 * What the phone is doing is asked at the moment it matters rather than kept
 * here, so there is no copy that could be behind.
 */
export type PhoneBusy = '911' | 'call' | 'callback';
const ONLY_911: PhoneBusy[] = ['911'];
const ANYTHING: PhoneBusy[] = ['911', 'call', 'callback'];

let phone: () => PhoneBusy[] = () => [];
let over = false;
let afterwards: { leave: () => void; keeps: PhoneBusy[] } | null = null;
const told = new Set<() => void>();
/** The session this page is showing. Other tabs share the stored one, and may take it away or change it. */
let mine = typeof localStorage === 'undefined' ? null : getToken();
/** The one it was opened with, as against one from the sign-in form on it. */
const openedWith = mine;

/**
 * The session this page asks with: its own, whatever another tab has stored
 * since. That one may be another person's, or have only the password behind it,
 * and what the server says of it says nothing about this page. A page that was
 * signed out and has stayed for its phone asks with nothing.
 */
export const pageToken = () => mine ?? (over ? null : getToken());

const kept = (by: PhoneBusy[]) => phone().some((what) => by.includes(what));
const tell = () => told.forEach((listener) => listener());
const signInPage = () => location.pathname.startsWith('/login');

export const phoneBusy = (what: PhoneBusy) => phone().includes(what);
/** The page has only stayed for its phone, or is on its way out. */
export const sessionOver = () => over;
export function onSessionOver(listener: () => void) {
  told.add(listener);
  return () => void told.delete(listener);
}
/** Whether 911 can still ring this page back once the call that is up is over. */
export const staysForRingBack = () => !over || Boolean(afterwards?.keeps.includes('callback'));

/**
 * Keeps the page where it is: for a 911 call, with true, or for whatever the
 * browser phone answers when it is asked.
 */
export function holdPage(by: boolean | (() => PhoneBusy[])) {
  phone = typeof by === 'function' ? by : () => (by ? ONLY_911 : []);
  leaveIfOver();
}

/**
 * Leaves the page: at once, or where something on its phone keeps it, when that
 * is over. Says whether it was at once.
 */
export function leavePage(leave: () => void, keeps: PhoneBusy[] = ONLY_911): boolean {
  over = true;
  if (kept(keeps)) {
    // Somebody ending the session after it ran out counts. The other way round
    // changes nothing.
    if (!afterwards || keeps.length <= afterwards.keeps.length) afterwards = { leave, keeps };
    tell();
    return false;
  }
  afterwards = null;
  leave();
  return true;
}

/** Called when a call ends, and when the time for ringing back is up. */
export function leaveIfOver() {
  const next = afterwards;
  if (!next || kept(next.keeps)) return;
  // Not in the same breath: the browser phone still has its question up for
  // whoever leaves during a call, and would ask it of a call that is over.
  setTimeout(() => {
    if (afterwards === next) leavePage(next.leave, next.keeps);
  }, 0);
}

/** To the sign-in page, whatever the phone is doing. For a person who pressed the button. */
export const goToSignIn = () => {
  location.href = '/login';
};

// The browser's Back button can bring such a page back as it was left.
if (typeof window !== 'undefined') {
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && over) goToSignIn();
  });
}

/** Ended by somebody, rather than by time. Nobody can go on using the page, asked for or not. */
const ENDED_BY_SOMEBODY = ['revoked', 'password_changed', 'mfa_reset', 'gone', 'disabled', 'closed', 'portal_off'];

/** `why` is what the server calls it; see `unauthorised` in server/src/lib/http.js. */
export function endSession(why = '') {
  if (!signInPage()) leavePage(goToSignIn, ENDED_BY_SOMEBODY.includes(why) ? ONLY_911 : ANYTHING);
}

/**
 * Signed out on this page. On the server at once, so that the session ends
 * rather than the token merely being forgotten here. Best effort: a failed call
 * must not leave somebody looking at a console they pressed "sign out" on.
 */
export function forgetSession() {
  if (mine) api('/auth/logout', { method: 'POST' }).catch(() => {});
  // Never the session that has since been stored from another tab.
  if (mine && getToken() === mine) setToken(null);
  mine = null;
}

/** The page is somebody's again, or the sign-in form's: nothing is left of the session that ended. */
export function startAfresh() {
  afterwards = null;
  if (!over) return;
  over = false;
  tell();
}
function carryOnWith(token: string) {
  mine = token;
  forgetWhyEnded();
  startAfresh();
}
/** Signed in all the way here: this is the stored session, also where another tab took it away meanwhile. */
export const keepSession = () => {
  if (mine) setToken(mine);
};
/** False once a half-finished sign-in here has been refused for good, and the password is asked for again. */
export const hasSession = () => mine !== null;

/** Who a session belongs to. Read for comparing only; the server decides what it opens. */
export function accountOf(token: string | null) {
  try {
    const { actor, sub } = JSON.parse(atob(token!.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return `${actor}:${sub}`;
  } catch {
    return '';
  }
}

/**
 * Whether a session stored by another tab is a whole one. With the password
 * alone it opens nothing, and neither does one that still has to be given a
 * password of its own (pages/MyPhone.tsx), which is a 403.
 */
async function signedInWith(token: string) {
  try {
    const res = await fetch('/api/softphone', { headers: { authorization: `Bearer ${token}`, 'x-background': '1' } });
    return res.status !== 401 && res.status !== 403 && res.status < 500;
  } catch {
    return false;
  }
}

/**
 * The stored session was changed by another tab.
 *
 * The same person's new one is carried on with, once it is signed in all the
 * way: they changed their password, or signed in again. Somebody else's is not,
 * because this page would show one person, and hold their phone, while acting as
 * another. Taken away, the server is asked why: signed out ends this page too,
 * and a session that only sat idle leaves it alone, as in the tab that noticed.
 */
export async function sessionChangedElsewhere() {
  const now = getToken();
  if (now === mine || !mine) return;
  if (now) {
    if (!accountOf(now) || accountOf(now) !== accountOf(mine)) endSession('signed_out');
    else if ((await signedInWith(now)) && getToken() === now && mine) carryOnWith(now);
    return;
  }
  if (over) return;
  try {
    await api('/auth/me', { background: true });
    // The server had not heard of it yet, but it was taken away.
    endSession('signed_out');
  } catch {
    // api() has acted on the reason, if there was one to act on.
  }
}

/**
 * Asks the server about this page's session, and acts on the answer. Of a route
 * that needs the second step of signing in: /auth/me answers without it.
 */
export async function askAboutSession(options: Options = {}): Promise<void> {
  if (getToken()) await sessionChangedElsewhere();
  // api() has acted on a refusal by the time it gets here.
  if (!over || options.background) await api('/softphone', options).catch(() => undefined);
}

/**
 * Whether the person at this page is signed in, asked before the browser phone
 * calls anybody but 911 for them: the phone is on the switch and would go on
 * working without. No answer counts as yes, so that a portal that is restarting
 * does not stop the phones.
 */
export async function stillSignedIn(): Promise<boolean> {
  if (!over) await Promise.race([askAboutSession(), new Promise((r) => setTimeout(r, 3000))]);
  return !over;
}

/**
 * Why the server ended the session, for the sign-in page to say: that page is
 * loaded afresh, and an empty form tells somebody whose login was switched off
 * to type the same password again. For this tab, and read once.
 */
const ENDED_KEY = 'phonesystem.ended';
const keepWhyEnded = (message: unknown) => {
  try {
    if (typeof message === 'string' && message) sessionStorage.setItem(ENDED_KEY, message.slice(0, 300));
  } catch {
    // Storage is blocked: the form comes without the sentence.
  }
};
export const whyEnded = () => {
  try {
    return sessionStorage.getItem(ENDED_KEY) ?? '';
  } catch {
    return '';
  }
};
const forgetWhyEnded = () => {
  try {
    sessionStorage.removeItem(ENDED_KEY);
  } catch {
    // Nothing was kept.
  }
};
/**
 * The sign-in form has the sentence on it. A page that is on its way out draws
 * that form too, for as long as the sign-in page takes to load, and must leave
 * the sentence for the one that stays.
 */
export const saidWhyEnded = () => {
  if (!over) forgetWhyEnded();
};

const isOver = () =>
  new ApiError(
    401,
    phoneBusy('call') || phoneBusy('911')
      ? 'Your session has ended. You can sign in again when this call is over.'
      : 'Your session has expired. Sign in again to continue.',
  );

type Options = {
  method?: string;
  body?: unknown;
  raw?: boolean;
  envelope?: boolean;
  /**
   * Asked by the page itself, on a timer, wherever the portal is open.
   *
   * The server does not take it as somebody using the portal, so it does not
   * put off the automatic sign-out. And a session that ran out does not send
   * the browser to the sign-in page: nobody clicked anything, and somebody may
   * be waiting for a call on the browser phone. The next thing the person does
   * takes them there. One that was signed out or that somebody ended does. Ask
   * with `untilSignedOut` as the interval.
   */
  background?: boolean;
  /**
   * The first thing a page asks, before it has shown anybody anything: is the
   * session it found in this browser still one.
   *
   * There is no phone on such a page and nothing to leave, so where the answer
   * is no it is simply a page nobody is signed in on, and goes on as one. A
   * welcome or reset-password link opens as it would in a new browser, and
   * any other address comes to the sign-in form by itself.
   */
  opening?: boolean;
};

/** For `refetchInterval`: every so often, until the answer is that the session is over. */
export const untilSignedOut = (ms: number) => (query: { state: { error: unknown } }) =>
  query.state.error instanceof ApiError && query.state.error.status === 401 ? false : ms;

/**
 * Words for a refusal that arrived without any.
 *
 * The API says what was wrong in its own sentence almost every time. When it
 * does not -- a proxy answering for a server that is down, a body that was
 * not JSON -- the status is all there is, and "Request failed (502)" hands a
 * number to somebody who has no use for one.
 */
export function refused(status: number): string {
  if (status === 401) return 'Your session has expired. Sign in again to continue.';
  if (status === 403) return 'You do not have permission to do that.';
  if (status === 404) return 'That no longer exists.';
  if (status === 413) return 'That is too large to send.';
  if (status === 429) return 'Too many requests. Wait a moment and try again.';
  if (status >= 500) return 'The server could not complete that. Try again in a moment.';
  return `The request was refused (${status}).`;
}

/**
 * Single entry point for the API. Attaches the bearer token, unwraps the
 * `{ data }` envelope, and turns error payloads into ApiError so forms can
 * show field-level messages.
 *
 * ---------------------------------------------------------------------------
 * `envelope: true` whenever the response carries anything beside `data`
 * ---------------------------------------------------------------------------
 *
 * The unwrapping is a convenience that becomes a trap the moment an endpoint
 * answers `{ data, ...extras }` -- `/auth/sessions` with its limits,
 * `/auth/devices` with its days, `/devices/codecs` with its default. Without
 * `envelope: true` this returns `payload.data`, so the extras are gone and
 * `result.data` is undefined.
 *
 * That reads as an empty list rather than as an error, which is why four
 * screens sat blank for months: the compliance report, the codec picker, and
 * both the sessions and remembered-browsers sections of Settings. Nothing
 * threw, nothing logged, and the type annotation said `{ data: T }` at every
 * one of them -- TypeScript believed the shape it was told, because the
 * unwrapping happens at runtime.
 *
 * So: if the endpoint returns more than `data`, ask for the envelope. If it
 * returns only `data`, do not.
 */
export async function api<T = any>(path: string, options: Options = {}): Promise<T> {
  const { method = 'GET', body, raw, envelope, background, opening } = options;
  // The page is only still here for its call. Another person may have signed in
  // in another tab since, and nothing may be asked in their name.
  if (over && !background) throw isOver();
  const token = pageToken();

  const res = await fetch(`/api${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(background ? { 'x-background': '1' } : {}),
      ...viewingResellerHeader(),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  // A login or an account that was switched off is a 403, and says so.
  if ((res.status === 401 || res.status === 403) && !path.startsWith('/auth/login')) {
    const refusal = await res.clone().json().catch(() => ({}));
    if (res.status === 401 || ENDED_BY_SOMEBODY.includes(refusal.session)) {
      const said = new ApiError(res.status, refusal.error || refused(res.status));
      // A mistyped code or password: the session is as it was, and the server's
      // own words say what was wrong.
      if (refusal.session === 'kept') throw said;
      // About the session before the one this page is showing now.
      if (token && token !== mine) throw said;
      if (background && ![...ENDED_BY_SOMEBODY, 'signed_out'].includes(refusal.session)) throw said;
      // The same person may be signed in again from another tab. Then the page
      // goes on with that session.
      if (getToken()) await sessionChangedElsewhere();
      if (token && token !== mine) throw said;
      // Not one that another tab has stored.
      if (getToken() === token) setToken(null);
      // The sign-in form starts again, with nothing. So does a page that has
      // only just been opened.
      if (signInPage() || opening) mine = null;
      // The first one refused says why. The ones after it were sent with nothing.
      // On the sign-in page too, where the page was opened with a session that is
      // over. What becomes of a sign-in begun there, its form says.
      if (token && (!signInPage() || (token === openedWith && !over))) keepWhyEnded(refusal.error);
      if (opening) throw said;
      endSession(refusal.session);
      throw isOver();
    }
  }

  if (raw) {
    if (!res.ok) throw new ApiError(res.status, await res.text());
    return (await res.text()) as T;
  }

  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(res.status, payload.error || refused(res.status), payload.details);
  }
  if (envelope) return payload as T;
  return (payload.data !== undefined ? payload.data : payload) as T;
}

/**
 * A list endpoint that pages, keeping the envelope instead of unwrapping it.
 *
 * api() returns `payload.data`, which is right for almost everything and
 * silently loses `total` for the handful of endpoints that report one. Asking
 * for the rows and then counting them gives the size of the page -- so the
 * footer says "1-50 of 50" on a list of nine thousand, which is worse than
 * saying nothing.
 */
export async function apiPage<T = any>(
  path: string,
): Promise<{ data: T[]; total: number; limit: number; offset: number }> {
  const payload = await api<any>(path, { envelope: true });
  const rows: T[] = Array.isArray(payload) ? payload : (payload?.data ?? []);
  return {
    data: rows,
    // An endpoint that does not report one is not paging on the server, so
    // what came back is all there is.
    total: typeof payload?.total === 'number' ? payload.total : rows.length,
    limit: payload?.limit ?? rows.length,
    offset: payload?.offset ?? 0,
  };
}

/**
 * Saves a file from an authenticated endpoint.
 *
 * A plain link cannot do this: the browser navigates to it with no
 * Authorization header, and every one of these endpoints answers 401 to a
 * request that carries no session. So it is fetched, turned into a blob and
 * handed to a synthetic link.
 *
 * The file name comes from the server's own content-disposition when it sends
 * one -- a config file has to be named what the phone will ask for, and a
 * name invented here would be a second place that rule lives.
 */
export async function download(path: string, fallbackName: string) {
  const { blob, named } = await fetchFile(path);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = named || fallbackName;
  a.click();
  URL.revokeObjectURL(url);
}

/** The bytes of a file from an authenticated endpoint, and what the server called it. */
export async function fetchFile(path: string, { signal, background }: { signal?: AbortSignal; background?: boolean } = {}) {
  const res = await fetch(`/api${path}`, { headers: { ...who(), ...(background ? { 'x-background': '1' } : {}) }, signal });
  await orRefused(res);
  const disposition = res.headers.get('content-disposition') ?? '';
  return { blob: await res.blob(), named: /filename="([^"]+)"/.exec(disposition)?.[1] ?? '' };
}

/** Sends bytes as they are, where api() would send JSON. */
export async function sendBytes(path: string, body: Blob, signal?: AbortSignal) {
  if (over) throw isOver();
  await orRefused(await fetch(`/api${path}`, { method: 'PUT', headers: { ...who(), 'content-type': 'application/octet-stream' }, body, signal }));
}

const who = (): Record<string, string> => ({ ...(pageToken() ? { authorization: `Bearer ${pageToken()}` } : {}), ...viewingResellerHeader() });

async function orRefused(res: Response) {
  if (res.ok) return;
  const payload = await res.json().catch(() => ({}));
  throw new ApiError(res.status, payload.error || refused(res.status), payload.details);
}

/** Builds `?a=1&b=2`, skipping empty values. */
export function qs(params: Record<string, string | number | boolean | undefined | null>) {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    search.set(k, String(v));
  }
  const s = search.toString();
  return s ? `?${s}` : '';
}
