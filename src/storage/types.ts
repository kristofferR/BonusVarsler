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
   * Optional batched read for multiple keys in a single storage IPC.
   * Missing keys may be omitted or undefined in the returned record.
   */
  getMany?(keys: string[]): Promise<Record<string, unknown>>;

  /**
   * Optional atomic batched write for multiple key-value pairs in a single storage IPC.
   * Rejects if the write fails so callers can avoid cleaning up prior state on partial/failed writes.
   */
  setMany?(items: Record<string, unknown>): Promise<void>;

  /**
   * Optional single-writer generation-checked feed cache commit.
   * When expectedGeneration is non-null, commits only if the persisted generation matches,
   * advancing the generation atomically in the same write batch.
   */
  commitFeedCache?(
    expectedGeneration: number | null,
    items: Record<string, unknown>,
    removeKeys?: string[]
  ): Promise<FeedCacheCommitResult>;

  /**
   * Optional single-writer full feed cache clear serialized with commitFeedCache.
   * Removes all persisted feed cache keys and advances the persisted generation counter.
   */
  clearFeedCache?(): Promise<number>;
}

/**
 * Whether a storage adapter supports atomic multi-key batch writes (required for sharded cache).
 */
export function supportsAtomicBatch(storage: StorageAdapter): boolean {
  return typeof storage.setMany === "function";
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

/**
 * Write multiple items using native batching when available, falling back to Promise.all(set).
 */
export async function storageSetMany(
  storage: StorageAdapter,
  items: Record<string, unknown>
): Promise<void> {
  const entries = Object.entries(items);
  if (entries.length === 0) {
    return;
  }
  if (typeof storage.setMany === "function") {
    await storage.setMany(items);
    return;
  }
  // Wait for every started split write to settle before propagating failure so a queued
  // clear/commit cannot overtake still-pending writes.
  // async callback turns a synchronous throw into a rejection so allSettled still waits for
  // the writes that already started.
  const settled = await Promise.allSettled(
    entries.map(async ([key, value]) => storage.set(key, value))
  );
  const firstRejected = settled.find((r) => r.status === "rejected");
  if (firstRejected && firstRejected.status === "rejected") {
    throw firstRejected.reason;
  }
}

const adapterFeedQueues = new WeakMap<StorageAdapter, Promise<unknown>>();

function enqueueAdapterFeedOp<T>(storage: StorageAdapter, op: () => Promise<T>): Promise<T> {
  const prev = adapterFeedQueues.get(storage) ?? Promise.resolve();
  const next = prev.then(op, op);
  adapterFeedQueues.set(
    storage,
    next.catch(() => {})
  );
  return next;
}

export function normalizeFeedGeneration(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * Commit feed cache updates through a single serialized writer with generation checking.
 * Uses storage.commitFeedCache (background worker single writer in extensions) when provided,
 * otherwise serializes check + commit + cleanup per StorageAdapter instance.
 */
export async function storageCommitFeedCache(
  storage: StorageAdapter,
  generationKey: string,
  expectedGeneration: number | null,
  items: Record<string, unknown>,
  removeKeys?: string[]
): Promise<FeedCacheCommitResult> {
  if (typeof storage.commitFeedCache === "function") {
    return await storage.commitFeedCache(expectedGeneration, items, removeKeys);
  }

  return enqueueAdapterFeedOp(storage, async () => {
    const rawGen = await storage.get<unknown>(generationKey, 0);
    const currentGen = normalizeFeedGeneration(rawGen);
    if (expectedGeneration !== null && currentGen !== expectedGeneration) {
      return { committed: false, generation: currentGen };
    }

    const nextGen = currentGen + 1;
    await storageSetMany(storage, {
      ...items,
      [generationKey]: nextGen,
    });

    if (removeKeys && removeKeys.length > 0) {
      try {
        await storage.remove(removeKeys);
      } catch {
        // Ignore cleanup failures after atomic commit succeeded
      }
    }

    return { committed: true, generation: nextGen };
  });
}

/**
 * Clear feed cache keys and advance the feed cache generation through the same single writer
 * as storageCommitFeedCache so late commits cannot revive cleared data.
 */
export async function storageClearFeedCache(
  storage: StorageAdapter,
  generationKey: string,
  keys: string[]
): Promise<number> {
  if (typeof storage.clearFeedCache === "function") {
    return await storage.clearFeedCache();
  }

  return enqueueAdapterFeedOp(storage, async () => {
    const rawGen = await storage.get<unknown>(generationKey, 0);
    const nextGen = normalizeFeedGeneration(rawGen) + 1;
    if (supportsAtomicBatch(storage)) {
      // Atomically invalidate every cache key and advance the generation in one batch,
      // then remove the invalidated keys as best-effort cleanup.
      const invalidation: Record<string, unknown> = { [generationKey]: nextGen };
      for (const key of keys) {
        invalidation[key] = null;
      }
      await storageSetMany(storage, invalidation);
      try {
        await storage.remove(keys);
      } catch {
        // Keys are already invalidated and generation bumped
      }
    } else {
      await storage.remove(keys);
      await storage.set(generationKey, nextGen);
      const persisted = normalizeFeedGeneration(await storage.get<unknown>(generationKey, 0));
      if (persisted !== nextGen) {
        throw new Error("Feed cache generation write did not persist");
      }
    }
    return nextGen;
  });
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
