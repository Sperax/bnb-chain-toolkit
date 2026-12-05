/**
 * Upstream crypto news API configuration shared by every news tool.
 *
 * The base URL is read from CRYPTO_NEWS_API_URL (or the older
 * PREMIUM_NEWS_API_URL) and defaults to the project's public host. A
 * non-https override is rejected unless it points at the local machine, so a
 * mistyped or hostile value cannot downgrade the connection.
 */

export const DEFAULT_NEWS_API_BASE = "https://cryptocurrency.cv"

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

export function resolveNewsApiBase(
  env: Record<string, string | undefined> = process.env
): string {
  const raw = (env.CRYPTO_NEWS_API_URL || env.PREMIUM_NEWS_API_URL || DEFAULT_NEWS_API_BASE).trim()

  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(
      `CRYPTO_NEWS_API_URL is not a valid URL: "${raw}". Set it to an https:// base such as ${DEFAULT_NEWS_API_BASE}.`
    )
  }

  const isLocal = LOCAL_HOSTS.has(url.hostname)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal)) {
    throw new Error(
      `CRYPTO_NEWS_API_URL must use https (http is only allowed for localhost), got "${url.protocol}//${url.host}".`
    )
  }

  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`
}

/** Error for a non-2xx upstream reply that names the status, the host and the env var to change. */
export function newsUpstreamError(status: number, statusText: string, base: string, endpoint: string): Error {
  return new Error(
    `The crypto news API at ${base} answered ${status} ${statusText} for ${endpoint}. ` +
      `If that host is retired or unreachable, point CRYPTO_NEWS_API_URL at a working news API.`
  )
}
