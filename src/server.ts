import { EventEmitter, once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { loadConfig, validateConfig, type Config } from './config.js';
import { createApp } from './http/diagnostics.js';
import { mountDashboard } from './http/dashboard.js';
import { createFccLogging, type FccLogger } from './logging.js';
import { createPtsClient } from './infrastructure/pts/client.js';
import { LiveStatusPublisher } from './application/publish-pump-status.js';
import { runUploader, systemClock, type UploadEvent } from './application/upload-transactions.js';
import { offlineAfterMisses, PollState, runPoller } from './application/poll-dispensers.js';
import type { DispenserStatus } from './application/dashboard.js';
import { SerialBus } from './infrastructure/serial/port.js';
import { openDatabase } from './infrastructure/postgres/data-source.js';
import { TransactionStore } from './infrastructure/postgres/transaction-store.js';
import { DashboardStore } from './infrastructure/postgres/dashboard-store.js';

interface ServiceOptions {
  createBus?: (config: Config) => SerialBus;
  logger?: FccLogger;
}

async function closeListener(server?: Server) {
  if (!server?.listening) return;
  const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  server.closeAllConnections();
  await closed;
}

export async function startService(settings: Config, options: ServiceOptions = {}) {
  const config = validateConfig(settings);
  const { logger } = options;
  const db = await openDatabase(config.databaseUrl);
  const controller = new AbortController();
  const workers: Promise<void>[] = [];
  let bus: SerialBus | undefined;
  let listener: Server | undefined;
  let stopping: Promise<void> | undefined;

  async function shutdown() {
    controller.abort();
    await Promise.allSettled(workers);
    try {
      await bus?.close();
    } finally {
      try { await closeListener(listener); }
      finally { await db.destroy(); }
    }
  }

  const stop = () => stopping ??= shutdown();

  try {
    const store = new TransactionStore(db);
    const dashboard = new DashboardStore(db);
    const retryRequests = new EventEmitter();
    const live = new LiveStatusPublisher(config);
    const state = new PollState(config.mappings, logger, nozzles => live.update(nozzles));
    const serial = bus = options.createBus?.(config) ?? new SerialBus(config, { logger });
    const client = createPtsClient(config);
    let lastUpload: UploadEvent | null = null;
    const app = createApp(async () => ({
      serialConnected: serial.connected, nozzles: state.snapshot(), ...await store.diagnostics(Date.now()), lastUpload,
      lastStatusUpload: live.lastUpload,
    }));
    const dispenserStates: Record<'01' | '02' | '03', DispenserStatus> = {
      '01': 'ready', '02': 'fueling', '03': 'completed',
    };
    mountDashboard(app, {
      async overview() {
        const summary = await dashboard.summary(config.stationTimezone);
        const serialConnected = serial.connected;
        const dispensers = state.snapshot().map((snapshot, index) => {
          const mapping = config.mappings[index];
          const status: DispenserStatus = !serialConnected || snapshot.missedStatusPolls >= offlineAfterMisses
            ? 'offline' : snapshot.status === null ? 'connecting' : dispenserStates[snapshot.status];
          return {
            pump: mapping.pump, address: mapping.address, nozzle: mapping.nozzle, fuel: mapping.fuelGradeName,
            status, lastPollAt: snapshot.lastSuccessfulPollAt,
          };
        });
        return { stationId: config.ptsId, timezone: config.stationTimezone, serialConnected, updatedAt: Date.now(), dispensers, summary };
      },
      transactions: filters => dashboard.transactions(filters),
      async retry(id) {
        if (controller.signal.aborted || !await dashboard.requestRetry(id, new Date())) return false;
        retryRequests.emit('retry');
        logger?.info({ event: 'transaction_upload_retry_requested', transactionId: id }, 'Dashboard requested an upload retry');
        return true;
      },
    });
    listener = createServer(app);
    listener.listen(config.httpPort, config.httpHost);
    await once(listener, 'listening');
    const listenerFailure = once(listener, 'error').then(([error]) => { throw error; });
    logger?.info({
      event: 'fcc_started', serialPort: config.serialPort, baudRate: config.serialBaud,
      addresses: config.mappings.map(mapping => mapping.address), diagnosticsPort: config.httpPort,
    }, 'FCC started and is polling dispensers');
    workers.push(runPoller(serial, store, config, controller.signal, { state }));
    workers.push(live.run(createPtsClient(config, 'UploadStatus'), controller.signal));
    workers.push(runUploader(store, client, systemClock, controller.signal, event => {
      const repeatedStorageError = event.status === 'storage-error' && lastUpload?.status === 'storage-error';
      lastUpload = event;
      if (!logger || repeatedStorageError) return;
      const fields = { transactionId: event.transactionId, pump: event.pump, attempt: event.attempt };
      if (event.status === 'delivered') {
        logger.info({ ...fields, event: 'transaction_delivered' }, 'PTS acknowledged the transaction');
      } else if (event.status === 'storage-error') {
        logger.error({ ...fields, event: 'upload_storage_error' }, 'Could not update the transaction upload queue');
      } else {
        logger.warn({ ...fields, event: 'upload_retry', status: event.status, reason: event.error,
          nextAttemptAt: event.nextAttemptAt }, 'Transaction remains pending for upload to PTS');
      }
    }, retryRequests));
    const finished = Promise.race([listenerFailure, ...workers]).then(() => {
      if (!controller.signal.aborted) throw new Error('FCC worker stopped unexpectedly');
    }).finally(stop);
    void finished.catch(() => {});
    return { stop: async () => { await stop(); await finished; }, finished };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function main() {
  const { logger, close } = await createFccLogging();
  let stage: 'configuration' | 'startup' | 'running' = 'configuration';
  try {
    const config = loadConfig(process.env);
    stage = 'startup';
    const running = startService(config, { logger });
    const stop = () => { void running.then(service => service.stop()).catch(() => {}); };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    try {
      const service = await running;
      stage = 'running';
      await service.finished;
      logger.info({ event: 'fcc_stopped' }, 'FCC stopped');
    } finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    // Configuration errors name the setting. Driver errors can include payloads or file paths.
    const reason = stage === 'configuration' && error instanceof Error ? error.message : undefined;
    logger.error({ event: 'fcc_failed', stage, code, reason }, 'FCC service failed');
    process.exitCode = 1;
  } finally {
    await close();
  }
}

if (import.meta.main) {
  main().catch(() => {
    console.error('FCC logging initialization or shutdown failed');
    process.exitCode = 1;
  });
}
