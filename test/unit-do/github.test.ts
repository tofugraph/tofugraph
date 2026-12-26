import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitHub } from "../../src/lib/github";

describe("a page of a list that GitHub gives by cursor", () => {
  let server: Server;
  let gh: GitHub;
  let link = "";

  beforeAll(async () => {
    server = createServer((_, res) => res.writeHead(200, { "content-type": "application/json", ...(link ? { link } : {}) }).end("[1, 2]"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    gh = new GitHub(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v3`, "token x");
  });
  afterAll(() => server.close());

  it("names the path of the next one", async () => {
    expect(await gh.page("/x")).toEqual({ items: [1, 2], next: null });
    link = `<${gh.api}/x?before=a>; rel="prev", <${gh.api}/x?after=b>; rel="next"`;
    expect(await gh.page("/x")).toEqual({ items: [1, 2], next: "/x?after=b" });
  });

  it("does not take the token to another server", async () => {
    link = `<https://example.com/x?after=b>; rel="next"`;
    await expect(gh.page("/x")).rejects.toThrow("another server");
  });
});
