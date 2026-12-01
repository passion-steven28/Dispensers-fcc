import { fileURLToPath } from 'node:url';
import express, { type Express, type Request } from 'express';
import {
  parseTransactionFilters, type DashboardOverview, type DashboardTransactionPage, type TransactionFilters,
} from '../application/dashboard.js';

export interface DashboardHandlers {
  overview(): Promise<DashboardOverview>;
  transactions(filters: TransactionFilters): Promise<DashboardTransactionPage>;
  retry(id: string): Promise<boolean>;
}

const MAX_BIGINT = 9223372036854775807n;

function sameOrigin(req: Request): boolean {
  const origin = req.get('origin');
  if (!origin) return req.get('sec-fetch-site') !== 'cross-site';
  try {
    const url = new URL(origin);
    return url.host === req.get('host') && (url.protocol === 'http:' || url.protocol === 'https:');
  } catch { return false; }
}

export function mountDashboard(app: Express, handlers: DashboardHandlers): void {
  const api = express.Router();
  api.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  api.get('/overview', async (_req, res) => {
    try { res.json(await handlers.overview()); }
    catch { res.status(503).json({ error: 'Station data is temporarily unavailable.' }); }
  });
  api.get('/transactions', async (req, res) => {
    const filters = parseTransactionFilters(new URL(req.originalUrl, 'http://localhost').searchParams);
    if (!filters) {
      res.status(400).json({ error: 'Check the transaction filters and page settings.' });
      return;
    }
    try { res.json(await handlers.transactions(filters)); }
    catch { res.status(503).json({ error: 'Transactions are temporarily unavailable.' }); }
  });
  api.post('/transactions/:id/retry', async (req, res) => {
    if (!req.is('application/json') || !sameOrigin(req)) {
      res.status(403).json({ error: 'Retry requests must come from this dashboard.' });
      return;
    }
    const id = req.params.id;
    if (!/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > MAX_BIGINT) {
      res.status(400).json({ error: 'Invalid transaction ID.' });
      return;
    }
    try {
      const accepted = await handlers.retry(id);
      if (accepted) res.status(202).json({ status: 'queued' });
      else res.status(409).json({ error: 'This upload is already queued, delivered, or waiting for an earlier transaction.' });
    } catch {
      res.status(503).json({ error: 'Could not queue the upload. Try again.' });
    }
  });

  app.use('/api/dashboard', api);
  app.get('/', (_req, res) => res.redirect('/dashboard/'));
  app.use('/dashboard', express.static(fileURLToPath(new URL('../../dashboard/', import.meta.url))));
}
