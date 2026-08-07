import { useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { api, ApiError } from './api';
import { useToast } from '../components/ui';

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

/** Field-level errors from a 422, for inline form messages. */
export const fieldErrors = (error: unknown): Record<string, string> =>
  error instanceof ApiError && error.details ? error.details : {};

export const del = (path: string) => api(path, { method: 'DELETE' });
export const post = (path: string, body?: unknown) => api(path, { method: 'POST', body });
export const patch = (path: string, body?: unknown) => api(path, { method: 'PATCH', body });
export const put = (path: string, body?: unknown) => api(path, { method: 'PUT', body });
