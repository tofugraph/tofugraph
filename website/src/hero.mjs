// Draws the state graph on the home page: blocks of tofu on a board, joined by their dependencies.
// Positions are board units; the drawing is isometric, seen from the front corner.

const U = 63;
const COS = Math.cos(Math.PI / 6);
const ORIGIN = [380, 78];
const SIDE = 1.3;
const HEIGHT = 0.56;
const STEP = 2.36;

const r = (n) => Math.round(n * 10) / 10;
const at = (x, y, z = 0) => [ORIGIN[0] + (x - y) * COS * U, ORIGIN[1] + (x + y) * 0.5 * U - z * U];
const path = (pts) => "M" + pts.map((p) => p.map(r).join(" ")).join("L") + "Z";

/** One block per resource. `pr` names the pull request whose plan changes it. */
const BLOCKS = [
  { id: "vpc", col: 0, row: 0 },
  { id: "subnet", col: 1, row: 0 },
  { id: "db", col: 2, row: 0, pr: "b" },
  { id: "rules", col: 0, row: 1 },
  { id: "web", col: 1, row: 1, pr: "a" },
  { id: "cache", col: 2, row: 1, pr: "b" },
  { id: "logs", col: 0, row: 2 },
  { id: "lb", col: 1, row: 2, pr: "a" },
  { id: "dns", col: 2, row: 2, pr: "a" },
];
const EDGES = [
  ["vpc", "subnet"],
  ["vpc", "rules"],
  ["subnet", "db"],
  ["subnet", "web"],
  ["rules", "web"],
  ["web", "cache"],
  ["web", "lb"],
  ["lb", "dns"],
];

function block({ id, col, row, pr }) {
  const x = col * STEP;
  const y = row * STEP;
  const s = SIDE;
  const h = HEIGHT;
  const top = path([at(x, y, h), at(x + s, y, h), at(x + s, y + s, h), at(x, y + s, h)]);
  const left = path([at(x, y + s, h), at(x + s, y + s, h), at(x + s, y + s, 0), at(x, y + s, 0)]);
  const right = path([at(x + s, y, h), at(x + s, y + s, h), at(x + s, y + s, 0), at(x + s, y, 0)]);
  const shadow = path([at(x + 0.1, y + s), at(x + s, y + s), at(x + s, y + 0.1), at(x + s + 0.42, y + 0.32), at(x + s + 0.42, y + s + 0.3), at(x + 0.42, y + s + 0.3)]);
  const rim = [at(x, y + s, h), at(x + s, y + s, h), at(x + s, y, h)].map((p) => p.map(r).join(" ")).join("L");
  const [cx, cy] = at(x + s / 2, y + s / 2, h);
  // A few pores on the front faces, as pressed tofu has.
  const pores = [
    at(x + 0.28, y + s, 0.36),
    at(x + 0.82, y + s, 0.18),
    at(x + s, y + 0.9, 0.38),
    at(x + s, y + 0.4, 0.17),
  ]
    .map(([px, py]) => `<ellipse cx="${r(px)}" cy="${r(py)}" rx="3.2" ry="2.6"/>`)
    .join("");
  return `<g class="block${pr ? ` pr-${pr}` : ""} block-${id}"><path class="shade" d="${shadow}"/><g class="lift"><path class="face-left" d="${left}"/><path class="face-right" d="${right}"/><path class="face-top" d="${top}"/><path class="edge" d="M${rim}"/><g class="pores">${pores}</g><text transform="matrix(.866 .5 -.866 .5 ${r(cx)} ${r(cy)})" text-anchor="middle" dy=".32em">${id}</text></g></g>`;
}

function edge([from, to]) {
  const a = BLOCKS.find((b) => b.id === from);
  const b = BLOCKS.find((c) => c.id === to);
  const mid = (c) => at(c.col * STEP + SIDE / 2, c.row * STEP + SIDE / 2);
  const [x1, y1] = mid(a);
  const [x2, y2] = mid(b);
  return `<path d="M${r(x1)} ${r(y1)}L${r(x2)} ${r(y2)}"/>`;
}

/** The marks for the two states in which a run cannot go on: a conflict on one block, and a lock on the whole board. */
function overlays() {
  const web = BLOCKS.find((b) => b.id === "web");
  const [x, y] = at(web.col * STEP + SIDE, web.row * STEP, HEIGHT).map(r);
  const [cx, cy] = at(STEP + SIDE / 2, STEP + SIDE / 2, HEIGHT).map(r);
  return (
    `<g class="mark-clash" transform="translate(${x - 14} ${y - 34})"><circle r="25"/><path d="M0-12V3M0 12v.1"/></g>` +
    `<g class="mark-lock" transform="translate(${cx} ${cy - 8})"><path class="shackle" d="M-29-14v-24a29 29 0 0 1 58 0v24"/><rect x="-48" y="-18" width="96" height="76" rx="12"/><path class="keyhole" d="M0 14v17"/></g>`
  );
}

export function heroGraph() {
  const lo = -0.62;
  const hi = 2 * STEP + SIDE + 0.62;
  const d = 0.3;
  const board =
    `<path class="board-left" d="${path([at(lo, hi), at(hi, hi), at(hi, hi, -d), at(lo, hi, -d)])}"/>` +
    `<path class="board-right" d="${path([at(hi, lo), at(hi, hi), at(hi, hi, -d), at(hi, lo, -d)])}"/>` +
    `<path class="board-top" d="${path([at(lo, lo), at(hi, lo), at(hi, hi), at(lo, hi)])}"/>`;
  const sorted = [...BLOCKS].sort((a, b) => a.col + a.row - (b.col + b.row));
  return `<svg class="graph" viewBox="-20 0 800 530" role="img" aria-labelledby="graph-title"><title id="graph-title">A state drawn as nine blocks of tofu joined by their dependencies. The blocks each pull request changes take its colour.</title>${board}<g class="edges">${EDGES.map(edge).join("")}</g>${sorted.map(block).join("")}${overlays()}</svg>`;
}
