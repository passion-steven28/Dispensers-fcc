import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { loadConfig, validateConfig, type Config } from './config.js';
import { createApp } from './http/app.js';
import { createFccLogging, type FccLogger } from './logging.js';
import { createPtsClient } from './pts/client.js';
import { LiveStatusPublisher } from './pts/live-status.js';
import { runUploader, systemClock, type UploadEvent } from './pts/uploader.js';
import { PollState, runPoller } from './serial/poller.js';
import { SerialBus } from './serial/port.js';
import { openLedger } from './storage/database.js';
import { SalesStore } from './storage/sales-store.js';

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
  const db = openLedger(config.sqlitePath, config.ptsId);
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
      finally { db.close(); }
    }
  }

  const stop = () => stopping ??= shutdown();

  try {
    const store = new SalesStore(db);
    const live = new LiveStatusPublisher(config);
    const state = new PollState(config.mappings, logger, nozzles => live.update(nozzles));
    const serial = bus = options.createBus?.(config) ?? new SerialBus(config, { logger });
    const client = createPtsClient(config);
    let lastUpload: UploadEvent | null = null;
    listener = createServer(createApp(() => ({
      serialConnected: serial.connected, nozzles: state.snapshot(), ...store.diagnostics(Date.now()), lastUpload,
      lastStatusUpload: live.lastUpload,
    })));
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
      const fields = { saleId: event.saleId, pump: event.pump, attempt: event.attempt };
      if (event.status === 'delivered') {
        logger.info({ ...fields, event: 'sale_delivered' }, 'PTS acknowledged the sale');
      } else if (event.status === 'storage-error') {
        logger.error({ ...fields, event: 'upload_storage_error' }, 'Could not update the SQLite upload queue');
      } else {
        logger.warn({ ...fields, event: 'upload_retry', status: event.status, reason: event.error,
          nextAttemptAt: event.nextAttemptAt }, 'Sale remains pending for upload to PTS');
      }
    }));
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
