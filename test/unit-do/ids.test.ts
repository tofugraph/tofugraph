import { describe, expect, it } from "vitest";
import { randomId } from "../../src/lib/crypto";

describe("ids", () => {
  it("never start with -, which a command line would take for an option", () => {
    // One in 64 base64url ids would otherwise.
    for (let i = 0; i < 5000; i++) expect(randomId().startsWith("-")).toBe(false);
    for (let i = 0; i < 500; i++) expect(randomId(9)).toMatch(/^[A-Za-z0-9_][A-Za-z0-9_-]{11}$/);
  });
});
