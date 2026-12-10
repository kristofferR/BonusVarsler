import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import {
  ALL_FEED_BUCKET_KEYS,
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
  };

  const resetStats = () => {
    stats.getCalls = 0;
    stats.getManyCalls = 0;
    stats.setCalls = 0;
    stats.setManyCalls = 0;
    stats.removeCalls = 0;
    stats.bytesRead = 0;
    stats.removedKeys = [];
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
  test("options.js storage keys stay in sync with constants.ts", () => {
    const optionsSource = fs.readFileSync(path.join(ROOT, "options.js"), "utf8");
    expect(optionsSource).toContain(STORAGE_KEYS.feedServices);
    expect(optionsSource).toContain(STORAGE_KEYS.hostBloom);
    expect(optionsSource).toContain(STORAGE_KEYS.feedBucketPrefix);
    expect(optionsSource).toContain("browser.storage.local.remove([");
    expect(optionsSource).toContain("createDocumentFragment");
    expect(optionsSource).not.toContain("new RegExp");
  });
});
