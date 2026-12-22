// A software authenticator: makes passkeys and signs with them as a browser and a security key together would, so
// that tests can send the server what a page sends it. Every part of an answer can be changed, to check that the
// server refuses it.

import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest();
const b64url = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");

type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;

/** Encodes the few CBOR types that attestations and COSE keys use. */
export function cbor(v: Cbor): Buffer {
  const head = (major: number, n: number): Buffer => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  };
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), v]);
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

export const UP = 0x01;
export const UV = 0x04;
const AT = 0x40;

/** What an answer says instead of the truth. */
export interface Lies {
  type?: string;
  challenge?: string;
  origin?: string;
  crossOrigin?: boolean;
  topOrigin?: string;
  rpId?: string;
  flags?: number;
  counter?: number;
  /** Signs with another key. */
  key?: KeyObject;
  /** The attestation format and statement, for a registration. */
  fmt?: string;
  attStmt?: Map<string, Cbor>;
}

export class Passkey {
  readonly id = b64url(randomBytes(20));
  private readonly keys: { publicKey: KeyObject; privateKey: KeyObject };
  counter = 0;

  constructor(
    readonly origin: string,
    private readonly alg: -7 | -257 | -35 = -7,
  ) {
    this.keys =
      alg === -257
        ? generateKeyPairSync("rsa", { modulusLength: 2048 })
        : generateKeyPairSync("ec", { namedCurve: alg === -35 ? "P-384" : "P-256" });
  }

  private get rpId(): string {
    return new URL(this.origin).hostname;
  }

  private cose(): Buffer {
    const jwk = this.keys.publicKey.export({ format: "jwk" });
    const raw = (s: string | undefined) => Buffer.from(s!, "base64url");
    if (this.alg === -257) return cbor(new Map<number, Cbor>([[1, 3], [3, -257], [-1, raw(jwk.n)], [-2, raw(jwk.e)]]));
    return cbor(new Map<number, Cbor>([[1, 2], [3, this.alg], [-1, this.alg === -35 ? 2 : 1], [-2, raw(jwk.x)], [-3, raw(jwk.y)]]));
  }

  private clientData(type: string, challenge: string, l: Lies): Buffer {
    return Buffer.from(
      JSON.stringify({
        type: l.type ?? type,
        challenge: l.challenge ?? challenge,
        origin: l.origin ?? this.origin,
        crossOrigin: l.crossOrigin ?? false,
        ...(l.topOrigin ? { topOrigin: l.topOrigin } : {}),
      }),
    );
  }

  private authData(flags: number, l: Lies, attested = Buffer.alloc(0)): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(l.counter ?? this.counter);
    return Buffer.concat([sha256(l.rpId ?? this.rpId), Buffer.from([l.flags ?? flags]), counter, attested]);
  }

  /** Answers navigator.credentials.create(), as credential.toJSON() gives it. */
  create(options: { challenge: string }, l: Lies = {}) {
    const id = Buffer.from(this.id, "base64url");
    const attested = Buffer.concat([Buffer.alloc(16), Buffer.from([id.length >> 8, id.length & 255]), id, this.cose()]);
    const authData = this.authData(UP | UV | AT, l.flags === undefined ? l : { ...l, flags: l.flags | AT }, attested);
    const attestationObject = cbor(new Map<string, Cbor>([["fmt", l.fmt ?? "none"], ["attStmt", l.attStmt ?? new Map()], ["authData", authData]]));
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      clientExtensionResults: {},
      response: { clientDataJSON: b64url(this.clientData("webauthn.create", options.challenge, l)), attestationObject: b64url(attestationObject) },
    };
  }

  /** Answers navigator.credentials.get(), as credential.toJSON() gives it. */
  get(options: { challenge: string }, l: Lies = {}) {
    const clientData = this.clientData("webauthn.get", options.challenge, l);
    const authData = this.authData(UP | UV, l);
    const signature = sign("sha256", Buffer.concat([authData, sha256(clientData)]), l.key ?? this.keys.privateKey);
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      clientExtensionResults: {},
      response: { clientDataJSON: b64url(clientData), authenticatorData: b64url(authData), signature: b64url(signature) },
    };
  }
}
