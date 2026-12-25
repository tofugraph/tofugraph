// The pictures on the home page: blocks of tofu on a tray, one block per resource.
// A block takes the colour of the pull request that changes it.

const COS = Math.cos(Math.PI / 6);
const SIDE = 1.3;
const STEP = 1.74;
const HEIGHT = 0.62;
const EDGE = 0.42;

const r = (n) => Math.round(n * 10) / 10;
const line = (pts) => pts.map((p) => p.map(r).join(" ")).join("L");
const shape = (pts) => `M${line(pts)}Z`;

/** A drawing surface: turns tray units into pixels, seen from the front corner. */
const surface = (unit, x0, y0) => (x, y, z = 0) => [x0 + (x - y) * COS * unit, y0 + (x + y) * 0.5 * unit - z * unit];

function box(at, x, y, w, d, h, z = 0) {
  return {
    top: shape([at(x, y, z + h), at(x + w, y, z + h), at(x + w, y + d, z + h), at(x, y + d, z + h)]),
    left: shape([at(x, y + d, z + h), at(x + w, y + d, z + h), at(x + w, y + d, z), at(x, y + d, z)]),
    right: shape([at(x + w, y, z + h), at(x + w, y + d, z + h), at(x + w, y + d, z), at(x + w, y, z)]),
    rim: `M${line([at(x, y + d, z + h), at(x + w, y + d, z + h), at(x + w, y, z + h)])}`,
  };
}

const faces = (b, cls = "") => `<g class="tofu ${cls}"><path class="l" d="${b.left}"/><path class="r" d="${b.right}"/><path class="t" d="${b.top}"/><path class="rim" d="${b.rim}"/></g>`;

function block(at, { col, row, name, pr = "", look = "", lift = 0 }, size) {
  const [x, y] = [col * STEP, row * STEP];
  const z = lift ? 0.3 : 0;
  const b = box(at, x, y, SIDE, SIDE, HEIGHT, z);
  const shade = shape([at(x, y), at(x + SIDE, y), at(x + SIDE, y + SIDE), at(x, y + SIDE)]);
  const [cx, cy] = at(x + SIDE / 2, y + SIDE / 2, z + HEIGHT).map(r);
  const text = name ? `<text font-size="${size}" transform="matrix(.866 .5 -.866 .5 ${cx} ${cy})" text-anchor="middle" dominant-baseline="central">${name}</text>` : "";
  return `${lift ? `<path class="shade" d="${shade}"/>` : ""}<g class="${pr && `pr-${pr}`} ${look}">${faces(b)}${text}</g>`;
}

/** A tray of blocks. `lid` puts one locked glass cover over all of them. */
export function tray({ blocks, cols, rows, unit, width, height, x, y, lid = false, title = "", label = 0, after = "" }) {
  const at = surface(unit, x, y);
  const [w, d] = [(cols - 1) * STEP + SIDE, (rows - 1) * STEP + SIDE];
  const base = box(at, -EDGE, -EDGE, w + 2 * EDGE, d + 2 * EDGE, 0.24, -0.24);
  const sorted = [...blocks].sort((a, b) => a.col + a.row - (b.col + b.row));
  let cover = "";
  if (lid) {
    const g = box(at, -0.2, -0.2, w + 0.4, d + 0.4, 1.02);
    const [px, py] = at(w + 0.2, d + 0.2, -0.02).map(r);
    cover = `<g class="lid"><path class="gl" d="${g.left}"/><path class="gr" d="${g.right}"/><path class="gt" d="${g.top}"/></g>
      <g class="padlock" transform="translate(${px} ${py})"><path class="shackle" d="M-15-10v-15a15 15 0 0 1 30 0v15"/><rect x="-26" y="-12" width="52" height="42" rx="8"/><path class="hole" d="M0 5v9"/></g>`;
  }
  const alt = title ? `role="img" aria-label="${title}"` : `aria-hidden="true"`;
  return `<svg class="tray" viewBox="0 0 ${width} ${height}" ${alt}><g class="board"><path class="l" d="${base.left}"/><path class="r" d="${base.right}"/><path class="t" d="${base.top}"/></g>${sorted.map((b) => block(at, b, label)).join("")}${cover}${after}</svg>`;
}

// ---- the two trays in the hero ----------------------------------------------------

const NAMES = [["vpc", "subnet", "db"], ["rules", "web", "cache"], ["logs", "lb", "dns"]];
const OWNER = { web: "a", lb: "a", dns: "a", db: "b", cache: "b" };

const grid = (style) => NAMES.flatMap((names, row) => names.map((name, col) => ({ name, col, row, ...style(OWNER[name]) })));
const hero = { cols: 3, rows: 3, unit: 50, width: 520, height: 366, x: 260, y: 66, label: 19 };

export const lockedTray = () =>
  tray({ ...hero, lid: true, title: "Nine resources of one state under a single locked cover", blocks: grid((pr) => (pr === "a" ? { pr } : { look: pr === "b" ? "wants" : "" })) });

export const sharedTray = () =>
  tray({ ...hero, title: "The same nine resources with no cover. Pull request 12 holds web, lb and dns. Pull request 15 holds db and cache.", blocks: grid((pr) => (pr ? { pr, lift: 1 } : {})) });

// ---- small pictures ------------------------------------------------------------------

const row4 = { cols: 4, rows: 1, unit: 26, width: 240, height: 150, x: 60, y: 34 };
const four = (style) => [0, 1, 2, 3].map((col) => ({ col, row: 0, ...(col === 1 || col === 2 ? style : {}) }));

export const steps = {
  plan: () => tray({ ...row4, blocks: four({ look: "marked" }) }),
  reserve: () => tray({ ...row4, blocks: four({ pr: "a" }) }),
  apply: () => tray({ ...row4, blocks: four({ pr: "a", lift: 1 }) }),
  commit: () => tray({ ...row4, blocks: four({ look: "fresh" }) }),
};

export const clash = () =>
  tray({
    cols: 3, rows: 1, unit: 43, width: 320, height: 212, x: 80, y: 60, label: 17,
    title: "Pull request 12 holds the web block, and pull request 15 wants it too",
    blocks: [{ col: 0, row: 0, name: "lb", pr: "a" }, { col: 1, row: 0, name: "web", pr: "a", look: "wants" }, { col: 2, row: 0, name: "cache", pr: "b" }],
    after: `<g class="alert" transform="translate(190 44)"><circle r="17"/><path d="M0-8V2M0 8v.1"/></g>`,
  });

/** One block with a fingerprint on top, in the colour of the pull request it belongs to. */
export function confirmed() {
  const at = surface(46, 160, 62);
  const base = box(at, -EDGE, -EDGE, 2.2 + 2 * EDGE, 2.2 + 2 * EDGE, 0.24, -0.24);
  const [cx, cy] = at(1.1, 1.1, 0.8).map(r);
  const print = "M0-2V13M-9 21V-1a9 9 0 0 1 18 0V9M9 18v5M-18 14V-1a18 18 0 0 1 29-14M17-7q1 3 1 6V20M-27 5V-1a27 27 0 0 1 9-20M-10-26A27 27 0 0 1 27-1V11";
  return `<svg class="tray" viewBox="0 0 320 212" role="img" aria-label="A fingerprint on the plan of pull request 12, which is confirmed"><g class="board"><path class="l" d="${base.left}"/><path class="r" d="${base.right}"/><path class="t" d="${base.top}"/></g><g class="pr-a">${faces(box(at, 0, 0, 2.2, 2.2, 0.8))}</g><path class="print" transform="matrix(1.126 .65 -1.126 .65 ${cx} ${cy})" d="${print}"/><g class="tick" transform="translate(236 34)"><circle r="17"/><path d="m-7 0 5 5 9-10"/></g></svg>`;
}

/** Slabs in a pile, the newest on top. */
export function revisions() {
  const at = surface(40, 118, 58);
  const pile = [0, 1, 2, 3].map((i) => faces(box(at, 0, 0, 2.4, 2.4, 0.42, i * 0.62 - 1.86), i === 3 ? "newest" : "")).join("");
  const tags = [43, 42, 41, 40]
    .map((n, i) => {
      const [x, y] = at(2.4, 0, -i * 0.62 + 0.21).map(r);
      return `<path class="lead" d="M${x + 6} ${y}H${x + 32}"/><text class="tag" x="${x + 40}" y="${y}" dominant-baseline="central">revision ${n}</text>`;
    })
    .join("");
  return `<svg class="tray" viewBox="0 0 340 232" role="img" aria-label="Revisions 40 to 43 of a state in a pile, the newest on top">${pile}${tags}</svg>`;
}
