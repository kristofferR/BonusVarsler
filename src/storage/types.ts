/**
 * Storage adapter interface
 * Abstracts browser.storage.local and GM.getValue/setValue
 */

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
  await Promise.all(entries.map(([key, value]) => storage.set(key, value)));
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
