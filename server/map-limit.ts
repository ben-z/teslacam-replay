/** Let pages arrive while workers consume earlier items. Keep one limit
 * across batches, drain running work on failure and preserve input order. */
export async function mapBatches<T, R, S>(
  produce: (submit: (items: readonly T[]) => void) => Promise<S> | S,
  concurrency: number,
  run: (item: T) => Promise<R>,
): Promise<{ source: S; results: R[] }> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error(`Invalid worker concurrency: ${concurrency}`);
  }
  const queue: T[] = [];
  const results: R[] = [];
  const workers: Promise<void>[] = [];
  let running = 0;
  let next = 0;
  let failure: { error: unknown } | undefined;

  async function drain() {
    running++;
    try {
      while (!failure && next < queue.length) {
        const index = next++;
        results[index] = await run(queue[index]);
      }
    } catch (error) {
      failure ??= { error };
    } finally {
      running--;
    }
  }

  const submit = (items: readonly T[]) => {
    if (failure) throw failure.error;
    for (const item of items) queue.push(item);
    while (!failure && running < concurrency && next < queue.length) workers.push(drain());
  };
  let source: S;
  try {
    source = await produce(submit);
  } catch (error) {
    failure ??= { error };
    throw failure.error;
  } finally {
    await Promise.all(workers);
  }
  if (failure) throw failure.error;
  return { source, results };
}

export async function mapLimit<T, R>(
  items: readonly T[],
  concurrency: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const { results } = await mapBatches<T, R, void>((submit) => submit(items), concurrency, run);
  return results;
}
