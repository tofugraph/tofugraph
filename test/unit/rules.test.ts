// The tenant's rules for who must confirm plans with a passkey.

import { describe, expect, it } from "vitest";
import { parseCentral, type ConfirmationRule } from "../../src/lib/orch/config";
import { isConfirmed, needText, refusal, rulesFor, unmet, type Person } from "../../src/lib/orch/rules";

const rule = (r: Partial<ConfirmationRule> = {}): ConfirmationRule => ({ states: ["*"], people: 1, from: [], author: true, ...r });
const person = (login: string, id: number, p: Partial<Person> = {}): Person => ({ account: { id, login }, from: [], author: false, ...p });
const alice = person("alice", 1);
const bob = person("bob", 2);
const nobody: Person = { account: null, from: [], author: true };
const words = (rules: ConfirmationRule[], people: Person[] = []) => unmet(rules, people).map(needText);

describe("the confirmations setting", () => {
  const parse = (...confirmations: unknown[]) => parseCentral({ require: ["confirmed"], confirmations }).confirmations;

  it("is not there without rules, so that an earlier version can read the settings", () => {
    expect("confirmations" in parseCentral(null)).toBe(false);
    expect("confirmations" in parseCentral({ require: ["confirmed"], confirmations: [] })).toBe(false);
  });

  it("fills in what a rule leaves out, and takes names in any case", () => {
    expect(parse({ states: ["prod-*"] })).toEqual([{ states: ["prod-*"], people: 1, from: [], author: true }]);
    expect(parse({ states: ["prod-*"], people: 2, from: ["Acme/Platform", "@Alice", "alice"], author: false })).toEqual([{ states: ["prod-*"], people: 2, from: ["acme/platform", "alice"], author: false }]);
  });

  it("needs confirmed in the tenant's own require", () => {
    expect(() => parseCentral({ confirmations: [{ states: ["*"] }] })).toThrow("confirmations needs confirmed in require");
  });

  it.each([
    ["x", "must be an object"],
    [{}, "states must name at least one"],
    [{ states: ["*"], team: "x" }, "unknown key team"],
    [{ states: ["*"], people: 0 }, "whole number from 1"],
    [{ states: ["*"], people: 1.5 }, "whole number"],
    [{ states: ["*"], people: "2" }, "whole number"],
    [{ states: ["*"], people: 21 }, "to 20"],
    [{ states: ["*"], from: "acme/x" }, "list of strings"],
    [{ states: ["*"], from: ["acme/x/y"] }, "neither a team"],
    [{ states: ["*"], from: ["a b"] }, "neither a team"],
    [{ states: ["*"], from: Array.from({ length: 11 }, (_, i) => `u${i}`) }, "at most 10"],
    [{ states: ["*"], people: 2, from: ["alice", "Alice"] }, "asks for 2 people, and from names only 1"],
    [{ states: ["*"], author: "no" }, "true or false"],
  ])("refuses %j", (r, why) => {
    expect(() => parse(r)).toThrow(why);
  });

  it("is a list of at most 20 rules", () => {
    expect(() => parseCentral({ require: ["confirmed"], confirmations: {} })).toThrow("list of rules");
    expect(() => parse(...Array(21).fill({ states: ["*"] }))).toThrow("at most 20 rules");
  });
});

describe("the rules of a state", () => {
  it("are all that match its name", () => {
    const [prod, db] = [rule({ states: ["prod-*"] }), rule({ states: ["*-db", "db"] })];
    expect(rulesFor([prod, db], "prod-db")).toEqual([prod, db]);
    expect(rulesFor([prod, db], "db")).toEqual([db]);
    expect(rulesFor([prod, db], "staging")).toEqual([]);
    expect(rulesFor(undefined, "prod-db")).toEqual([]);
  });

  it("let any passkey confirm when there are none", () => {
    expect(isConfirmed([], [])).toBe(false);
    expect(isConfirmed([], [nobody])).toBe(true);
    expect(refusal([], [], nobody, null)).toBeNull();
  });

  it("count accounts, not passkeys", () => {
    const two = [rule({ people: 2 })];
    expect(isConfirmed(two, [alice, alice])).toBe(false);
    expect(isConfirmed(two, [alice, nobody])).toBe(false);
    expect(isConfirmed(two, [alice, bob])).toBe(true);
    expect(refusal(two, [alice], alice, null)).toBe("@alice confirmed it already, and someone else must");
    expect(refusal(two, [alice], bob, null)).toBeNull();
    expect(refusal(two, [alice], nobody, null)).toContain("belongs to no GitHub account");
  });

  it("count only members of from, and not the author unless it may", () => {
    const strict = [rule({ from: ["acme/platform", "carol"], author: false })];
    expect(refusal(strict, [], alice, null)).toBe("@alice is not in acme/platform or carol");
    const member = person("alice", 1, { from: ["acme/platform"] });
    expect(refusal(strict, [], member, null)).toBeNull();
    expect(isConfirmed(strict, [member])).toBe(true);
    const author = { ...member, author: true };
    expect(isConfirmed(strict, [author])).toBe(false);
    expect(refusal(strict, [], author, null)).toBe("@alice opened this pull request or pushed to its branch");
    expect(refusal(strict, [], author, "nobody knows")).toBe("nobody knows");
    expect(isConfirmed([rule({ from: ["acme/platform"] })], [author])).toBe(true);
  });

  it("must all be met, also by the same person", () => {
    const both = [rule({ from: ["acme/platform"] }), rule({ from: ["acme/security"] })];
    const platform = person("alice", 1, { from: ["acme/platform"] });
    expect(isConfirmed(both, [platform])).toBe(false);
    expect(refusal(both, [platform], platform, null)).toBe("@alice is not in acme/security");
    expect(refusal(both, [platform], person("bob", 2, { from: ["acme/platform"] }), null)).toBe("@bob is not in acme/security");
    expect(isConfirmed(both, [person("alice", 1, { from: ["acme/platform", "acme/security"] })])).toBe(true);
  });

  it("are said in words", () => {
    const platform = { from: ["acme/platform"] };
    expect(words([rule({ people: 2, ...platform })], [person("alice", 1, platform)])).toEqual(["1 of 2 confirmed, by @alice. One more person from acme/platform must confirm."]);
    expect(words([rule({ people: 2, author: false })])).toEqual(["0 of 2 confirmed. 2 people must confirm. Whoever opened this pull request or pushed to its branch does not count."]);
    expect(words([rule({ people: 3, from: ["acme/a", "bob"] })], [person("bob", 2, { from: ["bob"] })])).toEqual(["1 of 3 confirmed, by @bob. 2 more people from acme/a or bob must confirm."]);
    expect(words([rule({ from: ["carol"] })])).toEqual(["0 of 1 confirmed. carol must confirm."]);
    expect(words([rule({ people: 2, from: ["alice", "bob", "carol"] })], [person("bob", 2, { from: ["bob"] })])).toEqual(["1 of 2 confirmed, by @bob. One more of alice, bob and carol must confirm."]);
  });
});
