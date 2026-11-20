/**
 * Tests for Payment Verification Service
 */

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { TransactionReceiptNotFoundError, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const mockClient = {
  readContract: vi.fn(),
  getBlockNumber: vi.fn(),
  getLogs: vi.fn(),
  getTransactionReceipt: vi.fn(),
};

vi.mock("../../../src/utils/viem.js", () => ({
  getViemClient: () => mockClient,
}));

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const PAYEE = "0x0987654321098765432109876543210987654321" as Address;
const NONCE = `0x${"ab".repeat(32)}` as Hex;

const payerAccount = privateKeyToAccount(generatePrivateKey());

function addressTopic(address: Address): Hex {
  return `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
}

async function signAuthorization(overrides: {
  amount?: string;
  validAfter?: string;
  validBefore?: string;
  payee?: Address;
} = {}) {
  const now = Math.floor(Date.now() / 1000);
  const message = {
    from: payerAccount.address,
    to: overrides.payee ?? PAYEE,
    value: BigInt(overrides.amount ?? "100000"),
    validAfter: BigInt(overrides.validAfter ?? String(now - 60)),
    validBefore: BigInt(overrides.validBefore ?? String(now + 3600)),
    nonce: NONCE,
  };
  const signature = await payerAccount.signTypedData({
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message,
  });

  return {
    payer: payerAccount.address,
    payee: PAYEE,
    amount: message.value.toString(),
    signature,
    nonce: NONCE,
    validAfter: message.validAfter.toString(),
    validBefore: message.validBefore.toString(),
  };
}

function mockChainState({ balance = 10_000_000n, nonceUsed = false } = {}) {
  mockClient.readContract.mockImplementation(async ({ functionName }: { functionName: string }) => {
    if (functionName === "balanceOf") return balance;
    if (functionName === "authorizationState") return nonceUsed;
    throw new Error(`Unexpected call: ${functionName}`);
  });
}

describe("Payment Verification Service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mockChainState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("verifyPaymentOnChain", () => {
    it("accepts a correctly signed, funded, unused authorization", async () => {
      const { verifyPaymentOnChain } = await import("../../../src/services/payments/index.js");

      const result = await verifyPaymentOnChain(await signAuthorization());

      expect(result).toEqual({ valid: true });
    });

    it("rejects expired authorizations", async () => {
      const { verifyPaymentOnChain } = await import("../../../src/services/payments/index.js");

      const result = await verifyPaymentOnChain(
        await signAuthorization({ validAfter: "0", validBefore: "1000" })
      );

      expect(result.valid).toBe(false);
      expect(result.error).toContain("expired");
      expect(mockClient.readContract).not.toHaveBeenCalled();
    });

    it("rejects authorizations that are not yet valid", async () => {
      const { verifyPaymentOnChain } = await import("../../../src/services/payments/index.js");
      const future = Math.floor(Date.now() / 1000) + 3600;

      const result = await verifyPaymentOnChain(
        await signAuthorization({ validAfter: String(future), validBefore: String(future + 3600) })
      );

      expect(result.valid).toBe(false);
      expect(result.error).toContain("not yet valid");
    });

    it("rejects malformed fields", async () => {
      const { verifyPaymentOnChain } = await import("../../../src/services/payments/index.js");
      const params = await signAuthorization();

      const result = await verifyPaymentOnChain({ ...params, nonce: "0xnonce" });

      expect(result).toEqual({ valid: false, error: "Malformed payment authorization" });
    });

    it("rejects a signature that does not cover the presented amount", async () => {
      const { verifyPaymentOnChain } = await import("../../../src/services/payments/index.js");
      const params = await signAuthorization({ amount: "100000" });

      const result = await verifyPaymentOnChain({ ...params, amount: "100001" });

      expect(result).toEqual({ valid: false, error: "Invalid payment signature" });
      expect(mockClient.readContract).not.toHaveBeenCalled();
    });

    it("rejects a signature from a different signer", async () => {
      const { verifyPaymentOnChain } = await import("../../../src/services/payments/index.js");
      const params = await signAuthorization();
      const other = privateKeyToAccount(generatePrivateKey()).address;

      const result = await verifyPaymentOnChain({ ...params, payer: other });

      expect(result).toEqual({ valid: false, error: "Invalid payment signature" });
    });

    it("rejects a used nonce", async () => {
      const { verifyPaymentOnChain } = await import("../../../src/services/payments/index.js");
      mockChainState({ nonceUsed: true });

      const result = await verifyPaymentOnChain(await signAuthorization());

      expect(result).toEqual({ valid: false, error: "Authorization nonce already used" });
    });

    it("rejects an underfunded payer", async () => {
      const { verifyPaymentOnChain } = await import("../../../src/services/payments/index.js");
      mockChainState({ balance: 99_999n });

      const result = await verifyPaymentOnChain(await signAuthorization());

      expect(result).toEqual({ valid: false, error: "Insufficient USDC balance" });
    });

    it("throws PaymentVerificationUnavailableError when the RPC fails", async () => {
      const { verifyPaymentOnChain, PaymentVerificationUnavailableError } = await import(
        "../../../src/services/payments/index.js"
      );
      mockClient.readContract.mockRejectedValue(new Error("rpc down"));

      await expect(verifyPaymentOnChain(await signAuthorization())).rejects.toBeInstanceOf(
        PaymentVerificationUnavailableError
      );
    });
  });

  describe("getUsdcDepositFromTx", () => {
    const txHash = `0x${"12".repeat(32)}` as Hex;

    function transferLog(from: Address, to: Address, amount: bigint, address: Address = USDC) {
      return {
        address,
        data: `0x${amount.toString(16).padStart(64, "0")}` as Hex,
        topics: [TRANSFER_TOPIC, addressTopic(from), addressTopic(to)],
      };
    }

    it("sums matching USDC transfers from the payer to the recipient", async () => {
      const { getUsdcDepositFromTx } = await import("../../../src/services/payments/index.js");
      mockClient.getTransactionReceipt.mockResolvedValue({
        status: "success",
        blockNumber: 42n,
        logs: [
          transferLog(payerAccount.address, PAYEE, 1_000_000n),
          transferLog(payerAccount.address, PAYEE, 500_000n),
          transferLog(payerAccount.address, PAYEE, 9_000_000n, "0x1111111111111111111111111111111111111111"),
          transferLog(PAYEE, payerAccount.address, 7_000_000n),
        ],
      });

      const deposit = await getUsdcDepositFromTx(txHash, payerAccount.address, PAYEE);

      expect(deposit).toEqual({ from: payerAccount.address, amount: 1_500_000n, blockNumber: 42n });
    });

    it("returns null for reverted transactions", async () => {
      const { getUsdcDepositFromTx } = await import("../../../src/services/payments/index.js");
      mockClient.getTransactionReceipt.mockResolvedValue({
        status: "reverted",
        blockNumber: 42n,
        logs: [transferLog(payerAccount.address, PAYEE, 1_000_000n)],
      });

      expect(await getUsdcDepositFromTx(txHash, payerAccount.address, PAYEE)).toBeNull();
    });

    it("returns null when no matching transfer exists", async () => {
      const { getUsdcDepositFromTx } = await import("../../../src/services/payments/index.js");
      mockClient.getTransactionReceipt.mockResolvedValue({ status: "success", blockNumber: 42n, logs: [] });

      expect(await getUsdcDepositFromTx(txHash, payerAccount.address, PAYEE)).toBeNull();
    });

    it("returns null for unknown transactions", async () => {
      const { getUsdcDepositFromTx } = await import("../../../src/services/payments/index.js");
      mockClient.getTransactionReceipt.mockRejectedValue(
        new TransactionReceiptNotFoundError({ hash: txHash })
      );

      expect(await getUsdcDepositFromTx(txHash, payerAccount.address, PAYEE)).toBeNull();
    });

    it("throws PaymentVerificationUnavailableError when the RPC fails", async () => {
      const { getUsdcDepositFromTx, PaymentVerificationUnavailableError } = await import(
        "../../../src/services/payments/index.js"
      );
      mockClient.getTransactionReceipt.mockRejectedValue(new Error("rpc down"));

      await expect(getUsdcDepositFromTx(txHash, payerAccount.address, PAYEE)).rejects.toBeInstanceOf(
        PaymentVerificationUnavailableError
      );
    });
  });

  describe("verifyPaymentAmount", () => {
    it("accepts sufficient payment", async () => {
      const { verifyPaymentAmount } = await import("../../../src/services/payments/index.js");

      expect(verifyPaymentAmount("1000000", 100).valid).toBe(true);
    });

    it("rejects insufficient payment", async () => {
      const { verifyPaymentAmount } = await import("../../../src/services/payments/index.js");

      const result = verifyPaymentAmount("50000", 100);

      expect(result.valid).toBe(false);
      expect(result.error).toContain("Insufficient");
    });

    it("accepts exact payment", async () => {
      const { verifyPaymentAmount } = await import("../../../src/services/payments/index.js");

      expect(verifyPaymentAmount("100000", 10).valid).toBe(true);
    });

    it("rejects non-integer amounts", async () => {
      const { verifyPaymentAmount } = await import("../../../src/services/payments/index.js");

      expect(verifyPaymentAmount("1e18", 10)).toEqual({ valid: false, error: "Invalid payment amount" });
      expect(verifyPaymentAmount("-5", 10).valid).toBe(false);
      expect(verifyPaymentAmount("", 10).valid).toBe(false);
    });
  });

  describe("getUsdcBalance", () => {
    it("returns the on-chain balance", async () => {
      const { getUsdcBalance } = await import("../../../src/services/payments/index.js");

      expect(await getUsdcBalance(payerAccount.address)).toBe(10_000_000n);
    });
  });

  describe("checkUsdcTransfer", () => {
    it("finds a transfer event with the exact amount", async () => {
      const { checkUsdcTransfer } = await import("../../../src/services/payments/index.js");
      mockClient.getBlockNumber.mockResolvedValue(5000n);
      mockClient.getLogs.mockResolvedValue([
        { args: { value: 50_000n }, transactionHash: "0xaaa", blockNumber: 4990n },
        { args: { value: 100_000n }, transactionHash: "0xbbb", blockNumber: 4995n },
      ]);

      const result = await checkUsdcTransfer(payerAccount.address, PAYEE, "100000");

      expect(result).toEqual({ found: true, txHash: "0xbbb", blockNumber: 4995n });
    });
  });
});
