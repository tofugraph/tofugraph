// Hashing, random secrets, compression and optional encryption at rest.

const enc = new TextEncoder();

export function toHex(b: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function base64url(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64(s: string): Uint8Array {
  const t = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(t.length);
  for (let i = 0; i < t.length; i++) out[i] = t.charCodeAt(i);
  return out;
}

export function base64(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
}

export async function md5Base64(data: Uint8Array): Promise<string> {
  // MD5 is what the HTTP backend uses for Content-MD5; Workers support it in subtle.digest.
  return base64(new Uint8Array(await crypto.subtle.digest("MD5", data)));
}

/** A random base64url id. It never starts with "-", which a command line would take for an option. */
export function randomId(bytes = 12): string {
  for (;;) {
    const id = base64url(crypto.getRandomValues(new Uint8Array(bytes)));
    if (!id.startsWith("-")) return id;
  }
}

/** A 32-byte random secret, base64url encoded (43 characters). */
export function randomSecret(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Compares two strings in constant time with respect to their content. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function pipe(data: Uint8Array, t: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(t);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export const gzip = (d: Uint8Array) => pipe(d, new CompressionStream("gzip"));
export const gunzip = (d: Uint8Array) => pipe(d, new DecompressionStream("gzip"));

/**
 * Seals blobs with AES-256-GCM when a key is configured. Sealed blobs start
 * with a version byte (1) and a 12-byte nonce; unsealed blobs start with 0.
 */
export class Sealer {
  private key: Promise<CryptoKey> | null;
  constructor(keyBase64?: string) {
    if (!keyBase64) {
      this.key = null;
      return;
    }
    const raw = fromBase64(keyBase64.trim());
    if (raw.length !== 32) throw new Error("TOFUGRAPH_ENCRYPTION_KEY must be 32 bytes, base64 encoded");
    this.key = crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  get enabled(): boolean {
    return this.key !== null;
  }

  async seal(data: Uint8Array): Promise<Uint8Array> {
    if (!this.key) {
      const out = new Uint8Array(data.length + 1);
      out.set(data, 1);
      return out;
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.key, data));
    const out = new Uint8Array(1 + 12 + ct.length);
    out[0] = 1;
    out.set(iv, 1);
    out.set(ct, 13);
    return out;
  }

  async open(blob: Uint8Array): Promise<Uint8Array> {
    if (blob[0] === 0) return blob.subarray(1);
    if (blob[0] !== 1) throw new Error("unknown blob format");
    if (!this.key) throw new Error("this data is encrypted, but TOFUGRAPH_ENCRYPTION_KEY is not set");
    const iv = blob.subarray(1, 13);
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await this.key, blob.subarray(13)));
  }

  async sealText(s: string): Promise<Uint8Array> {
    return this.seal(enc.encode(s));
  }

  async openText(b: Uint8Array): Promise<string> {
    return new TextDecoder().decode(await this.open(b));
  }
}
