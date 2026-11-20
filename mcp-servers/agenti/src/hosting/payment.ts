/**
 * MCP Hosting Platform - Payment verification
 * @description Verifies the X-Payment-Proof transaction hash for paid hosted tools on Base
 * @author nirholas
 */

import {
  createPublicClient,
  http,
  isAddress,
  TransactionReceiptNotFoundError,
  type Hex,
  type PublicClient,
} from "viem"
import { base } from "viem/chains"

export const BASE_USDC_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
const ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
const TX_HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/

/** Base produces a block every 2 seconds: 1800 blocks is one hour. */
const MAX_PROOF_AGE_BLOCKS = 1800n
const PROOF_RETENTION_MS = 2 * 60 * 60 * 1000

/** Thrown when the Base RPC cannot be reached, so callers can tell "retry" apart from "invalid". */
export class PaymentVerificationUnavailableError extends Error {
  constructor(cause: unknown) {
    super("Payment verification is temporarily unavailable", { cause })
    this.name = "PaymentVerificationUnavailableError"
  }
}

export interface HostedPaymentRequirement {
  /** Price in USD; paid in USDC (6 decimals). */
  amountUsd: number
  recipient: string
}

export type HostedPaymentResult =
  | { valid: true; txHash: Hex; paidAmount: bigint }
  | { valid: false; error: string }

/** Transaction hashes already accepted, mapped to the time they may be forgotten. */
const consumedProofs = new Map<string, number>()

let baseClient: PublicClient | undefined

function getBaseClient(): PublicClient {
  baseClient ??= createPublicClient({
    chain: base,
    transport: http(process.env.BASE_RPC_URL || undefined),
  }) as PublicClient
  return baseClient
}

function pruneConsumedProofs(now: number): void {
  for (const [hash, expiresAt] of consumedProofs) {
    if (expiresAt <= now) consumedProofs.delete(hash)
  }
}

function addressTopic(address: string): string {
  return `0x${address.slice(2).toLowerCase().padStart(64, "0")}`
}

export function usdToUsdcUnits(amountUsd: number): bigint {
  return BigInt(Math.round(amountUsd * 1_000_000))
}

/**
 * Accepts a payment proof only when it is the hash of a successful Base transaction,
 * mined within the last hour, that moves at least the tool price in USDC to the
 * recipient, and that has not already paid for another call.
 */
export async function verifyHostedToolPayment(
  proof: string,
  requirement: HostedPaymentRequirement,
  client: PublicClient = getBaseClient()
): Promise<HostedPaymentResult> {
  if (!TX_HASH_PATTERN.test(proof)) {
    return { valid: false, error: "Payment proof must be a Base transaction hash" }
  }
  if (!isAddress(requirement.recipient)) {
    return { valid: false, error: "Server payout address is not configured" }
  }

  const txHash = proof.toLowerCase() as Hex
  const now = Date.now()
  pruneConsumedProofs(now)
  if (consumedProofs.has(txHash)) {
    return { valid: false, error: "Payment proof has already been used" }
  }
  // Reserve before awaiting so concurrent calls cannot spend the same transaction twice.
  consumedProofs.set(txHash, now + PROOF_RETENTION_MS)

  try {
    const result = await checkTransfer(txHash, requirement, client)
    if (!result.valid) consumedProofs.delete(txHash)
    return result
  } catch (error) {
    consumedProofs.delete(txHash)
    throw error
  }
}

async function checkTransfer(
  txHash: Hex,
  requirement: HostedPaymentRequirement,
  client: PublicClient
): Promise<HostedPaymentResult> {
  let receipt: Awaited<ReturnType<PublicClient["getTransactionReceipt"]>>
  let latestBlock: bigint
  try {
    ;[receipt, latestBlock] = await Promise.all([
      client.getTransactionReceipt({ hash: txHash }),
      client.getBlockNumber(),
    ])
  } catch (error) {
    if (error instanceof TransactionReceiptNotFoundError) {
      return { valid: false, error: "Payment transaction not found or not yet mined" }
    }
    throw new PaymentVerificationUnavailableError(error)
  }

  if (receipt.status !== "success") {
    return { valid: false, error: "Payment transaction reverted" }
  }
  if (latestBlock - receipt.blockNumber > MAX_PROOF_AGE_BLOCKS) {
    return { valid: false, error: "Payment transaction is older than one hour" }
  }

  const recipientTopic = addressTopic(requirement.recipient)
  const paidAmount = receipt.logs
    .filter(
      (log) =>
        log.address.toLowerCase() === BASE_USDC_ADDRESS.toLowerCase() &&
        log.topics[0] === ERC20_TRANSFER_TOPIC &&
        log.topics[2]?.toLowerCase() === recipientTopic
    )
    .reduce((sum, log) => sum + BigInt(log.data), 0n)

  const required = usdToUsdcUnits(requirement.amountUsd)
  if (paidAmount < required) {
    return {
      valid: false,
      error: `Payment transfers ${paidAmount} USDC units to the payout address; ${required} required`,
    }
  }

  return { valid: true, txHash, paidAmount }
}
