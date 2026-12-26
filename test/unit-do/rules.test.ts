// Whether new settings change who must confirm plans, when those they replace cannot be read.

import { describe, expect, it } from "vitest";
import { parseCentral } from "../../src/lib/orch/config";
import { orchDb } from "./orchdb";

describe("settings that cannot be read", () => {
  const changes = (stored: string, next: object) => {
    const t = orchDb(() => new Response(null, { status: 500 }));
    t.db.prepare("INSERT INTO orch_config (id, data) VALUES (1, ?)").run(stored);
    return t.orch.changesRules(parseCentral({ require: ["confirmed"], ...next }));
  };
  const rules = { confirmations: [{ states: ["*"] }] };

  it("count as rules that change if they name any", () => {
    expect(changes('{"require":["confirmed"],"later":1,"confirmations":[{"states":["*"]}]}', {})).toBe(true);
    expect(changes('{"require":["confirmed"],"later":1,"confirmations":[{"states":["*"]}]}', rules)).toBe(true);
    expect(changes('{"require":["confirmed"],"later":1}', rules)).toBe(true);
    expect(changes('{"require":["confirmed"],"later":1}', {})).toBe(false);
  });
});
