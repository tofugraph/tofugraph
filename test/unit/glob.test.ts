import { describe, expect, it } from "vitest";
import { globError, globMatch, pathGlob } from "../../src/lib/glob";

/** The regular expressions globs used to compile to, as a reference for what they match. */
function nameRegex(glob: string): RegExp {
  return new RegExp("^" + glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
}

function pathRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const slash = glob[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

describe("globs", () => {
  it("match names", () => {
    expect(globMatch("team-a-*", "team-a-prod")).toBe(true);
    expect(globMatch("team-a-*", "team-b-prod")).toBe(false);
    expect(globMatch("ap?", "app")).toBe(true);
    expect(globMatch("ap?", "ap")).toBe(false);
    expect(globMatch("a.b", "axb")).toBe(false);
    expect(globMatch("acme/*", "acme/x/y")).toBe(true);
    expect(globMatch("", "")).toBe(true);
    expect(globMatch("*", "")).toBe(true);
  });

  it("match paths", () => {
    expect(pathGlob("a/**/b.tf").test("a/b.tf")).toBe(true);
    expect(pathGlob("a/**/b.tf").test("a/x/y/b.tf")).toBe(true);
    expect(pathGlob("a/**/b.tf").test("a/xb.tf")).toBe(false);
    expect(pathGlob("**/b.tf").test("b.tf")).toBe(true);
    expect(pathGlob("**/b.tf").test("xb.tf")).toBe(false);
    expect(pathGlob("a/*.tf").test("a/x/b.tf")).toBe(false);
    expect(pathGlob("a/**").test("a/x/b.tf")).toBe(true);
    expect(pathGlob("acme/*").test("acme/infra")).toBe(true);
    expect(pathGlob("a/?").test("a//")).toBe(false);
  });

  it("agree with the regular expressions they replace", () => {
    const alphabet = ["a", "b", "/", ".", "*", "?", "**", "**/"];
    const chars = ["a", "b", "/", "."];
    let seed = 7;
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    for (let t = 0; t < 20_000; t++) {
      const glob = Array.from({ length: rand(7) }, () => alphabet[rand(alphabet.length)]).join("");
      const s = Array.from({ length: rand(9) }, () => chars[rand(chars.length)]).join("");
      expect(globMatch(glob, s), `name ${glob} ${s}`).toBe(nameRegex(glob).test(s));
      expect(pathGlob(glob).test(s), `path ${glob} ${s}`).toBe(pathRegex(glob).test(s));
    }
  });

  it("take time in proportion to the input, not exponential", () => {
    const glob = "*a".repeat(12) + "b";
    const s = "a".repeat(4000);
    const start = performance.now();
    expect(globMatch(glob, s)).toBe(false);
    expect(pathGlob(glob).test(s)).toBe(false);
    expect(pathGlob("**/".repeat(5) + "*a".repeat(10) + "b").test("a/".repeat(2000))).toBe(false);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("are limited in length and wildcards", () => {
    expect(globError("a".repeat(256))).toBeNull();
    expect(globError("a".repeat(257))).toMatch(/longer than 256/);
    expect(globError("*?".repeat(8))).toBeNull();
    expect(globError("*?".repeat(8) + "*")).toMatch(/more than 16 wildcards/);
  });
});
