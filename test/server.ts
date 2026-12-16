// Starts the built Worker on a local workerd, for tests and local development.
import { createHash } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, DURABLE_OBJECTS } from "../src/manifest";

/** The root key of local servers. Never use it for a real deployment. */
export const ROOT_KEY = "tga_" + "r".repeat(43);

export async function startServer(vars: Record<string, string> = {}, port = 0, persist?: string) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      port,
      ...(persist ? { resourcePersistencePath: persist } : {}),
      workers: [
        {
          name: "tofugraph",
          modules: true,
          scriptPath: "dist/worker.js",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: COMPATIBILITY_FLAGS,
          durableObjects: Object.fromEntries(DURABLE_OBJECTS.map((d) => [d.binding, { className: d.className, useSQLite: true }])),
          bindings: { TOFUGRAPH_ROOT_KEY_SHA256: createHash("sha256").update(ROOT_KEY).digest("hex"), ...vars },
        },
      ],
    }),
  );
  const url = (await mf.ready).toString().replace(/\/$/, "");
  return { mf, url };
}
