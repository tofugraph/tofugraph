// Just enough of the Chrome DevTools Protocol to open a page in a headless Chrome or Chromium that has a virtual
// passkey authenticator.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "./harness";

const CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/opt/pw-browsers/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

/** The browser to test with: $CHROME_BIN, or one in a usual place. */
export const CHROME = process.env.CHROME_BIN ?? CANDIDATES.find((f) => existsSync(f));

type Params = Record<string, unknown>;

/** A passkey on a virtual authenticator, which can be put on another one. */
interface Credential {
  signCount: number;
  isResidentCredential: boolean;
}

export class Chrome {
  private process!: ChildProcess;
  private profile = "";
  private socket!: WebSocket;
  private session: string | undefined;
  private last = 0;
  private readonly waiting = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  private authenticator = "";
  /** What the page logged and the browser complained about, such as something its policy blocked. */
  readonly logged: string[] = [];

  async start(): Promise<void> {
    this.profile = mkdtempSync(join(tmpdir(), "tofugraph-chrome-"));
    const args = ["--headless", "--no-sandbox", "--disable-gpu", "--disable-background-networking", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${this.profile}`];
    this.process = spawn(CHROME!, args, { stdio: ["ignore", "ignore", "pipe"] });
    let said = "";
    this.process.stderr!.on("data", (d: Buffer) => (said += d.toString()));
    const url = (await until("the browser to start", async () => /DevTools listening on (ws:\S+)/.exec(said), 30_000))[1]!;
    this.socket = new WebSocket(url);
    this.socket.addEventListener("message", (m) => this.receive(JSON.parse(String(m.data))));
    await new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve);
      this.socket.addEventListener("error", () => reject(new Error("cannot reach the browser")));
    });
    const { targetId } = await this.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    this.session = (await this.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    for (const domain of ["Page", "Runtime", "Log", "WebAuthn"]) await this.send(`${domain}.enable`);
    this.authenticator = await this.addAuthenticator();
  }

  private receive(m: { id?: number; method?: string; params?: { entry?: { text: string }; exceptionDetails?: unknown }; result?: unknown; error?: { message: string } }): void {
    if (m.method === "Log.entryAdded") this.logged.push(m.params!.entry!.text);
    if (m.method === "Runtime.exceptionThrown") this.logged.push(JSON.stringify(m.params!.exceptionDetails));
    const w = m.id === undefined ? undefined : this.waiting.get(m.id);
    if (!w) return;
    this.waiting.delete(m.id!);
    if (m.error) w.reject(new Error(m.error.message));
    else w.resolve(m.result as never);
  }

  send<T = unknown>(method: string, params: Params = {}): Promise<T> {
    const id = ++this.last;
    this.socket.send(JSON.stringify({ id, method, params, sessionId: this.session }));
    return new Promise<T>((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }

  private async addAuthenticator(): Promise<string> {
    const options = { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true };
    return (await this.send<{ authenticatorId: string }>("WebAuthn.addVirtualAuthenticator", { options })).authenticatorId;
  }

  /** Swaps the device's authenticator for one with these passkeys, or none, as if this were another device. */
  async otherDevice(credentials: Credential[] = []): Promise<void> {
    await this.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: this.authenticator });
    this.authenticator = await this.addAuthenticator();
    for (const credential of credentials) await this.send("WebAuthn.addCredential", { authenticatorId: this.authenticator, credential });
  }

  /** Whether the person passes the authenticator's check, such as a fingerprint. */
  async verifies(isUserVerified: boolean): Promise<void> {
    await this.send("WebAuthn.setUserVerified", { authenticatorId: this.authenticator, isUserVerified });
  }

  /** The passkeys on the device. */
  async credentials(): Promise<Credential[]> {
    return (await this.send<{ credentials: Credential[] }>("WebAuthn.getCredentials", { authenticatorId: this.authenticator })).credentials;
  }

  async evaluate<T>(expression: string): Promise<T> {
    const r = await this.send<{ result: { value: T }; exceptionDetails?: { text: string } }>("Runtime.evaluate", { expression, userGesture: true, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value;
  }

  async open(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await until(`${url} to load`, () => this.evaluate<boolean>(`document.readyState === "complete" && location.href === ${JSON.stringify(url)}`), 15_000);
  }

  /** The text of the page as a person sees it. */
  text(): Promise<string> {
    return this.evaluate("document.body.innerText");
  }

  async shows(text: string): Promise<void> {
    let last = "";
    await until(`the page to show "${text}"`, async () => (last = await this.text().catch(() => "")).includes(text), 15_000).catch((e: Error) => {
      throw new Error(`${e.message}; it shows:\n${last}\n${this.logged.join("\n")}`);
    });
  }

  /** Presses the page's button, as a person would. */
  async press(label: string): Promise<void> {
    await until(`the button "${label}"`, () => this.evaluate<boolean>(`(() => { const b = document.querySelector("button"); return !!b && b.ariaDisabled !== "true" && b.textContent === ${JSON.stringify(label)}; })()`), 15_000);
    await this.evaluate(`(() => { const b = document.querySelector("button"); b.focus(); b.click(); })()`);
  }

  /** Presses the button with this name, in the dialog that is open or else on the page, as a person would. */
  async pressNamed(name: string): Promise<void> {
    const find = `[...(document.querySelector("dialog[open]") ?? document).querySelectorAll("button")].find((b) => b.checkVisibility() && (b.ariaLabel ?? b.textContent) === ${JSON.stringify(name)})`;
    await until(`the button "${name}"`, () => this.evaluate<boolean>(`(() => { const b = ${find}; return !!b && b.ariaDisabled !== "true"; })()`), 15_000);
    await this.evaluate(`(() => { const b = ${find}; b.focus(); b.click(); })()`);
  }

  /** Follows the page's link with this text, as a person would. */
  async follow(text: string): Promise<void> {
    await this.evaluate(`[...document.querySelectorAll("a")].find((a) => a.textContent === ${JSON.stringify(text)}).click()`);
  }

  async stop(): Promise<void> {
    if (this.process && this.process.exitCode === null) {
      const gone = new Promise((r) => this.process.once("exit", r));
      // Asked to close, the browser ends its own processes, which could still write to the profile.
      this.session = undefined;
      if (this.socket?.readyState === WebSocket.OPEN) this.send("Browser.close").catch(() => undefined);
      else this.process.kill();
      const late = setTimeout(() => this.process.kill("SIGKILL"), 10_000);
      await gone;
      clearTimeout(late);
    }
    this.socket?.close();
    if (this.profile) rmSync(this.profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}
