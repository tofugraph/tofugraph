// Glob matching without regular expressions. A glob is compiled to a small
// automaton and run over the string with a set of live positions, so a match
// takes time proportional to the string's length times the glob's: no glob
// can make it backtrack.

/** The longest glob accepted from configuration, keys or queries. */
export const GLOB_MAX_LENGTH = 256;
/** The most wildcards (each "*" or "?") a glob may have. */
export const GLOB_MAX_WILDCARDS = 16;

/** Why a glob is refused, or null. */
export function globError(glob: string): string | null {
  if (glob.length > GLOB_MAX_LENGTH) return `glob ${JSON.stringify(glob.slice(0, 40))}... is longer than ${GLOB_MAX_LENGTH} characters`;
  let wild = 0;
  for (const c of glob) if (c === "*" || c === "?") wild++;
  if (wild > GLOB_MAX_WILDCARDS) return `glob ${JSON.stringify(glob)} has more than ${GLOB_MAX_WILDCARDS} wildcards`;
  return null;
}

const SLASH = 47;

const enum K {
  /** One given character. */
  Lit,
  /** Any one character; in paths, not "/". */
  One,
  /** Any run of characters; in paths, without "/". */
  Star,
  /** Any run of characters, "/" included. */
  Any,
  /** The start of "**\/": skips the group or enters it. Matches no character itself. */
  DirsStart,
  /** Inside "**\/": any run of characters, followed by the "/" token after it. */
  Dirs,
}

interface Tok {
  k: K;
  c: number;
}

export class Glob {
  private readonly toks: Tok[] = [];

  /**
   * With paths, "*" and "?" do not match "/", "**" matches anything and "**\/" matches any number of directories,
   * none included. Without, "*" matches any run of characters and "?" any one.
   */
  constructor(
    glob: string,
    private readonly paths: boolean,
  ) {
    for (let i = 0; i < glob.length; i++) {
      const c = glob[i]!;
      if (c === "*") {
        if (paths && glob[i + 1] === "*") {
          if (glob[i + 2] === "/") {
            this.toks.push({ k: K.DirsStart, c: 0 }, { k: K.Dirs, c: 0 }, { k: K.Lit, c: SLASH });
            i += 2;
          } else {
            this.toks.push({ k: K.Any, c: 0 });
            i += 1;
          }
        } else this.toks.push({ k: paths ? K.Star : K.Any, c: 0 });
      } else if (c === "?") this.toks.push({ k: K.One, c: 0 });
      else this.toks.push({ k: K.Lit, c: glob.charCodeAt(i) });
    }
  }

  /** Marks position i live, with every position reachable from it without reading a character. */
  private enter(set: Uint8Array, i: number): void {
    const stack = [i];
    while (stack.length) {
      const j = stack.pop()!;
      if (set[j]) continue;
      set[j] = 1;
      if (j === this.toks.length) continue;
      const k = this.toks[j]!.k;
      if (k === K.Star || k === K.Any || k === K.Dirs) stack.push(j + 1);
      else if (k === K.DirsStart) stack.push(j + 1, j + 3);
    }
  }

  test(s: string): boolean {
    const m = this.toks.length;
    let cur = new Uint8Array(m + 1);
    let next = new Uint8Array(m + 1);
    this.enter(cur, 0);
    for (let p = 0; p < s.length; p++) {
      const ch = s.charCodeAt(p);
      const notSlash = !this.paths || ch !== SLASH;
      next.fill(0);
      let live = false;
      for (let i = 0; i < m; i++) {
        if (!cur[i]) continue;
        const t = this.toks[i]!;
        switch (t.k) {
          case K.Lit:
            if (t.c === ch) this.enter(next, i + 1), (live = true);
            break;
          case K.One:
            if (notSlash) this.enter(next, i + 1), (live = true);
            break;
          case K.Star:
            if (notSlash) this.enter(next, i), (live = true);
            break;
          case K.Any:
          case K.Dirs:
            this.enter(next, i);
            live = true;
            break;
          case K.DirsStart:
            break;
        }
      }
      if (!live) return false;
      [cur, next] = [next, cur];
    }
    return cur[m] === 1;
  }
}

/** Matches a name, such as a state or repository name, against a glob with * and ?. */
export function globMatch(glob: string, s: string): boolean {
  return new Glob(glob, false).test(s);
}

/** A glob over "/"-separated paths, with **, * and ?. */
export function pathGlob(glob: string): Glob {
  return new Glob(glob, true);
}
