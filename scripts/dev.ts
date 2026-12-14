// Runs the Worker locally with Miniflare, creates a tenant "dev" with an
// applier key, and prints how to point tofu and the CLI at it.
import { ROOT_KEY, startServer } from "../test/server";

const { url } = await startServer({}, Number(process.env.PORT ?? 8787));
const auth = { authorization: "Bearer " + ROOT_KEY };
await fetch(url + "/api/v1/tenants", { method: "POST", headers: auth, body: JSON.stringify({ name: "dev" }) });
const k = (await (await fetch(url + "/api/v1/tenants/dev/keys", { method: "POST", headers: auth, body: JSON.stringify({ name: "dev", role: "admin" }) })).json()) as { secret: string };
console.log(`Tofugraph is running at ${url}

  export TOFUGRAPH_URL=${url}
  export TOFUGRAPH_API_KEY=${k.secret}   # admin key for tenant "dev"
  # root key: ${ROOT_KEY}

Backend address for a state: ${url}/dev/STATE[/WORKSPACE]
Press Ctrl-C to stop. Data is kept in memory only.`);
