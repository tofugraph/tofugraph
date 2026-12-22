import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { answeredChallenge, creationOptions, PasskeyError, requestOptions, verifyAssertion, verifyRegistration } from "../../src/lib/webauthn";
import { Passkey, UP, UV, type Lies } from "../authenticator";

const origin = "https://tofugraph.example";
const at = { challenge: "Y2hhbGxlbmdl", origin, rpId: "tofugraph.example" };

async function registered(k = new Passkey(origin)) {
  return { k, stored: await verifyRegistration(k.create(at), at) };
}

/** What is refused in both kinds of answer, and why. */
const LIES: [what: string, lies: Lies, why: RegExp][] = [
  ["another challenge", { challenge: "b3RoZXI" }, /challenge/],
  ["another origin", { origin: "https://evil.example" }, /origin/],
  ["another port of the origin", { origin: "https://tofugraph.example:8443" }, /origin/],
  ["another RP id", { rpId: "evil.example" }, /RP ID/],
  ["no user presence", { flags: UV }, /not present|presence/i],
  ["no user verification", { flags: UP }, /verif/i],
  ["a page inside another site's frame", { crossOrigin: true }, /frame/],
  ["a page inside another site's frame, named", { crossOrigin: true, topOrigin: "https://evil.example" }, /frame/],
];

describe("registering a passkey", () => {
  it("reads the credential's id, key and algorithm", async () => {
    const { k, stored } = await registered();
    expect(stored).toMatchObject({ credential_id: k.id, alg: -7, counter: 0 });
    expect((await registered(new Passkey(origin, -257))).stored.alg).toBe(-257);
  });

  it.each([...LIES, ["the wrong type", { type: "webauthn.get" }, /type/] as (typeof LIES)[number]])("refuses %s", async (_, lies, why) => {
    const e = await verifyRegistration(new Passkey(origin).create(at, lies), at).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PasskeyError);
    expect((e as Error).message).toMatch(why);
  });

  it("refuses algorithms it did not ask for", async () => {
    await expect(verifyRegistration(new Passkey(origin, -35).create(at), at)).rejects.toThrow(PasskeyError);
  });

  it("refuses an attestation, which it never asks for and whose certificates could make it fetch addresses", async () => {
    for (const fmt of ["fido-u2f", "tpm", "apple", "android-key", "android-safetynet"]) {
      await expect(verifyRegistration(new Passkey(origin).create(at, { fmt }), at)).rejects.toThrow(/attestation/);
    }
    const x5c = new Map([["alg", -7], ["sig", new Uint8Array(8)], ["x5c", new Uint8Array(8)]] as [string, number | Uint8Array][]);
    await expect(verifyRegistration(new Passkey(origin).create(at, { fmt: "packed", attStmt: x5c }), at)).rejects.toThrow(/attestation/);
  });

  it("asks for a discoverable passkey with user verification and no attestation", () => {
    const o = creationOptions({ challenge: "c", rpId: "h", userId: "u", userName: "acme: laptop", exclude: ["x"] });
    expect(o).toMatchObject({
      challenge: "c",
      rp: { id: "h" },
      user: { id: "u", name: "acme: laptop" },
      attestation: "none",
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
      excludeCredentials: [{ id: "x", type: "public-key" }],
    });
  });
});

describe("using a passkey", () => {
  it("accepts a signature and returns the new counter", async () => {
    const { k, stored } = await registered();
    expect(await verifyAssertion(k.get(at), { ...at, passkey: stored })).toBe(0);
    k.counter = 5;
    expect(await verifyAssertion(k.get(at), { ...at, passkey: stored })).toBe(5);
    const rsa = await registered(new Passkey(origin, -257));
    expect(await verifyAssertion(rsa.k.get(at), { ...at, passkey: rsa.stored })).toBe(0);
  });

  it.each([
    ...LIES,
    ["the wrong type", { type: "webauthn.create" }, /type/] as (typeof LIES)[number],
    ["another key's signature", { key: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey }, /signature/] as (typeof LIES)[number],
  ])("refuses %s", async (_, lies, why) => {
    const { k, stored } = await registered();
    const e = await verifyAssertion(k.get(at, lies), { ...at, passkey: stored }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PasskeyError);
    expect((e as Error).message).toMatch(why);
  });

  it("refuses a counter that did not go up", async () => {
    const { k, stored } = await registered();
    for (const counter of [6, 7, 0]) {
      await expect(verifyAssertion(k.get(at, { counter }), { ...at, passkey: { ...stored, counter: 7 } })).rejects.toThrow(/counter/);
    }
  });

  it("refuses data changed after it was signed", async () => {
    const { k, stored } = await registered();
    const a = k.get(at);
    const data = Buffer.from(a.response.authenticatorData, "base64url");
    data[36] = 9;
    a.response.authenticatorData = data.toString("base64url");
    await expect(verifyAssertion(a, { ...at, passkey: stored })).rejects.toThrow(/signature/);
  });

  it("refuses another passkey's answer", async () => {
    const { stored } = await registered();
    await expect(verifyAssertion(new Passkey(origin).get(at), { ...at, passkey: stored })).rejects.toThrow(PasskeyError);
  });

  it("names no passkey in what it asks the browser", () => {
    expect(requestOptions({ challenge: "c", rpId: "h" })).toEqual({ challenge: "c", rpId: "h", userVerification: "required", timeout: 300_000 });
  });
});

describe("reading an answer's challenge", () => {
  it("returns it, and refuses what is not an answer", () => {
    expect(answeredChallenge(new Passkey(origin).get(at))).toBe(at.challenge);
    for (const bad of [null, 1, "x", {}, { response: {} }, { response: { clientDataJSON: "!!" } }, { response: { clientDataJSON: Buffer.from("[]").toString("base64url") } }]) {
      expect(() => answeredChallenge(bad)).toThrow(PasskeyError);
    }
  });

  it("refuses answers that are not whole", async () => {
    const { k, stored } = await registered();
    const a = k.get(at);
    for (const bad of [null, {}, { ...a, id: 1 }, { ...a, response: { ...a.response, signature: undefined } }, { ...a, response: { ...a.response, authenticatorData: "AAAA" } }]) {
      await expect(verifyAssertion(bad, { ...at, passkey: stored })).rejects.toThrow(PasskeyError);
    }
    const c = k.create(at);
    for (const bad of [null, {}, { ...c, response: { ...c.response, attestationObject: "AAAA" } }]) {
      await expect(verifyRegistration(bad, at)).rejects.toThrow(PasskeyError);
    }
  });
});
