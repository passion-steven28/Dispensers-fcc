import { useEffect, useState } from 'react';
import type { TransactionFilters } from '../../../src/application/dashboard.js';
export type {
  DashboardDispenser, DashboardOverview, DashboardTransaction, DashboardTransactionPage, TransactionFilters,
} from '../../../src/application/dashboard.js';
export { pageSizes, parseTransactionFilters } from '../../../src/application/dashboard.js';

export async function dashboardRequest<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch('/api/dashboard/' + path, options);
  if (!response.ok) {
    const details = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(details?.error ?? 'Could not connect to the FCC.');
  }
  return response.json() as Promise<T>;
}

export function useDashboardData<T>(path: string, refresh: number, interval?: number) {
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true });
  useEffect(() => {
    let active: AbortController | undefined;
    function read(showProgress: boolean) {
      if (active) return;
      const controller = new AbortController();
      active = controller;
      if (showProgress) setState(previous => ({ ...previous, loading: true, error: undefined }));
      void dashboardRequest<T>(path, { signal: controller.signal }).then(
        data => { if (!controller.signal.aborted) setState({ data, loading: false }); },
        error => {
          if (!controller.signal.aborted) setState(previous => ({ ...previous, error: error.message, loading: false }));
        },
      ).finally(() => { if (active === controller) active = undefined; });
    }
    read(true);
    const timer = interval === undefined ? undefined : window.setInterval(() => read(false), interval);
    return () => {
      active?.abort();
      window.clearInterval(timer);
    };
  }, [path, refresh, interval]);
  return state;
}

export function transactionQuery(filters: TransactionFilters): string {
  const query = new URLSearchParams({
    upload: filters.upload, release: filters.release, sort: filters.sort,
    page: String(filters.page), size: String(filters.size),
  });
  if (filters.pump !== null) query.set('pump', String(filters.pump));
  if (filters.search) query.set('search', filters.search);
  return query.toString();
}

export const quantity = new Intl.NumberFormat('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const totalAmount = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });
export const count = new Intl.NumberFormat('en');
export const transactionNumber = (id: string) => '#' + id.padStart(5, '0');

export function stationTime(value: number | string | null, timezone = 'UTC'): string {
  if (value === null) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(value));
}

export function stationClock(value: number, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(value);
}

export function pollAge(at: number | null, now: number): string {
  if (at === null) return 'No reply yet';
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 5) return 'Just now';
  if (seconds < 60) return seconds + 's ago';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + 'm ago';
  return Math.floor(minutes / 60) + 'h ago';
}
