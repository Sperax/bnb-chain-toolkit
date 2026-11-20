// @vitest-environment node
import { NextRequest } from 'next/server';
import {
  x402HTTPResourceServer,
  type HTTPProcessResult,
  type ProcessSettleResultResponse,
} from '@x402/core/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hybridAuthMiddleware } from './auth';
import { CURRENT_NETWORK } from './config';

const PRICED = '/api/v1/coins';
const UNPRICED = '/api/v1/not-priced';

function paidRequest(path: string, header = 'PAYMENT-SIGNATURE'): NextRequest {
  return new NextRequest(`https://news.example${path}`, { headers: { [header]: 'signed-payload' } });
}

const verified = {
  type: 'payment-verified',
  paymentPayload: { x402Version: 2 },
  paymentRequirements: { scheme: 'exact', network: 'eip155:8453' },
} as unknown as HTTPProcessResult;

describe('hybridAuthMiddleware payment verification', () => {
  let initialize: ReturnType<typeof vi.spyOn>;
  let processRequest: ReturnType<typeof vi.spyOn>;
  let settle: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    initialize = vi.spyOn(x402HTTPResourceServer.prototype, 'initialize').mockResolvedValue();
    processRequest = vi.spyOn(x402HTTPResourceServer.prototype, 'processHTTPRequest').mockResolvedValue(verified);
    settle = vi
      .spyOn(x402HTTPResourceServer.prototype, 'processSettlement')
      .mockResolvedValue({ success: true, headers: {} } as unknown as ProcessSettleResultResponse);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fails closed with 503 when the facilitator is unreachable, then retries initialization', async () => {
    initialize.mockRejectedValueOnce(new Error('facilitator down'));

    const unavailable = await hybridAuthMiddleware(paidRequest(PRICED), PRICED);
    expect(unavailable?.status).toBe(503);
    expect(unavailable?.headers.get('Retry-After')).toBe('30');
    expect(processRequest).not.toHaveBeenCalled();

    const retried = await hybridAuthMiddleware(paidRequest(PRICED), PRICED);
    expect(retried).toBeNull();
    expect(initialize).toHaveBeenCalledTimes(2);
  });

  it('grants access only after the payment is verified and settled', async () => {
    const result = await hybridAuthMiddleware(paidRequest(PRICED), PRICED);

    expect(result).toBeNull();
    const [context] = processRequest.mock.calls[0];
    expect(context).toMatchObject({ path: PRICED, method: 'GET', paymentHeader: 'signed-payload' });
    expect(settle).toHaveBeenCalledWith(
      (verified as Extract<HTTPProcessResult, { type: 'payment-verified' }>).paymentPayload,
      (verified as Extract<HTTPProcessResult, { type: 'payment-verified' }>).paymentRequirements
    );
  });

  it('returns the SDK payment error for an invalid signature', async () => {
    processRequest.mockResolvedValueOnce({
      type: 'payment-error',
      response: { status: 402, headers: { 'PAYMENT-REQUIRED': 'encoded' }, body: { error: 'invalid_signature' } },
    });

    const result = await hybridAuthMiddleware(paidRequest(PRICED, 'X-Payment'), PRICED);

    expect(result?.status).toBe(402);
    expect(result?.headers.get('PAYMENT-REQUIRED')).toBe('encoded');
    expect(await result?.json()).toEqual({ error: 'invalid_signature' });
    expect(settle).not.toHaveBeenCalled();
  });

  it('returns 402 when settlement fails', async () => {
    settle.mockResolvedValueOnce({
      success: false,
      errorReason: 'insufficient_funds',
    } as unknown as ProcessSettleResultResponse);

    const result = await hybridAuthMiddleware(paidRequest(PRICED), PRICED);

    expect(result?.status).toBe(402);
    expect(await result?.json()).toMatchObject({ code: 'PAYMENT_SETTLEMENT_FAILED', message: 'insufficient_funds' });
  });

  it('returns 503 when settlement throws', async () => {
    settle.mockRejectedValueOnce(new Error('network'));

    const result = await hybridAuthMiddleware(paidRequest(PRICED), PRICED);

    expect(result?.status).toBe(503);
  });

  it('returns 402 for a priced endpoint whose path matches no payment route', async () => {
    processRequest.mockResolvedValueOnce({ type: 'no-payment-required' });

    const result = await hybridAuthMiddleware(paidRequest(PRICED), PRICED);

    expect(result?.status).toBe(402);
    expect(settle).not.toHaveBeenCalled();
  });

  it('allows unpriced endpoints that require no payment', async () => {
    processRequest.mockResolvedValueOnce({ type: 'no-payment-required' });

    expect(await hybridAuthMiddleware(paidRequest(UNPRICED), UNPRICED)).toBeNull();
  });

  it('returns 402 for a priced endpoint without any credentials', async () => {
    const result = await hybridAuthMiddleware(new NextRequest(`https://news.example${PRICED}`), PRICED);

    expect(result?.status).toBe(402);
    expect(result?.headers.get('X-Accepts-Networks')).toBe(CURRENT_NETWORK);
    expect(processRequest).not.toHaveBeenCalled();
  });
});
