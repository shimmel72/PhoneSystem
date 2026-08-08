import { useRef, useState } from 'react';
import { useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { api, ApiError } from './api';
import { DEFAULT_PAGE_SIZE, useToast } from '../components/ui';

/**
 * Mutation + cache invalidation + toast in one call, so pages don't repeat
 * the same six lines for every create/update/delete.
 */
export function useAction<TVars = any, TData = any>({
  request,
  invalidate = [],
  success,
  onDone,
}: {
  request: (vars: TVars) => Promise<TData>;
  invalidate?: QueryKey[];
  success?: string | ((data: TData, vars: TVars) => string);
  onDone?: (data: TData, vars: TVars) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();

  return useMutation({
    mutationFn: request,
    onSuccess: (data, vars) => {
      for (const key of invalidate) qc.invalidateQueries({ queryKey: key });
      if (success) toast(typeof success === 'function' ? success(data, vars) : success, 'good');
      onDone?.(data, vars);
    },
    onError: (err: unknown) => {
      toast(err instanceof Error ? err.message : 'Something went wrong', 'critical');
    },
  });
}

/**
 * Paging state for a list the server returns one page at a time.
 *
 * `resetOn` is the load-bearing part. Narrowing a filter while sitting on page
 * seven asks the server for rows 60-70 of a result that now has four, and the
 * screen goes blank on a list that plainly has matches -- so any change to
 * what is being asked for puts you back on the first page.
 *
 * Tables whose rows all arrive at once need none of this: `paginate` on
 * DataTable handles those itself.
 */
export function usePaging(resetOn?: unknown) {
  const [page, setPage] = useState(0);
  const [pageSize, setSize] = useState(DEFAULT_PAGE_SIZE);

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

export const del = (path: string) => api(path, { method: 'DELETE' });
export const post = (path: string, body?: unknown) => api(path, { method: 'POST', body });
export const patch = (path: string, body?: unknown) => api(path, { method: 'PATCH', body });
export const put = (path: string, body?: unknown) => api(path, { method: 'PUT', body });
