// GitHub: App authentication, a small REST client, webhook signatures and
// GitHub Actions OIDC tokens. Everything uses WebCrypto, so it runs in the
// Worker and in Durable Objects.

import { base64url, fromBase64, timingSafeEqual, toHex } from "./crypto";

const enc = new TextEncoder();

export const DEFAULT_GITHUB_URL = "https://github.com";
export const DEFAULT_GITHUB_API_URL = "https://api.github.com";
export const DEFAULT_OIDC_ISSUER = "https://token.actions.githubusercontent.com";

export interface GitHubUrls {
  /** Web URL, for the App manifest flow and installation links. */
  web: string;
  /** REST API base URL. */
  api: string;
  /** Issuer of GitHub Actions OIDC tokens. */
  oidc: string;
}

export function githubUrls(env: { TOFUGRAPH_GITHUB_URL?: string; TOFUGRAPH_GITHUB_API_URL?: string; TOFUGRAPH_GITHUB_OIDC_ISSUER?: string }): GitHubUrls {
  const trim = (s: string | undefined, d: string) => (s || d).replace(/\/+$/, "");
  return {
    web: trim(env.TOFUGRAPH_GITHUB_URL, DEFAULT_GITHUB_URL),
    api: trim(env.TOFUGRAPH_GITHUB_API_URL, DEFAULT_GITHUB_API_URL),
    oidc: trim(env.TOFUGRAPH_GITHUB_OIDC_ISSUER, DEFAULT_OIDC_ISSUER),
  };
}

// ---- keys ------------------------------------------------------------------

function pemBody(pem: string): Uint8Array {
  return fromBase64(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
}

function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const out: number[] = [];
  while (n > 0) {
    out.unshift(n & 0xff);
    n >>= 8;
  }
  return [0x80 | out.length, ...out];
}

/** Wraps a PKCS#1 RSA private key (what GitHub issues) in PKCS#8, which WebCrypto imports. */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  // SEQUENCE { INTEGER 0, SEQUENCE { OID rsaEncryption, NULL }, OCTET STRING { pkcs1 } }
  const algo = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octet = [0x04, ...derLength(pkcs1.length)];
  const body = [0x02, 0x01, 0x00, ...algo, ...octet];
  const total = body.length + pkcs1.length;
  const out = new Uint8Array([0x30, ...derLength(total), ...body, ...pkcs1]);
  return out;
}

export function importPrivateKey(pem: string): Promise<CryptoKey> {
  const der = pemBody(pem);
  const pkcs8 = pem.includes("BEGIN RSA PRIVATE KEY") ? pkcs1ToPkcs8(der) : der;
  return crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

async function signJwt(key: CryptoKey, payload: Record<string, unknown>): Promise<string> {
  const head = base64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const body = base64url(enc.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(`${head}.${body}`)));
  return `${head}.${body}.${base64url(sig)}`;
}

/** A JWT that authenticates as the GitHub App itself, valid for 9 minutes. */
export async function appJwt(appId: string | number, key: CryptoKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return signJwt(key, { iat: now - 60, exp: now + 540, iss: String(appId) });
}

// ---- REST client -----------------------------------------------------------

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class GitHub {
  constructor(
    readonly api: string,
    private readonly auth: string,
  ) {}

  async request(method: string, path: string, body?: unknown, accept = "application/vnd.github+json"): Promise<Response> {
    const res = await fetch(this.api + path, {
      method,
      headers: {
        accept,
        authorization: this.auth,
        "user-agent": "tofugraph",
        "x-github-api-version": "2022-11-28",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      let msg = text;
      try {
        msg = (JSON.parse(text) as { message?: string }).message ?? text;
      } catch {
        /* not JSON */
      }
      throw new GitHubError(res.status, `GitHub ${method} ${path.split("?")[0]}: ${res.status} ${msg}`.slice(0, 500));
    }
    return res;
  }

  async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(method, path, body);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  /** Fetches one page of a list endpoint that is read with cursors, and the path of the next one, if there is one. */
  async page<T>(path: string): Promise<{ items: T[]; next: string | null }> {
    const res = await this.request("GET", path);
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1] ?? null;
    if (next !== null && !next.startsWith(`${this.api}/`)) throw new Error("GitHub named a next page on another server");
    return { items: (await res.json()) as T[], next: next && next.slice(this.api.length) };
  }

  /** Fetches pages of a list endpoint until a short page or maxPages. */
  async list<T>(path: string, maxPages = 10, key?: string): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= maxPages; page++) {
      const r = await this.json<T[] | Record<string, T[]>>("GET", `${path}${sep}per_page=100&page=${page}`);
      const items = key ? ((r as Record<string, T[]>)[key] ?? []) : (r as T[]);
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }
}

// ---- webhooks --------------------------------------------------------------

/** Checks an X-Hub-Signature-256 header against the raw body. */
export async function verifyWebhook(secret: string, body: Uint8Array, header: string | null): Promise<boolean> {
  if (!header?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = toHex(await crypto.subtle.sign("HMAC", key, body));
  return timingSafeEqual(mac, header.slice(7).toLowerCase());
}

// ---- OIDC --------------------------------------------------------------------

/** The claims of a GitHub Actions OIDC token that Tofugraph uses. */
export interface ActionsClaims {
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  iat?: number;
  repository: string;
  repository_id: string;
  repository_owner: string;
  run_id: string;
  workflow_ref?: string;
  event_name?: string;
  sha?: string;
  actor?: string;
}

interface Jwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
}

const jwksCache = new Map<string, { keys: Jwk[]; exp: number }>();

async function jwks(issuer: string, refresh: boolean): Promise<Jwk[]> {
  const hit = jwksCache.get(issuer);
  if (hit && hit.exp > Date.now() && !refresh) return hit.keys;
  const res = await fetch(`${issuer}/.well-known/jwks`, { headers: { accept: "application/json", "user-agent": "tofugraph" } });
  if (!res.ok) throw new Error(`fetching ${issuer}/.well-known/jwks: ${res.status}`);
  const keys = ((await res.json()) as { keys: Jwk[] }).keys;
  jwksCache.set(issuer, { keys, exp: Date.now() + 3_600_000 });
  return keys;
}

export class TokenError extends Error {}

/** Verifies a GitHub Actions OIDC token's signature, issuer, audience and lifetime. */
export async function verifyActionsToken(token: string, issuer: string, audience: string): Promise<ActionsClaims> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new TokenError("not a JWT");
  let header: { alg?: string; kid?: string };
  let claims: ActionsClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64(parts[0]!))) as typeof header;
    claims = JSON.parse(new TextDecoder().decode(fromBase64(parts[1]!))) as ActionsClaims;
  } catch {
    throw new TokenError("malformed JWT");
  }
  if (header.alg !== "RS256") throw new TokenError("the token must be signed with RS256");
  let keys = await jwks(issuer, false);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    keys = await jwks(issuer, true);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) throw new TokenError("the token was signed with an unknown key");
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromBase64(parts[2]!), enc.encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new TokenError("bad token signature");
  const now = Date.now() / 1000;
  if (claims.iss !== issuer) throw new TokenError(`the token was issued by ${claims.iss}, not ${issuer}`);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(audience)) throw new TokenError(`the token's audience must be ${audience}`);
  if (typeof claims.exp !== "number" || claims.exp < now - 30) throw new TokenError("the token has expired");
  if (typeof claims.nbf === "number" && claims.nbf > now + 30) throw new TokenError("the token is not valid yet");
  if (!claims.repository_id || !claims.run_id) throw new TokenError("the token lacks repository_id or run_id");
  return claims;
}
