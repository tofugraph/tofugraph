import { describe, expect, it } from "vitest";
import { openRecovery, sealRecovery } from "../../src/lib/recovery";

describe("recovery copies", () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const state = new TextEncoder().encode('{"version":4,"serial":3,"lineage":"L"}');

  it("opens only with the key and the transaction they were made for", async () => {
    const file = await sealRecovery(key, "tx1", state);
    // The state is not in the copy as it is.
    expect(Buffer.from(file).includes(Buffer.from(state))).toBe(false);
    expect(new TextDecoder().decode(await openRecovery(key, "tx1", file))).toBe(new TextDecoder().decode(state));
    await expect(openRecovery(key, "tx2", file)).rejects.toThrow("this recovery copy is not one of transaction tx2, or it was changed");
    await expect(openRecovery(crypto.getRandomValues(new Uint8Array(32)), "tx1", file)).rejects.toThrow("not one of transaction tx1");
    const changed = file.slice();
    changed[changed.length - 1]! ^= 1;
    await expect(openRecovery(key, "tx1", changed)).rejects.toThrow("not one of transaction tx1, or it was changed");
    await expect(openRecovery(key, "tx1", state)).rejects.toThrow("this is not a Tofugraph recovery copy");
  });

  it("uses a new nonce for every copy", async () => {
    const a = await sealRecovery(key, "tx1", state);
    const b = await sealRecovery(key, "tx1", state);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });
});
