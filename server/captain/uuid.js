/**
 * Generate a UUID v4 in browsers that do not expose crypto.randomUUID()
 * (for example, HTTP pages on a private LAN).
 *
 * crypto.getRandomValues() is available in non-secure contexts in modern
 * browsers and remains cryptographically secure. Never fall back to Math.random.
 */
export function createUuidV4(cryptoApi = globalThis.crypto) {
  if (typeof cryptoApi?.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }

  if (typeof cryptoApi?.getRandomValues !== "function") {
    throw new Error("Secure UUID generation is unavailable in this browser");
  }

  const bytes = new Uint8Array(16);
  cryptoApi.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20)
  ].join("-");
}
