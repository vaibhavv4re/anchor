import { randomBytes, scrypt as scryptCallback, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";
const scrypt = promisify(scryptCallback);
const KEYLEN = 64;
export async function hashPin(pin) {
  const value = String(pin || "");
  if (!/^\d{4,8}$/.test(value)) throw new Error("PIN must contain 4 to 8 digits");
  const salt = randomBytes(16);
  const derived = await scrypt(value, salt, KEYLEN);
  return "scrypt$" + salt.toString("hex") + "$" + Buffer.from(derived).toString("hex");
}
export async function verifyPin(pin, encoded) {
  if (typeof encoded !== "string") return false;
  const parts = encoded.split("$");
  if (parts.length === 2 && parts[0] === "sha256" && /^[0-9a-f]{64}$/i.test(parts[1])) {
    try {
      const expected = Buffer.from(parts[1], "hex");
      const actual = createHash("sha256").update(String(pin || "")).digest();
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    } catch { return false; }
  }
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  try {
    const expected = Buffer.from(parts[2], "hex");
    const actual = Buffer.from(await scrypt(String(pin || ""), Buffer.from(parts[1], "hex"), expected.length));
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch { return false; }
}
export function issueToken() {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: createHash("sha256").update(token).digest("hex") };
}
export function tokenHash(token) {
  return createHash("sha256").update(String(token || "")).digest("hex");
}

export function generateDeviceSecret() {
  return randomBytes(32).toString("base64url");
}

export async function hashSecret(secret) {
  const value = String(secret || "");
  if (value.length < 16) throw new Error("Device secret must be at least 16 characters");
  const salt = randomBytes(16);
  const derived = await scrypt(value, salt, KEYLEN);
  return "scrypt$" + salt.toString("hex") + "$" + Buffer.from(derived).toString("hex");
}

export async function verifySecret(secret, encoded) {
  if (typeof encoded !== "string" || typeof secret !== "string" || secret.length < 16) return false;
  const parts = encoded.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  try {
    const expected = Buffer.from(parts[2], "hex");
    const actual = Buffer.from(await scrypt(secret, Buffer.from(parts[1], "hex"), expected.length));
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch { return false; }
}
