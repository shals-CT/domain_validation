/**
 * Run async work over items with a fixed concurrency pool.
 * Faster than sequential batches for I/O-bound DNS lookups.
 */
export async function mapPool(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const i = nextIndex++;
      if (i >= items.length) return;
      results[i] = await mapper(items[i], i);
    }
  }

  const poolSize = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: poolSize }, () => worker()));
  return results;
}

/**
 * Scale concurrency with list size.
 * Slightly conservative because each domain also does an HTTP probe.
 */
export function concurrencyForCount(count) {
  if (count <= 25) return Math.min(8, count);
  if (count <= 100) return 20;
  if (count <= 500) return 40;
  if (count <= 2000) return 60;
  if (count <= 20000) return 80;
  return 100;
}
