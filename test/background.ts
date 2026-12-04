// Every promise handed to the mocked waitUntil (test/setup.ts) lands here.
const pending = new Set<Promise<void>>();

export function track(promise: Promise<unknown>): void {
  const settled: Promise<void> = promise.then(
    () => undefined,
    () => undefined,
  );
  pending.add(settled);
  void settled.finally(() => pending.delete(settled));
}

// Awaits all background work, including work queued by background work, until none is left.
export async function settle(): Promise<void> {
  while (pending.size > 0) await Promise.all([...pending]);
}
