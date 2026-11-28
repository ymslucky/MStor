/**
 * 后端凭据的对称加密（ADR-0009）。
 *
 * 只有密文入库，主密钥只存在于 Worker secret `STORAGE_ENC_KEY`（base64 的 32 字节）。
 * 密文格式：`v1.<iv_b64url>.<ciphertext_b64url>`，AES-256-GCM，AAD 绑定 "mstor.storage.v1"。
 */

const PREFIX = "v1";
const AAD = new TextEncoder().encode("mstor.storage.v1");

function b64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(input: string): Uint8Array<ArrayBuffer> {
  const std = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = std + "=".repeat((4 - (std.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function storageKeyMissingError(): Error {
  const e = new Error("未配置 STORAGE_ENC_KEY，拒绝写入存储凭据") as Error & { code: string; status: number };
  e.code = "STORAGE_KEY_MISSING";
  e.status = 500;
  return e;
}

export function storageKeyInvalidError(): Error {
  const e = new Error("存储凭据无法解密（密钥轮换或密文损坏）") as Error & { code: string; status: number };
  e.code = "STORAGE_UNAVAILABLE";
  e.status = 503;
  return e;
}

async function importKey(keyB64: string): Promise<CryptoKey> {
  const raw = b64urlDecode(keyB64.replace(/\+/g, "-").replace(/\//g, "_"));
  if (raw.byteLength !== 32) throw storageKeyInvalidError();
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptSecrets(plaintext: string, keyB64: string | undefined): Promise<string> {
  if (!keyB64) throw storageKeyMissingError();
  const key = await importKey(keyB64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, key, new TextEncoder().encode(plaintext)),
  );
  return `${PREFIX}.${b64urlEncode(iv)}.${b64urlEncode(ct)}`;
}

export async function decryptSecrets(payload: string, keyB64: string | undefined): Promise<string> {
  if (!keyB64) throw storageKeyMissingError();
  const [version, ivB64, ctB64] = payload.split(".");
  if (version !== PREFIX || !ivB64 || !ctB64) throw storageKeyInvalidError();
  try {
    const key = await importKey(keyB64);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64urlDecode(ivB64), additionalData: AAD },
      key,
      b64urlDecode(ctB64),
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw storageKeyInvalidError();
  }
}
