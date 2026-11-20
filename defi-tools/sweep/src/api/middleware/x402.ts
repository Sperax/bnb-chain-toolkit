import { randomUUID } from "node:crypto";
import { type Context, type Next } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { getConnInfo } from "@hono/node-server/conninfo";
import { isAddress, type Address } from "viem";
import { getRedis } from "../../utils/redis.js";
import {
  PaymentVerificationUnavailableError,
  verifyPaymentAmount,
  verifyPaymentOnChain,
  type PaymentVerificationResult,
} from "../../services/payments/index.js";
import { checkCredits, deductCredits } from "../../services/payments/credits.js";
import { settlePayment } from "../../services/payments/facilitator.js";
import { getDb, apiPayments, apiUsage } from "../../db/index.js";

/**
 * x402 Payment Protocol Middleware
 *
 * Implements the x402 payment protocol for API monetization.
 * When payment is required, returns HTTP 402 with payment instructions.
 * When valid payment is provided, allows the request to proceed.
 *
 * Features:
 * - Full x402 protocol compliance
 * - On-chain payment verification (Base USDC, EIP-3009)
 * - Synchronous settlement before the request is served
 * - Atomic nonce reservation (replay protection)
 * - Prepaid credits for authenticated wallets
 * - Payment receipt issuance
 * - Free tier rate limiting
 *
 * @see https://x402.org
 */

// x402 protocol version
export const X402_VERSION = 1;

// x402 payment configuration
export interface X402Config {
  /** Amount to charge in USD cents (e.g., 10 = $0.10) */
  amountCents: number;
  /** USDC receiver address */
  receiverAddress: string;
  /** Network for payment (default: Base) */
  network?: string;
  /** Asset for payment (default: USDC) */
  asset?: string;
  /** Whether to require payment (can be disabled for free tier) */
  enabled?: boolean;
  /** Custom description for payment */
  description?: string;
  /** Endpoint path for pricing lookup */
  endpoint?: string;
  /** Allow prepaid credits */
  allowCredits?: boolean;
  /** Free tier requests per day */
  freeTierLimit?: number;
}

// Payment requirement returned in 402 response
export interface PaymentRequirement {
  scheme: string;
  network: string;
  maxAmountRequired: string;
  resource: string;
  description: string;
  mimeType: string;
  payTo: string;
  maxTimeoutSeconds: number;
  asset: string;
  outputSchema?: object;
  extra?: Record<string, unknown>;
}

// Payment payload from client
export interface PaymentPayload {
  x402Version: number;
  scheme: string;
  network: string;
  payload: {
    signature: string;
    authorization: {
      from: string;
      to: string;
      value: string;
      validAfter: string;
      validBefore: string;
      nonce: string;
    };
  };
}

// Payment receipt issued after successful payment
export interface PaymentReceipt {
  receiptId: string;
  x402Version: number;
  network: string;
  txHash?: string;
  payer: string;
  payee: string;
  amount: string;
  resource: string;
  timestamp: number;
  expiresAt: number;
}

// x402 response for 402 status
export interface X402Response {
  x402Version: number;
  accepts: PaymentRequirement[];
  error?: string;
}

// Default configuration
const DEFAULT_CONFIG: Partial<X402Config> = {
  network: "eip155:8453", // Base mainnet
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC on Base
  enabled: true,
  allowCredits: true,
  freeTierLimit: 10, // 10 free requests per day
};

// x402 v1 network alias accepted for Base mainnet
const NETWORK_ALIASES: Record<string, string[]> = {
  "eip155:8453": ["eip155:8453", "base"],
};

// Header names
const PAYMENT_HEADER = "x-payment";
const PAYMENT_RESPONSE_HEADER = "x-payment-response";
const PAYMENT_RECEIPT_HEADER = "x-payment-receipt";
const CREDITS_REQUEST_HEADER = "x-credits";
const CREDITS_HEADER = "x-credits-used";

// Cache keys
const RECEIPT_CACHE_PREFIX = "x402:receipt:";
const FREE_TIER_PREFIX = "x402:free:";
const NONCE_PREFIX = "x402:nonce:";

// USDC has 6 decimals
const USDC_DECIMALS = 6;

// Receipt validity (24 hours)
const RECEIPT_TTL_SECONDS = 86400;

// Free tier window (24 hours)
const FREE_TIER_WINDOW_SECONDS = 86400;

// Payment window advertised to clients
const MAX_TIMEOUT_SECONDS = 300;

// Nonce reservations outlive the authorization by this margin
const NONCE_TTL_BUFFER_SECONDS = 3600;

// Seconds clients should wait before retrying a 503
const RETRY_AFTER_SECONDS = "30";

const UINT_PATTERN = /^\d{1,78}$/;
const BYTES32_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const SIGNATURE_PATTERN = /^0x[0-9a-fA-F]+$/;

/**
 * Convert cents to USDC amount string
 */
function centsToUsdcAmount(cents: number): string {
  // USDC has 6 decimals, so $0.10 = 100000 (0.10 * 10^6)
  const amount = BigInt(cents) * BigInt(10 ** (USDC_DECIMALS - 2));
  return amount.toString();
}

/**
 * Convert USDC amount to cents
 */
function usdcAmountToCents(amount: string): number {
  const amountBigInt = BigInt(amount);
  return Number(amountBigInt / BigInt(10 ** (USDC_DECIMALS - 2)));
}

/**
 * Generate a unique, unguessable receipt ID
 */
function generateReceiptId(): string {
  return `rcpt_${randomUUID()}`;
}

/**
 * Number of reverse proxies in front of the API that append to X-Forwarded-For.
 * With zero hops the header is client-controlled and is ignored.
 */
function getTrustedProxyHops(): number {
  const hops = Number.parseInt(process.env.X402_TRUSTED_PROXY_HOPS ?? "0", 10);
  return Number.isSafeInteger(hops) && hops > 0 ? hops : 0;
}

/**
 * Resolve the client IP without trusting spoofable headers.
 */
function getClientIp(c: Context): string | null {
  const hops = getTrustedProxyHops();
  if (hops > 0) {
    const forwarded = (c.req.header("x-forwarded-for") ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    const index = forwarded.length - hops;
    return index >= 0 ? forwarded[index] : null;
  }

  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    return null;
  }
}

/**
 * Parse and strictly validate an X-PAYMENT header.
 * Returns null when the header is not a well-formed x402 v1 "exact" payload.
 */
function parsePaymentHeader(header: string): PaymentPayload | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(header, "base64").toString("utf-8"));
  } catch {
    return null;
  }

  if (!decoded || typeof decoded !== "object") return null;
  const candidate = decoded as Partial<PaymentPayload>;
  const authorization = candidate.payload?.authorization;

  if (
    candidate.x402Version !== X402_VERSION ||
    candidate.scheme !== "exact" ||
    typeof candidate.network !== "string" ||
    typeof candidate.payload?.signature !== "string" ||
    !SIGNATURE_PATTERN.test(candidate.payload.signature) ||
    !authorization ||
    typeof authorization.from !== "string" ||
    typeof authorization.to !== "string" ||
    !isAddress(authorization.from) ||
    !isAddress(authorization.to) ||
    typeof authorization.value !== "string" ||
    typeof authorization.validAfter !== "string" ||
    typeof authorization.validBefore !== "string" ||
    !UINT_PATTERN.test(authorization.value) ||
    !UINT_PATTERN.test(authorization.validAfter) ||
    !UINT_PATTERN.test(authorization.validBefore) ||
    typeof authorization.nonce !== "string" ||
    !BYTES32_PATTERN.test(authorization.nonce)
  ) {
    return null;
  }

  return {
    x402Version: X402_VERSION,
    scheme: "exact",
    network: candidate.network,
    payload: {
      signature: candidate.payload.signature,
      authorization: {
        from: authorization.from,
        to: authorization.to,
        value: authorization.value,
        validAfter: authorization.validAfter,
        validBefore: authorization.validBefore,
        nonce: authorization.nonce,
      },
    },
  };
}

/**
 * Issue a payment receipt
 */
async function issueReceipt(
  receiptId: string,
  payment: PaymentPayload,
  resource: string,
  txHash?: string
): Promise<PaymentReceipt> {
  const now = Date.now();
  const receipt: PaymentReceipt = {
    receiptId,
    x402Version: X402_VERSION,
    network: payment.network,
    txHash,
    payer: payment.payload.authorization.from,
    payee: payment.payload.authorization.to,
    amount: payment.payload.authorization.value,
    resource,
    timestamp: now,
    expiresAt: now + RECEIPT_TTL_SECONDS * 1000,
  };

  const redis = getRedis();
  await redis.setex(
    `${RECEIPT_CACHE_PREFIX}${receipt.receiptId}`,
    RECEIPT_TTL_SECONDS,
    JSON.stringify(receipt)
  );

  return receipt;
}

/**
 * Consume one free-tier request. The counter is incremented atomically
 * so concurrent requests cannot exceed the limit.
 */
async function consumeFreeTier(identifier: string, limit: number): Promise<boolean> {
  const redis = getRedis();
  const key = `${FREE_TIER_PREFIX}${identifier}`;
  const used = await redis.incr(key);

  if (used === 1) {
    await redis.expire(key, FREE_TIER_WINDOW_SECONDS);
  }

  return used <= limit;
}

/**
 * Check whether a payment network matches the configured network.
 */
function isAcceptedNetwork(paymentNetwork: string, configNetwork: string): boolean {
  const accepted = NETWORK_ALIASES[configNetwork] ?? [configNetwork];
  return accepted.includes(paymentNetwork);
}

/**
 * Validate a payment against the endpoint's requirements before touching the chain.
 */
function checkPaymentRequirements(
  payment: PaymentPayload,
  config: X402Config
): string | null {
  const { authorization } = payment.payload;

  if (!isAcceptedNetwork(payment.network, config.network!)) {
    return "Unsupported payment network";
  }

  if (authorization.to.toLowerCase() !== config.receiverAddress.toLowerCase()) {
    return "Invalid receiver address";
  }

  const amountCheck = verifyPaymentAmount(authorization.value, config.amountCents);
  if (!amountCheck.valid) {
    return "Insufficient payment amount";
  }

  const now = BigInt(Math.floor(Date.now() / 1000));
  if (now < BigInt(authorization.validAfter)) {
    return "Payment not yet valid";
  }
  if (now >= BigInt(authorization.validBefore)) {
    return "Payment expired";
  }

  return null;
}

/**
 * Reserve an authorization nonce. Returns the reservation key, or null when it was already presented.
 */
async function reserveNonce(payment: PaymentPayload): Promise<string | null> {
  const { from, nonce, validBefore } = payment.payload.authorization;
  const key = `${NONCE_PREFIX}${from.toLowerCase()}:${nonce.toLowerCase()}`;
  const now = Math.floor(Date.now() / 1000);
  const ttl = Math.max(Number(BigInt(validBefore) - BigInt(now)), 0) + NONCE_TTL_BUFFER_SECONDS;
  const reserved = await getRedis().set(key, "1", "EX", ttl, "NX");
  return reserved === "OK" ? key : null;
}

async function releaseNonce(key: string): Promise<void> {
  try {
    await getRedis().del(key);
  } catch (error) {
    console.error("[x402] Failed to release nonce reservation:", error);
  }
}

function serviceUnavailable(
  c: Context,
  message: string,
  extra: Record<string, unknown> = {}
): Response {
  c.header("Retry-After", RETRY_AFTER_SECONDS);
  return c.json({ error: message, code: "PAYMENT_UNAVAILABLE", ...extra }, 503);
}

/**
 * Record payment in database
 */
async function recordPayment(
  receipt: PaymentReceipt,
  endpoint: string,
  method: string,
  status: "pending" | "completed"
): Promise<void> {
  try {
    const db = getDb();
    await db.insert(apiPayments).values({
      receiptId: receipt.receiptId,
      payerAddress: receipt.payer,
      payeeAddress: receipt.payee,
      amountUsdc: receipt.amount,
      network: receipt.network,
      txHash: receipt.txHash,
      endpoint,
      method,
      paymentType: "x402",
      status,
      createdAt: new Date(receipt.timestamp),
    } as any);
  } catch (error) {
    console.error("[x402] Failed to record payment:", error);
  }
}

/**
 * Record API usage
 */
async function recordUsage(
  userIdentifier: string,
  endpoint: string,
  method: string,
  priceCents: number,
  paymentType: "x402" | "credits" | "free_tier"
): Promise<void> {
  try {
    const db = getDb();
    await db.insert(apiUsage).values({
      userIdentifier,
      endpoint,
      method,
      priceCents: String(priceCents),
      paymentType,
      createdAt: new Date(),
    } as any);
  } catch (error) {
    console.error("[x402] Failed to record usage:", error);
  }
}

/**
 * Create x402 payment middleware
 *
 * Supports:
 * - x402 on-chain payments, settled before the handler runs
 * - Prepaid credits for wallets authenticated by authMiddleware
 * - Free tier with rate limiting
 */
export function x402Middleware(config: X402Config) {
  const finalConfig = { ...DEFAULT_CONFIG, ...config };

  return createMiddleware(async (c: Context, next: Next): Promise<Response | void> => {
    if (!finalConfig.enabled) {
      await next();
      return;
    }

    const endpoint = finalConfig.endpoint || c.req.path;
    const method = c.req.method;
    const authenticatedWallet = c.get("walletAddress") as string | undefined;

    // Prepaid credits: only the authenticated wallet can spend its own balance
    if (c.req.header(CREDITS_REQUEST_HEADER) !== undefined && finalConfig.allowCredits) {
      if (!authenticatedWallet) {
        throw new HTTPException(401, { message: "Credits require authentication" });
      }

      const creditBalance = await checkCredits(authenticatedWallet);
      if (creditBalance >= finalConfig.amountCents) {
        const deduction = await deductCredits(
          authenticatedWallet,
          finalConfig.amountCents,
          endpoint
        );

        if (deduction.success) {
          c.header(CREDITS_HEADER, finalConfig.amountCents.toString());
          c.set("x402PaymentType" as never, "credits");
          await recordUsage(authenticatedWallet, endpoint, method, finalConfig.amountCents, "credits");
          await next();
          return;
        }
      }
    }

    const paymentHeader = c.req.header(PAYMENT_HEADER);

    if (!paymentHeader) {
      if (finalConfig.freeTierLimit && finalConfig.freeTierLimit > 0) {
        const userIdentifier = authenticatedWallet?.toLowerCase() || getClientIp(c) || "anonymous";

        if (await consumeFreeTier(userIdentifier, finalConfig.freeTierLimit)) {
          c.set("x402PaymentType" as never, "free_tier");
          await recordUsage(userIdentifier, endpoint, method, 0, "free_tier");
          await next();
          return;
        }
      }

      const requirement: PaymentRequirement = {
        scheme: "exact",
        network: finalConfig.network!,
        maxAmountRequired: centsToUsdcAmount(finalConfig.amountCents),
        resource: c.req.url,
        description:
          finalConfig.description ||
          `Payment required: $${(finalConfig.amountCents / 100).toFixed(2)}`,
        mimeType: "application/json",
        payTo: finalConfig.receiverAddress,
        maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
        asset: finalConfig.asset!,
        extra: { name: "USD Coin", version: "2" },
      };

      c.status(402);
      c.header("Content-Type", "application/json");
      c.header(
        "X-Payment-Required",
        JSON.stringify({
          x402Version: X402_VERSION,
          accepts: [requirement],
          error: "Payment required to access this resource",
        })
      );

      return c.json({
        error: "Payment required",
        code: "PAYMENT_REQUIRED",
        accepts: [requirement],
      });
    }

    const payment = parsePaymentHeader(paymentHeader);
    if (!payment) {
      throw new HTTPException(400, { message: "Invalid payment header format" });
    }

    const requirementError = checkPaymentRequirements(payment, finalConfig);
    if (requirementError) {
      throw new HTTPException(402, { message: requirementError });
    }

    const nonceKey = await reserveNonce(payment);
    if (!nonceKey) {
      throw new HTTPException(402, { message: "Nonce already used" });
    }

    const { authorization, signature } = payment.payload;
    let verification: PaymentVerificationResult;
    try {
      verification = await verifyPaymentOnChain({
        payer: authorization.from as Address,
        payee: authorization.to as Address,
        amount: authorization.value,
        signature,
        nonce: authorization.nonce,
        validAfter: authorization.validAfter,
        validBefore: authorization.validBefore,
      });
    } catch (error) {
      await releaseNonce(nonceKey);
      if (error instanceof PaymentVerificationUnavailableError) {
        return serviceUnavailable(c, "Payment verification temporarily unavailable");
      }
      throw error;
    }

    if (!verification.valid) {
      await releaseNonce(nonceKey);
      throw new HTTPException(402, {
        message: verification.error || "Payment verification failed",
      });
    }

    const receiptId = generateReceiptId();
    const settlement = await settlePayment(
      {
        from: authorization.from as Address,
        to: authorization.to as Address,
        value: authorization.value,
        validAfter: authorization.validAfter,
        validBefore: authorization.validBefore,
        nonce: authorization.nonce,
        signature,
      },
      receiptId,
      {
        resource: c.req.url,
        description: finalConfig.description,
        maxAmountRequired: centsToUsdcAmount(finalConfig.amountCents),
        maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
      }
    );

    if (settlement.status === "pending") {
      // The transfer may land on-chain: keep the nonce reserved and record it for reconciliation.
      const pendingReceipt = await issueReceipt(receiptId, payment, endpoint, settlement.txHash);
      await recordPayment(pendingReceipt, endpoint, method, "pending");
      return serviceUnavailable(c, "Payment settlement pending", {
        receiptId,
        txHash: settlement.txHash,
      });
    }

    if (!settlement.success) {
      await releaseNonce(nonceKey);
      if (settlement.retryable) {
        return serviceUnavailable(c, "Payment settlement temporarily unavailable");
      }
      throw new HTTPException(402, {
        message: settlement.error || "Payment settlement failed",
      });
    }

    const receipt = await issueReceipt(receiptId, payment, endpoint, settlement.txHash);
    await recordPayment(receipt, endpoint, method, "completed");
    await recordUsage(authorization.from, endpoint, method, finalConfig.amountCents, "x402");

    c.header(
      PAYMENT_RESPONSE_HEADER,
      JSON.stringify({
        success: true,
        network: payment.network,
        payer: authorization.from,
        amount: authorization.value,
        transaction: settlement.txHash,
        receiptId: receipt.receiptId,
      })
    );

    c.header(
      PAYMENT_RECEIPT_HEADER,
      Buffer.from(JSON.stringify(receipt)).toString("base64")
    );

    c.set("x402Payment" as never, {
      payer: authorization.from,
      amount: authorization.value,
      network: payment.network,
      receiptId: receipt.receiptId,
      txHash: settlement.txHash,
    });
    c.set("x402PaymentType" as never, "x402");

    await next();
  });
}

/**
 * Create x402 middleware for sweep API ($0.10 per call)
 */
export const sweepPaymentMiddleware = (receiverAddress: string) =>
  x402Middleware({
    amountCents: 10, // $0.10
    receiverAddress,
    description: "Sweep sweep execution fee",
    endpoint: "POST /sweep",
  });

/**
 * Create x402 middleware for quote API ($0.05 per call)
 */
export const quotePaymentMiddleware = (
  receiverAddress: string,
  enabled = true
) =>
  x402Middleware({
    amountCents: 5, // $0.05
    receiverAddress,
    enabled,
    description: "Sweep quote fee",
    endpoint: "POST /quote",
  });

/**
 * Create x402 middleware for DeFi deposit ($0.15 per call)
 */
export const defiDepositMiddleware = (receiverAddress: string) =>
  x402Middleware({
    amountCents: 15, // $0.15
    receiverAddress,
    description: "Sweep DeFi deposit fee",
    endpoint: "POST /defi/deposit",
  });

/**
 * Create x402 middleware for consolidate execute ($0.25 per call)
 */
export const consolidateExecuteMiddleware = (receiverAddress: string) =>
  x402Middleware({
    amountCents: 25, // $0.25
    receiverAddress,
    description: "Sweep consolidate execution fee",
    endpoint: "POST /consolidate/execute",
  });

/**
 * Create x402 middleware for DeFi positions ($0.05 per call)
 */
export const defiPositionsMiddleware = (receiverAddress: string) =>
  x402Middleware({
    amountCents: 5, // $0.05
    receiverAddress,
    description: "Sweep DeFi positions query fee",
    endpoint: "GET /defi/positions",
  });

/**
 * Helper to check if x402 payments are configured
 */
export function isX402Configured(): boolean {
  return !!process.env.X402_RECEIVER_ADDRESS;
}

/**
 * Get x402 receiver address from environment
 */
export function getX402ReceiverAddress(): string {
  const address = process.env.X402_RECEIVER_ADDRESS;
  if (!address) {
    throw new Error("X402_RECEIVER_ADDRESS environment variable not set");
  }
  return address;
}

/**
 * Get a receipt by ID
 */
export async function getReceipt(receiptId: string): Promise<PaymentReceipt | null> {
  const redis = getRedis();
  const cached = await redis.get(`${RECEIPT_CACHE_PREFIX}${receiptId}`);
  if (cached) {
    return JSON.parse(cached) as PaymentReceipt;
  }
  return null;
}

/**
 * Validate a receipt
 */
export async function validateReceipt(receiptId: string): Promise<boolean> {
  const receipt = await getReceipt(receiptId);
  if (!receipt) return false;
  return receipt.expiresAt > Date.now();
}

// Export utilities
export { centsToUsdcAmount, usdcAmountToCents };
