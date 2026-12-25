// Builds the website into dist/. The docs pages are made from README.md and docs/*.md,
// so there is one copy of the text. The build fails on a broken internal link.
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Marked } from "marked";
import { code, copyBlock, esc } from "./src/code.mjs";
import { home, REPO } from "./src/home.mjs";

const SITE = "https://tofugraph.dev";
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const dist = join(here, "dist");
const read = (...p) => readFileSync(join(...p), "utf8");
const { version } = JSON.parse(read(root, "package.json"));
const CSP = "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; img-src 'self' data:; manifest-src 'self'; base-uri 'none'; form-action 'none'";

const DOCS = [
  { slug: "", file: "README.md", title: "Get started", about: "Deploy Tofugraph, create a tenant and a key, and use it as the backend of an OpenTofu or Terraform configuration." },
  { slug: "http-backend", title: "HTTP backend", about: "Addresses, authentication, locking, limits and storage of the http backend." },
  { slug: "transactions", title: "Transactions", about: "How runs reserve resources, how commits are checked and merged, and what happens when an apply fails." },
  { slug: "pull-requests", title: "Pull requests", about: "Plan and apply from GitHub pull requests, with GitHub Actions or self-hosted agents." },
  { slug: "api", title: "HTTP API", about: "Keys, roles, endpoints and resource search." },
  { slug: "architecture", title: "Architecture", about: "How Tofugraph runs on Cloudflare Workers and Durable Objects." },
  { slug: "development", title: "Development", about: "Build, test and release Tofugraph." },
].map((d) => ({ file: `docs/${d.slug}.md`, url: d.slug ? `/docs/${d.slug}/` : "/docs/", ...d }));

// ---- assets --------------------------------------------------------------------

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "assets"), { recursive: true });
cpSync(join(here, "public"), dist, { recursive: true });

/** Writes an asset under a name that changes with its content, so it can be cached for good. */
function asset(name, data) {
  const hash = createHash("sha256").update(data).digest("hex").slice(0, 10);
  const url = `/assets/${name.replace(/(\.\w+)$/, `.${hash}$1`)}`;
  writeFileSync(join(dist, url), data);
  return url;
}

const font = (family) => asset(`${family}.woff2`, readFileSync(join(here, `node_modules/@fontsource-variable/${family}/files/${family}-latin-wght-normal.woff2`)));
const fonts = { gabarito: font("gabarito"), "instrument-sans": font("instrument-sans"), "spline-sans-mono": font("spline-sans-mono") };
const css = asset("style.css", read(here, "src/style.css").replace(/font\(([\w-]+)\)/g, (_, f) => `url("${fonts[f]}") format("woff2")`));
const js = asset("site.js", read(here, "src/site.js"));

// ---- layout --------------------------------------------------------------------

const MARK = `<svg class="mark" viewBox="0 0 64 64" aria-hidden="true"><g stroke-linejoin="round" stroke-width="3"><path class="m-left" d="M6 21 32 35v24L6 45z"/><path class="m-right" d="M58 21 32 35v24l26-14z"/><path class="m-top" d="M32 6 58 20.500 32 35 6 20.500z"/></g></svg>`;

const pages = new Map();

function page({ url, title, about, body, kind = "", section = "", index = true }) {
  const full = url === "/" ? title : `${title} · Tofugraph`;
  const nav = [
    ["/#how", "How it works", false],
    ["/#features", "Features", false],
    ["/docs/", "Docs", section === "docs"],
    [REPO, "GitHub", false],
  ];
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(full)}</title>
<meta name="description" content="${esc(about)}">
${index ? `<link rel="canonical" href="${SITE}${url}">` : `<meta name="robots" content="noindex">`}
<meta property="og:type" content="website">
<meta property="og:site_name" content="Tofugraph">
<meta property="og:title" content="${esc(full)}">
<meta property="og:description" content="${esc(about)}">
<meta property="og:url" content="${SITE}${url}">
<meta property="og:image" content="${SITE}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Tofugraph: lock the resource, not the whole state">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="preload" href="${fonts.gabarito}" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="${fonts["instrument-sans"]}" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${css}">
<script type="module" src="${js}"></script>
</head>
<body class="${kind}">
<a class="skip" href="#main">Skip to the content</a>
<header class="top band">
  <a class="brand" href="/">${MARK}Tofugraph</a>
  <nav aria-label="Main">${nav.map(([href, text, on]) => `<a href="${href}"${on ? ' aria-current="true"' : ""}>${text}</a>`).join("")}</nav>
  <a class="button small" href="/#start">Get started</a>
</header>
<main id="main">${body.replaceAll("{{version}}", version).replaceAll("{{mark}}", MARK)}</main>
<footer class="foot band">
  <div class="foot-cols">
    <div><a class="brand" href="/">${MARK}Tofugraph</a><p>A state server for OpenTofu and Terraform, on Cloudflare Workers.</p></div>
    <nav aria-label="Documentation"><h2>Documentation</h2>${DOCS.map((d) => `<a href="${d.url}">${d.title}</a>`).join("")}</nav>
    <nav aria-label="Project"><h2>Project</h2><a href="${REPO}">Source</a><a href="${REPO}/issues">Issues</a><a href="${REPO}/releases">Releases</a><a href="https://www.npmjs.com/package/@tofugraph/cli">npm package</a><a href="${REPO}/blob/main/LICENSE">MIT license</a></nav>
  </div>
  <p class="fine">Tofugraph is an independent project. It is not affiliated with OpenTofu, HashiCorp or Cloudflare. Terraform is a trademark of HashiCorp, and OpenTofu is a trademark of the Linux Foundation.</p>
</footer>
</body>
</html>
`;
  pages.set(url, { html, index });
}

// ---- docs ----------------------------------------------------------------------

/** The anchor GitHub gives a heading, so links written for GitHub work here too. */
const anchor = (text) => text.toLowerCase().replace(/<[^>]+>/g, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s/g, "-");

const raw = (tokens) => tokens.map((t) => t.raw).join("");

/** Turns a link between Markdown files into a link between pages, and any other file into a link to the source. */
function docLink(href, from) {
  if (/^(https?:|#)/.test(href)) return href;
  const [path, hash] = href.split("#");
  const file = new URL(path, `file:///${from}`).pathname.slice(1);
  const doc = DOCS.find((d) => d.file === file);
  return (doc ? doc.url : `${REPO}/blob/main/${file}`) + (hash ? `#${hash}` : "");
}

function docPage(doc, i) {
  let source = read(root, doc.file).replace(/^# .*\n/, "");
  if (!doc.slug) source = source.slice(source.indexOf("## Quick start"), source.indexOf("## Documentation"));
  const toc = [];
  const seen = new Map();
  let tables = 0;
  let blocks = 0;
  const md = new Marked({
    gfm: true,
    renderer: {
      heading({ tokens, depth, text }) {
        const inner = this.parser.parseInline(tokens);
        let id = anchor(text.replace(/`/g, ""));
        const n = seen.get(id) ?? 0;
        seen.set(id, n + 1);
        if (n) id += `-${n}`;
        if (depth === 2) toc.push({ id, inner });
        return `<h${depth} id="${id}"><a href="#${id}">${inner}</a></h${depth}>\n`;
      },
      // A command with a placeholder in it cannot run as it stands, so it gets no copy button.
      code: ({ text, lang }) => (lang === "sh" && !/\.\.\.|<\w|\[|example\.com|[A-Z]+_ID\b/.test(text) ? copyBlock(`cmd-${++blocks}`, text, lang, `Copy command ${blocks}`) : code(text, lang ?? "")),
      table(token) {
        const row = (cells, tag) => `<tr>${cells.map((c) => `<${tag}>${this.parser.parseInline(c.tokens)}</${tag}>`).join("")}</tr>`;
        return `<div class="scroll" tabindex="0" role="region" aria-label="Table ${++tables}"><table><thead>${row(token.header, "th")}</thead><tbody>${token.rows.map((r) => row(r, "td")).join("")}</tbody></table></div>\n`;
      },
      link({ href, tokens }) {
        const target = DOCS.find((d) => d.url === docLink(href, doc.file));
        // A link that shows a file's path reads better with the page's name.
        const text = target && /^`?[\w/-]+\.md`?$/.test(raw(tokens)) ? target.title : this.parser.parseInline(tokens);
        return `<a href="${esc(docLink(href, doc.file))}">${text}</a>`;
      },
    },
  });
  const content = md.parse(source);
  const [prev, next] = [DOCS[i - 1], DOCS[i + 1]];
  const body = `
<div class="docs band">
  <details class="pages"><summary>Docs: ${doc.title}</summary><nav aria-label="Documentation pages">${DOCS.map((d) => `<a href="${d.url}"${d === doc ? ' aria-current="page"' : ""}>${d.title}</a>`).join("")}</nav></details>
  <nav class="side" aria-label="Documentation pages">${DOCS.map((d) => `<a href="${d.url}"${d === doc ? ' aria-current="page"' : ""}>${d.title}</a>`).join("")}</nav>
  <article class="prose">
    <h1>${doc.title}</h1>
    ${content}
    <nav class="turn" aria-label="Previous and next page">${prev ? `<a rel="prev" href="${prev.url}"><span>Previous</span>${prev.title}</a>` : ""}${next ? `<a rel="next" href="${next.url}"><span>Next</span>${next.title}</a>` : ""}</nav>
    <p class="source"><a href="${REPO}/blob/main/${doc.file}">This page's source on GitHub</a></p>
  </article>
  <nav class="toc" aria-label="On this page"><h2>On this page</h2>${toc.map((t) => `<a href="#${t.id}">${t.inner}</a>`).join("")}</nav>
</div>`;
  page({ url: doc.url, title: doc.title, about: doc.about, body, kind: "is-docs", section: "docs" });
}

// ---- pages ---------------------------------------------------------------------

/** The list in README.md under "Who uses Tofugraph", so that adding a line there is enough. */
const listing = read(root, "README.md").split("\n## Who uses Tofugraph\n\n")[1]?.split("\n## ")[0];
if (!listing) throw new Error('README.md: found no section "## Who uses Tofugraph"');
const [list, ...rest] = listing.split("\n\n");
const users = list.split("\n").map((line) => {
  const [, name, url, about] = /^- \[([^\]]+)\]\((https:\/\/[^)\s]+)\): (.+)$/.exec(line) ?? [];
  if (!name) throw new Error(`README.md: write each user as "- [Name](https://...): What it does" on one line, not "${line}"`);
  return { name, url, about };
});
const stray = /^\s*[-*+] .*/m.exec(rest.join("\n\n"));
if (stray) throw new Error(`README.md: keep the list of users in one block, with no blank line before "${stray[0].trim()}"`);

page({
  url: "/",
  title: "Tofugraph: OpenTofu and Terraform state with resource-level locks",
  about: "A free, open-source state server for OpenTofu and Terraform. Runs reserve only the resources they change, so pull requests plan and apply in parallel. Runs on Cloudflare Workers in your own account.",
  body: home(users),
  kind: "is-home",
});
DOCS.forEach(docPage);
page({
  url: "/404.html",
  title: "Page not found",
  about: "This page does not exist.",
  body: `<section class="band lost"><h1>There is no page here</h1><p>The address may have changed. The <a href="/docs/">docs</a> list every page, and the <a href="/">home page</a> explains what Tofugraph does.</p></section>`,
  kind: "is-lost",
  index: false,
});

// ---- checks and output -----------------------------------------------------------

const ids = new Map([...pages].map(([url, p]) => [url, new Set([...p.html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]))]));
const broken = [];
for (const [url, { html }] of pages) {
  // The content security policy blocks inline styles, so one in a page would silently do nothing.
  if (/<[^>]*\sstyle="|<style\b/.test(html)) broken.push(`${url} has an inline style`);
  for (const [, href] of html.matchAll(/\shref="([^"]+)"/g)) {
    if (/^(https?:|\/assets\/|\/favicon|\/apple-touch-icon)/.test(href)) continue;
    const [path, hash] = href.split("#");
    const target = ids.get(path || url);
    if (!target || (hash && !target.has(hash))) broken.push(`${url} links to ${href}`);
  }
}
if (broken.length) {
  console.error(`Broken pages:\n  ${broken.join("\n  ")}`);
  process.exit(1);
}

for (const [url, { html }] of pages) {
  const file = join(dist, url.endsWith("/") ? `${url}index.html` : url);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, html);
}
const listed = [...pages].filter(([, p]) => p.index).map(([url]) => url);
writeFileSync(join(dist, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${listed.map((u) => `  <url><loc>${SITE}${u}</loc></url>`).join("\n")}\n</urlset>\n`);
writeFileSync(join(dist, "robots.txt"), `User-agent: *\nAllow: /\n\nSitemap: ${SITE}/sitemap.xml\n`);
console.log(`Built ${pages.size} pages for ${SITE} (Tofugraph ${version}).`);
