import express, { type Express } from 'express';

export function createApp(readDiagnostics: () => object | Promise<object>): Express {
  const app = express();
  app.disable('x-powered-by');
  app.get('/health', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ status: 'ok' });
  });
  app.get('/diagnostics', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      res.json(await readDiagnostics());
    } catch {
      res.status(503).json({ error: 'Diagnostics unavailable' });
    }
  });
  return app;
}
