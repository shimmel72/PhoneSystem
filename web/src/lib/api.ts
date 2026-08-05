const TOKEN_KEY = 'phonesystem.token';

export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (t: string | null) =>
  t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY);

export class ApiError extends Error {
  status: number;
  details?: Record<string, string>;
  constructor(status: number, message: string, details?: Record<string, string>) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

type Options = { method?: string; body?: unknown; raw?: boolean };

/**
 * Single entry point for the API. Attaches the bearer token, unwraps the
 * `{ data }` envelope, and turns error payloads into ApiError so forms can
 * show field-level messages.
 */
export async function api<T = any>(path: string, options: Options = {}): Promise<T> {
  const { method = 'GET', body, raw } = options;
  const token = getToken();

  const res = await fetch(`/api${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (res.status === 401 && !path.startsWith('/auth/login')) {
    setToken(null);
    if (!location.pathname.startsWith('/login')) location.href = '/login';
    throw new ApiError(401, 'Your session has expired -- please sign in again');
  }

  if (raw) {
    if (!res.ok) throw new ApiError(res.status, await res.text());
    return (await res.text()) as T;
  }

  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(res.status, payload.error || `Request failed (${res.status})`, payload.details);
  }
  return (payload.data !== undefined ? payload.data : payload) as T;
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
