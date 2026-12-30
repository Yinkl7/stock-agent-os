export interface RunWithConcurrencyOptions {
  signal?: AbortSignal;
  onDone?: (completed: number, total: number) => void;
}

/**
 * Execute async task factories with bounded concurrency and optional AbortSignal / progress callbacks.
 */
export async function runWithConcurrency<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  concurrency: number,
  options: RunWithConcurrencyOptions = {},
): Promise<T[]> {
  if (!tasks.length) return [];
  const { signal, onDone } = options;
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;
  let completed = 0;
  const total = tasks.length;
  const workerCount = Math.max(1, Math.min(concurrency, total));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < total) {
      signal?.throwIfAborted();
      const idx = nextIndex++;
      results[idx] = await tasks[idx]!();
      if (signal?.aborted) return;
      completed++;
      onDone?.(completed, total);
    }
  }));
  signal?.throwIfAborted();
  return results;
}
