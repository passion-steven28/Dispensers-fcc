import { Activity, AlertTriangle, ArrowUpRight, Check, Clock3, Fuel, LayoutGrid, ReceiptText, RotateCw, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { StationOverview } from '@/components/station-overview';
import { TransactionDetail } from '@/components/transaction-detail';
import { TransactionTable } from '@/components/transaction-table';
import {
  dashboardRequest, parseTransactionFilters, stationClock, transactionNumber, transactionQuery, useDashboardData,
  type DashboardOverview, type DashboardTransaction, type DashboardTransactionPage, type TransactionFilters,
} from '@/lib/dashboard';

const initialFilters = parseTransactionFilters(new URLSearchParams())!;
const navigation = [
  { id: 'overview', label: 'Overview', icon: LayoutGrid },
  { id: 'dispensers', label: 'Dispensers', icon: Fuel },
  { id: 'transactions', label: 'Transactions', icon: ReceiptText },
];

function activeSection() {
  return navigation.find(item => '#' + item.id === window.location.hash)?.id ?? 'overview';
}

export function App() {
  const [section, setSection] = useState(activeSection);
  const [filters, setFilters] = useState(() => parseTransactionFilters(new URLSearchParams(window.location.search)) ?? initialFilters);
  const [search, setSearch] = useState(filters.search);
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<DashboardTransaction | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; message: string } | null>(null);
  const overview = useDashboardData<DashboardOverview>('overview', refresh, 5000);
  const page = useDashboardData<DashboardTransactionPage>('transactions?' + transactionQuery(filters), refresh, 5000);
  const row = page.data?.items.find(item => item.id === selected?.id) ?? selected;
  const connection = overview.error ? 'unavailable' : overview.data?.serialConnected ? 'online'
    : overview.data ? 'offline' : 'connecting';
  const connectionLabel = { online: 'Serial connected', offline: 'Serial offline', unavailable: 'FCC unavailable', connecting: 'Connecting' }[connection];
  const error = overview.error ?? page.error;

  useEffect(() => {
    const handle = () => setSection(activeSection());
    window.addEventListener('hashchange', handle);
    return () => window.removeEventListener('hashchange', handle);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => setFilters(previous => previous.search === search.trim()
      ? previous : { ...previous, search: search.trim(), page: 1 }), 220);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    const url = new URL(window.location.href);
    url.search = transactionQuery(filters);
    window.history.replaceState(null, '', url);
  }, [filters]);

  function change(next: Partial<TransactionFilters>) {
    setFilters(previous => ({ ...previous, ...next, page: next.page ?? 1 }));
  }

  function reset() {
    setSearch('');
    setFilters(initialFilters);
  }

  function selectPump(pump: number) {
    change({ pump });
    if (window.location.hash === '#transactions') document.getElementById('transactions')?.scrollIntoView();
    else window.location.hash = 'transactions';
  }

  async function retry(transaction: DashboardTransaction) {
    if (busyId !== null) return;
    setBusyId(transaction.id);
    setNotice(null);
    try {
      await dashboardRequest('transactions/' + transaction.id + '/retry', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      setNotice({ ok: true, message: 'Upload retry queued for ' + transactionNumber(transaction.id) + '.' });
    } catch (error) {
      setNotice({ ok: false, message: error instanceof Error ? error.message : 'Could not queue the retry.' });
    } finally {
      setBusyId(null);
      setRefresh(value => value + 1);
    }
  }

  return (
    <section className="station-shell">
      <a className="skip-link" href="#overview">Skip to dashboard</a>
      <aside className="station-sidebar" aria-label="Station navigation">
        <a className="station-brand" href="#overview" aria-label="Dispenser FCC overview">
          <i className="brand-mark"><Fuel size={24} strokeWidth={2.5} aria-hidden="true" /></i>
          <p><strong>Dispenser FCC</strong><small>Forecourt control</small></p>
        </a>
        <nav className="station-nav" aria-label="Dashboard sections">
          {navigation.map(({ id, label, icon: Icon }) => (
            <a href={'#' + id} key={id} aria-current={section === id ? 'location' : undefined}>
              <Icon size={19} aria-hidden="true" /> {label}
            </a>
          ))}
        </nav>
        <footer className="sidebar-footer">
          <p className="sidebar-label">FCC CONNECTION</p>
          <p className="sidebar-status" data-connection={connection}><i aria-hidden="true" /> {connectionLabel}</p>
          {overview.data && <small>Controller {overview.data.stationId}</small>}
        </footer>
      </aside>
      <main id="overview" className="station-main">
        <header className="station-topbar">
          <p className="topbar-location"><Activity size={17} aria-hidden="true" /> Operations</p>
          <p className="topbar-time"><Clock3 size={16} aria-hidden="true" />
            {overview.data ? stationClock(overview.data.updatedAt, overview.data.timezone) + ' station time' : 'Waiting for station time'}</p>
        </header>
        <section className="station-content">
          <header className="page-heading">
            <section>
              <h1>Station overview</h1>
              <p>Monitor dispensers and transaction uploads.</p>
            </section>
            <Button type="button" className="refresh-button" disabled={overview.loading || page.loading} onClick={() => setRefresh(value => value + 1)}>
              <RotateCw size={17} aria-hidden="true" className={overview.loading ? 'spinning' : undefined} /> Refresh
            </Button>
          </header>
          {error && <p role="alert" className="station-alert"><AlertTriangle size={18} aria-hidden="true" /> {error}</p>}
          <StationOverview overview={overview.data} live={!overview.error} selectPump={selectPump} />
          <TransactionTable filters={filters} search={search} setSearch={setSearch} change={change} reset={reset}
            pumps={overview.data?.dispensers ?? []} result={page.data} loading={page.loading} error={page.error}
            busyId={busyId} details={setSelected} retry={row => void retry(row)} />
          <footer className="station-footer">
            <p>Station timezone {overview.data ? overview.data.timezone : '—'}</p>
            <a href="/diagnostics" target="_blank" rel="noreferrer">Diagnostics <ArrowUpRight size={15} aria-hidden="true" /></a>
          </footer>
        </section>
      </main>
      <TransactionDetail row={row} timezone={overview.data?.timezone} onClose={() => setSelected(null)}
        retry={row => void retry(row)} busy={busyId !== null} />
      {notice && <section role={notice.ok ? 'status' : 'alert'} className="action-notice" data-ok={notice.ok}>
        {notice.ok ? <Check size={19} aria-hidden="true" /> : <AlertTriangle size={19} aria-hidden="true" />}
        <p>{notice.message}</p>
        <Button type="button" variant="neutral" className="row-button" onClick={() => setNotice(null)} aria-label="Dismiss message"><X size={16} /></Button>
      </section>}
    </section>
  );
}
