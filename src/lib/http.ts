// Small helpers for JSON responses.

export function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body, null, 2) + "\n", {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function error(status: number, message: string, extra: Record<string, unknown> = {}): Response {
  return json({ error: message, ...extra }, status);
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** The value of a cookie that the browser sent, or "". */
export function cookie(req: Request, name: string): string {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}

/** A cookie that only the server reads, and that other sites' requests do not carry; publicUrl says whether it needs HTTPS. */
export function setCookie(publicUrl: string, name: string, value: string, path: string, maxAge: number): string {
  const secure = publicUrl.startsWith("https:") ? "; Secure" : "";
  return `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function intParam(v: string | null, name: string, def?: number): number | undefined {
  if (v === null || v === "") return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, `${name} must be a non-negative whole number`);
  return n;
}

/**
 * How much of a refused body is still read past its limit and dropped, so that the client finishes sending and reads
 * the 413 instead of finding the connection closed under it. A body longer than that is cut off.
 */
export const DRAIN_BYTES = 32 * 1024 * 1024;

/**
 * Reads and drops the rest of a body refused for being over max bytes, up to DRAIN_BYTES past max. declared is its
 * declared length when it is refused for that, before any of it was read; null when it is refused part way, after
 * more than max bytes were read. A body longer than that is cancelled, at once when its declared length says so.
 */
export async function drainRefused(reader: ReadableStreamDefaultReader<Uint8Array> | undefined, max: number, declared: number | null): Promise<void> {
  if (!reader) return;
  // Unread, the whole body is left; read part way, more than max was read already.
  const allowance = declared === null ? DRAIN_BYTES : max + DRAIN_BYTES;
  try {
    if (declared !== null && declared > allowance) return void (await reader.cancel());
    let read = 0;
    for (;;) {
      const r = await reader.read();
      if (r.done) return;
      read += r.value.length;
      if (read > allowance) return void (await reader.cancel());
    }
  } catch {
    // The client went away; there is nobody left to answer.
  }
}
