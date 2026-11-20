/**
 * Payment Verification Service
 *
 * Handles on-chain payment verification for x402 protocol.
 * Verifies USDC transfers on Base network.
 */

import {
  type Address,
  type Hex,
  type PublicClient,
  TransactionReceiptNotFoundError,
  isAddress,
  verifyTypedData,
} from "viem";
import { getViemClient } from "../../utils/viem.js";

// USDC contract on Base
export const BASE_USDC_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;

// Base chain ID
const BASE_CHAIN_ID = 8453;

// Verification timeout (2 seconds as per requirements)
const VERIFICATION_TIMEOUT_MS = 2000;

// EIP-712 domain of the Base USDC contract (FiatTokenV2_2)
const USDC_EIP712_DOMAIN = {
  name: "USD Coin",
  version: "2",
  chainId: BASE_CHAIN_ID,
  verifyingContract: BASE_USDC_ADDRESS,
} as const;

// EIP-3009 TransferWithAuthorization typed data
const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

const UINT_PATTERN = /^\d{1,78}$/;
const BYTES32_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const SIGNATURE_PATTERN = /^0x[0-9a-fA-F]+$/;

// Inline ABIs for readContract
const BALANCE_OF_ABI = [
  {
    name: "balanceOf",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

const AUTHORIZATION_STATE_ABI = [
  {
    name: "authorizationState",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "authorizer", type: "address" },
      { name: "nonce", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

// Payment verification parameters
export interface PaymentVerificationParams {
  payer: Address;
  payee: Address;
  amount: string;
  signature: string;
  nonce: string;
  validAfter: string;
  validBefore: string;
}

// Payment verification result
export interface PaymentVerificationResult {
  valid: boolean;
  error?: string;
  txHash?: string;
  blockNumber?: bigint;
}

/**
 * Thrown when on-chain state cannot be read (RPC outage, timeout).
 * Callers must fail closed and ask the client to retry instead of
 * treating the payment as valid or invalid.
 */
export class PaymentVerificationUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("On-chain payment verification is temporarily unavailable");
    this.name = "PaymentVerificationUnavailableError";
    this.cause = cause;
  }
}

// Get Base client using existing utility
function getBaseClient(): PublicClient {
  return getViemClient("base");
}

/**
 * Check that every field of an authorization is well formed.
 */
export function isWellFormedAuthorization(params: PaymentVerificationParams): boolean {
  return (
    isAddress(params.payer) &&
    isAddress(params.payee) &&
    UINT_PATTERN.test(params.amount) &&
    UINT_PATTERN.test(params.validAfter) &&
    UINT_PATTERN.test(params.validBefore) &&
    BYTES32_PATTERN.test(params.nonce) &&
    SIGNATURE_PATTERN.test(params.signature)
  );
}

/**
 * Verify the EIP-712 TransferWithAuthorization signature was produced by the payer.
 * Signature checks are local and need no RPC access.
 */
export async function verifyTransferAuthorizationSignature(
  params: PaymentVerificationParams
): Promise<boolean> {
  if (!isWellFormedAuthorization(params)) {
    return false;
  }

  try {
    return await verifyTypedData({
      address: params.payer,
      domain: USDC_EIP712_DOMAIN,
      types: TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: "TransferWithAuthorization",
      message: {
        from: params.payer,
        to: params.payee,
        value: BigInt(params.amount),
        validAfter: BigInt(params.validAfter),
        validBefore: BigInt(params.validBefore),
        nonce: params.nonce as Hex,
      },
      signature: params.signature as Hex,
    });
  } catch {
    return false;
  }
}

/**
 * Verify payment on-chain
 *
 * Checks:
 * 1. Authorization fields are well formed and inside their validity window
 * 2. Signature is a valid EIP-3009 TransferWithAuthorization by the payer
 * 3. Payer has sufficient USDC balance
 * 4. Authorization nonce hasn't been used
 *
 * Throws PaymentVerificationUnavailableError when on-chain state cannot be read.
 */
export async function verifyPaymentOnChain(
  params: PaymentVerificationParams
): Promise<PaymentVerificationResult> {
  if (!isWellFormedAuthorization(params)) {
    return { valid: false, error: "Malformed payment authorization" };
  }

  const now = BigInt(Math.floor(Date.now() / 1000));

  if (now < BigInt(params.validAfter)) {
    return { valid: false, error: "Payment authorization not yet valid" };
  }

  if (now >= BigInt(params.validBefore)) {
    return { valid: false, error: "Payment authorization expired" };
  }

  if (!(await verifyTransferAuthorizationSignature(params))) {
    return { valid: false, error: "Invalid payment signature" };
  }

  const startTime = Date.now();
  let balance: bigint;
  let nonceUsed: boolean;

  try {
    const client = getBaseClient();
    // Note: Using 'as any' to bypass viem type incompatibilities with authorizationList
    [balance, nonceUsed] = await Promise.all([
      (client as any).readContract({
        address: BASE_USDC_ADDRESS,
        abi: BALANCE_OF_ABI,
        functionName: "balanceOf",
        args: [params.payer],
      }) as Promise<bigint>,
      (client as any).readContract({
        address: BASE_USDC_ADDRESS,
        abi: AUTHORIZATION_STATE_ABI,
        functionName: "authorizationState",
        args: [params.payer, params.nonce as Hex],
      }) as Promise<boolean>,
    ]);
  } catch (error) {
    console.error("[Payment] On-chain verification error:", error);
    throw new PaymentVerificationUnavailableError(error);
  }

  const elapsed = Date.now() - startTime;
  if (elapsed > VERIFICATION_TIMEOUT_MS) {
    console.warn(
      `[Payment] Verification took ${elapsed}ms, exceeding ${VERIFICATION_TIMEOUT_MS}ms target`
    );
  }

  if (nonceUsed) {
    return { valid: false, error: "Authorization nonce already used" };
  }

  if (balance < BigInt(params.amount)) {
    return { valid: false, error: "Insufficient USDC balance" };
  }

  return { valid: true };
}

/**
 * Check USDC transfer on Base
 *
 * Looks for a Transfer event from payer to payee with the specified amount.
 */
export async function checkUsdcTransfer(
  payer: Address,
  payee: Address,
  amount: string,
  fromBlock?: bigint
): Promise<{
  found: boolean;
  txHash?: string;
  blockNumber?: bigint;
}> {
  try {
    const client = getBaseClient();

    // Get current block if fromBlock not specified
    const currentBlock = await client.getBlockNumber();
    const searchFromBlock = fromBlock || currentBlock - BigInt(1000); // Last ~30 minutes

    // Search for Transfer events
    const logs = await client.getLogs({
      address: BASE_USDC_ADDRESS,
      event: {
        type: "event",
        name: "Transfer",
        inputs: [
          { type: "address", name: "from", indexed: true },
          { type: "address", name: "to", indexed: true },
          { type: "uint256", name: "value", indexed: false },
        ],
      },
      args: {
        from: payer,
        to: payee,
      },
      fromBlock: searchFromBlock,
      toBlock: currentBlock,
    });

    // Find matching transfer
    const targetAmount = BigInt(amount);
    for (const log of logs) {
      if (log.args.value === targetAmount) {
        return {
          found: true,
          txHash: log.transactionHash,
          blockNumber: log.blockNumber,
        };
      }
    }

    return { found: false };
  } catch (error) {
    console.error("[Payment] Transfer check error:", error);
    return { found: false };
  }
}

const TRANSFER_EVENT_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

// Receipt logs always carry topics; the installed viem typings omit them.
interface ReceiptLog {
  address: Address;
  data: Hex;
  topics: readonly Hex[];
}

export interface UsdcDeposit {
  from: Address;
  amount: bigint;
  blockNumber: bigint;
}

/**
 * Read a confirmed transaction and sum the Base USDC transferred from `from` to `to`.
 * Returns null when the transaction is unknown, reverted or moved no matching USDC.
 * Throws PaymentVerificationUnavailableError when the RPC cannot be reached.
 */
export async function getUsdcDepositFromTx(
  txHash: Hex,
  from: Address,
  to: Address
): Promise<UsdcDeposit | null> {
  let receipt: Awaited<ReturnType<PublicClient["getTransactionReceipt"]>>;
  try {
    receipt = await getBaseClient().getTransactionReceipt({ hash: txHash });
  } catch (error) {
    if (error instanceof TransactionReceiptNotFoundError) {
      return null;
    }
    console.error("[Payment] Receipt lookup error:", error);
    throw new PaymentVerificationUnavailableError(error);
  }

  if (receipt.status !== "success") {
    return null;
  }

  const fromTopic = `0x${from.slice(2).toLowerCase().padStart(64, "0")}`;
  const toTopic = `0x${to.slice(2).toLowerCase().padStart(64, "0")}`;
  let amount = 0n;

  for (const log of receipt.logs as unknown as ReceiptLog[]) {
    if (
      log.address.toLowerCase() === BASE_USDC_ADDRESS.toLowerCase() &&
      log.topics[0]?.toLowerCase() === TRANSFER_EVENT_TOPIC &&
      log.topics[1]?.toLowerCase() === fromTopic &&
      log.topics[2]?.toLowerCase() === toTopic
    ) {
      amount += BigInt(log.data);
    }
  }

  if (amount === 0n) {
    return null;
  }

  return { from, amount, blockNumber: receipt.blockNumber };
}

/**
 * Get USDC balance on Base
 */
export async function getUsdcBalance(address: Address): Promise<bigint> {
  try {
    const client = getBaseClient();
    const balance = await (client as any).readContract({
      address: BASE_USDC_ADDRESS,
      abi: BALANCE_OF_ABI,
      functionName: "balanceOf",
      args: [address],
    });
    return balance;
  } catch (error) {
    console.error("[Payment] Balance check error:", error);
    return BigInt(0);
  }
}

/**
 * Verify payment amount matches requirements
 */
export function verifyPaymentAmount(
  providedAmount: string,
  requiredCents: number
): { valid: boolean; error?: string } {
  if (!UINT_PATTERN.test(providedAmount)) {
    return { valid: false, error: "Invalid payment amount" };
  }

  const provided = BigInt(providedAmount);
  // Convert cents to USDC (6 decimals): $0.10 = 100000 units
  const required = BigInt(requiredCents) * BigInt(10000); // cents to USDC micros

  if (provided < required) {
    return {
      valid: false,
      error: `Insufficient payment: ${provided.toString()} < ${required.toString()}`,
    };
  }

  return { valid: true };
}
