import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import {
  ALL_FEED_BUCKET_KEYS,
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
  storageGetMany,
  storageSetMany,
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
  test("uses native getMany/setMany when available", async () => {
    const { adapter, stats } = createInstrumentedStorage({ a: 1, b: false, c: null });
    const read = await storageGetMany(adapter, ["a", "b", "c", "missing"]);

    expect(stats.getManyCalls).toBe(1);
    expect(stats.getCalls).toBe(0);
    expect(read).toEqual({ a: 1, b: false, c: null });
    expect("missing" in read).toBe(false);

    await storageSetMany(adapter, { x: "hello", y: 42 });
    expect(stats.setManyCalls).toBe(1);
    expect(stats.setCalls).toBe(0);
  });

  test("falls back cleanly to get/set for legacy adapters without getMany/setMany", async () => {
    const backing = new Map<string, unknown>([
      ["k1", "v1"],
      ["k2", false],
      ["k3", null],
    ]);
    let gets = 0;
    let sets = 0;
    const legacyAdapter: StorageAdapter = {
      async get<T>(key: string, defaultValue: T) {
        gets++;
        return backing.has(key) ? (backing.get(key) as T) : defaultValue;
      },
      async set(key: string, value: unknown) {
        sets++;
        backing.set(key, value);
      },
      async remove() {},
    };

    const read = await storageGetMany(legacyAdapter, ["k1", "k2", "k3", "absent"]);
    expect(gets).toBe(4);
    expect(read).toEqual({ k1: "v1", k2: false, k3: null });
    expect("absent" in read).toBe(false);

    await storageSetMany(legacyAdapter, { n1: 1, n2: 2 });
    expect(sets).toBe(2);
    expect(backing.get("n1")).toBe(1);
    expect(backing.get("n2")).toBe(2);

    // Empty inputs issue zero calls
    expect(await storageGetMany(legacyAdapter, [])).toEqual({});
    await storageSetMany(legacyAdapter, {});
    expect(gets).toBe(4);
    expect(sets).toBe(2);
  });

  test("ExtensionStorage and GMStorage implement getMany and setMany cleanly", async () => {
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
      const gmRead = await gmStorage.getMany(["x", "y", "missing"]);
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
      // Seed an old monolithic entry to verify cacheFeed removes it
      [STORAGE_KEYS.feedData]: REAL_FEED,
    });
    const { fetcher } = createMockFetcher(REAL_FEED);
    const feedManager = new FeedManager(adapter, fetcher);

    await feedManager.cacheFeed(REAL_FEED);

    // Written in one batched setMany and old monolithic blob removed
    expect(stats.setManyCalls).toBe(1);
    expect(store.has(STORAGE_KEYS.feedData)).toBe(false);
    expect(store.has(STORAGE_KEYS.hostBloom)).toBe(true);
    expect(store.has(STORAGE_KEYS.feedServices)).toBe(true);
    expect(typeof store.get(STORAGE_KEYS.hostIndex)).toBe("string");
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

  test("falls back cleanly to monolithic BonusVarsler_FeedData_v1 when buckets are absent", async () => {
    const { adapter } = createInstrumentedStorage({
      [STORAGE_KEYS.feedTime]: Date.now(),
      [STORAGE_KEYS.feedData]: REAL_FEED,
    });
    const { fetcher, getFetchCount } = createMockFetcher(REAL_FEED);
    const feedManager = new FeedManager(adapter, fetcher);

    const feed = await feedManager.getFeedForHost("komplett.no");
    expect(feed).not.toBeNull();
    expect(getFetchCount()).toBe(0);

    const match = findBestOffer(feed!, "komplett.no", ALL_SERVICE_IDS, feedManager.getServices());
    expect(match).not.toBeNull();
    expect(match!.merchant.name).toBe(REAL_FEED.merchants["www.komplett.no"]!.name);
  });

  test("falls back cleanly to monolithic BonusVarsler_FeedData_v1 on setMany-only adapters without getMany", async () => {
    const base = createInstrumentedStorage({
      [STORAGE_KEYS.feedTime]: Date.now(),
      [STORAGE_KEYS.feedData]: REAL_FEED,
    });
    const setManyOnlyAdapter: StorageAdapter = {
      get: (k, d) => base.adapter.get(k, d),
      set: (k, v) => base.adapter.set(k, v),
      remove: (keys) => base.adapter.remove(keys),
      setMany: (items) => base.adapter.setMany!(items),
    };
    const { fetcher, getFetchCount } = createMockFetcher(null);
    const feedManager = new FeedManager(setManyOnlyAdapter, fetcher);

    const feed = await feedManager.getFeedForHost("komplett.no");
    expect(feed).not.toBeNull();
    expect(getFetchCount()).toBe(0);

    const match = findBestOffer(feed!, "komplett.no", ALL_SERVICE_IDS, feedManager.getServices());
    expect(match).not.toBeNull();
    expect(match!.merchant.name).toBe(REAL_FEED.merchants["www.komplett.no"]!.name);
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

  test("failed setMany preserves legacy monolithic feedData instead of deleting it", async () => {
    const { adapter, store } = createInstrumentedStorage({
      [STORAGE_KEYS.feedData]: REAL_FEED,
    });
    const failingAdapter: StorageAdapter = {
      ...adapter,
      async setMany() {
        throw new Error("QUOTA_BYTES exceeded");
      },
    };
    const { fetcher } = createMockFetcher(REAL_FEED);
    const feedManager = new FeedManager(failingAdapter, fetcher);

    await feedManager.cacheFeed(REAL_FEED);
    expect(store.has(STORAGE_KEYS.feedData)).toBe(true);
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
    };
    const { fetcher } = createMockFetcher(REAL_FEED);
    const feedManager = new FeedManager(nonAtomicAdapter, fetcher);

    await feedManager.cacheFeed(REAL_FEED);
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

    // Full cache read makes exactly 2 reads (feedTime, feedData) and 0 shard reads
    readKeys.length = 0;
    const cached = await feedManager.getCachedFeed();
    expect(cached).not.toBeNull();
    expect(readKeys).toEqual([STORAGE_KEYS.feedTime, STORAGE_KEYS.feedData]);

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
    const { fetcher, getFetchCount } = createMockFetcher(REAL_FEED);
    const feedManager = new FeedManager(adapter, fetcher);
    await feedManager.cacheFeed(REAL_FEED);
    resetStats();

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
    await v1SeedManager.clearCache();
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

  test("single-writer serialization prevents post-check 304 interleavings with clearCache/V3 and rejects late 200 after V3", async () => {
    const base = createInstrumentedStorage();
    let pauseNextSetMany = false;
    let markSetManyPaused!: () => void;
    let setManyPaused = new Promise<void>((resolve) => {
      markSetManyPaused = resolve;
    });
    let releaseSetMany!: () => void;

    const pausableAdapter: StorageAdapter = {
      get: (k, d) => base.adapter.get(k, d),
      set: (k, v) => base.adapter.set(k, v),
      remove: (keys) => base.adapter.remove(keys),
      getMany: (keys) => base.adapter.getMany!(keys),
      async setMany(items) {
        if (pauseNextSetMany) {
          pauseNextSetMany = false;
          markSetManyPaused();
          await new Promise<void>((resolve) => {
            releaseSetMany = resolve;
          });
        }
        return base.adapter.setMany!(items);
      },
    };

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
    const v1Feed = makeFeed("V1");
    const v2Feed = makeFeed("V2");
    const v3Feed = makeFeed("V3");
    const staleTime = Date.now() - 49 * 60 * 60 * 1000;
    const bucketKey = getCandidateBucketKeys("komplett.no", DOMAIN_ALIASES)[0]!;

    const makeFetcher = (
      handler: (etag?: string) => Promise<{ notModified: true; etag: string | null } | { notModified: false; feed: FeedData; etag: string | null }>
    ): FetchAdapter => ({
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return v1Feed as T;
      },
      async fetchFeedConditional<T>(_url: string, etag?: string) {
        return (await handler(etag)) as never;
      },
      async checkUrlBlocked() {
        return false;
      },
    });

    // 1. Post-check interleaving: pause 304 commit right AFTER its generation check (inside setMany),
    //    then call clearCache() concurrently. Clear must wait and leave no fresh timestamp or buckets.
    const seedMgr = new FeedManager(
      pausableAdapter,
      makeFetcher(async () => ({ notModified: false, feed: v1Feed, etag: '"etag-v1"' }))
    );
    await seedMgr.getFeedForHost("komplett.no");
    base.store.set(STORAGE_KEYS.feedTime, staleTime);

    pauseNextSetMany = true;
    const refresh304Mgr = new FeedManager(
      pausableAdapter,
      makeFetcher(async () => ({ notModified: true, etag: 'W/"etag-v1"' }))
    );
    const pending304Clear = refresh304Mgr.getFeedForHost("komplett.no");
    await setManyPaused;

    const pendingClear = refresh304Mgr.clearCache();
    releaseSetMany();
    await Promise.all([pending304Clear, pendingClear]);

    expect(base.store.get(STORAGE_KEYS.feedTime)).toBeUndefined();
    expect(base.store.get(STORAGE_KEYS.feedEtag)).toBeUndefined();
    expect(base.store.get(bucketKey)).toBeUndefined();

    // 2. Post-check interleaving: pause 304 commit (carrying new validator W/"etag-v1") AFTER check,
    //    then install V3 concurrently. V1's validator must never attach to V3's buckets.
    await seedMgr.getFeedForHost("komplett.no");
    base.store.set(STORAGE_KEYS.feedTime, staleTime);

    setManyPaused = new Promise<void>((resolve) => {
      markSetManyPaused = resolve;
    });
    pauseNextSetMany = true;
    const pending304VsV3 = refresh304Mgr.getFeedForHost("komplett.no");
    await setManyPaused;

    const pendingV3Install = seedMgr.cacheFeed(v3Feed);
    releaseSetMany();
    await Promise.all([pending304VsV3, pendingV3Install]);

    expect(base.store.get(STORAGE_KEYS.feedEtag)).toBeNull();
    expect(
      (base.store.get(bucketKey) as Record<string, { name: string }>)["komplett.no"]?.name
    ).toBe("Komplett V3");

    // 3. S6: Late 200 (V2) arrives after V3 was installed while V2 was in flight.
    //    V2 must NOT overwrite V3's buckets, V3's ETag, or V3's 48-hour timestamp.
    await seedMgr.clearCache();
    await seedMgr.getFeedForHost("komplett.no");
    base.store.set(STORAGE_KEYS.feedTime, staleTime);

    let markV2Started!: () => void;
    const v2Started = new Promise<void>((resolve) => {
      markV2Started = resolve;
    });
    let resolveV2!: (res: { notModified: false; feed: FeedData; etag: string }) => void;

    const v2Mgr = new FeedManager(
      pausableAdapter,
      makeFetcher(() => {
        markV2Started();
        return new Promise((resolve) => {
          resolveV2 = resolve;
        });
      })
    );
    const v3Mgr = new FeedManager(
      pausableAdapter,
      makeFetcher(async () => ({ notModified: false, feed: v3Feed, etag: '"etag-v3"' }))
    );

    const v2InFlight = v2Mgr.getFeedForHost("komplett.no");
    await v2Started;

    // V3 installs first while V2's 200 request is still in flight
    await v3Mgr.getFeedForHost("komplett.no");
    const v3Time = base.store.get(STORAGE_KEYS.feedTime) as number;
    expect(base.store.get(STORAGE_KEYS.feedEtag)).toBe('"etag-v3"');

    // Now V2's late 200 arrives
    base.resetStats();
    resolveV2({ notModified: false, feed: v2Feed, etag: '"etag-v2"' });
    const v2CallerResult = await v2InFlight;

    expect(base.stats.setManyCalls).toBe(0);
    expect(base.store.get(STORAGE_KEYS.feedEtag)).toBe('"etag-v3"');
    expect(base.store.get(STORAGE_KEYS.feedTime)).toBe(v3Time);
    expect(
      (base.store.get(bucketKey) as Record<string, { name: string }>)["komplett.no"]?.name
    ).toBe("Komplett V3");
    expect(v2CallerResult?.merchants["komplett.no"]?.name).toBe("Komplett V3");

    // 4. S8: getFeed() reads freshness, data, and generation in one atomic batch and passes
    //    its captured generation to fetchFeed, so a concurrent V3 install is never overwritten.
    await seedMgr.clearCache();
    const seenGenerations: Array<number | undefined> = [];
    let markGetFeedStarted!: () => void;
    const getFeedStarted = new Promise<void>((resolve) => {
      markGetFeedStarted = resolve;
    });
    let resolveGetFeed!: (feed: FeedData) => void;

    const getFeedMgr = new FeedManager(pausableAdapter, {
      async fetchJSON<T>() {
        return null as T | null;
      },
      fetchFeed<T>(_url: string, _fallback?: string, generation?: number) {
        seenGenerations.push(generation);
        markGetFeedStarted();
        return new Promise<T | null>((resolve) => {
          resolveGetFeed = resolve as (feed: FeedData) => void;
        });
      },
      async checkUrlBlocked() {
        return false;
      },
    });

    const expectedGenBeforeFetch = base.store.get(STORAGE_KEYS.feedGeneration) as number;
    const pendingGetFeed = getFeedMgr.getFeed();
    await getFeedStarted;
    expect(seenGenerations).toEqual([expectedGenBeforeFetch]);

    // Install V3 while getFeed()'s V2 fetch is in flight
    await v3Mgr.getFeedForHost("komplett.no");
    const v3Timestamp = base.store.get(STORAGE_KEYS.feedTime) as number;

    base.resetStats();
    resolveGetFeed(v2Feed);
    const getFeedResult = await pendingGetFeed;

    expect(base.stats.setManyCalls).toBe(0);
    expect(base.store.get(STORAGE_KEYS.feedTime)).toBe(v3Timestamp);
    expect(getFeedResult?.merchants["komplett.no"]?.name).toBe("Komplett V3");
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

  test("setMany-only adapters without getMany retry split snapshots when generation changes mid-read", async () => {
    const base = createInstrumentedStorage();
    const v2Feed: FeedData = {
      services: { trumf: { id: "trumf", name: "Trumf" } },
      merchants: {
        "komplett.no": {
          hostName: "komplett.no",
          name: "Komplett V2",
          offers: [{ serviceId: "trumf", urlName: "komplett", cashbackDescription: "2%" }],
        },
      },
    };
    const v3Feed: FeedData = {
      services: { trumf: { id: "trumf", name: "Trumf" } },
      merchants: {
        "komplett.no": {
          hostName: "komplett.no",
          name: "Komplett V3",
          offers: [{ serviceId: "trumf", urlName: "komplett", cashbackDescription: "8%" }],
        },
      },
    };

    let triggerV3DuringSplitRead = true;
    let v3Installed!: Promise<unknown>;

    // Adapter has atomic setMany, but NO getMany (forces split get() reads)
    const setManyOnlyAdapter: StorageAdapter = {
      async get<T>(key: string, defaultValue: T): Promise<T> {
        const result = await base.adapter.get(key, defaultValue);
        // Simulate V3 installing right after an empty-cache getFeed() read feedTime (miss)
        // and before it finishes reading the rest of the split snapshot
        if (triggerV3DuringSplitRead && key === STORAGE_KEYS.feedTime) {
          triggerV3DuringSplitRead = false;
          v3Installed = v3Manager.getFeedForHost("komplett.no");
          await v3Installed;
        }
        return result;
      },
      set: (k, v) => base.adapter.set(k, v),
      remove: (keys) => base.adapter.remove(keys),
      setMany: (items) => base.adapter.setMany!(items),
    };

    const v3Manager = new FeedManager(setManyOnlyAdapter, {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return v3Feed as T;
      },
      async fetchFeedConditional<T>() {
        return { notModified: false, feed: v3Feed as T, etag: '"etag-v3"' };
      },
      async checkUrlBlocked() {
        return false;
      },
    });

    let v2FetchCalls = 0;
    const getFeedManager = new FeedManager(setManyOnlyAdapter, {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        v2FetchCalls++;
        return v2Feed as T;
      },
      async checkUrlBlocked() {
        return false;
      },
    });

    // Empty cache: getFeed() starts at gen 0, V3 installs mid-read (gen -> 1).
    // Seqlock detects genBefore (0) !== genAfter (1), retries, and sees fresh V3 without fetching V2.
    const result = await getFeedManager.getFeed();
    await v3Installed;

    expect(v2FetchCalls).toBe(0);
    expect(result?.merchants["komplett.no"]?.name).toBe("Komplett V3");
    expect(base.store.get(STORAGE_KEYS.feedEtag)).toBe('"etag-v3"');
    const bucketKey = getCandidateBucketKeys("komplett.no", DOMAIN_ALIASES)[0]!;
    expect(
      (base.store.get(bucketKey) as Record<string, { name: string }>)["komplett.no"]?.name
    ).toBe("Komplett V3");
  });

  test("post-conflict readFreshHostFeed retries split reads instead of mixing V3 services with V4 merchants", async () => {
    const base = createInstrumentedStorage();
    const makeVersionedFeed = (ver: string): FeedData => ({
      services: { trumf: { id: "trumf", name: `Trumf ${ver}` } },
      merchants: {
        "komplett.no": {
          hostName: "komplett.no",
          name: `Komplett ${ver}`,
          offers: [{ serviceId: "trumf", urlName: "komplett", cashbackDescription: "5%" }],
        },
      },
    });

    const v2Feed = makeVersionedFeed("V2");
    const v3Feed = makeVersionedFeed("V3");
    const v4Feed = makeVersionedFeed("V4");
    let triggerV4DuringRecovery = false;
    let v4Installed: Promise<unknown> | null = null;

    // Adapter has atomic setMany, but NO getMany (split reads)
    const setManyOnlyAdapter: StorageAdapter = {
      async get<T>(key: string, defaultValue: T): Promise<T> {
        const result = await base.adapter.get(key, defaultValue);
        // Install V4 right between reading V3's feedServices and reading the merchant bucket
        if (triggerV4DuringRecovery && key === STORAGE_KEYS.feedServices) {
          triggerV4DuringRecovery = false;
          v4Installed = v4Manager.cacheFeed(v4Feed);
          await v4Installed;
        }
        return result;
      },
      set: (k, v) => base.adapter.set(k, v),
      remove: (keys) => base.adapter.remove(keys),
      setMany: (items) => base.adapter.setMany!(items),
    };

    const v3Manager = new FeedManager(setManyOnlyAdapter, {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return v3Feed as T;
      },
      async fetchFeedConditional<T>() {
        return { notModified: false, feed: v3Feed as T, etag: '"etag-v3"' };
      },
      async checkUrlBlocked() {
        return false;
      },
    });
    const v4Manager = new FeedManager(setManyOnlyAdapter, {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return v4Feed as T;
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

    const v2Manager = new FeedManager(setManyOnlyAdapter, {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return v2Feed as T;
      },
      fetchFeedConditional<T>() {
        markV2Started();
        return new Promise((resolve) => {
          resolveV2 = resolve as (res: { notModified: false; feed: FeedData; etag: string }) => void;
        });
      },
      async checkUrlBlocked() {
        return false;
      },
    });

    // 1. Start V2 fetch on empty cache (gen 0)
    const v2InFlight = v2Manager.getFeedForHost("komplett.no");
    await v2Started;

    // 2. Install V3 while V2 is in flight (gen 0 -> 1)
    await v3Manager.getFeedForHost("komplett.no");

    // 3. Arm V4 install between V3 feedServices read and bucket read during post-conflict recovery
    triggerV4DuringRecovery = true;
    resolveV2({ notModified: false, feed: v2Feed, etag: '"etag-v2"' });
    const recovered = await v2InFlight;
    await v4Installed;

    // Caller must receive a coherent V4 feed (V4 services + V4 merchant), never V3 services + V4 merchant
    expect(recovered?.merchants["komplett.no"]?.name).toBe("Komplett V4");
    expect(recovered?.services?.trumf?.name).toBe("Trumf V4");
    expect(v2Manager.getServices().trumf?.name).toBe("Trumf V4");
  });

  test("warm Stage-2 prefetch on a setMany-only adapter never returns mixed V3 services + V4 merchant", async () => {
    const base = createInstrumentedStorage();
    const makeVersionedFeed = (ver: string): FeedData => ({
      services: { trumf: { id: "trumf", name: `Trumf ${ver}` } },
      merchants: {
        "komplett.no": {
          hostName: "komplett.no",
          name: `Komplett ${ver}`,
          offers: [{ serviceId: "trumf", urlName: "komplett", cashbackDescription: "5%" }],
        },
      },
    });

    const v3Feed = makeVersionedFeed("V3");
    const v4Feed = makeVersionedFeed("V4");
    let triggerV4BetweenReads = false;
    let v4Installed: Promise<unknown> | null = null;

    // Adapter has atomic setMany, but NO getMany (split reads)
    const setManyOnlyAdapter: StorageAdapter = {
      async get<T>(key: string, defaultValue: T): Promise<T> {
        const result = await base.adapter.get(key, defaultValue);
        if (triggerV4BetweenReads && key === STORAGE_KEYS.feedServices) {
          triggerV4BetweenReads = false;
          v4Installed = writerManager.cacheFeed(v4Feed);
          await v4Installed;
        }
        return result;
      },
      set: (k, v) => base.adapter.set(k, v),
      remove: (keys) => base.adapter.remove(keys),
      setMany: (items) => base.adapter.setMany!(items),
    };

    const dummyFetcher: FetchAdapter = {
      async fetchJSON<T>() {
        return null as T | null;
      },
      async fetchFeed<T>() {
        return null as T | null;
      },
      async checkUrlBlocked() {
        return false;
      },
    };

    const writerManager = new FeedManager(setManyOnlyAdapter, dummyFetcher);
    await writerManager.cacheFeed(v3Feed);

    // Stage 2 prefetch on a setMany-only adapter must leave feed keys unread
    const preloaded = await prefetchStage2Data(setManyOnlyAdapter, "komplett.no");
    const bucketKey = getCandidateBucketKeys("komplett.no", DOMAIN_ALIASES)[0]!;
    expect(STORAGE_KEYS.feedTime in preloaded).toBe(false);
    expect(STORAGE_KEYS.feedServices in preloaded).toBe(false);
    expect(bucketKey in preloaded).toBe(false);

    // Now arm the V4 hook immediately before getFeedForHost so the seqlock retry is exercised
    triggerV4BetweenReads = true;
    const readerManager = new FeedManager(setManyOnlyAdapter, dummyFetcher);
    const warmResult = await readerManager.getFeedForHost("komplett.no", preloaded);
    await v4Installed;

    expect(warmResult?.merchants["komplett.no"]?.name).toBe("Komplett V4");
    expect(warmResult?.services?.trumf?.name).toBe("Trumf V4");
    expect(readerManager.getServices().trumf?.name).toBe("Trumf V4");

    // Even if a caller passes a manually torn preload directly to getFeedForHost on a
    // split-read adapter, FeedManager must ignore it and read a coherent snapshot.
    const tornPreload: Record<string, unknown> = {
      [STORAGE_KEYS.feedTime]: Date.now(),
      [STORAGE_KEYS.feedServices]: v3Feed.services,
      [bucketKey]: base.store.get(bucketKey),
    };
    const reader2 = new FeedManager(setManyOnlyAdapter, dummyFetcher);
    const coherent = await reader2.getFeedForHost("komplett.no", tornPreload);
    expect(coherent?.merchants["komplett.no"]?.name).toBe("Komplett V4");
    expect(coherent?.services?.trumf?.name).toBe("Trumf V4");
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
    await fallbackManager.clearCache();
    await staleSeed.getFeedForHost("komplett.no");
    store.set(STORAGE_KEYS.feedTime, Date.now() - 49 * 60 * 60 * 1000);
    const staleResult = await fallbackManager.getFeedForHost("komplett.no");
    expect(staleResult?.merchants["komplett.no"]?.name).toBe("Komplett Fresh");
    expect(store.get(STORAGE_KEYS.feedEtag)).toBe('"remote"');
    const staleExpiresIn =
      (store.get(STORAGE_KEYS.feedTime) as number) + CONFIG.cacheDuration - Date.now();
    expect(staleExpiresIn).toBeLessThanOrEqual(CONFIG.fallbackCacheDuration);
    expect(staleExpiresIn).toBeGreaterThan(CONFIG.fallbackCacheDuration - 5_000);
    await fallbackManager.clearCache();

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
    await seedMgr.clearCache();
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
            await seed.clearCache();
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

  test("GMStorage.clearFeedCache propagates deleteValue/setValue rejections and storageSetMany settles all split writes", async () => {
    const originalGM = (globalThis as { GM?: unknown }).GM;
    const gmMap = new Map<string, unknown>([
      [STORAGE_KEYS.feedData, { merchants: {} }],
      [STORAGE_KEYS.feedGeneration, 2],
    ]);
    let failDeleteKey: string | null = STORAGE_KEYS.feedData;
    let failSetGen = false;

    (globalThis as { GM?: unknown }).GM = {
      async getValue(key: string, def: unknown) {
        return gmMap.has(key) ? gmMap.get(key) : def;
      },
      async setValue(key: string, value: unknown) {
        if (failSetGen && key === STORAGE_KEYS.feedGeneration) {
          throw new Error("GM setValue failed");
        }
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

      // A failed generation read propagates before anything is deleted (no reset to 0)
      const realGetValue = (globalThis as { GM: { getValue: unknown } }).GM.getValue;
      (globalThis as { GM: { getValue: unknown } }).GM.getValue = async () => {
        throw new Error("GM getValue failed");
      };
      await expect(gm.clearFeedCache()).rejects.toThrow("GM getValue failed");
      expect(gmMap.has(STORAGE_KEYS.feedData)).toBe(true);
      expect(gmMap.get(STORAGE_KEYS.feedGeneration)).toBe(2);
      (globalThis as { GM: { getValue: unknown } }).GM.getValue = realGetValue;

      await expect(gm.clearFeedCache()).rejects.toThrow("GM deleteValue failed");
      expect(gmMap.get(STORAGE_KEYS.feedGeneration)).toBe(2);

      failDeleteKey = null;
      failSetGen = true;
      await expect(gm.clearFeedCache()).rejects.toThrow("GM setValue failed");
      expect(gmMap.get(STORAGE_KEYS.feedGeneration)).toBe(2);

      failSetGen = false;
      expect(await gm.clearFeedCache()).toBe(3);
      expect(gmMap.get(STORAGE_KEYS.feedGeneration)).toBe(3);
    } finally {
      if (originalGM === undefined) {
        delete (globalThis as { GM?: unknown }).GM;
      } else {
        (globalThis as { GM?: unknown }).GM = originalGM;
      }
    }

    // storageSetMany waits for slower sibling writes to settle before propagating rejection
    let slowWriteSettled = false;
    const splitAdapter: StorageAdapter = {
      async get<T>(_k: string, d: T) {
        return d;
      },
      async set(key: string) {
        if (key === "failKey") {
          throw new Error("split write failed");
        }
        await new Promise((r) => setTimeout(r, 15));
        slowWriteSettled = true;
      },
      async remove() {},
    };
    await expect(storageSetMany(splitAdapter, { failKey: 1, slowKey: 2 })).rejects.toThrow(
      "split write failed"
    );
    expect(slowWriteSettled).toBe(true);

    // ...including when the adapter throws synchronously after an earlier write started
    slowWriteSettled = false;
    const syncThrowAdapter: StorageAdapter = {
      ...splitAdapter,
      set(key: string) {
        if (key === "failKey") {
          throw new Error("sync write failed");
        }
        return new Promise<void>((r) =>
          setTimeout(() => {
            slowWriteSettled = true;
            r();
          }, 15)
        );
      },
    };
    await expect(storageSetMany(syncThrowAdapter, { slowKey: 2, failKey: 1 })).rejects.toThrow(
      "sync write failed"
    );
    expect(slowWriteSettled).toBe(true);
  });
});
