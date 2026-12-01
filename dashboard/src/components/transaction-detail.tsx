import { RotateCw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { stationTime, transactionNumber, type DashboardTransaction } from '@/lib/dashboard';
import { releaseLabels, uploadLabels } from './transaction-table';

export function TransactionDetail({ row, timezone, onClose, retry, busy }: {
  row: DashboardTransaction | null;
  timezone?: string;
  onClose: () => void;
  retry: (row: DashboardTransaction) => void;
  busy: boolean;
}) {
  return (
    <Dialog open={row !== null} onOpenChange={open => { if (!open) onClose(); }}>
      {row && (
        <DialogContent className="transaction-dialog">
          <DialogHeader>
            <DialogTitle>Transaction {transactionNumber(row.id)}</DialogTitle>
            <DialogDescription>Pump {row.pump} · Address {row.address} · Source ID {row.sourceId}</DialogDescription>
          </DialogHeader>
          <section className="detail-grid" aria-label="Transaction measurements and status">
            {[
              ['Ended', stationTime(row.endedAt + 'Z')], ['Volume', row.volume + ' kg'],
              ['Unit price', 'TZS ' + row.price + ' / kg'], ['Amount', 'TZS ' + row.amount],
              ['Totalizer', row.totalVolume + ' kg'], ['Upload attempts', String(row.attempts)],
              ['Next retry', stationTime(row.nextRetryAt, timezone)], ['Delivered at', stationTime(row.deliveredAt, timezone)],
            ].map(([key, value]) => <dl key={key}><dt>{key}</dt><dd>{value}</dd></dl>)}
            <dl><dt>Dispenser ACK</dt><dd><Badge className="state-label" data-state={row.release}>{releaseLabels[row.release]}</Badge></dd></dl>
            <dl><dt>Upload state</dt><dd><Badge className="state-label" data-state={row.upload}>{uploadLabels[row.upload]}</Badge></dd></dl>
          </section>
          {row.lastError && <p className="detail-error"><strong>Last upload error</strong> {row.lastError}</p>}
          <DialogFooter>
            <DialogClose render={<Button variant="neutral" type="button" />}>Close</DialogClose>
            {row.canRetry && <Button type="button" disabled={busy} onClick={() => retry(row)}><RotateCw size={16} /> Retry upload</Button>}
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
