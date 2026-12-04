/**
 * Strips credentials from text that is about to leave the process.
 *
 * ethers and fetch errors embed the full request URL (for example
 * `https://eth-sepolia.g.alchemy.com/v2/<api-key>`) in their messages, and
 * wallet errors can embed key material. Anything returned to an HTTP client
 * or written to logs goes through here first.
 */
export function redactSecrets(text: string): string {
  return text
    // Keep only scheme + host of any URL: paths and query strings carry API keys.
    .replace(/\b(https?|wss?):\/\/([^\s/"'<>)\]]+)[^\s"'<>)\]]*/gi, '$1://$2/[redacted]')
    // 32-byte hex values (private keys, seeds). Transaction hashes are public but
    // indistinguishable from keys by shape, so they are redacted as well.
    .replace(/\b0x[0-9a-fA-F]{64}\b/g, '0x[redacted]');
}
