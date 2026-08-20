import { useRef, useState } from 'react';
import { useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { api, ApiError } from './api';
import { usePageSize, useToast, type Tone } from '../components/ui';
import { toastMessage } from './errors';

/**
 * Mutation + cache invalidation + toast in one call, so pages don't repeat
 * the same six lines for every create/update/delete.
 */
export function useAction<TVars = any, TData = any>({
  request,
  invalidate = [],
  success,
  tone,
  onDone,
}: {
  request: (vars: TVars) => Promise<TData>;
  invalidate?: QueryKey[];
  success?: string | ((data: TData, vars: TVars) => string);
  // Not every 200 is good news. A request can succeed and still report that
  // the thing it was for did not happen -- the mail server refused the
  // message, the resend failed again -- and toasting that green is exactly
  // the lie these screens exist to avoid. Defaults to 'good', which is what
  // almost every caller means.
  tone?: Tone | ((data: TData, vars: TVars) => Tone);
  onDone?: (data: TData, vars: TVars) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();

  return useMutation({
    mutationFn: request,
    onSuccess: (data, vars) => {
      for (const key of invalidate) qc.invalidateQueries({ queryKey: key });
      if (success) {
        toast(
          typeof success === 'function' ? success(data, vars) : success,
          typeof tone === 'function' ? tone(data, vars) : (tone ?? 'good'),
        );
      }
      onDone?.(data, vars);
    },
    onError: (err: unknown) => {
      // A toast is one line, so it names the fields rather than listing them.
      // The full list is on the ErrorNote inside the form, which is where
      // somebody is looking anyway.
      toast(toastMessage(err), 'critical');
    },
  });
}

/**
 * Paging state for a list the server returns one page at a time.
 *
 * `name` is what the chosen row count is remembered under, and has to match
 * nothing else on the screen -- the same rule as `paginate` on DataTable,
 * which is where a table that fetches all its rows at once gets this instead.
 *
 * `resetOn` is the load-bearing part. Narrowing a filter while sitting on page
 * seven asks the server for rows 60-70 of a result that now has four, and the
 * screen goes blank on a list that plainly has matches -- so any change to
 * what is being asked for puts you back on the first page.
 */
export function usePaging(name: string, resetOn?: unknown) {
  const [page, setPage] = useState(0);
  const [pageSize, setSize] = usePageSize(name);

  const key = JSON.stringify(resetOn ?? null);
  const seen = useRef(key);
  if (seen.current !== key) {
    seen.current = key;
    // During render rather than in an effect: an effect would fire off one
    // request for the stale page first, and the blank frame is the bug.
    if (page !== 0) setPage(0);
  }

  return {
    page,
    pageSize,
    setPage,
    // A bigger page starting where the old one did would scroll past what
    // somebody was reading.
    setPageSize: (n: number) => {
      setSize(n);
      setPage(0);
    },
    limit: pageSize,
    offset: page * pageSize,
  };
}

/** Field-level errors from a 422, for inline form messages. */
export const fieldErrors = (error: unknown): Record<string, string> =>
  error instanceof ApiError && error.details ? error.details : {};

// A body on DELETE, because the one thing worth sending with a delete is the
// confirmation that it was meant -- and putting that in the query string puts
// it in every access log between here and the server.
export const del = (path: string, body?: unknown) => api(path, { method: 'DELETE', body });
export const post = (path: string, body?: unknown) => api(path, { method: 'POST', body });
export const patch = (path: string, body?: unknown) => api(path, { method: 'PATCH', body });
export const put = (path: string, body?: unknown) => api(path, { method: 'PUT', body });
