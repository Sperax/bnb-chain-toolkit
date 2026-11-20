// @vitest-environment node
import { expect, it } from 'vitest';
import { GET } from './route';
import { API_PRICING, CURRENT_NETWORK } from '@/lib/x402';

it('derives discovery from API_PRICING', async () => {
  const body = await (await GET()).json();
  expect(body.resources).toHaveLength(Object.keys(API_PRICING).length);
  expect(body.payment.networks).toEqual([CURRENT_NETWORK]);
  expect(body.resources.find((r: { path: string }) => r.path === '/api/v1/coins').price).toBe('$0.001');
  expect(body.pricing.priceRange).toEqual({ min: '$0.001', max: '$0.01' });
  expect(body.categories.flatMap((c: { endpoints: unknown[] }) => c.endpoints)).toHaveLength(body.resources.length);
});
