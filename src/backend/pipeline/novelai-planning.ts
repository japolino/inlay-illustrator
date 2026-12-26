/** Private to one streamed reply. Replaying a longer prefix and settling it can
 * overlap. Remember the in-flight work (including a declined suggestion), never
 * a renderer, seed, history callback, or a promise shared across users. */
export type PlanningCache<T> = Map<string, Promise<T | undefined>>;

export function planOnce<Input, Output>(
  items: readonly Input[],
  cache: PlanningCache<Output> | undefined,
  key: (item: Input) => string,
  request: (missing: Input[]) => Promise<(Output | undefined)[]>,
): Promise<(Output | undefined)[]> {
  if (!items.length) return Promise.resolve([]);
  if (!cache) return request([...items]);
  const keys = items.map(key);
  const missing = new Map<string, Input>();
  keys.forEach((id, i) => {
    if (!cache.has(id)) missing.set(id, items[i]!);
  });
  if (missing.size) {
    const pending = Promise.resolve().then(() => request([...missing.values()]));
    let index = 0;
    for (const id of missing.keys()) {
      const row = index++;
      cache.set(id, pending.then((answers) => answers[row]));
    }
  }
  return Promise.all(keys.map((id) => cache.get(id)!));
}
