import { describe, expect, it } from "vitest";
import { createLimiter } from "../../src/sync/limit.ts";

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("createLimiter", () => {
  it("runs at most `max` tasks at once, and every task in the end", async () => {
    const limiter = createLimiter(2);
    let running = 0;
    let peak = 0;
    const done: number[] = [];
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        limiter.run(async () => {
          running++;
          peak = Math.max(peak, running);
          await tick(20);
          running--;
          done.push(i);
        }),
      ),
    );
    expect(peak).toBe(2);
    expect(done.sort()).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("never lets a newcomer jump a freed slot past its limit", async () => {
    const limiter = createLimiter(1);
    let running = 0;
    let peak = 0;
    const task = () =>
      limiter.run(async () => {
        running++;
        peak = Math.max(peak, running);
        await tick(5);
        running--;
      });
    const first = task();
    const queued = task();
    await first;
    // A slot was just handed to `queued`; a task arriving now must wait for it.
    await Promise.all([queued, task()]);
    expect(peak).toBe(1);
  });

  it("frees the slot when a task throws", async () => {
    const limiter = createLimiter(1);
    await expect(limiter.run(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await limiter.run(async () => "next")).toBe("next");
  });
});
