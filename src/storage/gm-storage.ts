/**
 * Greasemonkey/Tampermonkey storage adapter using GM.getValue/setValue
 */

import type { StorageAdapter } from "./types.js";
import { normalizeFeedGeneration } from "./types.js";
import { ALL_FEED_CACHE_KEYS, STORAGE_KEYS } from "../config/constants.js";
import { LocalSessionStorage, getLocalSessionStorage } from "./local-session-storage.js";

// GM API declarations
declare function GM_getValue<T>(key: string, defaultValue: T): T;
declare function GM_setValue(key: string, value: unknown): void;
declare function GM_deleteValue(key: string): void;
declare const GM: {
  getValue<T>(key: string, defaultValue?: T): Promise<T>;
  setValue(key: string, value: unknown): Promise<void>;
  deleteValue(key: string): Promise<void>;
};

export class GMStorage implements StorageAdapter {
  async get<T>(key: string, defaultValue: T): Promise<T> {
    try {
      // Try GM.getValue first (async), fall back to GM_getValue (sync)
      if (typeof GM !== "undefined" && GM.getValue) {
        const value = await GM.getValue(key, defaultValue);
        return value as T;
      } else if (typeof GM_getValue === "function") {
        return GM_getValue(key, defaultValue) as T;
      }
      return defaultValue;
    } catch {
      return defaultValue;
    }
  }

  async set(key: string, value: unknown): Promise<void> {
    try {
      if (typeof GM !== "undefined" && GM.setValue) {
        await GM.setValue(key, value);
      } else if (typeof GM_setValue === "function") {
        GM_setValue(key, value);
      }
    } catch {
      // Storage unavailable, fail silently
    }
  }

  async remove(keys: string[]): Promise<void> {
    try {
      if (typeof GM !== "undefined" && GM.deleteValue) {
        // Parallel delete using async API
        await Promise.all(keys.map((key) => GM.deleteValue(key)));
      } else if (typeof GM_deleteValue === "function") {
        // Sync API - sequential delete
        for (const key of keys) {
          GM_deleteValue(key);
        }
      }
    } catch {
      // Fail silently
    }
  }

  async getMany(keys: string[]): Promise<Record<string, unknown>> {
    if (keys.length === 0) {
      return {};
    }
    const entries = await Promise.all(
      keys.map(async (key) => [key, await this.get<unknown>(key, undefined)] as const)
    );
    const result: Record<string, unknown> = {};
    for (const [key, value] of entries) {
      if (value !== undefined) {
        result[key] = value;
      }
    }
    return result;
  }

  async clearFeedCache(): Promise<number> {
    const hasAsyncGM =
      typeof GM !== "undefined" &&
      typeof GM.getValue === "function" &&
      typeof GM.deleteValue === "function" &&
      typeof GM.setValue === "function";
    const hasSyncGM =
      typeof GM_getValue === "function" &&
      typeof GM_deleteValue === "function" &&
      typeof GM_setValue === "function";

    if (!hasAsyncGM && !hasSyncGM) {
      throw new Error("GM storage unavailable");
    }

    // Read the generation through the GM API directly (not the best-effort get()), so a failed
    // read propagates instead of silently resetting the counter to 0.
    const rawGen = hasAsyncGM
      ? await GM.getValue<unknown>(STORAGE_KEYS.feedGeneration, 0)
      : GM_getValue<unknown>(STORAGE_KEYS.feedGeneration, 0);
    const nextGen = normalizeFeedGeneration(rawGen) + 1;

    const keys = [...ALL_FEED_CACHE_KEYS];
    if (hasAsyncGM) {
      const results = await Promise.allSettled(keys.map((key) => GM.deleteValue(key)));
      const firstError = results.find((r) => r.status === "rejected");
      if (firstError && firstError.status === "rejected") {
        throw firstError.reason;
      }
    } else {
      for (const key of keys) {
        GM_deleteValue(key);
      }
    }

    if (hasAsyncGM) {
      await GM.setValue(STORAGE_KEYS.feedGeneration, nextGen);
    } else {
      GM_setValue(STORAGE_KEYS.feedGeneration, nextGen);
    }
    return nextGen;
  }
}

// Re-export LocalSessionStorage for backwards compatibility
export { LocalSessionStorage };

// Singleton instance
let gmStorageInstance: GMStorage | null = null;

export function getGMStorage(): GMStorage {
  if (!gmStorageInstance) {
    gmStorageInstance = new GMStorage();
  }
  return gmStorageInstance;
}

export function getSessionStorage(): LocalSessionStorage {
  return getLocalSessionStorage();
}

// Alias for GM-specific naming
export const getGMSessionStorage = getSessionStorage;
