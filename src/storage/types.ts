/**
 * Storage adapter interface
 * Abstracts browser.storage.local and GM.getValue/setValue
 */

export interface FeedCacheCommitResult {
  committed: boolean;
  generation: number;
}

export interface StorageAdapter {
  /**
   * Get a value from storage
   * @param key - Storage key
   * @param defaultValue - Default value if key doesn't exist
   * @returns The stored value or default
   */
  get<T>(key: string, defaultValue: T): Promise<T>;

  /**
   * Set a value in storage
   * @param key - Storage key
   * @param value - Value to store
   */
  set(key: string, value: unknown): Promise<void>;

  /**
   * Remove multiple keys from storage
   * @param keys - Array of keys to remove
   */
  remove(keys: string[]): Promise<void>;

  /**
   * Invalidate every feed cache key. Rejects if invalidation failed, so a migration can retry
   * it. The extension nulls the keys and advances the feed generation in one write; removing
   * the nulled keys afterwards is best-effort.
   */
  clearFeedCache(): Promise<void>;

  /**
   * Optional atomic batched read: every key comes from one consistent storage snapshot.
   * Missing keys may be omitted or undefined in the returned record.
   */
  getMany?(keys: string[]): Promise<Record<string, unknown>>;

  /**
   * Optional atomic batched write. Rejects if the write fails.
   */
  setMany?(items: Record<string, unknown>): Promise<void>;

  /**
   * Optional single-writer feed cache commit: writes items only if the persisted feed
   * generation still equals expectedGeneration, advancing it in the same atomic write.
   */
  commitFeedCache?(
    expectedGeneration: number,
    items: Record<string, unknown>,
    removeKeys?: string[]
  ): Promise<FeedCacheCommitResult>;
}

/**
 * Storage that can hold the sharded feed cache (the extension's browser.storage.local):
 * atomic batched reads and writes, and feed cache commits serialized through one writer
 * (the background worker) together with clears, so a late commit can't revive a cleared cache.
 */
export interface ShardedStorageAdapter extends StorageAdapter {
  getMany(keys: string[]): Promise<Record<string, unknown>>;
  setMany(items: Record<string, unknown>): Promise<void>;
  commitFeedCache(
    expectedGeneration: number,
    items: Record<string, unknown>,
    removeKeys?: string[]
  ): Promise<FeedCacheCommitResult>;
}

export function isShardedStorage(storage: StorageAdapter): storage is ShardedStorageAdapter {
  return (
    typeof storage.getMany === "function" &&
    typeof storage.setMany === "function" &&
    typeof storage.commitFeedCache === "function"
  );
}

/**
 * Read multiple keys using native batching when available, falling back to Promise.all(get).
 */
export async function storageGetMany(
  storage: StorageAdapter,
  keys: string[]
): Promise<Record<string, unknown>> {
  if (keys.length === 0) {
    return {};
  }
  if (typeof storage.getMany === "function") {
    return await storage.getMany(keys);
  }
  const entries = await Promise.all(
    keys.map(async (key) => [key, await storage.get<unknown>(key, undefined)] as const)
  );
  const result: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

export function normalizeFeedGeneration(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * Session storage adapter interface (for localStorage)
 * Used for per-site session data that doesn't need cross-site sync
 */
export interface SessionStorageAdapter {
  /**
   * Get a session value
   */
  get(key: string): string | null;

  /**
   * Set a session value
   */
  set(key: string, value: string): void;
}
