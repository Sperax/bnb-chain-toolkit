/**
 * x402 Facilitator Service
 *
 * Implements the x402 Facilitator role for payment settlement.
 * The facilitator acts as a trusted intermediary that:
 * 1. Verifies payment signatures
 * 2. Settles payments between payer and API
 * 3. Handles payment disputes
 */

import { randomUUID } from "node:crypto";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  TransactionReceiptNotFoundError,
  type Address,
  type Hash,
} from "viem";
import { base } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { getRedis } from "../../utils/redis.js";
import { getDb, apiPayments } from "../../db/index.js";
import { eq } from "drizzle-orm";
import {
  BASE_USDC_ADDRESS,
  PaymentVerificationUnavailableError,
  verifyPaymentOnChain,
} from "./index.js";

// Settlement cache prefix
const SETTLEMENT_CACHE_PREFIX = "x402:settlement:";
const DISPUTE_CACHE_PREFIX = "x402:dispute:";
const DISPUTE_LOCK_PREFIX = "x402:dispute:lock:";

const SETTLED_TTL_SECONDS = 86400;
const PENDING_TTL_SECONDS = 3600;
const DISPUTE_TTL_SECONDS = 604800;
const DISPUTE_LOCK_TTL_SECONDS = 300;
const FACILITATOR_TIMEOUT_MS = 30000;
// x402 v1 network name for Base mainnet
const FACILITATOR_NETWORK = "base";

// Settlement status
export type SettlementStatus =
  | "pending"
  | "verified"
  | "settled"
  | "failed"
  | "disputed"
  | "refunded";

// Payment authorization from x402 payload
export interface PaymentAuthorization {
  from: Address;
  to: Address;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
  signature: string;
}

// Settlement result
export interface SettlementResult {
  success: boolean;
  status: SettlementStatus;
  txHash?: string;
  error?: string;
  settledAt?: number;
  /** True when nothing reached the chain and the same authorization may be retried. */
  retryable?: boolean;
}

// Resource details forwarded to an external facilitator as x402 paymentRequirements
export interface SettlementRequirements {
  resource: string;
  description?: string;
  maxAmountRequired?: string;
  maxTimeoutSeconds?: number;
}

// Dispute request
export interface DisputeRequest {
  receiptId: string;
  reason: string;
  evidence?: string;
  requestedRefund: boolean;
}

// Dispute resolution
export interface DisputeResolution {
  disputeId: string;
  receiptId: string;
  status: "pending" | "approved" | "rejected";
  requestedRefund?: boolean;
  resolution?: string;
  refundTxHash?: string;
  resolvedAt?: number;
}

// Response body of an x402 v1 facilitator /settle call
interface FacilitatorSettleResponse {
  success?: boolean;
  errorReason?: string;
  transaction?: string;
  txHash?: string;
}

// USDC ABI for transfers
const USDC_ABI = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature) external",
  "function transfer(address to, uint256 amount) returns (bool)",
]);

/**
 * Get Base client for reading
 */
function getBaseClient() {
  const rpcUrl = process.env.RPC_BASE || "https://mainnet.base.org";
  return createPublicClient({
    chain: base,
    transport: http(rpcUrl),
  });
}

/**
 * Get Base wallet client for writing (settlement)
 */
function getBaseWalletClient() {
  const rpcUrl = process.env.RPC_BASE || "https://mainnet.base.org";
  const privateKey = process.env.FACILITATOR_PRIVATE_KEY;

  if (!privateKey) {
    throw new Error("FACILITATOR_PRIVATE_KEY not configured");
  }

  const account = privateKeyToAccount(privateKey as `0x${string}`);

  return createWalletClient({
    account,
    chain: base,
    transport: http(rpcUrl),
  });
}

/**
 * Settlement records are keyed by payer and nonce: EIP-3009 nonces are only
 * unique per authorizer, so two payers may legitimately use the same nonce.
 */
function settlementKey(from: string, nonce: string): string {
  return `${SETTLEMENT_CACHE_PREFIX}${from.toLowerCase()}:${nonce.toLowerCase()}`;
}

/**
 * Verify a payment authorization: shape, validity window, EIP-712 signature,
 * unused nonce and payer balance.
 *
 * Throws PaymentVerificationUnavailableError when on-chain state cannot be read.
 */
export async function verifyAuthorization(
  auth: PaymentAuthorization
): Promise<{ valid: boolean; error?: string }> {
  const result = await verifyPaymentOnChain({
    payer: auth.from,
    payee: auth.to,
    amount: auth.value,
    signature: auth.signature,
    nonce: auth.nonce,
    validAfter: auth.validAfter,
    validBefore: auth.validBefore,
  });

  return result.valid ? { valid: true } : { valid: false, error: result.error };
}

/**
 * Settle a payment using TransferWithAuthorization.
 *
 * Status semantics:
 * - "settled": the transfer is confirmed on-chain.
 * - "failed": the transfer did not happen. `retryable` marks transient failures.
 * - "pending": the transfer may have been broadcast but its outcome is unknown.
 *   Callers must not treat it as paid or as safely failed.
 */
export async function settlePayment(
  auth: PaymentAuthorization,
  receiptId: string,
  requirements?: SettlementRequirements
): Promise<SettlementResult> {
  const redis = getRedis();
  const cacheKey = settlementKey(auth.from, auth.nonce);

  const cached = await redis.get(cacheKey);
  if (cached) {
    const previous = JSON.parse(cached) as SettlementResult;
    if (previous.status !== "pending" || !previous.txHash) {
      return previous;
    }
    const resolved = await resolvePendingSettlement(previous.txHash as Hash, receiptId);
    if (resolved) {
      if (resolved.success) {
        await redis.setex(cacheKey, SETTLED_TTL_SECONDS, JSON.stringify(resolved));
      } else {
        await redis.del(cacheKey);
      }
      return resolved;
    }
    return previous;
  }

  let verification: { valid: boolean; error?: string };
  try {
    verification = await verifyAuthorization(auth);
  } catch (error) {
    if (error instanceof PaymentVerificationUnavailableError) {
      return { success: false, status: "failed", error: "Verification unavailable", retryable: true };
    }
    throw error;
  }

  if (!verification.valid) {
    return { success: false, status: "failed", error: verification.error };
  }

  const facilitatorUrl = process.env.X402_FACILITATOR_URL;
  const result = facilitatorUrl
    ? await settleWithExternalFacilitator(auth, facilitatorUrl, requirements)
    : await settleDirectly(auth);

  if (result.success) {
    await redis.setex(cacheKey, SETTLED_TTL_SECONDS, JSON.stringify(result));
    await updatePaymentStatus(receiptId, "completed", result.txHash);
  } else if (result.status === "pending") {
    await redis.setex(cacheKey, PENDING_TTL_SECONDS, JSON.stringify(result));
    await updatePaymentStatus(receiptId, "pending", result.txHash);
  }

  return result;
}

/**
 * Re-check a settlement whose transaction was broadcast but not confirmed.
 * Returns null while the outcome is still unknown.
 */
async function resolvePendingSettlement(
  txHash: Hash,
  receiptId: string
): Promise<SettlementResult | null> {
  try {
    const receipt = await getBaseClient().getTransactionReceipt({ hash: txHash });
    if (receipt.status === "success") {
      await updatePaymentStatus(receiptId, "completed", txHash);
      return { success: true, status: "settled", txHash, settledAt: Date.now() };
    }
    await updatePaymentStatus(receiptId, "failed", txHash);
    return { success: false, status: "failed", txHash, error: "Transaction reverted" };
  } catch (error) {
    if (!(error instanceof TransactionReceiptNotFoundError)) {
      console.error("[Facilitator] Pending settlement lookup error:", error);
    }
    return null;
  }
}

/**
 * Settle payment using an external x402 v1 facilitator.
 */
async function settleWithExternalFacilitator(
  auth: PaymentAuthorization,
  facilitatorUrl: string,
  requirements?: SettlementRequirements
): Promise<SettlementResult> {
  const network = FACILITATOR_NETWORK;
  const body = {
    x402Version: 1,
    paymentPayload: {
      x402Version: 1,
      scheme: "exact",
      network,
      payload: {
        signature: auth.signature,
        authorization: {
          from: auth.from,
          to: auth.to,
          value: auth.value,
          validAfter: auth.validAfter,
          validBefore: auth.validBefore,
          nonce: auth.nonce,
        },
      },
    },
    paymentRequirements: {
      scheme: "exact",
      network,
      maxAmountRequired: requirements?.maxAmountRequired ?? auth.value,
      resource: requirements?.resource ?? "",
      description: requirements?.description ?? "",
      mimeType: "application/json",
      payTo: auth.to,
      maxTimeoutSeconds: requirements?.maxTimeoutSeconds ?? 300,
      asset: BASE_USDC_ADDRESS,
      extra: { name: "USD Coin", version: "2" },
    },
  };

  let response: Response;
  try {
    response = await fetch(`${facilitatorUrl.replace(/\/+$/, "")}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FACILITATOR_TIMEOUT_MS),
    });
  } catch (error) {
    // The request may have reached the facilitator before the connection dropped.
    console.error("[Facilitator] External settlement request error:", error);
    return { success: false, status: "pending", error: "Settlement outcome unknown" };
  }

  if (response.status >= 500) {
    console.error(`[Facilitator] External settlement returned HTTP ${response.status}`);
    return { success: false, status: "pending", error: "Settlement outcome unknown" };
  }

  const data = (await response.json().catch(() => null)) as FacilitatorSettleResponse | null;
  const txHash = data?.transaction || data?.txHash || undefined;

  if (!response.ok || !data || data.success !== true || !txHash) {
    if (data?.errorReason) {
      console.error("[Facilitator] External settlement rejected:", data.errorReason);
    }
    return { success: false, status: "failed", txHash, error: "Settlement rejected" };
  }

  return { success: true, status: "settled", txHash, settledAt: Date.now() };
}

/**
 * Settle payment directly on-chain with the facilitator wallet.
 */
async function settleDirectly(auth: PaymentAuthorization): Promise<SettlementResult> {
  let hash: Hash;
  try {
    const walletClient = getBaseWalletClient();
    hash = await (walletClient as any).writeContract({
      address: BASE_USDC_ADDRESS,
      abi: USDC_ABI,
      functionName: "transferWithAuthorization",
      args: [
        auth.from,
        auth.to,
        BigInt(auth.value),
        BigInt(auth.validAfter),
        BigInt(auth.validBefore),
        auth.nonce as `0x${string}`,
        auth.signature as `0x${string}`,
      ],
    });
  } catch (error) {
    console.error("[Facilitator] Direct settlement submission error:", error);
    return { success: false, status: "failed", error: "Settlement failed", retryable: true };
  }

  try {
    const receipt = await getBaseClient().waitForTransactionReceipt({
      hash,
      confirmations: 1,
    });

    if (receipt.status !== "success") {
      return { success: false, status: "failed", txHash: hash, error: "Transaction reverted" };
    }

    return { success: true, status: "settled", txHash: hash, settledAt: Date.now() };
  } catch (error) {
    console.error("[Facilitator] Settlement confirmation error:", error);
    return { success: false, status: "pending", txHash: hash, error: "Settlement outcome unknown" };
  }
}

/**
 * Update payment status in database
 */
async function updatePaymentStatus(
  receiptId: string,
  status: "pending" | "completed" | "failed" | "refunded",
  txHash?: string
): Promise<void> {
  try {
    const db = getDb();
    await db
      .update(apiPayments)
      .set({
        status,
        updatedAt: new Date(),
        ...(txHash ? { txHash } : {}),
      } as any)
      .where(eq(apiPayments.receiptId, receiptId));
  } catch (error) {
    console.error("[Facilitator] Database update error:", error);
  }
}

/**
 * File a dispute for a payment
 */
export async function fileDispute(
  request: DisputeRequest
): Promise<{ disputeId: string; status: string }> {
  const redis = getRedis();
  const disputeId = `dispute_${randomUUID()}`;
  const cacheKey = `${DISPUTE_CACHE_PREFIX}${disputeId}`;

  const dispute: DisputeResolution = {
    disputeId,
    receiptId: request.receiptId,
    status: "pending",
    requestedRefund: request.requestedRefund,
  };

  await redis.setex(cacheKey, DISPUTE_TTL_SECONDS, JSON.stringify(dispute));

  return {
    disputeId,
    status: "pending",
  };
}

/**
 * Get dispute status
 */
export async function getDisputeStatus(
  disputeId: string
): Promise<DisputeResolution | null> {
  const redis = getRedis();
  const cacheKey = `${DISPUTE_CACHE_PREFIX}${disputeId}`;
  const cached = await redis.get(cacheKey);

  if (cached) {
    return JSON.parse(cached) as DisputeResolution;
  }

  return null;
}

/**
 * Resolve a dispute (admin function).
 *
 * Approving a dispute that requested a refund returns the settled USDC amount
 * to the payer from the facilitator wallet. If the refund does not confirm,
 * the dispute stays pending so the resolution can be retried.
 */
export async function resolveDispute(
  disputeId: string,
  approved: boolean,
  resolution: string
): Promise<DisputeResolution> {
  const redis = getRedis();
  const cacheKey = `${DISPUTE_CACHE_PREFIX}${disputeId}`;
  const lockKey = `${DISPUTE_LOCK_PREFIX}${disputeId}`;

  const locked = await redis.set(lockKey, "1", "EX", DISPUTE_LOCK_TTL_SECONDS, "NX");
  if (locked !== "OK") {
    throw new Error("Dispute resolution already in progress");
  }

  try {
    const cached = await redis.get(cacheKey);
    if (!cached) {
      throw new Error("Dispute not found");
    }

    const dispute = JSON.parse(cached) as DisputeResolution;
    if (dispute.status !== "pending") {
      throw new Error("Dispute already resolved");
    }

    if (approved && dispute.requestedRefund !== false) {
      const db = getDb();
      const [payment] = await db
        .select()
        .from(apiPayments)
        .where(eq(apiPayments.receiptId, dispute.receiptId))
        .limit(1);

      if (!payment || payment.paymentType !== "x402" || payment.status !== "completed") {
        throw new Error("No settled x402 payment to refund");
      }

      const refund = await processRefund(
        payment.payerAddress as Address,
        payment.amountUsdc,
        resolution
      );

      if (!refund.success) {
        throw new Error("Refund failed");
      }

      dispute.refundTxHash = refund.txHash;
      await updatePaymentStatus(dispute.receiptId, "refunded");
    }

    dispute.status = approved ? "approved" : "rejected";
    dispute.resolution = resolution;
    dispute.resolvedAt = Date.now();

    await redis.setex(cacheKey, DISPUTE_TTL_SECONDS, JSON.stringify(dispute));

    return dispute;
  } finally {
    await redis.del(lockKey);
  }
}

/**
 * Process a refund
 */
export async function processRefund(
  to: Address,
  amount: string,
  reason: string
): Promise<{ success: boolean; txHash?: string; error?: string }> {
  let hash: Hash;
  try {
    const walletClient = getBaseWalletClient();
    hash = await (walletClient as any).writeContract({
      address: BASE_USDC_ADDRESS,
      abi: USDC_ABI,
      functionName: "transfer",
      args: [to, BigInt(amount)],
    });
  } catch (error) {
    console.error("[Facilitator] Refund submission error:", { to, amount, reason, error });
    return { success: false, error: "Refund failed" };
  }

  try {
    const receipt = await getBaseClient().waitForTransactionReceipt({
      hash,
      confirmations: 1,
    });

    if (receipt.status !== "success") {
      return { success: false, txHash: hash, error: "Refund transaction reverted" };
    }

    return { success: true, txHash: hash };
  } catch (error) {
    console.error("[Facilitator] Refund confirmation error:", { to, amount, reason, txHash: hash, error });
    return { success: false, txHash: hash, error: "Refund outcome unknown" };
  }
}

/**
 * Get settlement status for a payer's authorization nonce
 */
export async function getSettlementStatus(
  from: string,
  nonce: string
): Promise<SettlementResult | null> {
  const redis = getRedis();
  const cached = await redis.get(settlementKey(from, nonce));

  if (cached) {
    return JSON.parse(cached) as SettlementResult;
  }

  return null;
}
