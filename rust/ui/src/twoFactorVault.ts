const bytes = (text: string) => new TextEncoder().encode(text);
const header = bytes("RouteDeck authenticator vault v1");
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const maxFile = 1024 * 1024;
export const vaultFileLimit = maxFile;
export const factorNames = {
  totp: "验证器动态码",
  private: "本机密钥 / 密码",
  backup: "备用验证码",
  passkey: "通行密钥",
  hardware: "安全密钥",
  prompt: "Google 提示",
  sms: "短信 / 电话",
  other: "其他验证方式",
} as const;
export type FactorType = keyof typeof factorNames;
type Hash = "SHA-1" | "SHA-256" | "SHA-512";
type Totp = { secret: string; hash: Hash; digits: 6 | 8; period: number };
type Backup = { code: string; used: boolean };
export type Factor = { id: string; service: string; account: string; linkedAccountId?: string } & (
  { type: "totp"; otp: Totp } | { type: "backup"; codes: Backup[] }
  | { type: "private"; value: string }
  | { type: Exclude<FactorType, "totp" | "backup" | "private">; label: string }
);
export type VaultFile = { format: "routedeck-2fa"; version: 1; salt: string; iv: string; data: string };

const invalid = () => new Error("无法读取保险库文件或内容。");
const badOtp = () => new Error("请输入有效的 Base32 设置密钥或 otpauth://totp 链接。");
const hashes: Record<string, Hash> = { SHA1: "SHA-1", SHA256: "SHA-256", SHA512: "SHA-512" };
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const valueOk = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);

function base32(input: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Z2-7]{16,256}$/.test(input) || ![0, 2, 4, 5, 7].includes(input.length % 8)) throw badOtp();
  const out = new Uint8Array(Math.floor(input.length * 5 / 8));
  let bits = 0, bucket = 0, i = 0;
  for (const char of input) {
    bucket = (bucket << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[i++] = (bucket >> bits) & 255;
    }
  }
  if (bucket & ((1 << bits) - 1)) throw badOtp();
  return out;
}

export function parseTotp(input: string): { otp: Totp; issuer?: string; account?: string } {
  if (input.length > 2048) throw badOtp();
  let secret = input.trim(), hash: Hash = "SHA-1", digits: 6 | 8 = 6, period = 30;
  let issuer: string | undefined, account: string | undefined;
  if (/^otpauth:/i.test(secret)) {
    const url = new URL(secret);
    if (url.protocol !== "otpauth:" || url.hostname !== "totp" || url.port || url.username || url.password || url.hash) throw badOtp();
    const p = url.searchParams;
    for (const key of ["secret", "algorithm", "digits", "period", "issuer"]) if (p.getAll(key).length > 1) throw badOtp();
    secret = p.get("secret") ?? "";
    const algo = (p.get("algorithm") ?? "SHA1").toUpperCase();
    if (!Object.hasOwn(hashes, algo)) throw badOtp();
    hash = hashes[algo];
    const width = p.get("digits") ?? "6";
    if (width !== "6" && width !== "8") throw badOtp();
    digits = width === "8" ? 8 : 6;
    const step = p.get("period") ?? "30";
    period = Number(step);
    if (!/^\d{1,3}$/.test(step) || period < 15 || period > 120) throw badOtp();
    const label = decodeURIComponent(url.pathname.slice(1));
    const separator = label.indexOf(":");
    issuer = p.get("issuer") ?? (separator < 0 ? undefined : label.slice(0, separator).trim());
    account = label.slice(separator + 1).trim();
  }
  secret = secret.toUpperCase().replace(/[ \t\r\n]/g, "").replace(/=+$/, "");
  base32(secret).fill(0);
  return { otp: { secret, hash, digits, period }, issuer, account };
}

export async function totp(otp: Totp, seconds: number): Promise<string> {
  const seed = base32(otp.secret);
  try {
    const key = await crypto.subtle.importKey("raw", seed, { name: "HMAC", hash: otp.hash }, false, ["sign"]);
    const message = new ArrayBuffer(8);
    new DataView(message).setBigUint64(0, BigInt(Math.floor(seconds / otp.period)));
    const mac = new DataView(await crypto.subtle.sign("HMAC", key, message));
    const offset = mac.getUint8(mac.byteLength - 1) & 15;
    return String((mac.getUint32(offset) & 0x7fffffff) % (10 ** otp.digits)).padStart(otp.digits, "0");
  } finally {
    seed.fill(0);
  }
}

function encode(input: Uint8Array) {
  let out = "";
  for (let i = 0; i < input.length; i += 8192) out += String.fromCharCode(...input.subarray(i, i + 8192));
  return btoa(out);
}

function decode(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), char => char.charCodeAt(0));
}

export function readEnvelope(json: string): VaultFile {
  if (bytes(json).length > maxFile) throw invalid();
  const value: unknown = JSON.parse(json);
  if (!isRecord(value) || value.format !== "routedeck-2fa" || value.version !== 1 ||
      typeof value.salt !== "string" || typeof value.iv !== "string" || typeof value.data !== "string" ||
      value.salt.length !== 24 || value.iv.length !== 16 || value.data.length < 24 ||
      decode(value.salt).length !== 16 || decode(value.iv).length !== 12) throw invalid();
  return { format: value.format, version: value.version, salt: value.salt, iv: value.iv, data: value.data };
}

export function validateFactors(value: unknown): Factor[] {
  if (!Array.isArray(value) || value.length > 200) throw invalid();
  const ids = new Set<string>();
  for (const factor of value as unknown[]) {
    if (!isRecord(factor) || typeof factor.id !== "string" || !/^[a-f0-9-]{36}$/.test(factor.id) ||
        ids.has(factor.id) || !valueOk(factor.service, 80) || !valueOk(factor.account, 160) ||
        typeof factor.type !== "string" || !Object.hasOwn(factorNames, factor.type)) throw invalid();
    ids.add(factor.id);
    if (factor.linkedAccountId !== undefined && !valueOk(factor.linkedAccountId, 2048)) throw invalid();
    if (factor.type === "totp") {
      const otp = factor.otp;
      if (!isRecord(otp) || typeof otp.secret !== "string" ||
          !Object.values(hashes).some(hash => otp.hash === hash) || (otp.digits !== 6 && otp.digits !== 8) ||
          typeof otp.period !== "number" || !Number.isInteger(otp.period) || otp.period < 15 || otp.period > 120) throw invalid();
      base32(otp.secret).fill(0);
    } else if (factor.type === "backup") {
      if (!Array.isArray(factor.codes) || !factor.codes.length || factor.codes.length > 30 ||
          factor.codes.some((item: unknown) => !isRecord(item) || !valueOk(item.code, 64) || typeof item.used !== "boolean")) throw invalid();
      if (new Set(factor.codes.map(item => item.code)).size !== factor.codes.length) throw invalid();
    } else if (factor.type === "private") {
      if (!valueOk(factor.value, 2048)) throw invalid();
    } else if (typeof factor.label !== "string" || (factor.label !== "" && !valueOk(factor.label, 160))) throw invalid();
  }
  return value;
}

export async function vaultKey(passphrase: string, salt: string) {
  const input = bytes(passphrase);
  try {
    const material = await crypto.subtle.importKey("raw", input, "PBKDF2", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: decode(salt), iterations: 600_000 },
      material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  } finally {
    input.fill(0);
  }
}

export const newSalt = () => encode(crypto.getRandomValues(new Uint8Array(16)));

export async function seal(key: CryptoKey, salt: string, factors: Factor[]): Promise<VaultFile> {
  validateFactors(factors);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = bytes(JSON.stringify(factors));
  try {
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: header }, key, plaintext);
    const file: VaultFile = { format: "routedeck-2fa", version: 1, salt, iv: encode(iv), data: encode(new Uint8Array(data)) };
    if (bytes(JSON.stringify(file)).length > maxFile) throw invalid();
    return file;
  } finally {
    plaintext.fill(0);
  }
}

export async function unseal(key: CryptoKey, file: VaultFile): Promise<Factor[]> {
  const plaintext = new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: decode(file.iv), additionalData: header }, key, decode(file.data)));
  try {
    return validateFactors(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext)));
  } finally {
    plaintext.fill(0);
  }
}
