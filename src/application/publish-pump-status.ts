import type { Config } from '../config.js';
import { offlineAfterMisses, type NozzleSnapshot } from './poll-dispensers.js';
import type { DeliveryResult, PtsClient } from '../infrastructure/pts/client.js';

const groups = { '01': 'IdleStatus', '02': 'FillingStatus', '03': 'EndOfTransactionStatus' } as const;
type Pumps = Partial<Record<typeof groups[keyof typeof groups] | 'OfflineStatus', { Ids: number[]; Nozzles?: number[] }>>;
type Settings = Pick<Config, 'mappings' | 'ptsId' | 'stationTimezone'>;
const heartbeatMs = 5000;

export class LiveStatusPublisher {
  private readonly time: Intl.DateTimeFormat;
  private latest?: Pumps;
  private readonly pending: { pumps: Pumps; queuedAt: number }[] = [];
  private retryOnHeartbeat = false;
  private wake?: () => void;
  lastUpload: (DeliveryResult & { at: number }) | null = null;

  constructor(private readonly config: Settings) {
    this.time = new Intl.DateTimeFormat('sv-SE', { timeZone: config.stationTimezone, year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  }

  update(nozzles: NozzleSnapshot[]) {
    const pumps: Pumps = {};
    for (const mapping of this.config.mappings) {
      const nozzle = nozzles.find(row => row.address === mapping.address)!;
      const group = nozzle.missedStatusPolls >= offlineAfterMisses ? 'OfflineStatus' : nozzle.status && groups[nozzle.status];
      if (!group) return; // Wait for a full roster on startup.
      const readings = pumps[group] ??= { Ids: [] };
      readings.Ids.push(mapping.pump);
      if (group === 'FillingStatus' || group === 'EndOfTransactionStatus') {
        (readings.Nozzles ??= []).push(mapping.nozzle);
      }
    }
    this.latest = pumps;
    if (!this.retryOnHeartbeat) this.enqueue(pumps);
  }

  private enqueue(pumps: Pumps) {
    this.pending.push({ pumps, queuedAt: performance.now() });
    this.wake?.();
  }

  async run(send: PtsClient, signal: AbortSignal) {
    let packetId = 0;
    const wake = () => this.wake?.();
    signal.addEventListener('abort', wake);
    const timer = setInterval(() => {
      this.retryOnHeartbeat = false;
      if (this.latest && !this.pending.length) this.enqueue(this.latest);
    }, heartbeatMs);
    try {
      while (!signal.aborted) {
        let next = this.pending.shift();
        if (!next) {
          await new Promise<void>(resolve => { this.wake = resolve; });
          this.wake = undefined;
          continue;
        }
        // Skip expired transitions while keeping the newest snapshot and any recent changes.
        const now = performance.now();
        while (now - next.queuedAt >= heartbeatMs && this.pending.length > 0) {
          next = this.pending.shift()!;
        }
        packetId = packetId % 65535 + 1;
        const body = JSON.stringify({ Protocol: 'jsonPTS', PtsId: this.config.ptsId, Packets: [{
          Id: packetId, Type: 'UploadStatus', Data: { DateTime: this.time.format(new Date()).replace(' ', 'T'), Pumps: next.pumps },
        }] });
        const result = await send(body, signal);
        if (signal.aborted) break;
        this.lastUpload = { ...result, at: Date.now() };
        if (result.status !== 'delivered') {
          this.pending.length = 0;
          this.retryOnHeartbeat = true;
        }
      }
    } finally {
      clearInterval(timer);
      signal.removeEventListener('abort', wake);
      this.wake = undefined;
    }
  }
}
