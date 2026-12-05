import { describe, expect, it } from "vitest"
import { DEFAULT_NEWS_API_BASE, newsUpstreamError, resolveNewsApiBase } from "./api-base.js"

describe("resolveNewsApiBase", () => {
  it("defaults to the project host", () => {
    expect(resolveNewsApiBase({})).toBe(DEFAULT_NEWS_API_BASE)
  })

  it("prefers CRYPTO_NEWS_API_URL over PREMIUM_NEWS_API_URL and trims trailing slashes", () => {
    expect(
      resolveNewsApiBase({
        CRYPTO_NEWS_API_URL: "https://news.example.org/api/",
        PREMIUM_NEWS_API_URL: "https://old.example.org",
      })
    ).toBe("https://news.example.org/api")
    expect(resolveNewsApiBase({ PREMIUM_NEWS_API_URL: "https://old.example.org" })).toBe(
      "https://old.example.org"
    )
  })

  it("rejects plain http to a real host but allows localhost", () => {
    expect(() => resolveNewsApiBase({ CRYPTO_NEWS_API_URL: "http://news.example.org" })).toThrow(/https/)
    expect(resolveNewsApiBase({ CRYPTO_NEWS_API_URL: "http://localhost:3000" })).toBe("http://localhost:3000")
    expect(resolveNewsApiBase({ CRYPTO_NEWS_API_URL: "http://127.0.0.1:8080/" })).toBe("http://127.0.0.1:8080")
  })

  it("rejects values that are not URLs and other schemes", () => {
    expect(() => resolveNewsApiBase({ CRYPTO_NEWS_API_URL: "not a url" })).toThrow(/valid URL/)
    expect(() => resolveNewsApiBase({ CRYPTO_NEWS_API_URL: "file:///etc/passwd" })).toThrow(/https/)
  })
})

describe("newsUpstreamError", () => {
  it("names the status, the host and the env var", () => {
    const err = newsUpstreamError(402, "Payment Required", "https://x.example", "/api/news")
    expect(err.message).toContain("402")
    expect(err.message).toContain("https://x.example")
    expect(err.message).toContain("CRYPTO_NEWS_API_URL")
  })
})
