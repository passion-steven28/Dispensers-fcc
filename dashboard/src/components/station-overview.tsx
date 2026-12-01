import { Activity, ArrowUpRight, Banknote, CloudUpload, Fuel, GitPullRequest, Gauge, Radio, Timer } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { count, pollAge, quantity, stationTime, totalAmount, type DashboardOverview } from '@/lib/dashboard';

const dispenserLabels = {
  ready: 'Ready', fueling: 'Fueling', completed: 'Completed', offline: 'Offline', connecting: 'Awaiting poll',
};

export function StationOverview({ overview, live, selectPump }: {
  overview?: DashboardOverview;
  live: boolean;
  selectPump: (pump: number) => void;
}) {
  const summary = overview?.summary;
  const dispensers = overview?.dispensers ?? [];
  const online = dispensers.filter(pump => pump.status !== 'offline' && pump.status !== 'connecting').length;
  const fueling = dispensers.filter(pump => pump.status === 'fueling').length;
  const ready = dispensers.filter(pump => pump.status === 'ready').length;
  const pendingHint = summary?.failedUploads
    ? `${summary.failedUploads} failed · ${summary.nextRetryAt ? 'retry ' + stationTime(summary.nextRetryAt, overview?.timezone) : 'retry pending'}`
    : 'No failed uploads';
  const stats = [
    { title: 'Dispensers online', value: overview ? `${online} / ${dispensers.length}` : '—',
      hint: overview ? `${ready} ready · ${fueling} fueling` : 'Waiting for station data', icon: Activity, tone: 'lime' },
    { title: 'Transactions today', value: summary ? count.format(summary.transactionsToday) : '—',
      hint: summary ? 'TZS ' + totalAmount.format(Number(summary.amountToday)) + ' total' : 'Waiting for station data',
      icon: Banknote, tone: 'plain' },
    { title: 'Volume today', value: summary ? quantity.format(Number(summary.volumeToday)) : '—',
      hint: 'Kilograms dispensed', icon: Gauge, tone: 'blue' },
    { title: 'Pending uploads', value: summary ? count.format(summary.pendingUploads) : '—',
      hint: summary ? pendingHint : 'Waiting for station data', icon: CloudUpload, tone: 'peach' },
  ];

  return (
    <>
      <section className="summary-grid" aria-label="Station totals">
        {stats.map(({ title, value, hint, tone, icon: Icon }) => (
          <Card key={title} className="summary-card" data-tone={tone}>
            <header className="summary-heading"><p>{title}</p><i className="summary-icon"><Icon size={17} aria-hidden="true" /></i></header>
            <strong className="summary-value">{value}</strong>
            <small className="summary-hint">{hint}</small>
          </Card>
        ))}
      </section>
      <section id="dispensers" className="page-section" aria-labelledby="dispensers-heading">
        <header className="section-heading">
          <h2 id="dispensers-heading"><Fuel size={23} aria-hidden="true" /> Dispensers</h2>
          <p className="section-meta"><Radio size={15} aria-hidden="true" /> {live ? 'Live polling' : 'Last known status'}</p>
        </header>
        {dispensers.length === 0
          ? <p className="empty-panel">{overview ? 'No dispensers configured.' : 'Waiting for dispenser status.'}</p>
          : (
            <section className="dispenser-grid" aria-label="Configured dispensers">
              {dispensers.map(pump => (
                <Card key={pump.address} className="dispenser-card">
                  <header className="dispenser-heading">
                    <i className="dispenser-icon" data-state={pump.status}><Fuel size={22} aria-hidden="true" /></i>
                    <section className="min-w-0">
                      <h3>Pump {String(pump.pump).padStart(2, '0')}</h3>
                      <p className="dispenser-address">Address {pump.address} · Nozzle {pump.nozzle}</p>
                    </section>
                    <Badge className="state-label" data-state={pump.status}>{dispenserLabels[pump.status]}</Badge>
                  </header>
                  <footer className="dispenser-footer">
                    <p className="poll-status"><Timer size={15} aria-hidden="true" /> {pollAge(pump.lastPollAt, overview!.updatedAt)}</p>
                    <p className="fuel-grade" title={pump.fuel}><GitPullRequest size={14} aria-hidden="true" /> {pump.fuel}</p>
                    <Button variant="neutral" className="pump-link" type="button"
                      aria-label={'View transactions for pump ' + pump.pump} title="View transactions"
                      onClick={() => selectPump(pump.pump)}><ArrowUpRight size={17} aria-hidden="true" /></Button>
                  </footer>
                </Card>
              ))}
            </section>
          )}
      </section>
    </>
  );
}
