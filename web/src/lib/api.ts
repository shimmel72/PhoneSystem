const TOKEN_KEY = 'phonesystem.token';

export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (t: string | null) =>
  t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY);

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
 * Keeps the page where it is while a 911 call is up in it.
 *
 * A session that is over takes the browser to the sign-in page, and leaving
 * the page hangs up a call the browser phone is on. An administrator switching
 * somebody's web page off, an idle limit running out, or Sign out pressed by
 * whoever is at the desk, must not end a call to 911: the page stays until the
 * call is over, and goes then.
 */
let held = false;
let afterwards: (() => void) | null = null;
const toSignIn = () => {
  location.href = '/login';
};
export function holdPage(on: boolean) {
  held = on;
  if (on) return;
  const leave = afterwards;
  afterwards = null;
  // Not in the same breath: the browser phone still has its question up for
  // whoever leaves during a call, and would ask it of a call that is over.
  if (leave) setTimeout(() => leavePage(leave), 0);
}

/** Leaves the page: at once, or where a 911 call holds it, when that is over. Says whether it was at once. */
export function leavePage(leave: () => void): boolean {
  if (held) afterwards = leave;
  else leave();
  return !held;
}

/**
 * Why the server ended the session, for the sign-in page to say: that page is
 * loaded afresh, and an empty form tells somebody whose web page was switched
 * off to type the same password again. For this tab, and read once.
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
export const forgetWhyEnded = () => {
  try {
    sessionStorage.removeItem(ENDED_KEY);
  } catch {
    // Nothing was kept.
  }
};

type Options = { method?: string; body?: unknown; raw?: boolean; envelope?: boolean };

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
  const { method = 'GET', body, raw, envelope } = options;
  const token = getToken();

  const res = await fetch(`/api${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...viewingResellerHeader(),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (res.status === 401 && !path.startsWith('/auth/login')) {
    // The first one refused says why. The ones after it were sent with nothing.
    if (token && !location.pathname.startsWith('/login')) {
      keepWhyEnded((await res.json().catch(() => null))?.error);
    }
    setToken(null);
    if (!location.pathname.startsWith('/login')) leavePage(toSignIn);
    throw new ApiError(401, 'Your session has expired. Sign in again to continue.');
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
  const res = await fetch(`/api${path}`, {
    headers: { ...(getToken() ? { authorization: `Bearer ${getToken()}` } : {}), ...viewingResellerHeader() },
  });
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}));
    throw new ApiError(res.status, payload.error || refused(res.status), payload.details);
  }

  const disposition = res.headers.get('content-disposition') ?? '';
  const named = /filename="([^"]+)"/.exec(disposition)?.[1];
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = named || fallbackName;
  a.click();
  URL.revokeObjectURL(url);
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
