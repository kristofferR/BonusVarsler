import { describe, expect, test } from "bun:test";
import { CURRENT_VERSION, STORAGE_KEYS } from "../src/config/constants.ts";
import { serializeHostIndex } from "../src/core/feed.ts";
import { buildHostBloom } from "../src/core/host-filter.ts";
import { canSkipPage } from "../src/main.ts";
import type { StorageAdapter } from "../src/storage/types.ts";

// State of a set-up install that has a cached host index (legacy array format)
const SETTLED = {
  [STORAGE_KEYS.version]: CURRENT_VERSION,
  [STORAGE_KEYS.setupComplete]: true,
  [STORAGE_KEYS.hostIndex]: ["www.hotels.com", "komplett.no"],
};

// State of a set-up extension install with the sharded cache's Bloom filter
const SETTLED_BLOOM = {
  [STORAGE_KEYS.version]: CURRENT_VERSION,
  [STORAGE_KEYS.setupComplete]: true,
  [STORAGE_KEYS.hostBloom]: buildHostBloom(["www.hotels.com", "komplett.no"]),
};

function storageWith(values: Record<string, unknown>, sharded = false): StorageAdapter {
  const base: StorageAdapter = {
    get: async <T>(key: string, defaultValue: T) =>
      key in values ? (values[key] as T) : defaultValue,
    set: async () => {},
    remove: async () => {},
    clearFeedCache: async () => {},
  };
  if (sharded) {
    base.getMany = async (keys) =>
      Object.fromEntries(keys.filter((key) => key in values).map((key) => [key, values[key]]));
    base.setMany = async () => {};
    base.commitFeedCache = async () => ({ committed: true, generation: 1 });
  }
  return base;
}

describe("canSkipPage", () => {
  test("skips a host that is not in the merchant index", async () => {
    expect(await canSkipPage(storageWith(SETTLED), "www.vg.no", "/")).toBe(true);
    expect(await canSkipPage(storageWith(SETTLED_BLOOM, true), "www.vg.no", "/")).toBe(true);
    expect(
      await canSkipPage(
        storageWith({
          ...SETTLED,
          [STORAGE_KEYS.hostIndex]: serializeHostIndex(["www.hotels.com", "komplett.no"]),
        }),
        "www.vg.no",
        "/"
      )
    ).toBe(true);
  });

  test.each([
    ["a known merchant", SETTLED, false, "www.hotels.com", "/"],
    ["a known merchant without its www prefix", SETTLED, false, "hotels.com", "/"],
    ["a known merchant via bloom filter", SETTLED_BLOOM, true, "www.hotels.com", "/"],
    ["a known merchant without www via bloom filter", SETTLED_BLOOM, true, "hotels.com", "/"],
    ["a cashback portal page", SETTLED, false, "trumfnetthandel.no", "/cashback/komplett"],
    ["a missing host index", { ...SETTLED, [STORAGE_KEYS.hostIndex]: null }, false, "www.vg.no", "/"],
    ["a corrupt host index", { ...SETTLED, [STORAGE_KEYS.hostIndex]: {} }, false, "www.vg.no", "/"],
    ["a corrupt string host index", { ...SETTLED, [STORAGE_KEYS.hostIndex]: "komplett.no" }, false, "www.vg.no", "/"],
    ["a corrupt bloom filter with no host index", { ...SETTLED_BLOOM, [STORAGE_KEYS.hostBloom]: "bad", [STORAGE_KEYS.hostIndex]: null }, true, "www.vg.no", "/"],
    ["a pending migration", { ...SETTLED, [STORAGE_KEYS.version]: "9.0" }, false, "www.vg.no", "/"],
    ["unfinished first-run setup", { ...SETTLED, [STORAGE_KEYS.setupComplete]: false }, false, "www.vg.no", "/"],
  ])("runs the full flow for %s", async (_case, values, atomicBatch, host, pathname) => {
    expect(await canSkipPage(storageWith(values, atomicBatch), host, pathname)).toBe(false);
  });
});
