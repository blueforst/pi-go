// Bound simultaneous descriptors and child processes, preserving the input order.
export async function mapBatches<T, U>(items: T[], limit: number, read: (item: T) => Promise<U>): Promise<U[]> {
  const results: U[] = [];
  for (let i = 0; i < items.length; i += limit) {
    results.push(...await Promise.all(items.slice(i, i + limit).map(read)));
  }
  return results;
}
