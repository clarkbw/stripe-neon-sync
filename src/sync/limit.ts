// At most `max` tasks at once; the rest wait their turn, in order. A finished task hands its slot straight to the
// next waiter, so a task arriving in between can't take it and push past `max`.
export function createLimiter(max: number): { run<T>(task: () => Promise<T>): Promise<T> } {
  let active = 0;
  const waiting: (() => void)[] = [];
  return {
    async run<T>(task: () => Promise<T>): Promise<T> {
      if (active < max) active++;
      else await new Promise<void>((resolve) => waiting.push(resolve));
      try {
        return await task();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else active--;
      }
    },
  };
}

// Background syncs per isolate. Each holds one of the pool's 5 connections while Stripe answers (spec §4.2), so 3
// leaves 2 for recording new webhooks. An event still waiting when the isolate goes away is `pending`, and the
// sweep picks it up.
export const backgroundSyncs = createLimiter(3);
