// Pull request comment commands: "tofugraph plan", "tofugraph apply -p NAME", ...

export type CommandName = "plan" | "apply" | "unlock" | "help";

export interface Command {
  name: CommandName;
  /** Projects named with -p; empty means every project the command applies to. */
  projects: string[];
}

export type Parsed = { command: Command } | { error: string } | null;

export const HELP = [
  "Tofugraph commands, as a comment on the pull request:",
  "",
  "- `tofugraph plan [-p PROJECT]...` plans every changed project, or the named ones",
  "- `tofugraph apply [-p PROJECT]...` applies the plans made at the current commit",
  "- `tofugraph unlock` discards this pull request's plans and releases what they reserved",
  "- `tofugraph help` shows this message",
].join("\n");

/** A word from a comment, quoted as code so that a mention in it notifies no one. */
function quote(w: string): string {
  return "`" + w.replace(/`/g, "").slice(0, 100) + "`";
}

/**
 * Parses a comment. Returns null when it is not addressed to Tofugraph:
 * the first non-empty line must start with "tofugraph".
 */
export function parseCommand(body: string): Parsed {
  const line = body.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "");
  if (!line) return null;
  const words = line.split(/\s+/);
  if (words[0]!.toLowerCase() !== "tofugraph") return null;
  const name = (words[1] ?? "help").toLowerCase();
  if (!["plan", "apply", "unlock", "help"].includes(name)) return { error: `unknown command ${quote(words[1]!)}` };
  const projects: string[] = [];
  for (let i = 2; i < words.length; i++) {
    const w = words[i]!;
    if (w === "-p" || w === "--project") {
      const v = words[++i];
      if (!v) return { error: `${quote(w)} needs a project name` };
      projects.push(v);
    } else if (w.startsWith("--project=")) projects.push(w.slice(10));
    else return { error: `unexpected argument ${quote(w)}` };
  }
  if ((name === "unlock" || name === "help") && projects.length) return { error: `${name} takes no projects` };
  return { command: { name: name as CommandName, projects } };
}
