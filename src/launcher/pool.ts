export class PoolInterruptedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "Pool interrupted before case dispatch.", { cause });
    this.name = "PoolInterruptedError";
  }
}

export async function runPool<T, R>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T, index: number) => Promise<R>,
  signal?: AbortSignal
): Promise<Array<PromiseSettledResult<R>>> {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("Concurrency must be a positive integer.");
  }
  const results = new Array<PromiseSettledResult<R>>(values.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (!signal?.aborted && next < values.length) {
      const index = next;
      next += 1;
      try {
        results[index] = { status: "fulfilled", value: await operation(values[index]!, index) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, () => worker()));
  for (let index = 0; index < results.length; index += 1) {
    results[index] ??= {
      status: "rejected",
      reason: new PoolInterruptedError(signal?.reason)
    };
  }
  return results;
}
