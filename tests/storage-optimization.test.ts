import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import {
  ALL_FEED_BUCKET_KEYS,
  ALL_FEED_CACHE_KEYS,
  CONFIG,
  CURRENT_VERSION,
  FEED_BUCKET_COUNT,
  LEGACY_KEYS,
  STORAGE_KEYS,
} from "../src/config/constants.ts";
import { DOMAIN_ALIASES } from "../src/config/domain-aliases.ts";
import { SERVICES_FALLBACK } from "../src/config/services.ts";
import {
  FeedManager,
  checkHostIndexValue,
  partitionMerchantsByBucket,
  serializeHostIndex,
  type FeedData,
} from "../src/core/feed.ts";
import {
  BLOOM_BYTES,
  bucketIndexForHost,
  buildHostBloom,
  getCandidateBucketKeys,
  mightContainHost,
  stripWww,
} from "../src/core/host-filter.ts";
import { findBestOffer } from "../src/core/merchant-matching.ts";
import { Settings } from "../src/core/settings.ts";
import { ExtensionI18n } from "../src/i18n/extension-i18n.ts";
import { StaticI18n } from "../src/i18n/static-i18n.ts";
import type { I18nAdapter } from "../src/i18n/types.ts";
import { evaluatePageGate, initialize, isOnCashbackPage, type PlatformAdapters } from "../src/main.ts";
import { prefetchStage2Data } from "../src/core/page-gate.ts";
import type { FetchAdapter } from "../src/network/types.ts";
import { ExtensionStorage } from "../src/storage/extension-storage.ts";
import { GMStorage } from "../src/storage/gm-storage.ts";
import {
  normalizeFeedGeneration,
  storageGetMany,
  type SessionStorageAdapter,
  type StorageAdapter,
} from "../src/storage/types.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const REAL_FEED: FeedData = JSON.parse(
  fs.readFileSync(path.join(ROOT, "sitelist.json"), "utf8")
);
const ALL_SERVICE_IDS = Object.keys(SERVICES_FALLBACK);

interface StorageStats {
  getCalls: number;
  getManyCalls: number;
  setCalls: number;
  setManyCalls: number;
  removeCalls: number;
  bytesRead: number;
  removedKeys: string[];
  setManyKeyBatches: string[][];
}

function createInstrumentedStorage(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const stats: StorageStats = {
    getCalls: 0,
    getManyCalls: 0,
    setCalls: 0,
    setManyCalls: 0,
    removeCalls: 0,
    bytesRead: 0,
    removedKeys: [],
    setManyKeyBatches: [],
  };

  const resetStats = () => {
    stats.getCalls = 0;
    stats.getManyCalls = 0;
    stats.setCalls = 0;
    stats.setManyCalls = 0;
    stats.removeCalls = 0;
    stats.bytesRead = 0;
    stats.removedKeys = [];
    stats.setManyKeyBatches = [];
  };

  const adapter: StorageAdapter = {
    async get<T>(key: string, defaultValue: T): Promise<T> {
      stats.getCalls++;
      if (!store.has(key)) {
        stats.bytesRead += 2; // "{}"
        return defaultValue;
      }
      const value = store.get(key);
      stats.bytesRead += JSON.stringify({ [key]: value }).length;
      return value as T;
    },
    async set(key: string, value: unknown): Promise<void> {
      stats.setCalls++;
      store.set(key, value);
    },
    async remove(keys: string[]): Promise<void> {
      stats.removeCalls++;
      for (const key of keys) {
        stats.removedKeys.push(key);
        store.delete(key);
      }
    },
    async getMany(keys: string[]): Promise<Record<string, unknown>> {
      stats.getManyCalls++;
      const result: Record<string, unknown> = {};
      for (const key of keys) {
        if (store.has(key)) {
          result[key] = store.get(key);
        }
      }
      stats.bytesRead += JSON.stringify(result).length;
      return result;
    },
    async setMany(items: Record<string, unknown>): Promise<void> {
      stats.setManyCalls++;
      stats.setManyKeyBatches.push(Object.keys(items).sort());
      for (const [key, value] of Object.entries(items)) {
        store.set(key, value);
      }
    },
    // In-memory stand-ins for the background worker's single writer (background.js):
    // the generation check and write happen synchronously, so they can't interleave.
    async commitFeedCache(expectedGeneration, items, removeKeys = []) {
      const current = normalizeFeedGeneration(store.get(STORAGE_KEYS.feedGeneration));
      if (current !== expectedGeneration) {
        return { committed: false, generation: current };
      }
      const generation = current + 1;
      await adapter.setMany!({ ...items, [STORAGE_KEYS.feedGeneration]: generation });
      if (removeKeys.length > 0) {
        await adapter.remove(removeKeys);
      }
      return { committed: true, generation };
    },
    async clearFeedCache() {
      const invalidation: Record<string, unknown> = {
        [STORAGE_KEYS.feedGeneration]:
          normalizeFeedGeneration(store.get(STORAGE_KEYS.feedGeneration)) + 1,
      };
      for (const key of ALL_FEED_CACHE_KEYS) {
        invalidation[key] = null;
      }
      await adapter.setMany!(invalidation);
      await adapter.remove([...ALL_FEED_CACHE_KEYS]);
    },
  };

  return { adapter, store, stats, resetStats };
}

function createMockFetcher(feed: FeedData | null = REAL_FEED) {
  let fetchCount = 0;
  const fetcher: FetchAdapter = {
    async fetchJSON<T>() {
      return null as T | null;
    },
    async fetchFeed<T>() {
      fetchCount++;
      return feed as T | null;
    },
    async fetchFeedConditional<T>() {
      fetchCount++;
      return feed ? { notModified: false as const, feed: feed as T, etag: null } : null;
    },
    async checkUrlBlocked() {
      return false;
    },
  };
  return { fetcher, getFetchCount: () => fetchCount };
}

function createMockSessionStorage(): SessionStorageAdapter {
  const map = new Map<string, string>();
  return {
    get: (key: string) => map.get(key) ?? null,
    set: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function createMockI18n() {
  const loadedLangs: string[] = [];
  const i18n: I18nAdapter = {
    getMessage: (key: string) => key,
    async loadMessages(lang: string) {
      loadedLangs.push(lang);
    },
  };
  return { i18n, loadedLangs };
}

describe("Batched storage helpers", () => {
  test("storageGetMany uses native getMany when available", async () => {
    const { adapter, stats } = createInstrumentedStorage({ a: 1, b: false, c: null });
    const read = await storageGetMany(adapter, ["a", "b", "c", "missing"]);

    expect(stats.getManyCalls).toBe(1);
    expect(stats.getCalls).toBe(0);
    expect(read).toEqual({ a: 1, b: false, c: null });
    expect("missing" in read).toBe(false);
  });

  test("storageGetMany falls back to get() for adapters without getMany (GMStorage)", async () => {
    const backing = new Map<string, unknown>([
      ["k1", "v1"],
      ["k2", false],
      ["k3", null],
    ]);
    let gets = 0;
    const legacyAdapter: StorageAdapter = {
      async get<T>(key: string, defaultValue: T) {
        gets++;
        return backing.has(key) ? (backing.get(key) as T) : defaultValue;
      },
      async set(key: string, value: unknown) {
        backing.set(key, value);
      },
      async remove() {},
      async clearFeedCache() {},
    };

    const read = await storageGetMany(legacyAdapter, ["k1", "k2", "k3", "absent"]);
    expect(gets).toBe(4);
    expect(read).toEqual({ k1: "v1", k2: false, k3: null });
    expect("absent" in read).toBe(false);

    // Empty input issues zero calls
    expect(await storageGetMany(legacyAdapter, [])).toEqual({});
    expect(gets).toBe(4);
  });

  test("ExtensionStorage batches reads and writes; GMStorage reads through storageGetMany", async () => {
    const backing = new Map<string, unknown>();
    let localGetCalls = 0;
    let localSetCalls = 0;
    const originalChrome = (globalThis as Record<string, unknown>).chrome;
    const originalGM = (globalThis as Record<string, unknown>).GM;

    (globalThis as Record<string, unknown>).chrome = {
      storage: {
        local: {
          async get(keys: string | string[]) {
            localGetCalls++;
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (backing.has(k)) out[k] = backing.get(k);
            }
            return out;
          },
          async set(items: Record<string, unknown>) {
            localSetCalls++;
            for (const [k, v] of Object.entries(items)) backing.set(k, v);
          },
          async remove(keys: string[]) {
            for (const k of keys) backing.delete(k);
          },
        },
      },
    };

    const gmBacking = new Map<string, unknown>();
    (globalThis as Record<string, unknown>).GM = {
      async getValue(key: string, defaultValue?: unknown) {
        return gmBacking.has(key) ? gmBacking.get(key) : defaultValue;
      },
      async setValue(key: string, value: unknown) {
        gmBacking.set(key, value);
      },
      async deleteValue(key: string) {
        gmBacking.delete(key);
      },
    };

    try {
      const extStorage = new ExtensionStorage();
      await extStorage.setMany({ a: 1, b: false });
      expect(localSetCalls).toBe(1);
      const extRead = await extStorage.getMany(["a", "b", "missing"]);
      expect(localGetCalls).toBe(1);
      expect(extRead).toEqual({ a: 1, b: false });

      const gmStorage = new GMStorage();
      await gmStorage.set("x", "ok");
      await gmStorage.set("y", 0);
      expect(typeof (gmStorage as StorageAdapter).setMany).toBe("undefined");
      expect(typeof (gmStorage as StorageAdapter).getMany).toBe("undefined");
      const gmRead = await storageGetMany(gmStorage, ["x", "y", "missing"]);
      expect(gmRead).toEqual({ x: "ok", y: 0 });
      expect("missing" in gmRead).toBe(false);
    } finally {
      if (originalChrome === undefined) {
        delete (globalThis as Record<string, unknown>).chrome;
      } else {
        (globalThis as Record<string, unknown>).chrome = originalChrome;
      }
      if (originalGM === undefined) {
        delete (globalThis as Record<string, unknown>).GM;
      } else {
        (globalThis as Record<string, unknown>).GM = originalGM;
      }
    }
  });
});

describe("Bloom filter and 32-bucket sharding (real sitelist.json)", () => {
  const merchantHosts = Object.keys(REAL_FEED.merchants);
  const bloom = buildHostBloom(merchantHosts);

  test("bloom filter has exact 2,048-byte size, 0 false negatives across all merchants & aliases, and <1% false positives", () => {
    expect(merchantHosts.length).toBeGreaterThan(500);
    expect(atob(bloom).length).toBe(BLOOM_BYTES);
    expect(bloom.length).toBe(2732);

    // 0 false negatives across every merchant (exact, stripped, www-prefixed, uppercase)
    for (const host of merchantHosts) {
      const stripped = stripWww(host);
      expect(mightContainHost(bloom, host, DOMAIN_ALIASES)).toBe(true);
      expect(mightContainHost(bloom, stripped, DOMAIN_ALIASES)).toBe(true);
      const withWww = stripped.startsWith("www.") ? stripped : `www.${stripped}`;
      expect(mightContainHost(bloom, withWww, DOMAIN_ALIASES)).toBe(true);
      expect(mightContainHost(bloom, host.toUpperCase(), DOMAIN_ALIASES)).toBe(true);
    }

    // 0 false negatives for every DOMAIN_ALIASES key whose target exists in sitelist.json
    const normalizedMerchants = new Set(merchantHosts.map(stripWww));
    let checkedAliases = 0;
    for (const [aliasHost, targetHost] of Object.entries(DOMAIN_ALIASES)) {
      if (normalizedMerchants.has(stripWww(targetHost))) {
        checkedAliases++;
        expect(mightContainHost(bloom, aliasHost, DOMAIN_ALIASES)).toBe(true);
      }
    }
    expect(checkedAliases).toBeGreaterThan(10);

    // <1% false positive rate across 2,000 synthetic non-merchant domains
    let falsePositives = 0;
    const sampleSize = 2000;
    for (let i = 0; i < sampleSize; i++) {
      if (mightContainHost(bloom, `synthetic-nonmerchant-${i}.example.test`, DOMAIN_ALIASES)) {
        falsePositives++;
      }
    }
    expect(falsePositives / sampleSize).toBeLessThan(0.01);
  });

  test("mightContainHost rejects missing, corrupt, or wrong-length values with null", () => {
    expect(mightContainHost(null, "komplett.no", DOMAIN_ALIASES)).toBeNull();
    expect(mightContainHost(undefined, "komplett.no", DOMAIN_ALIASES)).toBeNull();
    expect(mightContainHost({}, "komplett.no", DOMAIN_ALIASES)).toBeNull();
    expect(mightContainHost("", "komplett.no", DOMAIN_ALIASES)).toBeNull();
    expect(mightContainHost("not-base64", "komplett.no", DOMAIN_ALIASES)).toBeNull();
    expect(mightContainHost("!".repeat(2732), "komplett.no", DOMAIN_ALIASES)).toBeNull();
    // Valid base64 of 2,049 bytes (no trailing '=') must be rejected
    expect(mightContainHost("A".repeat(2732), "komplett.no", DOMAIN_ALIASES)).toBeNull();
    // Valid base64 of 2,047 bytes ('==' padding) must be rejected
    expect(mightContainHost("A".repeat(2730) + "==", "komplett.no", DOMAIN_ALIASES)).toBeNull();
  });

  test("www and non-www hosts always map to the same bucket", () => {
    for (const host of ["hotels.com", "komplett.no", "lyko.no", "blivakker.no"]) {
      expect(bucketIndexForHost(host)).toBe(bucketIndexForHost(`www.${host}`));
      expect(bucketIndexForHost(host)).toBe(bucketIndexForHost(`WWW.${host.toUpperCase()}`));
    }
    expect(ALL_FEED_BUCKET_KEYS.length).toBe(FEED_BUCKET_COUNT);
    expect(getCandidateBucketKeys("blivakker.no", DOMAIN_ALIASES).length).toBe(1);
    expect(getCandidateBucketKeys("www.comfort.no", DOMAIN_ALIASES).length).toBeLessThanOrEqual(2);
  });

  test("32-bucket sharded cache produces identical findBestOffer results vs monolithic sitelist.json", async () => {
    const { adapter, store, stats, resetStats } = createInstrumentedStorage({
      // Seed an old monolithic cache to verify the sharded commit removes it
      [STORAGE_KEYS.feedData]: REAL_FEED,
      [STORAGE_KEYS.hostIndex]: serializeHostIndex(Object.keys(REAL_FEED.merchants)),
    });
    const { fetcher } = createMockFetcher(REAL_FEED);
    const feedManager = new FeedManager(adapter, fetcher);

    await feedManager.getFeedForHost("komplett.no");

    // Written in one batched setMany that also nulls the old host index and feed, so no reader
    // can see the new Bloom filter's absence paired with the stale index
    expect(stats.setManyCalls).toBe(1);
    expect(stats.setManyKeyBatches[0]).toContain(STORAGE_KEYS.hostBloom);
    expect(stats.setManyKeyBatches[0]).toContain(STORAGE_KEYS.hostIndex);
    expect(stats.setManyKeyBatches[0]).toContain(STORAGE_KEYS.feedData);
    expect(store.has(STORAGE_KEYS.feedData)).toBe(false);
    expect(store.has(STORAGE_KEYS.hostIndex)).toBe(false);
    expect(store.has(STORAGE_KEYS.hostBloom)).toBe(true);
    expect(store.has(STORAGE_KEYS.feedServices)).toBe(true);
    for (const key of ALL_FEED_BUCKET_KEYS) {
      expect(store.has(key)).toBe(true);
    }

    resetStats();

    // Verify exact findBestOffer parity across ALL 995 merchants (exact + www-toggled)
    // and every alias in DOMAIN_ALIASES
    const services = feedManager.getServices();
    const hostsToCheck = new Set<string>();
    for (const host of merchantHosts) {
      hostsToCheck.add(host);
      hostsToCheck.add(host.startsWith("www.") ? host.slice(4) : `www.${host}`);
    }
    for (const aliasHost of Object.keys(DOMAIN_ALIASES)) {
      hostsToCheck.add(aliasHost);
    }

    for (const host of hostsToCheck) {
      const shardedFeed = await feedManager.getFeedForHost(host);
      expect(shardedFeed).not.toBeNull();
      const expected = findBestOffer(REAL_FEED, host, ALL_SERVICE_IDS, services, "/");
      const actual = findBestOffer(shardedFeed!, host, ALL_SERVICE_IDS, services, "/");
      expect(actual).toEqual(expected);
    }
  });

  test("checkHostIndexValue handles compact string, legacy array, and rejects corrupt values", () => {
    const compact = serializeHostIndex(["www.hotels.com", "komplett.no", "www.bademiljo.no"]);
    expect(checkHostIndexValue(compact, "hotels.com", DOMAIN_ALIASES)).toBe(true);
    expect(checkHostIndexValue(compact, "www.hotels.com", DOMAIN_ALIASES)).toBe(true);
    expect(checkHostIndexValue(compact, "www.comfort.no", DOMAIN_ALIASES)).toBe(true);
    expect(checkHostIndexValue(compact, "www.vg.no", DOMAIN_ALIASES)).toBe(false);
    // Partial substring must never match
    expect(checkHostIndexValue(compact, "hotels.co", DOMAIN_ALIASES)).toBe(false);
    expect(checkHostIndexValue(compact, "plett.no", DOMAIN_ALIASES)).toBe(false);

    expect(checkHostIndexValue(["komplett.no"], "www.komplett.no", DOMAIN_ALIASES)).toBe(true);
    expect(checkHostIndexValue(["komplett.no"], "www.vg.no", DOMAIN_ALIASES)).toBe(false);

    expect(checkHostIndexValue(null, "www.vg.no", DOMAIN_ALIASES)).toBeNull();
    expect(checkHostIndexValue({}, "www.vg.no", DOMAIN_ALIASES)).toBeNull();
    expect(checkHostIndexValue("", "www.vg.no", DOMAIN_ALIASES)).toBeNull();
    expect(checkHostIndexValue("komplett.no", "www.vg.no", DOMAIN_ALIASES)).toBeNull();

    // Inherited Object.prototype keys like "constructor" must not throw or match
    expect(mightContainHost(bloom, "constructor", DOMAIN_ALIASES)).toBe(false);
    expect(mightContainHost(bloom, "toString", DOMAIN_ALIASES)).toBe(false);
    expect(getCandidateBucketKeys("constructor", DOMAIN_ALIASES).length).toBe(1);
    expect(checkHostIndexValue(compact, "constructor", DOMAIN_ALIASES)).toBe(false);
  });

  test("a failed commit keeps the old monolithic cache and still returns the fetched feed", async () => {
    const komplett = REAL_FEED.merchants["www.komplett.no"]!;
    const oldFeed: FeedData = {
      services: REAL_FEED.services,
      merchants: { "www.komplett.no": { ...komplett, name: "Komplett (old cache)" } },
    };
    const { adapter, store } = createInstrumentedStorage({
      [STORAGE_KEYS.feedData]: oldFeed,
    });
    const failingAdapter: StorageAdapter = {
      ...adapter,
      async commitFeedCache() {
        throw new Error("QUOTA_BYTES exceeded");
      },
    };
    const { fetcher } = createMockFetcher(REAL_FEED);
    const feedManager = new FeedManager(failingAdapter, fetcher);

    const feed = await feedManager.getFeedForHost("komplett.no");
    const match = findBestOffer(feed!, "komplett.no", ALL_SERVICE_IDS, feedManager.getServices());
    expect(match?.merchant.name).toBe(komplett.name);
    expect(store.get(STORAGE_KEYS.feedData)).toEqual(oldFeed);
  });

  test("adapters without atomic setMany (such as GMStorage) keep the feed monolithic and skip Bloom/shard probes", async () => {
    const backing = new Map<string, unknown>([
      [STORAGE_KEYS.version, CURRENT_VERSION],
      [STORAGE_KEYS.setupComplete, true],
    ]);
    const readKeys: string[] = [];
    const nonAtomicAdapter: StorageAdapter = {
      async get<T>(key: string, defaultValue: T) {
        readKeys.push(key);
        return backing.has(key) ? (backing.get(key) as T) : defaultValue;
      },
      async set(key: string, value: unknown) {
        backing.set(key, value);
      },
      async remove(keys: string[]) {
        for (const k of keys) backing.delete(k);
      },
      async clearFeedCache() {
        for (const k of ALL_FEED_CACHE_KEYS) backing.delete(k);
      },
    };
    const { fetcher, getFetchCount } = createMockFetcher(REAL_FEED);
    const feedManager = new FeedManager(nonAtomicAdapter, fetcher);

    await feedManager.getFeedForHost("komplett.no");
    expect(backing.has(STORAGE_KEYS.feedData)).toBe(true);
    expect(backing.has(STORAGE_KEYS.feedTime)).toBe(true);
    expect(backing.has(STORAGE_KEYS.hostIndex)).toBe(true);
    expect(backing.has(STORAGE_KEYS.hostBloom)).toBe(false);
    expect(backing.has(ALL_FEED_BUCKET_KEYS[0]!)).toBe(false);

    // Non-merchant page gate makes exactly 3 reads (version, setupComplete, hostIndex) and 0 Bloom reads
    readKeys.length = 0;
    const gate = await evaluatePageGate(nonAtomicAdapter, "www.vg.no", "/");
    expect(gate.skip).toBe(true);
    expect(readKeys).toEqual([
      STORAGE_KEYS.version,
      STORAGE_KEYS.setupComplete,
      STORAGE_KEYS.hostIndex,
    ]);

    // Cached read makes exactly 2 reads (feedTime, feedData), 0 shard reads and no fetch
    readKeys.length = 0;
    const cached = await new FeedManager(nonAtomicAdapter, fetcher).getFeedForHost("komplett.no");
    expect(cached).not.toBeNull();
    expect(readKeys).toEqual([STORAGE_KEYS.feedTime, STORAGE_KEYS.feedData]);
    expect(getFetchCount()).toBe(1);

    // Hidden merchant on GM/non-atomic storage must NOT eagerly read monolithic feedData
    backing.set(STORAGE_KEYS.hiddenSites, ["komplett.no"]);
    readKeys.length = 0;
    const merchantGate = await evaluatePageGate(nonAtomicAdapter, "komplett.no", "/");
    expect(merchantGate.skip).toBe(false);
    const { i18n } = createMockI18n();
    const res = await initialize(
      {
        storage: nonAtomicAdapter,
        sessionStorage: createMockSessionStorage(),
        fetcher,
        i18n,
      },
      "komplett.no",
      "/",
      merchantGate.prefetched
    );
    expect(res.status).toBe("blocked");
    expect(readKeys).not.toContain(STORAGE_KEYS.feedData);
  });
});

describe("End-to-end IPC count and byte budgets (evaluatePageGate + initialize)", () => {
  async function createWarmEnvironment() {
    const { adapter, store, stats, resetStats } = createInstrumentedStorage({
      [STORAGE_KEYS.version]: CURRENT_VERSION,
      [STORAGE_KEYS.setupComplete]: true,
      [STORAGE_KEYS.setupShowCount]: 1,
      [STORAGE_KEYS.enabledServices]: ALL_SERVICE_IDS,
      [STORAGE_KEYS.language]: "en",
      [STORAGE_KEYS.theme]: "dark",
    });
    const seed = createMockFetcher(REAL_FEED);
    await new FeedManager(adapter, seed.fetcher).getFeedForHost("komplett.no");
    resetStats();
    const { fetcher, getFetchCount } = createMockFetcher(REAL_FEED);

    const { i18n, loadedLangs } = createMockI18n();
    const adapters: PlatformAdapters = {
      storage: adapter,
      sessionStorage: createMockSessionStorage(),
      fetcher,
      i18n,
    };

    return { adapters, store, stats, resetStats, getFetchCount, loadedLangs };
  }

  test("warm non-merchant page skips in 1 getMany IPC and <4 KB", async () => {
    const { adapters, stats } = await createWarmEnvironment();

    const gate = await evaluatePageGate(adapters.storage, "www.vg.no", "/");
    expect(gate.skip).toBe(true);
    expect(stats.getManyCalls).toBe(1);
    expect(stats.getCalls).toBe(0);
    expect(stats.bytesRead).toBeLessThan(4000);
  });

  test("warm merchant page matches in <=2 getMany IPCs and <20 KB with zero redundant reads", async () => {
    const { adapters, stats, getFetchCount, loadedLangs } = await createWarmEnvironment();

    const gate = await evaluatePageGate(adapters.storage, "komplett.no", "/");
    expect(gate.skip).toBe(false);
    expect(gate.prefetched).toBeDefined();

    const result = await initialize(adapters, "komplett.no", "/", gate.prefetched);
    expect(result.status).toBe("match");
    if (result.status === "match") {
      expect(result.settings.isSetupComplete()).toBe(true);
      expect(result.settings.getSetupShowCount()).toBe(1);
      expect(result.settings.getLanguage()).toBe("en");
      expect(result.settings.getTheme()).toBe("dark");
      expect(result.match.merchant.hostName).toBe("www.komplett.no");
    }

    expect(getFetchCount()).toBe(0);
    expect(loadedLangs).toEqual(["en"]);
    expect(stats.getManyCalls).toBeLessThanOrEqual(2);
    expect(stats.getCalls).toBe(0);
    expect(stats.bytesRead).toBeLessThan(20000);
  });

  test("warm merchant page via the Stage-2 prefetch matches in 2 getMany IPCs", async () => {
    const { adapters, stats, getFetchCount } = await createWarmEnvironment();

    const gate = await evaluatePageGate(adapters.storage, "komplett.no", "/");
    const prefetched = await prefetchStage2Data(adapters.storage, "komplett.no", gate.prefetched);
    const result = await initialize(adapters, "komplett.no", "/", prefetched);

    expect(result.status).toBe("match");
    expect(getFetchCount()).toBe(0);
    expect(stats.getManyCalls).toBe(2);
    expect(stats.getCalls).toBe(0);
  });

  test("warm aliased merchant matches in <=2 getMany IPCs", async () => {
    const { adapters, stats, getFetchCount } = await createWarmEnvironment();

    const gate = await evaluatePageGate(adapters.storage, "www.comfort.no", "/");
    expect(gate.skip).toBe(false);

    const result = await initialize(adapters, "www.comfort.no", "/", gate.prefetched);
    expect(result.status).toBe("match");
    expect(getFetchCount()).toBe(0);
    expect(stats.getManyCalls).toBeLessThanOrEqual(2);
    expect(stats.getCalls).toBe(0);
  });

  test("cashback portal page runs 0 IPCs in gate and 1 IPC in initialize", async () => {
    const { adapters, stats } = await createWarmEnvironment();

    const gate = await evaluatePageGate(adapters.storage, "trumfnetthandel.no", "/cashback/komplett");
    expect(gate.skip).toBe(false);
    expect(stats.getManyCalls + stats.getCalls).toBe(0);

    const result = await initialize(adapters, "trumfnetthandel.no", "/cashback/komplett", gate.prefetched);
    expect(result.status).toBe("no-match");
    if (result.status === "no-match") {
      expect(result.settings.getLanguage()).toBe("en");
      expect(
        isOnCashbackPage(
          "trumfnetthandel.no",
          "/cashback/komplett",
          result.settings.getEnabledServices(),
          SERVICES_FALLBACK
        ).isOnPage
      ).toBe(true);
    }
    expect(stats.getManyCalls).toBe(1);
    expect(stats.getCalls).toBe(0);
  });

  test("migration cleans up all old and sharded cache keys and skips version read when preloaded", async () => {
    const { adapter, store, stats, resetStats } = createInstrumentedStorage({
      [STORAGE_KEYS.version]: CURRENT_VERSION,
    });
    const settledSettings = new Settings(adapter, "komplett.no");
    expect(await settledSettings.runMigrations(CURRENT_VERSION)).toBe(false);
    expect(stats.getCalls + stats.getManyCalls).toBe(0);

    // Seed old version with old + new cache keys
    store.set(STORAGE_KEYS.version, "9.0");
    store.set(STORAGE_KEYS.feedData, { merchants: {} });
    store.set(STORAGE_KEYS.feedTime, Date.now());
    store.set(STORAGE_KEYS.hostIndex, ["komplett.no"]);
    store.set(STORAGE_KEYS.hostBloom, "abc");
    store.set(STORAGE_KEYS.feedServices, {});
    store.set(ALL_FEED_BUCKET_KEYS[0]!, {});
    store.set(ALL_FEED_BUCKET_KEYS[31]!, {});
    store.set(LEGACY_KEYS.feedData_v4, {});
    resetStats();

    const migratingSettings = new Settings(adapter, "komplett.no");
    expect(await migratingSettings.runMigrations("9.0")).toBe(true);

    expect(store.get(STORAGE_KEYS.version)).toBe(CURRENT_VERSION);
    expect(store.get(STORAGE_KEYS.setupComplete)).toBe(true);
    expect(store.has(STORAGE_KEYS.feedData)).toBe(false);
    expect(store.has(STORAGE_KEYS.feedTime)).toBe(false);
    expect(store.has(STORAGE_KEYS.hostIndex)).toBe(false);
    expect(store.has(STORAGE_KEYS.hostBloom)).toBe(false);
    expect(store.has(STORAGE_KEYS.feedServices)).toBe(false);
    expect(store.has(ALL_FEED_BUCKET_KEYS[0]!)).toBe(false);
    expect(store.has(ALL_FEED_BUCKET_KEYS[31]!)).toBe(false);
    expect(store.has(LEGACY_KEYS.feedData_v4)).toBe(false);
    expect(stats.removedKeys).toContain(STORAGE_KEYS.hostBloom);
    expect(stats.removedKeys).toContain(STORAGE_KEYS.feedServices);
    for (const bucketKey of ALL_FEED_BUCKET_KEYS) {
      expect(stats.removedKeys).toContain(bucketKey);
    }
  });
});

describe("i18n placeholder safety and memoization", () => {
  test("StaticI18n substitutes named placeholders safely including literal $ sequences", () => {
    const i18n = new StaticI18n();
    expect(i18n.getMessage("serviceBonusAt", ["Trumf", "Shop $1 & $$"])).toBe(
      "Trumf-bonus hos Shop $1 & $$"
    );
  });

  test("ExtensionI18n memoizes loadMessages per language and retries after failures", async () => {
    const originalFetch = globalThis.fetch;
    const originalChrome = (globalThis as Record<string, unknown>).chrome;
    let fetchCount = 0;
    let shouldFail = false;

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        getURL: (p: string) => `chrome-extension://test/${p}`,
      },
    };
    globalThis.fetch = (async () => {
      fetchCount++;
      if (shouldFail) {
        return new Response("", { status: 500 });
      }
      return new Response(
        JSON.stringify({
          serviceBonusAt: {
            message: "$SERVICE$ at $STORE$",
            placeholders: {
              service: { content: "$1" },
              store: { content: "$2" },
            },
          },
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    try {
      const i18n = new ExtensionI18n();
      await i18n.loadMessages("en");
      await i18n.loadMessages("en");
      expect(fetchCount).toBe(1);
      expect(i18n.getMessage("serviceBonusAt", ["Trumf", "Store $&"])).toBe("Trumf at Store $&");

      // Failing fetch for another language must not cache the failed language
      shouldFail = true;
      await i18n.loadMessages("no");
      expect(fetchCount).toBe(2);
      shouldFail = false;
      await i18n.loadMessages("no");
      expect(fetchCount).toBe(3);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalChrome === undefined) {
        delete (globalThis as Record<string, unknown>).chrome;
      } else {
        (globalThis as Record<string, unknown>).chrome = originalChrome;
      }
    }
  });
});

describe("options.js storage keys & batching hygiene", () => {
  test("options.js storage keys & single-writer clearCache stay in sync with constants.ts", () => {
    const optionsSource = fs.readFileSync(path.join(ROOT, "options.js"), "utf8");
    expect(optionsSource).toContain(STORAGE_KEYS.feedServices);
    expect(optionsSource).toContain('type: "clearFeedCache"');
    expect(optionsSource).not.toContain("browser.storage.local.remove([");
    expect(optionsSource).toContain("createDocumentFragment");
    expect(optionsSource).not.toContain("new RegExp");
  });

  test("conditional ETag 304 refreshes feedTime without rewriting 32 buckets, and skips If-None-Match when cache is missing", async () => {
    const { adapter, store, stats, resetStats } = createInstrumentedStorage();
    const sentEtags: Array<string | undefined> = [];
    let returnNotModified = false;

    const conditionalFetcher: FetchAdapter = {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return REAL_FEED as T;
      },
      async fetchFeedConditional<T>(_url: string, etag?: string) {
        sentEtags.push(etag);
        if (returnNotModified && etag) {
          return { notModified: true, etag: '"etag-v1"' };
        }
        return { notModified: false, feed: REAL_FEED as T, etag: '"etag-v1"' };
      },
      async checkUrlBlocked() {
        return false;
      },
    };

    const feedManager = new FeedManager(adapter, conditionalFetcher);

    // 1. Cold fetch: sends no ETag, persists shards + feedEtag
    const initial = await feedManager.getFeedForHost("komplett.no");
    expect(initial).not.toBeNull();
    expect(sentEtags).toEqual([undefined]);
    expect(store.get(STORAGE_KEYS.feedEtag)).toBe('"etag-v1"');

    // 2. Expire feedTime and respond 304: reuses existing buckets, updates only feedTime/feedEtag
    store.set(STORAGE_KEYS.feedTime, Date.now() - 49 * 60 * 60 * 1000);
    returnNotModified = true;
    resetStats();
    const refreshed = await feedManager.getFeedForHost("komplett.no");
    expect(refreshed).not.toBeNull();
    expect(sentEtags).toEqual([undefined, '"etag-v1"']);
    expect(stats.setManyCalls).toBe(1);
    // Exact key assertion: 304 with unchanged ETag writes ONLY feedTime and feedGeneration (no buckets/etag)
    expect(stats.setManyKeyBatches).toEqual([
      [STORAGE_KEYS.feedGeneration, STORAGE_KEYS.feedTime].sort(),
    ]);
    expect(Date.now() - (store.get(STORAGE_KEYS.feedTime) as number)).toBeLessThan(5000);
    expect(findBestOffer(refreshed!, "komplett.no", ALL_SERVICE_IDS, feedManager.getServices())).not.toBeNull();

    // 3. If cached buckets are missing despite a stored ETag, do NOT send If-None-Match
    for (const key of ALL_FEED_BUCKET_KEYS) {
      store.delete(key);
    }
    store.set(STORAGE_KEYS.feedTime, Date.now() - 49 * 60 * 60 * 1000);
    const rebuilt = await feedManager.getFeedForHost("komplett.no");
    expect(rebuilt).not.toBeNull();
    expect(sentEtags[2]).toBeUndefined();
  });

  test("stale conditional refresh reads ETag and buckets atomically and never overwrites a newer validator on late 304", async () => {
    const { adapter, store, stats, resetStats } = createInstrumentedStorage();
    const bucketKey = getCandidateBucketKeys("komplett.no", DOMAIN_ALIASES)[0]!;

    const v1Feed: FeedData = {
      services: { trumf: { id: "trumf", name: "Trumf" } },
      merchants: {
        "komplett.no": {
          hostName: "komplett.no",
          name: "Komplett V1",
          offers: [{ serviceId: "trumf", urlName: "komplett", cashbackDescription: "1%" }],
        },
      },
    };
    const v2Feed: FeedData = {
      services: { trumf: { id: "trumf", name: "Trumf" } },
      merchants: {
        "komplett.no": {
          hostName: "komplett.no",
          name: "Komplett V2",
          offers: [{ serviceId: "trumf", urlName: "komplett", cashbackDescription: "5%" }],
        },
      },
    };

    const staleTime = Date.now() - 49 * 60 * 60 * 1000;
    const sentEtags: Array<string | undefined> = [];

    // Seed storage with V2 (stale timestamp) while Tab A still holds stale preloaded V1 buckets
    const v2Buckets = partitionMerchantsByBucket(v2Feed.merchants);
    store.set(STORAGE_KEYS.feedTime, staleTime);
    store.set(STORAGE_KEYS.feedEtag, '"etag-v2"');
    store.set(STORAGE_KEYS.feedServices, v2Feed.services);
    for (let i = 0; i < ALL_FEED_BUCKET_KEYS.length; i++) {
      store.set(ALL_FEED_BUCKET_KEYS[i]!, v2Buckets[i]);
    }

    const v1Buckets = partitionMerchantsByBucket(v1Feed.merchants);
    const stalePreloadedV1: Record<string, unknown> = {
      [STORAGE_KEYS.feedTime]: staleTime,
      [STORAGE_KEYS.feedServices]: v1Feed.services,
      [bucketKey]: v1Buckets[bucketIndexForHost("komplett.no")],
    };

    const fetcher: FetchAdapter = {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return v2Feed as T;
      },
      async fetchFeedConditional<T>(_url: string, etag?: string) {
        sentEtags.push(etag);
        return { notModified: true, etag: etag ?? null };
      },
      async checkUrlBlocked() {
        return false;
      },
    };

    const feedManager = new FeedManager(adapter, fetcher);
    const matched = await feedManager.getFeedForHost("komplett.no", stalePreloadedV1);
    // Must validate "etag-v2" against V2 buckets from the same atomic batch, NEVER stale V1 preloaded
    expect(sentEtags).toEqual(['"etag-v2"']);
    expect(matched?.merchants["komplett.no"]?.name).toBe("Komplett V2");

    // Case 2: Late 304 for "etag-v1" after another tab installs V2 via FeedManager
    const v1SeedManager = new FeedManager(adapter, {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return v1Feed as T;
      },
      async fetchFeedConditional<T>() {
        return { notModified: false, feed: v1Feed as T, etag: '"etag-v1"' };
      },
      async checkUrlBlocked() {
        return false;
      },
    });
    await adapter.clearFeedCache();
    await v1SeedManager.getFeedForHost("komplett.no");
    store.set(STORAGE_KEYS.feedTime, staleTime);

    let resolveLate304!: (val: { notModified: true; etag: string }) => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    const racingFetcher: FetchAdapter = {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return v1Feed as T;
      },
      fetchFeedConditional<T>() {
        markFetchStarted();
        return new Promise((resolve) => {
          resolveLate304 = resolve as (val: { notModified: true; etag: string }) => void;
        });
      },
      async checkUrlBlocked() {
        return false;
      },
    };

    const racingManager = new FeedManager(adapter, racingFetcher);
    const inFlight = racingManager.getFeedForHost("komplett.no");
    await fetchStarted;

    // Another tab finishes a full V2 refresh while Tab A's 304 for V1 is still in flight
    const v2InstallManager = new FeedManager(adapter, {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return v2Feed as T;
      },
      async fetchFeedConditional<T>() {
        return { notModified: false, feed: v2Feed as T, etag: '"etag-v2"' };
      },
      async checkUrlBlocked() {
        return false;
      },
    });
    await v2InstallManager.getFeedForHost("komplett.no");
    const newerTime = store.get(STORAGE_KEYS.feedTime) as number;

    resetStats();
    resolveLate304({ notModified: true, etag: 'W/"etag-v1"' });
    const resultAfterRace = await inFlight;

    // Must NOT overwrite "etag-v2" or newer feedTime, and returns the newer V2 data
    expect(stats.setManyCalls).toBe(0);
    expect(store.get(STORAGE_KEYS.feedEtag)).toBe('"etag-v2"');
    expect(store.get(STORAGE_KEYS.feedTime)).toBe(newerTime);
    expect(resultAfterRace?.merchants["komplett.no"]?.name).toBe("Komplett V2");
  });

  test("a late 200 never overwrites a feed another tab committed while it was in flight", async () => {
    const { adapter, store, stats, resetStats } = createInstrumentedStorage();
    const makeFeed = (label: string): FeedData => ({
      services: { trumf: { id: "trumf", name: "Trumf" } },
      merchants: {
        "komplett.no": {
          hostName: "komplett.no",
          name: `Komplett ${label}`,
          offers: [{ serviceId: "trumf", urlName: "komplett", cashbackDescription: "5%" }],
        },
      },
    });
    const bucketKey = getCandidateBucketKeys("komplett.no", DOMAIN_ALIASES)[0]!;
    const makeFetcher = (
      handler: () => Promise<{ notModified: false; feed: FeedData; etag: string | null }>
    ): FetchAdapter => ({
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return null as T | null;
      },
      async fetchFeedConditional<T>() {
        return (await handler()) as never;
      },
      async checkUrlBlocked() {
        return false;
      },
    });

    let markV2Started!: () => void;
    const v2Started = new Promise<void>((resolve) => {
      markV2Started = resolve;
    });
    let resolveV2!: (res: { notModified: false; feed: FeedData; etag: string }) => void;
    const v2Mgr = new FeedManager(
      adapter,
      makeFetcher(() => {
        markV2Started();
        return new Promise((resolve) => {
          resolveV2 = resolve;
        });
      })
    );
    const v3Mgr = new FeedManager(
      adapter,
      makeFetcher(async () => ({ notModified: false, feed: makeFeed("V3"), etag: '"etag-v3"' }))
    );

    const v2InFlight = v2Mgr.getFeedForHost("komplett.no");
    await v2Started;

    // V3 installs first while V2's 200 request is still in flight
    await v3Mgr.getFeedForHost("komplett.no");
    const v3Time = store.get(STORAGE_KEYS.feedTime) as number;

    // V2's late 200 must not overwrite V3's buckets, ETag, or timestamp
    resetStats();
    resolveV2({ notModified: false, feed: makeFeed("V2"), etag: '"etag-v2"' });
    const v2CallerResult = await v2InFlight;

    expect(stats.setManyCalls).toBe(0);
    expect(store.get(STORAGE_KEYS.feedEtag)).toBe('"etag-v3"');
    expect(store.get(STORAGE_KEYS.feedTime)).toBe(v3Time);
    expect(
      (store.get(bucketKey) as Record<string, { name: string }>)["komplett.no"]?.name
    ).toBe("Komplett V3");
    expect(v2CallerResult?.merchants["komplett.no"]?.name).toBe("Komplett V3");
  });

  test("ExtensionStorage.clearFeedCache propagates worker failure instead of unqueued removal", async () => {
    const originalBrowser = (globalThis as { browser?: unknown }).browser;
    let removeCalled = false;
    (globalThis as { browser?: unknown }).browser = {
      storage: {
        local: {
          async get() {
            return {};
          },
          async set() {},
          async remove() {
            removeCalled = true;
          },
        },
      },
      runtime: {
        async sendMessage() {
          return { cleared: false, error: "storage_error" };
        },
      },
    };

    try {
      const storage = new ExtensionStorage();
      await expect(storage.clearFeedCache()).rejects.toThrow("storage_error");
      expect(removeCalled).toBe(false);
    } finally {
      if (originalBrowser === undefined) {
        delete (globalThis as { browser?: unknown }).browser;
      } else {
        (globalThis as { browser?: unknown }).browser = originalBrowser;
      }
    }
  });

  test("packaged fallback is cached for 1 hour (stale remote feed preferred) and late 304 after clear retries unconditionally", async () => {
    const { adapter, store, stats, resetStats } = createInstrumentedStorage();
    const v1Feed: FeedData = {
      services: { trumf: { id: "trumf", name: "Trumf" } },
      merchants: {
        "komplett.no": {
          hostName: "komplett.no",
          name: "Komplett V1",
          offers: [{ serviceId: "trumf", urlName: "komplett", cashbackDescription: "1%" }],
        },
      },
    };
    const freshFeed: FeedData = {
      services: { trumf: { id: "trumf", name: "Trumf" } },
      merchants: {
        "komplett.no": {
          hostName: "komplett.no",
          name: "Komplett Fresh",
          offers: [{ serviceId: "trumf", urlName: "komplett", cashbackDescription: "5%" }],
        },
      },
    };

    // 1. Packaged fallback (GitHub unreachable) is cached, but expires after 1 hour, not 48
    let fallbackFetches = 0;
    const fallbackManager = new FeedManager(adapter, {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return v1Feed as T;
      },
      async fetchFeedConditional<T>() {
        fallbackFetches++;
        return { notModified: false, feed: v1Feed as T, etag: null, fromFallback: true };
      },
      async checkUrlBlocked() {
        return false;
      },
    });
    const fallbackResult = await fallbackManager.getFeedForHost("komplett.no");
    expect(fallbackResult?.merchants["komplett.no"]?.name).toBe("Komplett V1");
    const expiresIn = (store.get(STORAGE_KEYS.feedTime) as number) + CONFIG.cacheDuration - Date.now();
    expect(expiresIn).toBeGreaterThan(CONFIG.fallbackCacheDuration - 5_000);
    expect(expiresIn).toBeLessThanOrEqual(CONFIG.fallbackCacheDuration);
    expect(store.get(STORAGE_KEYS.hostBloom)).toBeDefined();
    expect(store.get(STORAGE_KEYS.feedEtag)).toBeNull();
    // The next page reuses it instead of waiting out the retry backoff again
    await fallbackManager.getFeedForHost("komplett.no");
    expect(fallbackFetches).toBe(1);

    // A stale remote feed is kept (newer than the packaged copy), with the same 1-hour expiry
    const staleSeed = new FeedManager(adapter, {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return freshFeed as T;
      },
      async fetchFeedConditional<T>() {
        return { notModified: false, feed: freshFeed as T, etag: '"remote"' };
      },
      async checkUrlBlocked() {
        return false;
      },
    });
    await adapter.clearFeedCache();
    await staleSeed.getFeedForHost("komplett.no");
    store.set(STORAGE_KEYS.feedTime, Date.now() - 49 * 60 * 60 * 1000);
    const staleResult = await fallbackManager.getFeedForHost("komplett.no");
    expect(staleResult?.merchants["komplett.no"]?.name).toBe("Komplett Fresh");
    expect(store.get(STORAGE_KEYS.feedEtag)).toBe('"remote"');
    const staleExpiresIn =
      (store.get(STORAGE_KEYS.feedTime) as number) + CONFIG.cacheDuration - Date.now();
    expect(staleExpiresIn).toBeLessThanOrEqual(CONFIG.fallbackCacheDuration);
    expect(staleExpiresIn).toBeGreaterThan(CONFIG.fallbackCacheDuration - 5_000);
    await adapter.clearFeedCache();

    // 2. Late 304 after cache clear retries unconditionally instead of returning cleared entry
    const seedMgr = new FeedManager(adapter, {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return v1Feed as T;
      },
      async fetchFeedConditional<T>() {
        return { notModified: false, feed: v1Feed as T, etag: '"v1"' };
      },
      async checkUrlBlocked() {
        return false;
      },
    });
    await seedMgr.getFeedForHost("komplett.no");
    store.set(STORAGE_KEYS.feedTime, Date.now() - 49 * 60 * 60 * 1000);

    let callNum = 0;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    let resolveFirst!: (v: { notModified: true; etag: string }) => void;
    const seenArgs: Array<{ etag?: string; gen?: number }> = [];

    const retryMgr = new FeedManager(adapter, {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return freshFeed as T;
      },
      fetchFeedConditional<T>(_url: string, etag?: string, generation?: number) {
        callNum++;
        seenArgs.push({ etag, gen: generation });
        if (callNum === 1) {
          markFirstStarted();
          return new Promise((resolve) => {
            resolveFirst = resolve as (v: { notModified: true; etag: string }) => void;
          });
        }
        return Promise.resolve({
          notModified: false as const,
          feed: freshFeed as T,
          etag: '"v2"',
        });
      },
      async checkUrlBlocked() {
        return false;
      },
    });

    const pending = retryMgr.getFeedForHost("komplett.no");
    await firstStarted;
    await adapter.clearFeedCache();
    resolveFirst({ notModified: true, etag: '"v1"' });

    const finalFeed = await pending;
    expect(seenArgs.length).toBe(2);
    expect(seenArgs[0]?.etag).toBe('"v1"');
    expect(seenArgs[1]?.etag).toBeUndefined();
    expect(seenArgs[1]?.gen).toBeGreaterThan(seenArgs[0]?.gen ?? -1);
    expect(finalFeed?.merchants["komplett.no"]?.name).toBe("Komplett Fresh");
    resetStats();
  });

  test("late 304 whose commit errors keeps the captured feed only while its generation still matches", async () => {
    const feed = (name: string): FeedData => ({
      services: { trumf: { id: "trumf", name: "Trumf" } },
      merchants: {
        "komplett.no": {
          hostName: "komplett.no",
          name,
          offers: [{ serviceId: "trumf", urlName: "komplett", cashbackDescription: "1%" }],
        },
      },
    });

    async function run(clearDuringCommit: boolean) {
      const { adapter, store } = createInstrumentedStorage();
      const seed = new FeedManager(adapter, {
        async fetchJSON<T>() {
          return null as T | null;
        },
        async fetchFeed<T>() {
          return feed("Cached") as T;
        },
        async fetchFeedConditional<T>() {
          return { notModified: false, feed: feed("Cached") as T, etag: '"v1"' };
        },
        async checkUrlBlocked() {
          return false;
        },
      });
      await seed.getFeedForHost("komplett.no");
      store.set(STORAGE_KEYS.feedTime, Date.now() - 49 * 60 * 60 * 1000);

      // Commit fails with an unknown outcome; optionally a clear advanced the generation first
      const failingAdapter: StorageAdapter = {
        ...adapter,
        async commitFeedCache() {
          if (clearDuringCommit) {
            await adapter.clearFeedCache();
          }
          throw new Error("commit outcome unknown");
        },
      };
      const etags: Array<string | undefined> = [];
      const mgr = new FeedManager(failingAdapter, {
        async fetchJSON<T>() {
          return null as T | null;
        },
        async fetchFeed<T>() {
          return feed("Fresh") as T;
        },
        async fetchFeedConditional<T>(_url: string, etag?: string) {
          etags.push(etag);
          return etag
            ? { notModified: true as const, etag }
            : { notModified: false as const, feed: feed("Fresh") as T, etag: null, fromFallback: true };
        },
        async checkUrlBlocked() {
          return false;
        },
      });
      return { result: await mgr.getFeedForHost("komplett.no"), etags };
    }

    // Generation unchanged: a failed timestamp write still reuses the valid captured feed
    const unchanged = await run(false);
    expect(unchanged.etags).toEqual(['"v1"']);
    expect(unchanged.result?.merchants["komplett.no"]?.name).toBe("Cached");

    // Generation advanced by a clear: never return the invalidated feed; retry without ETag
    const cleared = await run(true);
    expect(cleared.etags).toEqual(['"v1"', undefined]);
    expect(cleared.result?.merchants["komplett.no"]?.name).toBe("Fresh");
  });

  test("migration re-checks stored version before clearing another tab's feed and writes version last on GM", async () => {
    const { adapter, store, stats, resetStats } = createInstrumentedStorage({
      [STORAGE_KEYS.version]: CURRENT_VERSION,
      [STORAGE_KEYS.feedTime]: Date.now(),
      [STORAGE_KEYS.enabledServices]: ["trumf", "sas"],
      [STORAGE_KEYS.setupComplete]: true,
    });

    // Tab A captured stale pre-migration version before Tab B completed migration
    const settings = new Settings(adapter);
    resetStats();
    await settings.load({
      [STORAGE_KEYS.version]: "10.0",
      [STORAGE_KEYS.enabledServices]: ["trumf"],
      [STORAGE_KEYS.setupComplete]: false,
    });
    expect(stats.removedKeys.length).toBe(0);
    expect(store.get(STORAGE_KEYS.feedTime)).toBeDefined();
    expect(settings.getEnabledServices()).toEqual(["trumf", "sas"]);
    expect(settings.isSetupComplete()).toBe(true);

    // Non-atomic adapter writes settings before version marker during migration
    const writeOrder: string[] = [];
    const nonAtomicStore = new Map<string, unknown>([
      [STORAGE_KEYS.version, "9.0"],
      [LEGACY_KEYS.feedTime_v4, 123],
    ]);
    const nonAtomicAdapter: StorageAdapter = {
      async get<T>(key: string, defaultValue: T): Promise<T> {
        return (nonAtomicStore.has(key) ? nonAtomicStore.get(key) : defaultValue) as T;
      },
      async set(key: string, value: unknown): Promise<void> {
        writeOrder.push(key);
        nonAtomicStore.set(key, value);
      },
      async remove(keys: string[]): Promise<void> {
        for (const key of keys) nonAtomicStore.delete(key);
      },
      async clearFeedCache(): Promise<void> {
        for (const key of ALL_FEED_CACHE_KEYS) nonAtomicStore.delete(key);
      },
    };
    const gmSettings = new Settings(nonAtomicAdapter);
    await gmSettings.runMigrations("9.0");
    const setupIdx = writeOrder.indexOf(STORAGE_KEYS.setupComplete);
    const servicesIdx = writeOrder.indexOf(STORAGE_KEYS.enabledServices);
    const versionIdx = writeOrder.indexOf(STORAGE_KEYS.version);
    expect(servicesIdx).toBeGreaterThanOrEqual(0);
    expect(setupIdx).toBeGreaterThanOrEqual(0);
    expect(versionIdx).toBeGreaterThan(servicesIdx);
    expect(versionIdx).toBeGreaterThan(setupIdx);
  });

  test("adblock detection stays on unless storage holds an explicit false, and the choice survives a reload", async () => {
    const load = async (stored: Record<string, unknown>) => {
      const { adapter } = createInstrumentedStorage({ [STORAGE_KEYS.version]: CURRENT_VERSION, ...stored });
      const settings = new Settings(adapter, "komplett.no");
      await settings.load();
      return { adapter, settings };
    };

    expect((await load({})).settings.getAdblockDetection()).toBe(true);
    for (const value of [true, null, 0, "false"]) {
      const { settings } = await load({ [STORAGE_KEYS.adblockDetection]: value });
      expect(settings.getAdblockDetection()).toBe(true);
    }

    const { adapter, settings } = await load({});
    await settings.setAdblockDetection(false);
    expect(settings.getAdblockDetection()).toBe(false);
    const reloaded = new Settings(adapter, "komplett.no");
    await reloaded.load();
    expect(reloaded.getAdblockDetection()).toBe(false);
  });

  test("GMStorage.clearFeedCache removes every feed cache key and propagates deleteValue rejections", async () => {
    const originalGM = (globalThis as { GM?: unknown }).GM;
    const gmMap = new Map<string, unknown>([
      ...ALL_FEED_CACHE_KEYS.map((key) => [key, "cached"] as [string, unknown]),
      [STORAGE_KEYS.enabledServices, ["trumf"]],
    ]);
    let failDeleteKey: string | null = STORAGE_KEYS.feedData;

    (globalThis as { GM?: unknown }).GM = {
      async getValue(key: string, def: unknown) {
        return gmMap.has(key) ? gmMap.get(key) : def;
      },
      async setValue(key: string, value: unknown) {
        gmMap.set(key, value);
      },
      async deleteValue(key: string) {
        if (failDeleteKey === key) {
          throw new Error("GM deleteValue failed");
        }
        gmMap.delete(key);
      },
    };

    try {
      const gm = new GMStorage();
      await expect(gm.clearFeedCache()).rejects.toThrow("GM deleteValue failed");
      expect(gmMap.has(STORAGE_KEYS.feedData)).toBe(true);

      failDeleteKey = null;
      await gm.clearFeedCache();
      for (const key of ALL_FEED_CACHE_KEYS) {
        expect(gmMap.has(key)).toBe(false);
      }
      expect(gmMap.get(STORAGE_KEYS.enabledServices)).toEqual(["trumf"]);
    } finally {
      if (originalGM === undefined) {
        delete (globalThis as { GM?: unknown }).GM;
      } else {
        (globalThis as { GM?: unknown }).GM = originalGM;
      }
    }
  });
});
