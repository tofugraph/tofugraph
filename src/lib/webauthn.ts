// Passkeys (WebAuthn): what the server asks a browser for, and the checks of what the browser answers. The signature,
// CBOR and key formats are left to @simplewebauthn/server.

import { verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { decodeAttestationObject, decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import { base64url, fromBase64 } from "./crypto";

/** A browser's answer that is refused; the message can be shown to the person. */
export class PasskeyError extends Error {}

/** The signature algorithms asked for and accepted: ES256 and RS256, which every authenticator has one of. */
const ALGORITHMS = [-7, -257];
/** How long the browser waits for the person. */
const TIMEOUT_MS = 300_000;
/** No part of an answer is near this long. */
const MAX_PART = 16 * 1024;

/** A registered passkey, as far as checking its signature needs it. Ids and keys are base64url. */
export interface PasskeyCredential {
  credential_id: string;
  /** The COSE public key. */
  public_key: string;
  /** The highest signature counter seen; 0 for authenticators that do not count. */
  counter: number;
}

/** What an answer must be for: the challenge it was asked with, on this server's own address. */
export interface Expected {
  challenge: string;
  origin: string;
  rpId: string;
}

// ---- what the browser is asked ------------------------------------------------

/**
 * The options of navigator.credentials.get, as JSON. They name no passkey, so that a page tells nobody which there
 * are: the browser offers the ones it has for this server, and the server checks which one signed.
 */
export function requestOptions(o: { challenge: string; rpId: string }) {
  return { challenge: o.challenge, rpId: o.rpId, userVerification: "required", timeout: TIMEOUT_MS };
}

/** The options of navigator.credentials.create, as JSON. */
export function creationOptions(o: { challenge: string; rpId: string; userId: string; userName: string; exclude: string[] }) {
  return {
    challenge: o.challenge,
    rp: { id: o.rpId, name: "Tofugraph" },
    user: { id: o.userId, name: o.userName, displayName: o.userName },
    pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: "public-key", alg })),
    excludeCredentials: o.exclude.map((id) => ({ type: "public-key", id })),
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    attestation: "none",
    timeout: TIMEOUT_MS,
  };
}

// ---- what the browser answered ------------------------------------------------

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

/** One base64url part of an answer. */
function part(o: unknown, name: string): string {
  const v = isObject(o) ? o[name] : undefined;
  if (typeof v !== "string" || v.length > MAX_PART || !/^[A-Za-z0-9_-]+$/.test(v)) throw new PasskeyError(`the browser's answer has no valid ${name}`);
  return v;
}

function clientData(answer: unknown): Json {
  const raw = part(isObject(answer) ? answer.response : undefined, "clientDataJSON");
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder().decode(fromBase64(raw)));
  } catch {
    v = null;
  }
  if (!isObject(v)) throw new PasskeyError("the browser's answer has no valid clientDataJSON");
  return v;
}

/** The challenge an answer says it was given, by which the server finds what it had asked. */
export function answeredChallenge(answer: unknown): string {
  const c = clientData(answer).challenge;
  if (typeof c !== "string" || c.length > 256) throw new PasskeyError("the browser's answer has no challenge");
  return c;
}

/** The pages of this server refuse to be framed, so an answer from inside another site's frame is not one of theirs. */
function notFramed(answer: unknown): void {
  const c = clientData(answer);
  if ((c.crossOrigin !== undefined && c.crossOrigin !== false) || c.topOrigin !== undefined) throw new PasskeyError("the passkey was used inside another site's frame");
}

/** Runs one of the library's checks, whose errors say what was wrong with the answer. */
async function checked<T extends { verified: boolean }>(check: () => Promise<T>): Promise<T> {
  let r: T;
  try {
    r = await check();
  } catch (e) {
    throw new PasskeyError((e as Error).message);
  }
  if (!r.verified) throw new PasskeyError("the passkey's signature is not valid");
  return r;
}

/**
 * Checks the answer of navigator.credentials.get: its type, challenge, origin and RP id, that the person was present
 * and was verified (by fingerprint, face or PIN), the counter, and the signature with the passkey's key. Returns the
 * passkey's new counter.
 */
export async function verifyAssertion(answer: unknown, o: Expected & { passkey: PasskeyCredential }): Promise<number> {
  notFramed(answer);
  const a = answer as Json;
  const id = part(a, "id");
  const r = await checked(() =>
    verifyAuthenticationResponse({
      response: {
        id,
        rawId: part(a, "rawId"),
        type: "public-key",
        clientExtensionResults: {},
        response: { clientDataJSON: part(a.response, "clientDataJSON"), authenticatorData: part(a.response, "authenticatorData"), signature: part(a.response, "signature") },
      },
      expectedChallenge: o.challenge,
      expectedOrigin: o.origin,
      expectedRPID: o.rpId,
      expectedType: "webauthn.get",
      requireUserVerification: true,
      credential: { id: o.passkey.credential_id, publicKey: new Uint8Array(fromBase64(o.passkey.public_key)), counter: o.passkey.counter },
    }),
  );
  if (id !== o.passkey.credential_id) throw new PasskeyError("the answer is another passkey's");
  return r.authenticationInfo.newCounter;
}

/** Checks the answer of navigator.credentials.create, as verifyAssertion does, and returns the new passkey. */
export async function verifyRegistration(answer: unknown, o: Expected): Promise<PasskeyCredential & { alg: number }> {
  notFramed(answer);
  const a = answer as Json;
  const attestationObject = part(a.response, "attestationObject");
  const r = await checked(async () => {
    // The server asks for no attestation. Only what a browser still sends then is read: none, or one that the new
    // key itself signed. The others bring certificates, and checking those can fetch addresses that they name.
    const att = decodeAttestationObject(new Uint8Array(fromBase64(attestationObject)));
    const fmt = att.get("fmt");
    if (fmt !== "none" && !(fmt === "packed" && !att.get("attStmt").get("x5c"))) throw new Error("the browser sent an attestation, which was not asked for");
    return verifyRegistrationResponse({
      response: {
        id: part(a, "id"),
        rawId: part(a, "rawId"),
        type: "public-key",
        clientExtensionResults: {},
        response: { clientDataJSON: part(a.response, "clientDataJSON"), attestationObject },
      },
      expectedChallenge: o.challenge,
      expectedOrigin: o.origin,
      expectedRPID: o.rpId,
      expectedType: "webauthn.create",
      requireUserPresence: true,
      requireUserVerification: true,
      supportedAlgorithmIDs: ALGORITHMS,
    });
  });
  const c = r.registrationInfo!.credential;
  return { credential_id: c.id, public_key: base64url(c.publicKey), counter: c.counter, alg: Number(decodeCredentialPublicKey(c.publicKey).get(3)) };
}
