import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { createRateLimitMiddleware } from '../src/middleware/rateLimit.js';

function appWithLimit(limit: number) {
  const app = new Hono();
  app.use(
    '*',
    createRateLimitMiddleware({ baseRate: limit, reputationMultiplier: 0, maxRate: limit, chain: 'bsc-testnet' })
  );
  app.get('/', (c) => c.text('ok'));
  return app;
}

describe('rate limit client identity', () => {
  it('ignores a client-supplied X-Forwarded-For unless a proxy is trusted', async () => {
    delete process.env.TRUST_PROXY;
    const app = appWithLimit(2);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await app.request('/', { headers: { 'x-forwarded-for': `203.0.113.${i}` } });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([200, 200, 429, 429, 429]);
  });

  it('keys on the forwarded client address when TRUST_PROXY is set', async () => {
    process.env.TRUST_PROXY = '1';
    try {
      const app = appWithLimit(1);
      const a = await app.request('/', { headers: { 'x-forwarded-for': '198.51.100.1' } });
      const b = await app.request('/', { headers: { 'x-forwarded-for': '198.51.100.2' } });
      const a2 = await app.request('/', { headers: { 'x-forwarded-for': '198.51.100.1' } });
      expect([a.status, b.status, a2.status]).toEqual([200, 200, 429]);
    } finally {
      delete process.env.TRUST_PROXY;
    }
  });
});
