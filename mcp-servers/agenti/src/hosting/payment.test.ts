import { describe, expect, it } from "vitest"
import { TransactionReceiptNotFoundError, type Hex, type PublicClient } from "viem"
import {
  BASE_USDC_ADDRESS,
  PaymentVerificationUnavailableError,
  usdToUsdcUnits,
  verifyHostedToolPayment,
} from "./payment.js"

const RECIPIENT = "0x1111111111111111111111111111111111111111"
const PAYER = "0x2222222222222222222222222222222222222222"
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
const LATEST_BLOCK = 10_000n

let hashCounter = 0
function freshHash(): Hex {
  hashCounter += 1
  return `0x${hashCounter.toString(16).padStart(64, "0")}`
}

function topic(address: string): Hex {
  return `0x${address.slice(2).toLowerCase().padStart(64, "0")}`
}

interface FakeLog {
  address: string
  topics: Hex[]
  data: Hex
}

function usdcTransfer(to: string, units: bigint, token: string = BASE_USDC_ADDRESS): FakeLog {
  return {
    address: token,
    topics: [TRANSFER_TOPIC, topic(PAYER), topic(to)],
    data: `0x${units.toString(16).padStart(64, "0")}`,
  }
}

interface FakeReceipt {
  status: "success" | "reverted"
  blockNumber: bigint
  logs: FakeLog[]
}

function receipt(logs: FakeLog[], overrides: Partial<FakeReceipt> = {}): FakeReceipt {
  return { status: "success", blockNumber: LATEST_BLOCK - 10n, logs, ...overrides }
}

function clientReturning(getReceipt: (hash: Hex) => Promise<FakeReceipt>): PublicClient {
  return {
    getTransactionReceipt: ({ hash }: { hash: Hex }) => getReceipt(hash),
    getBlockNumber: async () => LATEST_BLOCK,
  } as unknown as PublicClient
}

const requirement = { amountUsd: 0.05, recipient: RECIPIENT }

describe("verifyHostedToolPayment", () => {
  it("accepts a mined USDC transfer of at least the price to the payout address", async () => {
    const hash = freshHash()
    const client = clientReturning(async () => receipt([usdcTransfer(RECIPIENT, 50_000n)]))

    const result = await verifyHostedToolPayment(hash, requirement, client)

    expect(result).toEqual({ valid: true, txHash: hash, paidAmount: 50_000n })
  })

  it("rejects a proof that has already paid for a call", async () => {
    const hash = freshHash()
    const client = clientReturning(async () => receipt([usdcTransfer(RECIPIENT, 50_000n)]))

    await verifyHostedToolPayment(hash, requirement, client)
    const replay = await verifyHostedToolPayment(hash.toUpperCase().replace("0X", "0x"), requirement, client)

    expect(replay).toEqual({ valid: false, error: "Payment proof has already been used" })
  })

  it("lets only one of two concurrent calls spend the same transaction", async () => {
    const hash = freshHash()
    const client = clientReturning(async () => receipt([usdcTransfer(RECIPIENT, 50_000n)]))

    const results = await Promise.all([
      verifyHostedToolPayment(hash, requirement, client),
      verifyHostedToolPayment(hash, requirement, client),
    ])

    expect(results.filter((r) => r.valid)).toHaveLength(1)
  })

  it("rejects strings that are not transaction hashes without calling the RPC", async () => {
    const client = clientReturning(async () => {
      throw new Error("should not be called")
    })

    const result = await verifyHostedToolPayment("paid", requirement, client)

    expect(result.valid).toBe(false)
  })

  it("rejects when the payout address is not a valid address", async () => {
    const result = await verifyHostedToolPayment(
      freshHash(),
      { amountUsd: 0.05, recipient: "" },
      clientReturning(async () => receipt([]))
    )

    expect(result).toEqual({ valid: false, error: "Server payout address is not configured" })
  })

  it("rejects an underpayment", async () => {
    const hash = freshHash()
    const client = clientReturning(async () => receipt([usdcTransfer(RECIPIENT, 49_999n)]))

    const result = await verifyHostedToolPayment(hash, requirement, client)

    expect(result.valid).toBe(false)
  })

  it("ignores transfers to other addresses and of other tokens", async () => {
    const otherToken = "0x3333333333333333333333333333333333333333"
    const client = clientReturning(async () =>
      receipt([usdcTransfer(PAYER, 50_000n), usdcTransfer(RECIPIENT, 50_000n, otherToken)])
    )

    const result = await verifyHostedToolPayment(freshHash(), requirement, client)

    expect(result.valid).toBe(false)
  })

  it("sums several USDC transfers to the payout address", async () => {
    const client = clientReturning(async () =>
      receipt([usdcTransfer(RECIPIENT, 20_000n), usdcTransfer(RECIPIENT, 30_000n)])
    )

    const result = await verifyHostedToolPayment(freshHash(), requirement, client)

    expect(result.valid).toBe(true)
  })

  it("rejects a reverted transaction", async () => {
    const client = clientReturning(async () =>
      receipt([usdcTransfer(RECIPIENT, 50_000n)], { status: "reverted" })
    )

    const result = await verifyHostedToolPayment(freshHash(), requirement, client)

    expect(result).toEqual({ valid: false, error: "Payment transaction reverted" })
  })

  it("rejects a transaction mined more than one hour ago", async () => {
    const client = clientReturning(async () =>
      receipt([usdcTransfer(RECIPIENT, 50_000n)], { blockNumber: LATEST_BLOCK - 1801n })
    )

    const result = await verifyHostedToolPayment(freshHash(), requirement, client)

    expect(result).toEqual({ valid: false, error: "Payment transaction is older than one hour" })
  })

  it("reports an unmined transaction as invalid and lets it be retried once mined", async () => {
    const hash = freshHash()
    let mined = false
    const client = clientReturning(async (h) => {
      if (!mined) throw new TransactionReceiptNotFoundError({ hash: h })
      return receipt([usdcTransfer(RECIPIENT, 50_000n)])
    })

    const pending = await verifyHostedToolPayment(hash, requirement, client)
    mined = true
    const confirmed = await verifyHostedToolPayment(hash, requirement, client)

    expect(pending).toEqual({ valid: false, error: "Payment transaction not found or not yet mined" })
    expect(confirmed.valid).toBe(true)
  })

  it("throws PaymentVerificationUnavailableError when the RPC fails, and releases the proof", async () => {
    const hash = freshHash()
    let rpcUp = false
    const client = clientReturning(async () => {
      if (!rpcUp) throw new Error("ECONNREFUSED")
      return receipt([usdcTransfer(RECIPIENT, 50_000n)])
    })

    await expect(verifyHostedToolPayment(hash, requirement, client)).rejects.toBeInstanceOf(
      PaymentVerificationUnavailableError
    )
    rpcUp = true
    expect((await verifyHostedToolPayment(hash, requirement, client)).valid).toBe(true)
  })
})

describe("usdToUsdcUnits", () => {
  it("converts USD to 6-decimal USDC units without float drift", () => {
    expect(usdToUsdcUnits(0.1)).toBe(100_000n)
    expect(usdToUsdcUnits(0.07)).toBe(70_000n)
    expect(usdToUsdcUnits(12.345678)).toBe(12_345_678n)
  })
})
