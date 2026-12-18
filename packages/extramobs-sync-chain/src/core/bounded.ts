/** Remove as entradas mais antigas (ordem de inserção) até a coleção caber em `max`. */
export function trimOldest<K>(collection: Map<K, unknown> | Set<K>, max: number): void {
  while (collection.size > max) {
    const oldest = collection.keys().next();
    if (oldest.done) break;
    collection.delete(oldest.value);
  }
}

/** `map.set` com limite de tamanho: descarta as entradas mais antigas. */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.set(key, value);
  trimOldest(map, max);
}

/** `set.add` com limite de tamanho: descarta as entradas mais antigas. */
export function addBounded<T>(set: Set<T>, value: T, max: number): void {
  set.add(value);
  trimOldest(set, max);
}
