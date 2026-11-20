/**
 * Tests for x402 Facilitator Service
 */

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { TransactionReceiptNotFoundError, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const mocks = vi.hoisted(() => {
  const store = new Map<string, { value: string; ttl?: number }>();
  return {
    store,
    readClient: { readContract: vi.fn() },
    publicClient: { getTransactionReceipt: vi.fn(), waitForTransactionReceipt: vi.fn() },
    walletClient: { writeContract: vi.fn() },
    dbUpdateSet: vi.fn(),
    dbSelectRows: vi.fn(),
    redis: {
      get: vi.fn(async (key: string) => store.get(key)?.value ?? null),
      set: vi.fn(async (key: string, value: string, ...args: (string | number)[]) => {
        if (args.includes("NX") && store.has(key)) return null;
        const exIndex = args.indexOf("EX");
        store.set(key, { value, ttl: exIndex >= 0 ? Number(args[exIndex + 1]) : undefined });
        return "OK";
      }),
      setex: vi.fn(async (key: string, ttl: number, value: string) => {
        store.set(key, { value, ttl });
        return "OK";
      }),
      del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    },
  };
});

vi.mock("viem", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem")>()),
  createPublicClient: () => mocks.publicClient,
  createWalletClient: () => mocks.walletClient,
}));

vi.mock("../../../src/utils/viem.js", () => ({
  getViemClient: () => mocks.readClient,
}));

vi.mock("../../../src/utils/redis.js", () => ({
  getRedis: () => mocks.redis,
}));

vi.mock("../../../src/db/index.js", () => ({
  getDb: () => ({
    update: () => ({
      set: (values: Record<string, unknown>) => {
        mocks.dbUpdateSet(values);
        return { where: async () => undefined };
      },
    }),
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => mocks.dbSelectRows() }) }),
    }),
  }),
  apiPayments: { receiptId: "receipt_id" },
}));

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const PAYEE = "0x0987654321098765432109876543210987654321" as Address;
const TX_HASH = `0x${"cd".repeat(32)}` as Hex;
const payerAccount = privateKeyToAccount(generatePrivateKey());

let nonceCounter = 0;

async function signAuthorization(overrides: { validAfter?: string; validBefore?: string } = {}) {
  const now = Math.floor(Date.now() / 1000);
  nonceCounter += 1;
  const message = {
    from: payerAccount.address,
    to: PAYEE,
    value: 100_000n,
    validAfter: BigInt(overrides.validAfter ?? String(now - 60)),
    validBefore: BigInt(overrides.validBefore ?? String(now + 3600)),
    nonce: `0x${nonceCounter.toString(16).padStart(64, "A")}` as Hex,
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
    from: payerAccount.address,
    to: PAYEE,
    value: message.value.toString(),
    validAfter: message.validAfter.toString(),
    validBefore: message.validBefore.toString(),
    nonce: message.nonce,
    signature,
  };
}

function settlementKey(from: string, nonce: string) {
  return `x402:settlement:${from.toLowerCase()}:${nonce.toLowerCase()}`;
}

describe("x402 Facilitator Service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.store.clear();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("FACILITATOR_PRIVATE_KEY", generatePrivateKey());
    vi.stubEnv("X402_FACILITATOR_URL", "");
    mocks.readClient.readContract.mockImplementation(async ({ functionName }: { functionName: string }) =>
      functionName === "balanceOf" ? 10_000_000n : false
    );
    mocks.walletClient.writeContract.mockResolvedValue(TX_HASH);
    mocks.publicClient.waitForTransactionReceipt.mockResolvedValue({ status: "success" });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe("verifyAuthorization", () => {
    it("accepts a valid authorization", async () => {
      const { verifyAuthorization } = await import("../../../src/services/payments/facilitator.js");

      expect(await verifyAuthorization(await signAuthorization())).toEqual({ valid: true });
    });

    it("rejects an expired authorization", async () => {
      const { verifyAuthorization } = await import("../../../src/services/payments/facilitator.js");

      const result = await verifyAuthorization(
        await signAuthorization({ validAfter: "0", validBefore: "1000" })
      );

      expect(result.valid).toBe(false);
      expect(result.error).toContain("expired");
    });

    it("rejects a not-yet-valid authorization", async () => {
      const { verifyAuthorization } = await import("../../../src/services/payments/facilitator.js");
      const future = Math.floor(Date.now() / 1000) + 3600;

      const result = await verifyAuthorization(
        await signAuthorization({ validAfter: String(future), validBefore: String(future + 3600) })
      );

      expect(result.valid).toBe(false);
      expect(result.error).toContain("not yet valid");
    });

    it("rejects a tampered recipient", async () => {
      const { verifyAuthorization } = await import("../../../src/services/payments/facilitator.js");
      const auth = await signAuthorization();

      const result = await verifyAuthorization({
        ...auth,
        to: "0x1111111111111111111111111111111111111111",
      });

      expect(result).toEqual({ valid: false, error: "Invalid payment signature" });
    });
  });

  describe("settlePayment (direct)", () => {
    it("submits transferWithAuthorization and caches the confirmed settlement", async () => {
      const { settlePayment } = await import("../../../src/services/payments/facilitator.js");
      const auth = await signAuthorization();

      const result = await settlePayment(auth, "rcpt_1");

      expect(result).toMatchObject({ success: true, status: "settled", txHash: TX_HASH });
      expect(mocks.walletClient.writeContract).toHaveBeenCalledWith(
        expect.objectContaining({
          address: USDC,
          functionName: "transferWithAuthorization",
          args: [
            auth.from,
            auth.to,
            100_000n,
            BigInt(auth.validAfter),
            BigInt(auth.validBefore),
            auth.nonce,
            auth.signature,
          ],
        })
      );
      expect(mocks.store.get(settlementKey(auth.from, auth.nonce))?.ttl).toBe(86400);
      expect(mocks.dbUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ status: "completed", txHash: TX_HASH })
      );
    });

    it("returns a cached settlement without settling again", async () => {
      const { settlePayment } = await import("../../../src/services/payments/facilitator.js");
      const auth = await signAuthorization();
      await settlePayment(auth, "rcpt_1");
      mocks.walletClient.writeContract.mockClear();

      const result = await settlePayment(auth, "rcpt_1");

      expect(result.status).toBe("settled");
      expect(mocks.walletClient.writeContract).not.toHaveBeenCalled();
    });

    it("does not submit an invalid authorization", async () => {
      const { settlePayment } = await import("../../../src/services/payments/facilitator.js");
      const auth = await signAuthorization();

      const result = await settlePayment({ ...auth, value: "999999" }, "rcpt_1");

      expect(result).toEqual({ success: false, status: "failed", error: "Invalid payment signature" });
      expect(mocks.walletClient.writeContract).not.toHaveBeenCalled();
    });

    it("reports a retryable failure when verification is unavailable", async () => {
      const { settlePayment } = await import("../../../src/services/payments/facilitator.js");
      mocks.readClient.readContract.mockRejectedValue(new Error("rpc down"));

      const result = await settlePayment(await signAuthorization(), "rcpt_1");

      expect(result).toEqual({
        success: false,
        status: "failed",
        error: "Verification unavailable",
        retryable: true,
      });
    });

    it("reports a retryable failure when submission fails", async () => {
      const { settlePayment } = await import("../../../src/services/payments/facilitator.js");
      mocks.walletClient.writeContract.mockRejectedValue(new Error("nonce too low"));
      const auth = await signAuthorization();

      const result = await settlePayment(auth, "rcpt_1");

      expect(result).toMatchObject({ success: false, status: "failed", retryable: true });
      expect(mocks.store.has(settlementKey(auth.from, auth.nonce))).toBe(false);
    });

    it("marks an unconfirmed broadcast as pending and resolves it on the next call", async () => {
      const { settlePayment } = await import("../../../src/services/payments/facilitator.js");
      mocks.publicClient.waitForTransactionReceipt.mockRejectedValue(new Error("timeout"));
      const auth = await signAuthorization();

      const pending = await settlePayment(auth, "rcpt_1");

      expect(pending).toMatchObject({ success: false, status: "pending", txHash: TX_HASH });
      expect(mocks.store.get(settlementKey(auth.from, auth.nonce))?.ttl).toBe(3600);

      mocks.publicClient.getTransactionReceipt.mockRejectedValueOnce(
        new TransactionReceiptNotFoundError({ hash: TX_HASH })
      );
      expect((await settlePayment(auth, "rcpt_1")).status).toBe("pending");

      mocks.publicClient.getTransactionReceipt.mockResolvedValueOnce({ status: "success" });
      const settled = await settlePayment(auth, "rcpt_1");

      expect(settled).toMatchObject({ success: true, status: "settled", txHash: TX_HASH });
      expect(mocks.walletClient.writeContract).toHaveBeenCalledTimes(1);
      expect(mocks.store.get(settlementKey(auth.from, auth.nonce))?.ttl).toBe(86400);
    });
  });

  describe("settlePayment (external facilitator)", () => {
    beforeEach(() => {
      vi.stubEnv("X402_FACILITATOR_URL", "https://facilitator.example/");
    });

    it("posts an x402 v1 settle request and accepts the returned transaction", async () => {
      const { settlePayment } = await import("../../../src/services/payments/facilitator.js");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(Response.json({ success: true, transaction: TX_HASH }));
      const auth = await signAuthorization();

      const result = await settlePayment(auth, "rcpt_1", { resource: "https://api.example/quote" });

      expect(result).toMatchObject({ success: true, status: "settled", txHash: TX_HASH });
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe("https://facilitator.example/settle");
      const body = JSON.parse(String(init?.body));
      expect(body.paymentPayload).toMatchObject({
        x402Version: 1,
        scheme: "exact",
        payload: { signature: auth.signature, authorization: { from: auth.from, nonce: auth.nonce } },
      });
      expect(body.paymentRequirements).toMatchObject({
        resource: "https://api.example/quote",
        payTo: PAYEE,
        asset: USDC,
        extra: { name: "USD Coin", version: "2" },
      });
      expect(mocks.walletClient.writeContract).not.toHaveBeenCalled();
    });

    it("treats a facilitator rejection as a failed settlement", async () => {
      const { settlePayment } = await import("../../../src/services/payments/facilitator.js");
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({ success: false, errorReason: "insufficient_funds" }, { status: 400 })
      );

      const result = await settlePayment(await signAuthorization(), "rcpt_1");

      expect(result).toMatchObject({ success: false, status: "failed", error: "Settlement rejected" });
    });

    it("treats a facilitator 5xx as an unknown (pending) outcome", async () => {
      const { settlePayment } = await import("../../../src/services/payments/facilitator.js");
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("oops", { status: 502 }));

      const result = await settlePayment(await signAuthorization(), "rcpt_1");

      expect(result).toMatchObject({ success: false, status: "pending" });
    });
  });

  describe("disputes", () => {
    it("files a dispute and reads it back", async () => {
      const { fileDispute, getDisputeStatus } = await import(
        "../../../src/services/payments/facilitator.js"
      );

      const { disputeId, status } = await fileDispute({
        receiptId: "rcpt_1",
        reason: "Service unavailable",
        requestedRefund: true,
      });

      expect(disputeId).toMatch(/^dispute_[0-9a-f-]{36}$/);
      expect(status).toBe("pending");
      expect(await getDisputeStatus(disputeId)).toEqual({
        disputeId,
        receiptId: "rcpt_1",
        status: "pending",
        requestedRefund: true,
      });
    });

    it("returns null for an unknown dispute", async () => {
      const { getDisputeStatus } = await import("../../../src/services/payments/facilitator.js");

      expect(await getDisputeStatus("dispute_missing")).toBeNull();
    });

    it("refunds the recorded payer and amount when a refund dispute is approved", async () => {
      const { fileDispute, resolveDispute } = await import(
        "../../../src/services/payments/facilitator.js"
      );
      mocks.dbSelectRows.mockReturnValue([
        {
          paymentType: "x402",
          status: "completed",
          payerAddress: payerAccount.address,
          amountUsdc: "100000",
        },
      ]);
      const { disputeId } = await fileDispute({
        receiptId: "rcpt_1",
        reason: "Wrong data",
        requestedRefund: true,
      });

      const resolved = await resolveDispute(disputeId, true, "Refund approved");

      expect(resolved).toMatchObject({ status: "approved", refundTxHash: TX_HASH });
      expect(mocks.walletClient.writeContract).toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "transfer", args: [payerAccount.address, 100_000n] })
      );
      expect(mocks.dbUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ status: "refunded" }));
      await expect(resolveDispute(disputeId, true, "again")).rejects.toThrow("already resolved");
      expect(mocks.walletClient.writeContract).toHaveBeenCalledTimes(1);
    });

    it("keeps the dispute pending when there is no settled payment to refund", async () => {
      const { fileDispute, resolveDispute, getDisputeStatus } = await import(
        "../../../src/services/payments/facilitator.js"
      );
      mocks.dbSelectRows.mockReturnValue([]);
      const { disputeId } = await fileDispute({ receiptId: "rcpt_x", reason: "?", requestedRefund: true });

      await expect(resolveDispute(disputeId, true, "ok")).rejects.toThrow("No settled x402 payment");

      expect((await getDisputeStatus(disputeId))?.status).toBe("pending");
      expect(mocks.walletClient.writeContract).not.toHaveBeenCalled();
    });

    it("rejects without moving funds", async () => {
      const { fileDispute, resolveDispute } = await import(
        "../../../src/services/payments/facilitator.js"
      );
      const { disputeId } = await fileDispute({ receiptId: "rcpt_1", reason: "?", requestedRefund: true });

      const resolved = await resolveDispute(disputeId, false, "Not eligible");

      expect(resolved).toMatchObject({ status: "rejected", resolution: "Not eligible" });
      expect(mocks.walletClient.writeContract).not.toHaveBeenCalled();
    });

    it("refuses a concurrent resolution", async () => {
      const { fileDispute, resolveDispute } = await import(
        "../../../src/services/payments/facilitator.js"
      );
      const { disputeId } = await fileDispute({ receiptId: "rcpt_1", reason: "?", requestedRefund: false });
      mocks.store.set(`x402:dispute:lock:${disputeId}`, { value: "1", ttl: 300 });

      await expect(resolveDispute(disputeId, true, "ok")).rejects.toThrow("already in progress");
    });
  });

  describe("getSettlementStatus", () => {
    it("reads the settlement keyed by payer and nonce", async () => {
      const { getSettlementStatus } = await import("../../../src/services/payments/facilitator.js");
      const nonce = `0x${"EF".repeat(32)}`;
      const settled = { success: true, status: "settled", txHash: TX_HASH };
      mocks.store.set(settlementKey(payerAccount.address, nonce), { value: JSON.stringify(settled) });

      expect(await getSettlementStatus(payerAccount.address, nonce)).toEqual(settled);
      expect(await getSettlementStatus(PAYEE, nonce)).toBeNull();
    });
  });
});
