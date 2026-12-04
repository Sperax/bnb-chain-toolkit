import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import deployRoutes from '../routes/deploy.js';
import { AppError, errorHandler } from '../middleware/errorHandler.js';
import { redactSecrets } from '../utils/redact.js';

let server: Server | undefined;

async function start(mount: (app: express.Express) => void): Promise<string> {
  const app = express();
  app.use(express.json());
  mount(app);
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

afterEach(async () => {
  delete process.env.DEPLOY_API_KEY;
  delete process.env.FUNDER_PRIVATE_KEY;
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

describe('error responses do not leak credentials', () => {
  const alchemyUrl = 'https://eth-sepolia.g.alchemy.com/v2/SECRETKEYSECRETKEY123';

  it('redacts API-key bearing URLs and 32-byte hex values', () => {
    const text = `request failed requestUrl="${alchemyUrl}" key=0x${'ab'.repeat(32)}`;
    const out = redactSecrets(text);
    expect(out).not.toContain('SECRETKEYSECRETKEY123');
    expect(out).not.toContain('ab'.repeat(32));
    expect(out).toContain('eth-sepolia.g.alchemy.com');
  });

  it('errorHandler strips the RPC key from a provider failure', async () => {
    const base = await start((app) => {
      app.get('/boom', (_req, _res, next) =>
        next(new AppError(`Faucet transaction failed: could not coalesce error (requestUrl="${alchemyUrl}")`, 500))
      );
    });
    const res = await fetch(`${base}/boom`);
    const body = await res.json();
    expect(res.status).toBe(500);
    expect(JSON.stringify(body)).not.toContain('SECRETKEYSECRETKEY123');
  });
});

describe('POST /api/deploy spends server funds, so it is authenticated', () => {
  const payload = JSON.stringify({ bytecode: '0x6000', abi: [] });
  const headers = { 'content-type': 'application/json' };

  it('is disabled when DEPLOY_API_KEY is not configured', async () => {
    process.env.FUNDER_PRIVATE_KEY = '0x' + '11'.repeat(32);
    const base = await start((app) => app.use('/api/deploy', deployRoutes));
    const res = await fetch(`${base}/api/deploy`, { method: 'POST', headers, body: payload });
    expect(res.status).toBe(503);
  });

  it('rejects a missing or wrong key', async () => {
    process.env.DEPLOY_API_KEY = 'correct-horse';
    const base = await start((app) => app.use('/api/deploy', deployRoutes));
    const none = await fetch(`${base}/api/deploy`, { method: 'POST', headers, body: payload });
    const wrong = await fetch(`${base}/api/deploy`, {
      method: 'POST',
      headers: { ...headers, authorization: 'Bearer nope' },
      body: payload
    });
    expect(none.status).toBe(401);
    expect(wrong.status).toBe(401);
  });

  it('lets a valid key through to request validation', async () => {
    process.env.DEPLOY_API_KEY = 'correct-horse';
    const base = await start((app) => app.use('/api/deploy', deployRoutes));
    const res = await fetch(`${base}/api/deploy`, {
      method: 'POST',
      headers: { ...headers, 'x-api-key': 'correct-horse' },
      body: JSON.stringify({ bytecode: 'not-hex', abi: [] })
    });
    expect(res.status).toBe(400);
  });
});
