// Reads the text that "tofu plan" and "tofu apply" print, to show in color which lines add, change or destroy
// something.

export type Mark = "add" | "change" | "destroy";

export interface PlanLine {
  text: string;
  /** What the line does; null for every other line. */
  mark: Mark | null;
  /** Where in text the sign that says so starts. */
  at: number;
  /** The sign: one of the keys of SIGNS. */
  sign: string;
}

/** The signs a plan puts in front of what it changes. A replacement destroys, whichever of the two it does first. */
const SIGNS: Record<string, Mark> = { "+": "add", "~": "change", "-": "destroy", "-/+": "destroy", "+/-": "destroy" };

/** The lines that a plan, a part of it or the legend of its signs follows. */
const PLAN_FOLLOWS = /^(?!Error|Warning).*\b(symbols|actions|plan|Outputs)\b.*:\s*$/;

/**
 * The lines of a plan's or an apply's output with what each one does. cut says that the start of the output is
 * missing, with a note in its first line, so that it may start in the middle of a plan.
 *
 * Only a sign where the plan itself puts one counts. Values can hold lines that look the same, such as a list in a
 * YAML document, and so can what providers print:
 *
 * - A plan is indented by 4 columns a level, with its signs in the 2 columns before a level's text (or the 3, for a
 *   replacement).
 * - The lines of a value between <<-EOT and EOT are 4 columns further in than what starts it. What changes in them
 *   has its sign 2 columns before them, where the lines themselves have only spaces.
 * - A plan starts after a line at the left edge such as "OpenTofu will perform the following actions:" or "Changes to
 *   Outputs:", and ends at the next line at the left edge.
 */
export function planLines(output: string, cut = false): PlanLine[] {
  const lines = output.split("\n");
  let inPlan = cut;
  // The column of what started the value whose lines are read, and of the EOT that ends it.
  let value = cut ? cutValue(lines) : null;
  return lines.map((text, i) => {
    const none: PlanLine = { text, mark: null, at: 0, sign: "" };
    const indent = text.search(/\S/);
    if (indent < 0 || (cut && i === 0)) return none;
    if (value !== null && indent >= value) {
      if (indent === value && text.startsWith("EOT", indent)) {
        value = null;
        return none;
      }
      const sign = text[indent]!;
      const changed = indent === value + 2 && /^[-+]( |$)/.test(text.slice(indent));
      return inPlan && changed ? { text, mark: SIGNS[sign]!, at: indent, sign } : none;
    }
    const sign = /^(-\/\+|\+\/-|[-+~]) /.exec(text.slice(indent))?.[1] ?? "";
    const placed = sign !== "" && (sign.length === 1 ? indent % 4 === 2 : indent % 4 === 0);
    if (indent === 0 && !placed) inPlan = PLAN_FOLLOWS.test(text);
    value = /<<[-~]?EOT$/.test(text) ? indent + (placed ? sign.length + 1 : 0) : null;
    return inPlan && placed ? { text, mark: SIGNS[sign]!, at: indent, sign } : none;
  });
}

/** The column of the EOT that ends the value a cut output starts in; null when it does not start in one. */
function cutValue(lines: string[]): number | null {
  for (const l of lines) {
    if (/<<[-~]?EOT$/.test(l)) return null;
    const end = /^ *(?=EOT\b)/.exec(l);
    if (end) return end[0].length;
  }
  return null;
}

/**
 * An output as the text of a diff code block, which GitHub colors by the first character of each line: "+" green,
 * "-" red and "!" orange. Signs move there, "~" as "!", and the rest of the line stays in its columns. Any other line
 * that starts with a character that a diff colors gets a space in front.
 */
export function asDiff(output: string, cut = false): string {
  return planLines(output, cut)
    .map(({ text, mark, at, sign }) => {
      if (!mark) return /^[-+!<>]/.test(text) ? ` ${text}` : text;
      const first = { add: "+", change: "!", destroy: "-" }[mark];
      if (sign.length === 1) return `${first}${text.slice(1, at)} ${text.slice(at + 1)}`;
      // The sign of a replacement stays, since it says which comes first.
      if (at > 0) return first + text.slice(1);
      return text.startsWith(first) ? text : `${first} ${text}`;
    })
    .join("\n");
}
