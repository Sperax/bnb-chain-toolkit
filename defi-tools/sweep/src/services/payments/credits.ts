/**
 * Prepaid Credits Service
 *
 * Manages prepaid API credits for users.
 * Users can deposit USDC to get API credits that are deducted per request.
 */

import { eq, sql, and, desc } from "drizzle-orm";
import { getDb, apiCredits, apiCreditTransactions } from "../../db/index.js";
import { getRedis } from "../../utils/redis.js";
import { PaymentVerificationUnavailableError, getUsdcDepositFromTx } from "./index.js";
import { isAddress, type Address, type Hex } from "viem";

// Credit constants
const CREDIT_CACHE_PREFIX = "credits:";
const CREDIT_CACHE_TTL = 60; // 1 minute cache

// Minimum deposit (in cents) - $1.00
const MIN_DEPOSIT_CENTS = 100;

// Maximum credit balance (in cents) - $10,000
const MAX_CREDIT_BALANCE_CENTS = 1000000;

// Credit expiry (90 days in milliseconds)
const CREDIT_EXPIRY_MS = 90 * 24 * 60 * 60 * 1000;

// Redis key guarding each deposit transaction against double crediting
const DEPOSIT_TX_PREFIX = "credits:tx:";

const TX_HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;

const USDC_MICROS_PER_CENT = 10_000n;

// Transaction types
export type CreditTransactionType =
  | "deposit"
  | "deduction"
  | "refund"
  | "expiry"
  | "adjustment";

// Credit transaction
export interface CreditTransaction {
  id: string;
  walletAddress: string;
  type: CreditTransactionType;
  amountCents: number;
  balanceAfter: number;
  endpoint?: string;
  txHash?: string;
  description?: string;
  createdAt: Date;
}

// Credit balance response
export interface CreditBalance {
  walletAddress: string;
  balanceCents: number;
  balanceUsd: string;
  expiresAt: Date | null;
  lastUpdated: Date;
}

/**
 * Get credit balance for a wallet
 */
export async function getCredits(walletAddress: string): Promise<CreditBalance> {
  const normalizedAddress = walletAddress.toLowerCase();

  // Check cache first
  const redis = getRedis();
  const cacheKey = `${CREDIT_CACHE_PREFIX}${normalizedAddress}`;
  const cached = await redis.get(cacheKey);

  if (cached) {
    const parsed = JSON.parse(cached) as CreditBalance;
    return {
      ...parsed,
      expiresAt: parsed.expiresAt ? new Date(parsed.expiresAt) : null,
      lastUpdated: new Date(parsed.lastUpdated),
    };
  }

  // Query database
  const db = getDb();
  const result = await db
    .select()
    .from(apiCredits)
    .where(eq(apiCredits.walletAddress, normalizedAddress))
    .limit(1);

  let balance: CreditBalance;

  if (result.length === 0) {
    // No credits found, return zero balance
    balance = {
      walletAddress: normalizedAddress,
      balanceCents: 0,
      balanceUsd: "0.00",
      expiresAt: null,
      lastUpdated: new Date(),
    };
  } else {
    const record = result[0];
    balance = {
      walletAddress: normalizedAddress,
      balanceCents: parseInt(record.balanceCents || "0"),
      balanceUsd: (parseInt(record.balanceCents || "0") / 100).toFixed(2),
      expiresAt: record.expiresAt,
      lastUpdated: record.updatedAt || new Date(),
    };
  }

  // Cache the result
  await redis.setex(cacheKey, CREDIT_CACHE_TTL, JSON.stringify(balance));

  return balance;
}

async function invalidateCreditCache(normalizedAddress: string): Promise<void> {
  await getRedis().del(`${CREDIT_CACHE_PREFIX}${normalizedAddress}`);
}

/**
 * Check if wallet has sufficient credits
 */
export async function checkCredits(walletAddress: string): Promise<number> {
  const balance = await getCredits(walletAddress);
  return balance.balanceCents;
}

/**
 * Deduct credits from wallet.
 *
 * The balance check and the decrement run as one conditional UPDATE, so
 * concurrent requests can never spend the same credits twice.
 */
export async function deductCredits(
  walletAddress: string,
  amountCents: number,
  endpoint?: string
): Promise<{ success: boolean; newBalance: number; error?: string }> {
  const normalizedAddress = walletAddress.toLowerCase();

  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    return { success: false, newBalance: 0, error: "Invalid deduction amount" };
  }

  try {
    const db = getDb();

    const newBalance = await db.transaction(async (tx) => {
      const updated = await tx
        .update(apiCredits)
        .set({
          balanceCents: sql`(${apiCredits.balanceCents}::bigint - ${amountCents})::text`,
          updatedAt: new Date(),
        } as any)
        .where(
          and(
            eq(apiCredits.walletAddress, normalizedAddress),
            sql`${apiCredits.balanceCents}::bigint >= ${amountCents}`
          )
        )
        .returning({ balanceCents: apiCredits.balanceCents });

      if (updated.length === 0) {
        return null;
      }

      const balanceAfter = parseInt(updated[0].balanceCents);

      await tx.insert(apiCreditTransactions).values({
        walletAddress: normalizedAddress,
        type: "deduction",
        amountCents: (-amountCents).toString(),
        balanceAfter: balanceAfter.toString(),
        endpoint,
        description: `API request: ${endpoint}`,
      } as any);

      return balanceAfter;
    });

    if (newBalance === null) {
      return { success: false, newBalance: 0, error: "Insufficient credits" };
    }

    await invalidateCreditCache(normalizedAddress);

    return { success: true, newBalance };
  } catch (error) {
    console.error("[Credits] Deduction error:", error);
    return { success: false, newBalance: 0, error: "Deduction failed" };
  }
}

/**
 * Atomically add cents to a wallet balance and record the ledger entry.
 * Creates the balance row when missing and refuses to exceed the maximum balance.
 */
async function applyCredit(
  normalizedAddress: string,
  amountCents: number,
  type: "deposit" | "refund",
  txHash: string | undefined,
  description: string
): Promise<{ success: boolean; newBalance: number; error?: string }> {
  const maxBalanceError = `Maximum credit balance is $${(MAX_CREDIT_BALANCE_CENTS / 100).toFixed(2)}`;

  if (amountCents > MAX_CREDIT_BALANCE_CENTS) {
    return { success: false, newBalance: 0, error: maxBalanceError };
  }

  try {
    const db = getDb();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + CREDIT_EXPIRY_MS);

    const newBalance = await db.transaction(async (tx) => {
      const upserted = await tx
        .insert(apiCredits)
        .values({
          walletAddress: normalizedAddress,
          balanceCents: amountCents.toString(),
          expiresAt,
          createdAt: now,
          updatedAt: now,
        } as any)
        .onConflictDoUpdate({
          target: apiCredits.walletAddress,
          set: {
            balanceCents: sql`(${apiCredits.balanceCents}::bigint + ${amountCents})::text`,
            expiresAt,
            updatedAt: now,
          } as any,
          setWhere: sql`${apiCredits.balanceCents}::bigint + ${amountCents} <= ${MAX_CREDIT_BALANCE_CENTS}`,
        })
        .returning({ balanceCents: apiCredits.balanceCents });

      if (upserted.length === 0) {
        return null;
      }

      const balanceAfter = parseInt(upserted[0].balanceCents);

      await tx.insert(apiCreditTransactions).values({
        walletAddress: normalizedAddress,
        type,
        amountCents: amountCents.toString(),
        balanceAfter: balanceAfter.toString(),
        txHash,
        description,
      } as any);

      return balanceAfter;
    });

    if (newBalance === null) {
      return { success: false, newBalance: 0, error: maxBalanceError };
    }

    await invalidateCreditCache(normalizedAddress);

    return { success: true, newBalance };
  } catch (error) {
    console.error("[Credits] Add credits error:", error);
    return { success: false, newBalance: 0, error: "Failed to add credits" };
  }
}

/**
 * Add credits to wallet (from a verified USDC deposit)
 */
export async function addCredits(
  walletAddress: string,
  amountCents: number,
  txHash?: string,
  description?: string
): Promise<{ success: boolean; newBalance: number; error?: string }> {
  if (!Number.isSafeInteger(amountCents) || amountCents < MIN_DEPOSIT_CENTS) {
    return {
      success: false,
      newBalance: 0,
      error: `Minimum deposit is $${(MIN_DEPOSIT_CENTS / 100).toFixed(2)}`,
    };
  }

  return applyCredit(
    walletAddress.toLowerCase(),
    amountCents,
    "deposit",
    txHash,
    description || "USDC deposit"
  );
}

/**
 * Refund credits to wallet
 */
export async function refundCredits(
  walletAddress: string,
  amountCents: number,
  reason?: string
): Promise<{ success: boolean; newBalance: number; error?: string }> {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    return { success: false, newBalance: 0, error: "Invalid refund amount" };
  }

  return applyCredit(
    walletAddress.toLowerCase(),
    amountCents,
    "refund",
    undefined,
    `Refund: ${reason || "API request failed"}`
  );
}

/**
 * Get credit transaction history
 */
export async function getCreditHistory(
  walletAddress: string,
  limit = 50,
  offset = 0
): Promise<CreditTransaction[]> {
  const normalizedAddress = walletAddress.toLowerCase();

  try {
    const db = getDb();
    const results = await db
      .select()
      .from(apiCreditTransactions)
      .where(eq(apiCreditTransactions.walletAddress, normalizedAddress))
      .orderBy(desc(apiCreditTransactions.createdAt))
      .limit(limit)
      .offset(offset);

    return results.map((r) => ({
      id: r.id,
      walletAddress: r.walletAddress,
      type: r.type as CreditTransactionType,
      amountCents: parseInt(r.amountCents || "0"),
      balanceAfter: parseInt(r.balanceAfter || "0"),
      endpoint: r.endpoint || undefined,
      txHash: r.txHash || undefined,
      description: r.description || undefined,
      createdAt: r.createdAt || new Date(),
    }));
  } catch (error) {
    console.error("[Credits] History fetch error:", error);
    return [];
  }
}

export interface DepositCreditResult {
  success: boolean;
  creditsAdded?: number;
  newBalance?: number;
  error?: string;
  /** True when the deposit could not be checked yet and the caller may retry. */
  retryable?: boolean;
}

/**
 * Verify a USDC deposit on Base and credit the sender.
 *
 * The amount is read from the confirmed transaction's Transfer logs
 * (sender -> credits deposit address), never from the caller. Each
 * transaction hash is credited at most once.
 */
export async function creditVerifiedDeposit(
  walletAddress: string,
  txHash: string,
  description = "USDC deposit"
): Promise<DepositCreditResult> {
  if (!isAddress(walletAddress)) {
    return { success: false, error: "Invalid wallet address" };
  }
  if (!TX_HASH_PATTERN.test(txHash)) {
    return { success: false, error: "Invalid transaction hash" };
  }

  const normalizedAddress = walletAddress.toLowerCase();
  const normalizedTxHash = txHash.toLowerCase() as Hex;
  const redis = getRedis();
  const processedKey = `${DEPOSIT_TX_PREFIX}${normalizedTxHash}`;

  const reserved = await redis.set(processedKey, normalizedAddress, "NX");
  if (reserved !== "OK") {
    return { success: false, error: "Transaction already processed" };
  }

  let credited = false;
  try {
    const db = getDb();
    const prior = await db
      .select({ id: apiCreditTransactions.id })
      .from(apiCreditTransactions)
      .where(eq(apiCreditTransactions.txHash, normalizedTxHash))
      .limit(1);

    if (prior.length > 0) {
      credited = true;
      return { success: false, error: "Transaction already processed" };
    }

    let deposit;
    try {
      deposit = await getUsdcDepositFromTx(
        normalizedTxHash,
        normalizedAddress as Address,
        getCreditsDepositAddress() as Address
      );
    } catch (error) {
      if (error instanceof PaymentVerificationUnavailableError) {
        return { success: false, error: "Deposit verification unavailable", retryable: true };
      }
      throw error;
    }

    if (!deposit) {
      return {
        success: false,
        error: "No confirmed USDC transfer from this wallet to the deposit address",
      };
    }

    // USDC has 6 decimals: 1 cent = 10,000 micro-USDC
    const cents = Number(deposit.amount / USDC_MICROS_PER_CENT);
    const result = await addCredits(normalizedAddress, cents, normalizedTxHash, description);

    if (!result.success) {
      return { success: false, error: result.error };
    }

    credited = true;
    return { success: true, creditsAdded: cents, newBalance: result.newBalance };
  } catch (error) {
    console.error("[Credits] Deposit processing error:", error);
    return { success: false, error: "Deposit processing failed", retryable: true };
  } finally {
    if (!credited) {
      await redis.del(processedKey);
    }
  }
}

/**
 * Process a deposit notification.
 *
 * The notification only identifies the transaction; the credited amount is
 * always taken from the chain.
 */
export async function processDepositWebhook(
  walletAddress: string,
  txHash: string
): Promise<DepositCreditResult> {
  return creditVerifiedDeposit(walletAddress, txHash, "USDC deposit via webhook");
}

/**
 * Get the deposit address for credits
 */
export function getCreditsDepositAddress(): string {
  const address = process.env.X402_RECEIVER_ADDRESS;
  if (!address) {
    throw new Error("X402_RECEIVER_ADDRESS not configured");
  }
  return address;
}

/**
 * Expire old credits (should be run periodically)
 */
export async function expireOldCredits(): Promise<{ expired: number }> {
  try {
    const db = getDb();
    const now = new Date();

    // Find expired credits
    const expired = await db
      .select()
      .from(apiCredits)
      .where(
        and(
          sql`${apiCredits.expiresAt} < ${now}`,
          sql`${apiCredits.balanceCents}::integer > 0`
        )
      );

    let expiredCount = 0;

    for (const record of expired) {
      const balance = parseInt(record.balanceCents || "0");

      // Record expiry transaction
      await db.insert(apiCreditTransactions).values({
        walletAddress: record.walletAddress,
        type: "expiry",
        amountCents: (-balance).toString(),
        balanceAfter: "0",
        description: "Credits expired after 90 days",
      } as any);

      // Zero out balance
      await db
        .update(apiCredits)
        .set({
          balanceCents: "0",
          updatedAt: new Date(),
        } as any)
        .where(eq(apiCredits.walletAddress, record.walletAddress));

      // Invalidate cache
      const redis = getRedis();
      await redis.del(`${CREDIT_CACHE_PREFIX}${record.walletAddress}`);

      expiredCount++;
    }

    return { expired: expiredCount };
  } catch (error) {
    console.error("[Credits] Expiry error:", error);
    return { expired: 0 };
  }
}
