// Serves dist/ on localhost the way GitHub Pages does.
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const dist = join(dirname(fileURLToPath(import.meta.url)), "dist");
const port = Number(process.env.PORT ?? 8787);
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".txt": "text/plain", ".xml": "application/xml" };

createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  let file = join(dist, normalize(pathname));
  const info = await stat(file).catch(() => undefined);
  if (info?.isDirectory()) {
    if (!pathname.endsWith("/")) return res.writeHead(301, { location: `${pathname}/` }).end();
    file = join(file, "index.html");
  }
  const body = await readFile(file).catch(() => undefined);
  if (body) return res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(body);
  res.writeHead(404, { "content-type": TYPES[".html"] }).end(await readFile(join(dist, "404.html")));
}).listen(port, "127.0.0.1", () => console.log(`http://localhost:${port}`));
