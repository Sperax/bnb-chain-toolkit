/**
 * x402 Payment Verifier
 * 
 * Verifies payment signatures and settlements via the facilitator.
 * There is no local fallback: if the facilitator is down, payments are refused.
 */

export interface PaymentPayload {
  scheme: string
  network: string
  payload: {
    from: string
    to: string
    amount: string
    token: string
    nonce: string
    validBefore: number
  }
  signature: string
}

interface VerificationOptions {
  expectedAmount: string
  expectedPayTo: string
  expectedNetwork: string
}

interface VerificationResult {
  valid: boolean
  reason?: string
  transactionHash?: string
  settledAt?: string
}

/**
 * Raised when the facilitator cannot be reached. Callers must fail closed
 * (e.g. 503 + Retry-After) rather than grant access.
 */
export class FacilitatorUnavailableError extends Error {
  constructor(operation: "verify" | "settle", cause: unknown) {
    super(`Facilitator ${operation} request failed`, { cause })
    this.name = "FacilitatorUnavailableError"
  }
}

export class PaymentVerifier {
  private facilitatorUrl: string

  constructor(facilitatorUrl: string) {
    this.facilitatorUrl = facilitatorUrl
  }

  /**
   * Verify a payment signature with the facilitator.
   * Throws FacilitatorUnavailableError when the facilitator is unreachable.
   */
  async verify(
    payment: PaymentPayload,
    options: VerificationOptions
  ): Promise<VerificationResult> {
    const basicValidation = this.validateBasic(payment, options)
    if (!basicValidation.valid) {
      return basicValidation
    }

    return this.verifyWithFacilitator(payment, options)
  }

  /**
   * Basic validation without network call
   */
  private validateBasic(
    payment: PaymentPayload,
    options: VerificationOptions
  ): VerificationResult {
    // Check scheme
    if (payment.scheme !== "exact") {
      return { valid: false, reason: "Unsupported payment scheme" }
    }

    // Check network
    if (payment.network !== options.expectedNetwork) {
      return {
        valid: false,
        reason: `Network mismatch: expected ${options.expectedNetwork}, got ${payment.network}`,
      }
    }

    // Check amount
    const paymentAmount = BigInt(payment.payload.amount)
    const expectedAmount = BigInt(options.expectedAmount)
    if (paymentAmount < expectedAmount) {
      return {
        valid: false,
        reason: `Insufficient payment: expected ${options.expectedAmount}, got ${payment.payload.amount}`,
      }
    }

    // Check recipient
    if (payment.payload.to.toLowerCase() !== options.expectedPayTo.toLowerCase()) {
      return {
        valid: false,
        reason: `Wrong recipient: expected ${options.expectedPayTo}, got ${payment.payload.to}`,
      }
    }

    // Check expiry
    if (payment.payload.validBefore < Date.now() / 1000) {
      return { valid: false, reason: "Payment signature expired" }
    }

    // Check signature exists
    if (!payment.signature || payment.signature.length < 130) {
      return { valid: false, reason: "Invalid signature format" }
    }

    return { valid: true }
  }

  /**
   * Verify with the facilitator service
   */
  private async verifyWithFacilitator(
    payment: PaymentPayload,
    options: VerificationOptions
  ): Promise<VerificationResult> {
    let response: Response
    try {
      response = await fetch(`${this.facilitatorUrl}/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          payment,
          requirements: this.toRequirements(options),
        }),
      })
    } catch (error) {
      throw new FacilitatorUnavailableError("verify", error)
    }

    if (!response.ok) {
      const error = await response.text()
      return { valid: false, reason: `Facilitator error: ${error}` }
    }

    const result = await response.json()
    return {
      valid: result.valid === true,
      reason: result.reason,
      transactionHash: result.transactionHash,
      settledAt: result.settledAt,
    }
  }

  /**
   * Request settlement from facilitator. Access must only be granted when
   * the result is valid. Throws FacilitatorUnavailableError when the
   * facilitator is unreachable.
   */
  async settle(
    payment: PaymentPayload,
    options: VerificationOptions
  ): Promise<VerificationResult> {
    let response: Response
    try {
      response = await fetch(`${this.facilitatorUrl}/settle`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ payment, requirements: this.toRequirements(options) }),
      })
    } catch (error) {
      throw new FacilitatorUnavailableError("settle", error)
    }

    if (!response.ok) {
      const error = await response.text()
      return { valid: false, reason: `Settlement failed: ${error}` }
    }

    const result = await response.json()
    return {
      valid: result.success === true,
      reason: result.success === true ? undefined : result.errorReason ?? result.reason,
      transactionHash: result.transactionHash,
      settledAt: result.settledAt,
    }
  }

  private toRequirements(options: VerificationOptions) {
    return {
      amount: options.expectedAmount,
      payTo: options.expectedPayTo,
      network: options.expectedNetwork,
    }
  }
}
