export const uploadFilters = ['all', 'pending', 'failed', 'delivered'] as const;
export const releaseFilters = ['all', 'pending', 'confirmed', 'observed'] as const;
export const transactionSorts = ['newest', 'oldest', 'amount-high', 'amount-low'] as const;
export const pageSizes = [8, 16, 32] as const;

export interface TransactionFilters {
  search: string;
  pump: number | null;
  upload: typeof uploadFilters[number];
  release: typeof releaseFilters[number];
  sort: typeof transactionSorts[number];
  page: number;
  size: typeof pageSizes[number];
}

export type DispenserStatus = 'ready' | 'fueling' | 'completed' | 'offline' | 'connecting';

export interface DashboardDispenser {
  pump: number;
  address: string;
  nozzle: number;
  fuel: string;
  status: DispenserStatus;
  lastPollAt: number | null;
}

export interface DashboardSummary {
  transactionsToday: number;
  volumeToday: string;
  amountToday: string;
  pendingUploads: number;
  failedUploads: number;
  nextRetryAt: string | null;
}

export interface DashboardOverview {
  stationId: string;
  timezone: string;
  serialConnected: boolean;
  updatedAt: number;
  dispensers: DashboardDispenser[];
  summary: DashboardSummary;
}

export interface DashboardTransaction {
  id: string;
  sourceId: string;
  pump: number;
  address: string;
  endedAt: string;
  volume: string;
  price: string;
  amount: string;
  totalVolume: string;
  release: Exclude<TransactionFilters['release'], 'all'>;
  upload: Exclude<TransactionFilters['upload'], 'all'>;
  attempts: number;
  nextRetryAt: string | null;
  deliveredAt: string | null;
  lastError: string | null;
  canRetry: boolean;
}

export interface DashboardTransactionPage {
  items: DashboardTransaction[];
  total: number;
  page: number;
  size: number;
}

function option<T extends string>(values: readonly T[], value: string | null): T | undefined {
  return value === null ? values[0] : values.find(item => item === value);
}

function integer(value: string | null, fallback: number): number {
  return value === null ? fallback : /^\d+$/.test(value) ? Number(value) : NaN;
}

export function parseTransactionFilters(query: URLSearchParams): TransactionFilters | undefined {
  const search = query.get('search')?.trim() ?? '';
  const pump = integer(query.get('pump'), 0);
  const upload = option(uploadFilters, query.get('upload'));
  const release = option(releaseFilters, query.get('release'));
  const sort = option(transactionSorts, query.get('sort'));
  const page = integer(query.get('page'), 1);
  const size = pageSizes.find(value => value === integer(query.get('size'), 8));
  if (search.length > 100 || !Number.isInteger(pump) || pump < 0 || pump > 100 ||
      !Number.isSafeInteger(page) || page < 1 || page > 1_000_000 || !upload || !release || !sort || !size) return;
  return { search, pump: pump || null, upload, release, sort, page, size };
}
