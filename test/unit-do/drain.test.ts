import { describe, expect, it } from "vitest";
import { DRAIN_BYTES, drainRefused } from "../../src/lib/http";

const MiB = 1024 * 1024;

/** A body of size bytes in 1 MiB pieces, which tells how much of it was read and whether it was cancelled. */
function body(size: number) {
  const seen = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (seen.pulled >= size) return ctl.close();
      const n = Math.min(MiB, size - seen.pulled);
      seen.pulled += n;
      ctl.enqueue(new Uint8Array(n));
    },
    cancel() {
      seen.cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { reader: stream.getReader(), seen };
}

describe("draining a refused body", () => {
  it("reads a body refused for its declared length up to the limit and the allowance past it", async () => {
    const max = 64 * MiB;
    // Just over the limit: all of it is read, so that the client gets the answer.
    const near = body(max + MiB);
    await drainRefused(near.reader, max, max + MiB);
    expect(near.seen).toEqual({ pulled: max + MiB, cancelled: false });
    // More than the allowance past the limit: cut off before anything is read.
    const far = body(max + DRAIN_BYTES + MiB);
    await drainRefused(far.reader, max, max + DRAIN_BYTES + MiB);
    expect(far.seen).toEqual({ pulled: 0, cancelled: true });
  });

  it("reads a body refused part way up to the allowance past what was read", async () => {
    const rest = body(DRAIN_BYTES - MiB);
    await drainRefused(rest.reader, 8 * MiB, null);
    expect(rest.seen).toEqual({ pulled: DRAIN_BYTES - MiB, cancelled: false });
    const long = body(DRAIN_BYTES + 8 * MiB);
    await drainRefused(long.reader, 8 * MiB, null);
    expect(long.seen.cancelled).toBe(true);
    expect(long.seen.pulled).toBeLessThanOrEqual(DRAIN_BYTES + MiB);
  });
});
