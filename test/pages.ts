// Plays the browser on the server's passkey pages: what their script sends, and the sign-in to GitHub.

import { expect } from "vitest";
import type { Lies, Passkey } from "./authenticator";
import type { FakeGitHub } from "./fakegithub";

interface Answer {
  error?: string;
  done?: string;
  code?: string;
  kind?: string;
  options: { challenge: string };
  next: { challenge: string };
}

export const post = async (url: string, body: unknown, headers: Record<string, string> = {}) => {
  const origin = new URL(url).origin;
  const res = await fetch(url, { method: "POST", headers: { origin, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Answer };
};

/** The text of an attribute, unescaped. */
const unescape = (s: string) => s.replace(/&#(\d+);/g, (_, c: string) => String.fromCharCode(Number(c)));

export async function open(url: string, cookie = "") {
  const res = await fetch(url, { headers: { cookie } });
  const html = await res.text();
  const body = /data-body="([^"]*)"/.exec(html)?.[1];
  return { res, html, body: body === undefined ? null : (JSON.parse(unescape(body)) as Record<string, string>) };
}

/** Opens the confirmation page of a link and confirms what it shows. */
export async function confirmWith(url: string, k: Passkey, lies: Lies = {}) {
  const page = await open(url);
  expect(page.body, page.html).toBeTruthy();
  const asked = await post(`${url}/options`, page.body);
  expect(asked.status, JSON.stringify(asked.body)).toBe(200);
  return post(`${url}/answer`, { answer: k.get(asked.body.options, lies) });
}

/** Opens a passkeys link and answers it: with a registered passkey, a new one, or first the one and then the other. */
export async function follow(url: string, use: Passkey | null, make: Passkey | null, cookie = "") {
  const u = new URL(url);
  const base = u.origin + u.pathname;
  const ticket = u.searchParams.get("ticket")!;
  const asked = await post(`${base}/options`, { ticket }, { cookie });
  if (asked.status !== 200) return asked;
  const first = await post(`${base}/answer`, { ticket, answer: asked.body.kind === "create" ? make!.create(asked.body.options) : use!.get(asked.body.options) }, { cookie });
  if (first.status !== 200 || !first.body.next) return first;
  return post(`${base}/answer`, { ticket, answer: make!.create(first.body.next) }, { cookie });
}

/** Presses "Sign in to GitHub" on a passkeys link's page: where GitHub is asked, and the cookie of the browser that asked. */
export async function startSignIn(url: string): Promise<{ to: URL; cookie: string }> {
  const { html } = await open(url);
  const href = /<a class="button" href="([^"]+)">Sign in to GitHub</.exec(html)?.[1];
  expect(href, html).toBeTruthy();
  const res = await fetch(unescape(href!), { redirect: "manual" });
  expect(res.status).toBe(302);
  return { to: new URL(res.headers.get("location")!), cookie: res.headers.get("set-cookie")!.split(";")[0]! };
}

/** Signs in to GitHub for a passkeys link, and returns the server's answer with the cookie that proves the sign-in, if it gave one. */
export async function signInFor(gh: FakeGitHub, url: string, user: string) {
  const { to, cookie } = await startSignIn(url);
  const back = new URL(to.searchParams.get("redirect_uri")!);
  back.searchParams.set("state", to.searchParams.get("state")!);
  back.searchParams.set("code", gh.signInCode(user, to.searchParams.get("code_challenge")!));
  const res = await fetch(back, { headers: { cookie }, redirect: "manual" });
  const signed = res.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => c.startsWith("tg_signed=")) ?? "";
  return { res, signed, to, cookie, back };
}
