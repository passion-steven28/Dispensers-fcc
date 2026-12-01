import { ChevronLeft, ChevronRight, Eye, ListFilter, ReceiptText, RotateCw, Search } from 'lucide-react';
import { useId, type ComponentProps } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import {
  count, pageSizes, quantity, stationTime, totalAmount, transactionNumber,
  type DashboardDispenser, type DashboardTransaction, type DashboardTransactionPage, type TransactionFilters,
} from '@/lib/dashboard';

export const uploadLabels = { delivered: 'Delivered', pending: 'Pending', failed: 'Failed' };
export const releaseLabels = { confirmed: 'Confirmed', observed: 'Observed', pending: 'Pending' };

function Filter({ label, children, ...props }: ComponentProps<typeof NativeSelect> & { label: string }) {
  const id = useId();
  return (
    <section className="filter">
      <label htmlFor={id}>{label}</label>
      <NativeSelect id={id} {...props}>{children}</NativeSelect>
    </section>
  );
}

interface Props {
  filters: TransactionFilters;
  search: string;
  setSearch: (value: string) => void;
  change: (filters: Partial<TransactionFilters>) => void;
  reset: () => void;
  pumps: DashboardDispenser[];
  result?: DashboardTransactionPage;
  loading: boolean;
  error?: string;
  busyId: string | null;
  details: (row: DashboardTransaction) => void;
  retry: (row: DashboardTransaction) => void;
}

export function TransactionTable({
  filters, change, pumps, result, search, setSearch, reset, loading, error, busyId, details, retry,
}: Props) {
  const page = result?.page ?? filters.page;
  const size = result?.size ?? filters.size;
  const total = result?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / size));
  const rows = result?.items ?? [];
  const hasFilter = search.length > 0 || filters.pump !== null || filters.upload !== 'all' || filters.release !== 'all';
  const range = rows.length === 0 ? '0 transactions'
    : `${count.format((page - 1) * size + 1)}–${count.format((page - 1) * size + rows.length)} of ${count.format(total)} transactions`;

  return (
    <section id="transactions" className="page-section transactions-section" aria-labelledby="transactions-heading">
      <header className="section-heading">
        <h2 id="transactions-heading"><ReceiptText size={23} aria-hidden="true" /> Transactions</h2>
        {result && <Badge variant="neutral" className="record-count">{count.format(total)} records</Badge>}
      </header>
      <section className="transaction-panel" aria-busy={loading} aria-label="Transaction register">
        <section className="filters" aria-label="Transaction filters">
          <section className="filter search-filter">
            <label htmlFor="transaction-search">Search</label>
            <section className="search-input">
              <Search aria-hidden="true" size={17} />
              <Input id="transaction-search" type="search" aria-label="Search transactions" placeholder="ID or address…" value={search} maxLength={100}
                onChange={event => setSearch(event.target.value)} />
            </section>
          </section>
          <Filter label="Dispenser" value={filters.pump ?? ''} onChange={event => change({ pump: Number(event.target.value) || null })}>
            <NativeSelectOption value="">All dispensers</NativeSelectOption>
            {Array.from(new Set([...pumps.map(pump => pump.pump), ...(filters.pump ? [filters.pump] : [])])).sort((a, b) => a - b)
              .map(pump => <NativeSelectOption key={pump} value={pump}>Pump {String(pump).padStart(2, '0')}</NativeSelectOption>)}
          </Filter>
          <Filter label="Upload state" value={filters.upload} onChange={event => change({ upload: event.target.value as TransactionFilters['upload'] })}>
            <NativeSelectOption value="all">All uploads</NativeSelectOption>
            <NativeSelectOption value="delivered">Delivered</NativeSelectOption>
            <NativeSelectOption value="pending">Pending</NativeSelectOption>
            <NativeSelectOption value="failed">Failed</NativeSelectOption>
          </Filter>
          <Filter label="Dispenser ACK" value={filters.release} onChange={event => change({ release: event.target.value as TransactionFilters['release'] })}>
            <NativeSelectOption value="all">All release states</NativeSelectOption>
            <NativeSelectOption value="confirmed">Confirmed</NativeSelectOption>
            <NativeSelectOption value="observed">Observed</NativeSelectOption>
            <NativeSelectOption value="pending">Pending</NativeSelectOption>
          </Filter>
          <Filter label="Sort by" value={filters.sort} onChange={event => change({ sort: event.target.value as TransactionFilters['sort'] })}>
            <NativeSelectOption value="newest">Newest first</NativeSelectOption>
            <NativeSelectOption value="oldest">Oldest first</NativeSelectOption>
            <NativeSelectOption value="amount-high">Highest amount</NativeSelectOption>
            <NativeSelectOption value="amount-low">Lowest amount</NativeSelectOption>
          </Filter>
        </section>
        <Table className="transactions-table">
          <TableHeader><TableRow>
            <TableHead>Transaction</TableHead>
            <TableHead>Pump</TableHead>
            <TableHead>Ended</TableHead>
            <TableHead>Volume</TableHead>
            <TableHead>Amount</TableHead>
            <TableHead>Dispenser ACK</TableHead>
            <TableHead>Upload</TableHead>
            <TableHead className="text-right">Actions</TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {rows.length ? rows.map(row => (
              <TableRow key={row.id}>
                <TableCell><strong className="transaction-id">{transactionNumber(row.id)}</strong>
                  <small className="source-id">ID {row.sourceId}</small></TableCell>
                <TableCell><strong className="table-pump">Pump {String(row.pump).padStart(2, '0')}</strong></TableCell>
                <TableCell className="date-cell">{stationTime(row.endedAt + 'Z')}</TableCell>
                <TableCell className="amount-cell">{quantity.format(Number(row.volume))} <small>kg</small></TableCell>
                <TableCell className="amount-cell"><small>TZS</small> {totalAmount.format(Number(row.amount))}</TableCell>
                <TableCell><Badge className="state-label" data-state={row.release}>{releaseLabels[row.release]}</Badge></TableCell>
                <TableCell><Badge className="state-label" data-state={row.upload}>{uploadLabels[row.upload]}</Badge></TableCell>
                <TableCell>
                  <section className="row-actions" aria-label={'Actions for transaction ' + row.id}>
                    {row.canRetry && <Button type="button" variant="neutral" className="row-button retry-button"
                      title="Retry upload" aria-label={'Retry upload for transaction ' + row.id}
                      disabled={busyId !== null} onClick={() => retry(row)}><RotateCw size={16} aria-hidden="true" /></Button>}
                    <Button type="button" variant="neutral" className="row-button" title="View details"
                      aria-label={'View transaction ' + row.id} onClick={() => details(row)}><Eye size={17} aria-hidden="true" /></Button>
                  </section>
                </TableCell>
              </TableRow>
            )) : (
              <TableRow><TableCell colSpan={8}>
                <section className="table-empty" role="status">
                  <ListFilter aria-hidden="true" size={27} />
                  <strong>{loading ? 'Loading transactions…' : error ? 'Transactions unavailable'
                    : hasFilter ? 'No matching transactions' : 'No transactions yet'}</strong>
                  {!loading && !error && (hasFilter
                    ? <Button type="button" variant="neutral" onClick={reset}>Clear filters</Button>
                    : <small>Completed dispenser transactions will appear here.</small>)}
                </section>
              </TableCell></TableRow>
            )}
          </TableBody>
        </Table>
        <footer className="pagination">
          <p aria-live="polite">{range}</p>
          <nav aria-label="Transaction pages">
            <label className="page-size"><small>Rows</small>
              <NativeSelect aria-label="Rows per page" value={filters.size} onChange={event => change({ size: Number(event.target.value) as TransactionFilters['size'] })}>
                {pageSizes.map(size => <NativeSelectOption key={size} value={size}>{size}</NativeSelectOption>)}
              </NativeSelect>
            </label>
            <Button type="button" variant="neutral" className="page-button" aria-label="Previous page"
              disabled={page <= 1 || loading} onClick={() => change({ page: page - 1 })}><ChevronLeft size={17} /></Button>
            <p className="page-indicator">{page} / {pageCount}</p>
            <Button type="button" variant="neutral" className="page-button" aria-label="Next page"
              disabled={page >= pageCount || loading} onClick={() => change({ page: page + 1 })}><ChevronRight size={17} /></Button>
          </nav>
        </footer>
      </section>
    </section>
  );
}
