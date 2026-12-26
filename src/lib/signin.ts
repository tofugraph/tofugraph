// Where people sign in to GitHub to show whose passkey one is.

import type { Env } from "../env";
import { HttpError } from "./http";

/** The origin of the links that ask for a sign-in to GitHub: the GitHub App's, where GitHub sends people back to. */
export async function signInOrigin(env: Env): Promise<string> {
  const app = await env.ROOT.getByName("root").gitHubApp();
  if (!app) throw new HttpError(409, "people sign in to GitHub with the server's GitHub App, and none is set up; run tofugraph github setup with the root key");
  if (!app.client_id || !app.client_secret) throw new HttpError(409, `the GitHub App ${app.slug} was created without a sign-in; replace it with tofugraph github setup --replace, using the root key`);
  return new URL(app.public_url).origin;
}
