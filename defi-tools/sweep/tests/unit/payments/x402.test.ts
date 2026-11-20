/**
 * Tests for x402 Middleware
 */

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { Hono } from "hono";

const mocks = vi.hoisted(() => {
  const store = new Map<string, { value: string; expiry?: number }>();

  const read = (key: string) => {
    const entry = store.get(key);
    if (!entry) return undefined;
    if (entry.expiry && Date.now() > entry.expiry) {
      store.delete(key);
      return undefined;
    }
    return entry;
  };

  const redis = {
    get: vi.fn(async (key: string) => read(key)?.value ?? null),
    set: vi.fn(async (key: string, value: string, ...args: (string | number)[]) => {
      if (args.includes("NX") && read(key)) return null;
      const exIndex = args.indexOf("EX");
      const expiry = exIndex >= 0 ? Date.now() + Number(args[exIndex + 1]) * 1000 : undefined;
      store.set(key, { value, expiry });
      return "OK";
    }),
    setex: vi.fn(async (key: string, seconds: number, value: string) => {
      store.set(key, { value, expiry: Date.now() + seconds * 1000 });
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => keys.filter((key) => store.delete(key)).length),
    incr: vi.fn(async (key: string) => {
      const entry = read(key);
      const next = entry ? Number.parseInt(entry.value, 10) + 1 : 1;
      store.set(key, { value: String(next), expiry: entry?.expiry });
      return next;
    }),
    expire: vi.fn(async (key: string, seconds: number) => {
      const entry = read(key);
      if (!entry) return 0;
      entry.expiry = Date.now() + seconds * 1000;
      return 1;
    }),
  };

  return {
    store,
    redis,
    verifyPaymentOnChain: vi.fn(),
    settlePayment: vi.fn(),
    checkCredits: vi.fn(),
    deductCredits: vi.fn(),
    dbValues: vi.fn(),
  };
});

vi.mock("../../../src/utils/redis.js", () => ({
  getRedis: () => mocks.redis,
}));

vi.mock("../../../src/services/payments/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/services/payments/index.js")>()),
  verifyPaymentOnChain: mocks.verifyPaymentOnChain,
}));

vi.mock("../../../src/services/payments/facilitator.js", () => ({
  settlePayment: mocks.settlePayment,
}));

vi.mock("../../../src/services/payments/credits.js", () => ({
  checkCredits: mocks.checkCredits,
  deductCredits: mocks.deductCredits,
}));

vi.mock("../../../src/db/index.js", () => ({
  getDb: () => ({ insert: () => ({ values: mocks.dbValues }) }),
  apiPayments: {},
  apiUsage: {},
}));

const RECEIVER = "0x1234567890123456789012345678901234567890";
const PAYER = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TX_HASH = `0x${"cd".repeat(32)}`;
const NONCE = `0x${"ab".repeat(32)}`;

function paymentHeader(overrides: {
  to?: string;
  value?: string;
  network?: string;
  validAfter?: string;
  validBefore?: string;
} = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    x402Version: 1,
    scheme: "exact",
    network: overrides.network ?? "base",
    payload: {
      signature: `0x${"11".repeat(65)}`,
      authorization: {
        from: PAYER,
        to: overrides.to ?? RECEIVER,
        value: overrides.value ?? "100000",
        validAfter: overrides.validAfter ?? String(now - 60),
        validBefore: overrides.validBefore ?? String(now + 300),
        nonce: NONCE,
      },
    },
  };
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}

const nonceKey = `x402:nonce:${PAYER}:${NONCE}`;

async function createApp(
  config: { freeTierLimit?: number; enabled?: boolean } = {},
  walletAddress?: string
) {
  const { x402Middleware } = await import("../../../src/api/middleware/x402.js");
  const app = new Hono();
  if (walletAddress) {
    app.use("/test", async (c, next) => {
      c.set("walletAddress" as never, walletAddress as never);
      await next();
    });
  }
  app.use(
    "/test",
    x402Middleware({
      amountCents: 10,
      receiverAddress: RECEIVER,
      freeTierLimit: 0,
      description: "Test payment",
      ...config,
    })
  );
  app.get("/test", (c) => c.json({ success: true }));
  return app;
}

describe("x402 Middleware", () => {
  beforeEach(() => {
    mocks.store.clear();
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.verifyPaymentOnChain.mockResolvedValue({ valid: true });
    mocks.settlePayment.mockResolvedValue({ success: true, status: "settled", txHash: TX_HASH });
    mocks.checkCredits.mockResolvedValue(0);
    mocks.deductCredits.mockResolvedValue({ success: true, newBalance: 0 });
    mocks.dbValues.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe("unit conversion", () => {
    it("converts cents to USDC base units", async () => {
      const { centsToUsdcAmount } = await import("../../../src/api/middleware/x402.js");

      expect(centsToUsdcAmount(10)).toBe("100000");
      expect(centsToUsdcAmount(100)).toBe("1000000");
      expect(centsToUsdcAmount(1)).toBe("10000");
      expect(centsToUsdcAmount(5)).toBe("50000");
    });

    it("converts USDC base units to cents", async () => {
      const { usdcAmountToCents } = await import("../../../src/api/middleware/x402.js");

      expect(usdcAmountToCents("100000")).toBe(10);
      expect(usdcAmountToCents("1000000")).toBe(100);
      expect(usdcAmountToCents("10000")).toBe(1);
    });

    it("uses x402 version 1", async () => {
      const { X402_VERSION } = await import("../../../src/api/middleware/x402.js");

      expect(X402_VERSION).toBe(1);
    });
  });

  describe("configuration helpers", () => {
    it("reports configuration from X402_RECEIVER_ADDRESS", async () => {
      const { isX402Configured, getX402ReceiverAddress } = await import(
        "../../../src/api/middleware/x402.js"
      );

      vi.stubEnv("X402_RECEIVER_ADDRESS", RECEIVER);
      expect(isX402Configured()).toBe(true);
      expect(getX402ReceiverAddress()).toBe(RECEIVER);

      vi.stubEnv("X402_RECEIVER_ADDRESS", "");
      expect(isX402Configured()).toBe(false);
      expect(() => getX402ReceiverAddress()).toThrow("X402_RECEIVER_ADDRESS");
    });
  });

  describe("free tier and 402 response", () => {
    it("skips payment when disabled", async () => {
      const app = await createApp({ enabled: false });

      const res = await app.request("/test");

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });
    });

    it("serves free tier requests up to the limit, then returns 402", async () => {
      const app = await createApp({ freeTierLimit: 2 });

      expect((await app.request("/test")).status).toBe(200);
      expect((await app.request("/test")).status).toBe(200);
      const res = await app.request("/test");

      expect(res.status).toBe(402);
      expect(mocks.redis.expire).toHaveBeenCalledTimes(1);
      expect(mocks.redis.expire).toHaveBeenCalledWith("x402:free:anonymous", 86400);
    });

    it("ignores X-Forwarded-For unless proxy hops are trusted", async () => {
      const app = await createApp({ freeTierLimit: 1 });

      await app.request("/test", { headers: { "x-forwarded-for": "9.9.9.9" } });

      expect(mocks.store.has("x402:free:anonymous")).toBe(true);
      expect(mocks.store.has("x402:free:9.9.9.9")).toBe(false);
    });

    it("keys the free tier on the address appended by the trusted proxy", async () => {
      vi.stubEnv("X402_TRUSTED_PROXY_HOPS", "1");
      const app = await createApp({ freeTierLimit: 1 });

      await app.request("/test", { headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.7" } });

      expect(mocks.store.has("x402:free:203.0.113.7")).toBe(true);
    });

    it("keys the free tier on the authenticated wallet", async () => {
      const app = await createApp({ freeTierLimit: 1 }, PAYER.toUpperCase().replace("0X", "0x"));

      await app.request("/test");

      expect(mocks.store.has(`x402:free:${PAYER}`)).toBe(true);
    });

    it("returns x402 payment requirements with the USDC EIP-712 domain", async () => {
      const app = await createApp();

      const res = await app.request("/test");
      const body = await res.json();

      expect(res.status).toBe(402);
      expect(body.error).toBe("Payment required");
      expect(body.accepts[0]).toMatchObject({
        scheme: "exact",
        network: "eip155:8453",
        payTo: RECEIVER,
        asset: USDC,
        maxAmountRequired: "100000",
        maxTimeoutSeconds: 300,
        description: "Test payment",
        extra: { name: "USD Coin", version: "2" },
      });
      expect(JSON.parse(res.headers.get("X-Payment-Required")!).x402Version).toBe(1);
    });
  });

  describe("x402 payments", () => {
    it("settles a valid payment before serving the request", async () => {
      const app = await createApp();

      const res = await app.request("/test", { headers: { "x-payment": paymentHeader() } });

      expect(res.status).toBe(200);
      expect(mocks.settlePayment).toHaveBeenCalledTimes(1);
      const [authorization, receiptId] = mocks.settlePayment.mock.calls[0];
      expect(authorization).toMatchObject({ from: PAYER, to: RECEIVER, value: "100000", nonce: NONCE });
      expect(receiptId).toMatch(/^rcpt_[0-9a-f-]{36}$/);
      const response = JSON.parse(res.headers.get("x-payment-response")!);
      expect(response).toMatchObject({ success: true, transaction: TX_HASH, receiptId });
      expect(res.headers.get("x-payment-receipt")).toBeTruthy();
      expect(mocks.store.has(nonceKey)).toBe(true);
    });

    it("rejects a malformed payment header with 400", async () => {
      const app = await createApp();

      const res = await app.request("/test", {
        headers: { "x-payment": Buffer.from("{\"x402Version\":1}").toString("base64") },
      });

      expect(res.status).toBe(400);
      expect(mocks.verifyPaymentOnChain).not.toHaveBeenCalled();
    });

    it.each([
      ["a different receiver", { to: "0x0000000000000000000000000000000000000001" }, "Invalid receiver address"],
      ["an insufficient amount", { value: "99999" }, "Insufficient payment amount"],
      ["an unsupported network", { network: "eip155:1" }, "Unsupported payment network"],
      ["an expired authorization", { validAfter: "0", validBefore: "1000" }, "Payment expired"],
    ])("rejects %s with 402", async (_label, overrides, message) => {
      const app = await createApp();

      const res = await app.request("/test", { headers: { "x-payment": paymentHeader(overrides) } });

      expect(res.status).toBe(402);
      expect(await res.text()).toBe(message);
      expect(mocks.settlePayment).not.toHaveBeenCalled();
    });

    it("rejects a replayed nonce", async () => {
      const app = await createApp();
      const header = paymentHeader();

      expect((await app.request("/test", { headers: { "x-payment": header } })).status).toBe(200);
      const replay = await app.request("/test", { headers: { "x-payment": header } });

      expect(replay.status).toBe(402);
      expect(await replay.text()).toBe("Nonce already used");
      expect(mocks.settlePayment).toHaveBeenCalledTimes(1);
    });

    it("releases the nonce when verification fails", async () => {
      mocks.verifyPaymentOnChain.mockResolvedValue({ valid: false, error: "Invalid payment signature" });
      const app = await createApp();

      const res = await app.request("/test", { headers: { "x-payment": paymentHeader() } });

      expect(res.status).toBe(402);
      expect(await res.text()).toBe("Invalid payment signature");
      expect(mocks.store.has(nonceKey)).toBe(false);
    });

    it("returns 503 and releases the nonce when verification is unavailable", async () => {
      const { PaymentVerificationUnavailableError } = await import(
        "../../../src/services/payments/index.js"
      );
      mocks.verifyPaymentOnChain.mockRejectedValue(new PaymentVerificationUnavailableError());
      const app = await createApp();

      const res = await app.request("/test", { headers: { "x-payment": paymentHeader() } });

      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("30");
      expect((await res.json()).code).toBe("PAYMENT_UNAVAILABLE");
      expect(mocks.store.has(nonceKey)).toBe(false);
    });

    it("returns 503 without serving when settlement is unavailable", async () => {
      mocks.settlePayment.mockResolvedValue({
        success: false,
        status: "failed",
        error: "Settlement failed",
        retryable: true,
      });
      const app = await createApp();

      const res = await app.request("/test", { headers: { "x-payment": paymentHeader() } });

      expect(res.status).toBe(503);
      expect(mocks.store.has(nonceKey)).toBe(false);
      expect(mocks.dbValues).not.toHaveBeenCalled();
    });

    it("returns 402 when settlement is rejected", async () => {
      mocks.settlePayment.mockResolvedValue({
        success: false,
        status: "failed",
        error: "Settlement rejected",
      });
      const app = await createApp();

      const res = await app.request("/test", { headers: { "x-payment": paymentHeader() } });

      expect(res.status).toBe(402);
      expect(await res.text()).toBe("Settlement rejected");
    });

    it("keeps the nonce reserved and records a pending payment", async () => {
      mocks.settlePayment.mockResolvedValue({ success: false, status: "pending", txHash: TX_HASH });
      const app = await createApp();

      const res = await app.request("/test", { headers: { "x-payment": paymentHeader() } });
      const body = await res.json();

      expect(res.status).toBe(503);
      expect(body).toMatchObject({ error: "Payment settlement pending", txHash: TX_HASH });
      expect(body.receiptId).toMatch(/^rcpt_/);
      expect(mocks.store.has(nonceKey)).toBe(true);
      expect(mocks.dbValues).toHaveBeenCalledWith(
        expect.objectContaining({ status: "pending", txHash: TX_HASH, receiptId: body.receiptId })
      );
    });
  });

  describe("prepaid credits", () => {
    it("requires authentication", async () => {
      const app = await createApp();

      const res = await app.request("/test", { headers: { "x-credits": "1" } });

      expect(res.status).toBe(401);
      expect(mocks.checkCredits).not.toHaveBeenCalled();
    });

    it("spends the authenticated wallet's credits", async () => {
      mocks.checkCredits.mockResolvedValue(50);
      const app = await createApp({}, PAYER);

      const res = await app.request("/test", { headers: { "x-credits": "1" } });

      expect(res.status).toBe(200);
      expect(res.headers.get("x-credits-used")).toBe("10");
      expect(mocks.deductCredits).toHaveBeenCalledWith(PAYER, 10, "/test");
    });

    it("falls through to 402 when credits are insufficient", async () => {
      mocks.checkCredits.mockResolvedValue(5);
      const app = await createApp({}, PAYER);

      const res = await app.request("/test", { headers: { "x-credits": "1" } });

      expect(res.status).toBe(402);
      expect(mocks.deductCredits).not.toHaveBeenCalled();
    });
  });

  describe("factory functions", () => {
    it("creates the endpoint middlewares", async () => {
      const middleware = await import("../../../src/api/middleware/x402.js");

      for (const factory of [
        middleware.sweepPaymentMiddleware,
        middleware.quotePaymentMiddleware,
        middleware.defiDepositMiddleware,
        middleware.defiPositionsMiddleware,
        middleware.consolidateExecuteMiddleware,
      ]) {
        expect(typeof factory(RECEIVER)).toBe("function");
      }
    });
  });
});
