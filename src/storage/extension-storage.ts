/**
 * Extension storage adapter using browser.storage.local
 */

import type { FeedCacheCommitResult, StorageAdapter } from "./types.js";
import { LocalSessionStorage, getLocalSessionStorage } from "./local-session-storage.js";

// Use browser API (Firefox) or chrome API (Chrome/Edge)
function getBrowserAPI(): typeof chrome {
  return typeof browser !== "undefined" ? browser : chrome;
}

export class ExtensionStorage implements StorageAdapter {
  async get<T>(key: string, defaultValue: T): Promise<T> {
    try {
      const result = await getBrowserAPI().storage.local.get(key);
      return result[key] !== undefined ? (result[key] as T) : defaultValue;
    } catch {
      return defaultValue;
    }
  }

  async set(key: string, value: unknown): Promise<void> {
    try {
      await getBrowserAPI().storage.local.set({ [key]: value });
    } catch {
      // Storage unavailable or full, fail silently
    }
  }

  async remove(keys: string[]): Promise<void> {
    try {
      await getBrowserAPI().storage.local.remove(keys);
    } catch {
      // Fail silently
    }
  }

  async getMany(keys: string[]): Promise<Record<string, unknown>> {
    if (keys.length === 0) {
      return {};
    }
    try {
      const result = await getBrowserAPI().storage.local.get(keys);
      return result ?? {};
    } catch {
      return {};
    }
  }

  async setMany(items: Record<string, unknown>): Promise<void> {
    if (Object.keys(items).length === 0) {
      return;
    }
    await getBrowserAPI().storage.local.set(items);
  }

  async commitFeedCache(
    expectedGeneration: number | null,
    items: Record<string, unknown>,
    removeKeys?: string[]
  ): Promise<FeedCacheCommitResult> {
    const response = (await getBrowserAPI().runtime.sendMessage({
      type: "commitFeedCache",
      expectedGeneration,
      items,
      removeKeys,
    })) as { committed?: boolean; generation?: number; error?: string } | null;

    if (!response || response.error) {
      throw new Error(response?.error || "Feed cache commit failed");
    }
    return {
      committed: response.committed === true,
      generation: typeof response.generation === "number" ? response.generation : 0,
    };
  }

  async clearFeedCache(_keys: string[]): Promise<number> {
    const response = (await getBrowserAPI().runtime.sendMessage({
      type: "clearFeedCache",
    })) as { cleared?: boolean; generation?: number; error?: string } | null;

    if (!response?.cleared) {
      throw new Error(response?.error || "Feed cache clear failed");
    }
    return typeof response.generation === "number" ? response.generation : 0;
  }
}

// Re-export LocalSessionStorage for backwards compatibility
export { LocalSessionStorage };

// Singleton instance
let extensionStorageInstance: ExtensionStorage | null = null;

export function getExtensionStorage(): ExtensionStorage {
  if (!extensionStorageInstance) {
    extensionStorageInstance = new ExtensionStorage();
  }
  return extensionStorageInstance;
}

export function getSessionStorage(): LocalSessionStorage {
  return getLocalSessionStorage();
}

// Alias for extension-specific naming
export const getExtensionSessionStorage = getSessionStorage;
