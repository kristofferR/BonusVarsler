/**
 * Feed management
 * Handles feed caching, sharding, validation, and fetching
 */

import type { StorageAdapter } from "../storage/types.js";
import {
  normalizeFeedGeneration,
  storageClearFeedCache,
  storageCommitFeedCache,
  storageGetMany,
  supportsAtomicBatch,
} from "../storage/types.js";
import type { FetchAdapter } from "../network/types.js";
import {
  ALL_FEED_BUCKET_KEYS,
  ALL_FEED_CACHE_KEYS,
  CONFIG,
  FEED_BUCKET_COUNT,
  STORAGE_KEYS,
  getFeedBucketKey,
} from "../config/constants.js";
import { DOMAIN_ALIASES } from "../config/domain-aliases.js";
import type { Service, ServiceRegistry } from "../config/services.js";
import { SERVICES_FALLBACK, mergeServices } from "../config/services.js";
import {
  bucketIndexForHost,
  buildHostBloom,
  getCandidateBucketIndices,
  getCandidateBucketKeys,
} from "./host-filter.js";
import { checkHostIndexValue } from "./page-gate.js";
export { checkHostIndexValue };

/**
 * Merchant offer from a specific service
 */
export interface MerchantOffer {
  serviceId: string;
  urlName: string;
  cashbackDescription: string;
  cashbackDetails?: CashbackDetail[];
  code?: string; // For code-based services (e.g., DNB)
  clickthroughUrl?: string;
  matchPathPrefix?: string;
  matchPathCaseSensitive?: boolean;
}

/**
 * Detailed cashback rate information
 */
export interface CashbackDetail {
  value: number;
  type: string;
  description: string;
}

/**
 * Merchant data in the feed
 */
export interface Merchant {
  hostName: string;
  name: string;
  offers?: MerchantOffer[];
  // Legacy format fields
  urlName?: string;
  cashbackDescription?: string;
}

/**
 * Feed data structure
 */
export interface FeedData {
  services?: Record<string, Partial<Service>>;
  merchants: Record<string, Merchant>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate feed data structure
 */
export function isValidFeed(feed: unknown): feed is FeedData {
  return (
    feed !== null &&
    typeof feed === "object" &&
    "merchants" in feed &&
    isPlainObject((feed as FeedData).merchants)
  );
}

/**
 * Check if feed is in unified format (has services and offers arrays)
 */
export function isUnifiedFeedFormat(feed: FeedData): boolean {
  return feed.services !== undefined && typeof feed.services === "object";
}

/**
 * Serialize merchant hosts into a compact newline-delimited index string.
 * Bookended with "\n" so exact host checks can use substring search without Set allocation.
 */
export function serializeHostIndex(hosts: Iterable<string>): string {
  const hostList = Array.isArray(hosts) ? hosts : Array.from(hosts);
  return `\n${hostList.join("\n")}\n`;
}

/**
 * Partition merchants across FEED_BUCKET_COUNT buckets keyed by www-stripped host.
 * Original merchant keys are preserved intact inside each bucket.
 */
export function partitionMerchantsByBucket(
  merchants: Record<string, Merchant>
): Record<string, Merchant>[] {
  const buckets: Record<string, Merchant>[] = Array.from(
    { length: FEED_BUCKET_COUNT },
    () => ({})
  );
  for (const [hostKey, merchant] of Object.entries(merchants)) {
    const bucketIdx = bucketIndexForHost(hostKey);
    buckets[bucketIdx]![hostKey] = merchant;
  }
  return buckets;
}

/**
 * Feed manager class
 */
export class FeedManager {
  private storage: StorageAdapter;
  private fetcher: FetchAdapter;
  private services: ServiceRegistry = { ...SERVICES_FALLBACK };

  constructor(storage: StorageAdapter, fetcher: FetchAdapter) {
    this.storage = storage;
    this.fetcher = fetcher;
  }

  /**
   * Get the service registry (merged from feed and fallback)
   */
  getServices(): ServiceRegistry {
    return this.services;
  }

  /**
   * Read a generation-consistent feed snapshot.
   * Uses a single native batched read when getMany is available; falls back to a bounded
   * generation seqlock (read generation before and after data, retry if it changed) for
   * adapters whose reads are split across independent get() calls.
   */
  private async readConsistentSnapshot(keys: string[]): Promise<{
    values: Record<string, unknown>;
    generation: number;
  }> {
    if (typeof this.storage.getMany === "function") {
      const values = await this.storage.getMany([STORAGE_KEYS.feedGeneration, ...keys]);
      return {
        values,
        generation: normalizeFeedGeneration(values[STORAGE_KEYS.feedGeneration]),
      };
    }

    const MAX_SNAPSHOT_RETRIES = 4;
    let lastGen = 0;
    for (let attempt = 0; attempt < MAX_SNAPSHOT_RETRIES; attempt++) {
      const genBefore = normalizeFeedGeneration(
        await this.storage.get<unknown>(STORAGE_KEYS.feedGeneration, 0)
      );
      const values = await storageGetMany(this.storage, keys);
      const genAfter = normalizeFeedGeneration(
        await this.storage.get<unknown>(STORAGE_KEYS.feedGeneration, 0)
      );
      if (genBefore === genAfter) {
        return { values, generation: genBefore };
      }
      lastGen = genBefore;
    }
    // Contention persisted across retries: discard potentially torn values and return the
    // older observed generation so no subsequent commit can overwrite a newer writer.
    return { values: {}, generation: lastGen };
  }

  private async readCachedFeedWithGeneration(): Promise<{
    feed: FeedData | null;
    generation: number;
  }> {
    if (supportsAtomicBatch(this.storage)) {
      // Read generation, freshness, sharded buckets, and legacy fallback consistently so
      // callers can never observe a miss from an older generation and attach a newer one.
      const { values: snapshot, generation } = await this.readConsistentSnapshot([
        STORAGE_KEYS.feedTime,
        STORAGE_KEYS.feedServices,
        ...ALL_FEED_BUCKET_KEYS,
        STORAGE_KEYS.feedData,
      ]);
      const storedTime = snapshot[STORAGE_KEYS.feedTime];
      if (
        typeof storedTime !== "number" ||
        storedTime <= 0 ||
        Date.now() - storedTime >= CONFIG.cacheDuration
      ) {
        return { feed: null, generation };
      }

      const hasAllBuckets = ALL_FEED_BUCKET_KEYS.every((key) => isPlainObject(snapshot[key]));
      if (hasAllBuckets) {
        const merchants: Record<string, Merchant> = {};
        for (const key of ALL_FEED_BUCKET_KEYS) {
          Object.assign(merchants, snapshot[key] as Record<string, Merchant>);
        }
        const rawServices = snapshot[STORAGE_KEYS.feedServices];
        const services = isPlainObject(rawServices)
          ? (rawServices as Record<string, Partial<Service>>)
          : undefined;
        if (services) {
          this.services = mergeServices(services, SERVICES_FALLBACK);
        }
        return { feed: { services: services ?? {}, merchants }, generation };
      }

      const storedData = snapshot[STORAGE_KEYS.feedData];
      if (isValidFeed(storedData)) {
        this.updateServicesFromFeed(storedData);
        return { feed: storedData, generation };
      }
      return { feed: null, generation };
    }

    // Monolithic feed cache (primary path on non-atomic adapters like GMStorage)
    const storedTime = await this.storage.get<number | null>(STORAGE_KEYS.feedTime, null);
    if (typeof storedTime !== "number" || storedTime <= 0) {
      return { feed: null, generation: 0 };
    }

    if (Date.now() - storedTime >= CONFIG.cacheDuration) {
      return { feed: null, generation: 0 };
    }

    const storedData = await this.storage.get<FeedData | null>(STORAGE_KEYS.feedData, null);
    if (isValidFeed(storedData)) {
      this.updateServicesFromFeed(storedData);
      return { feed: storedData, generation: 0 };
    }
    return { feed: null, generation: 0 };
  }

  /**
   * Get cached feed from storage (supports both sharded buckets and legacy monolithic cache)
   */
  async getCachedFeed(): Promise<FeedData | null> {
    const { feed } = await this.readCachedFeedWithGeneration();
    return feed;
  }

  private extractHostFeedFromBatch(
    values: Record<string, unknown>,
    isAtomic: boolean,
    bucketKeys: readonly string[]
  ): FeedData | null {
    if (isAtomic && bucketKeys.every((key) => isPlainObject(values[key]))) {
      const merchants: Record<string, Merchant> =
        bucketKeys.length === 1
          ? (values[bucketKeys[0]!] as Record<string, Merchant>)
          : Object.assign(
              {},
              ...bucketKeys.map((key) => values[key] as Record<string, Merchant>)
            );

      const rawServices = values[STORAGE_KEYS.feedServices];
      const services = isPlainObject(rawServices)
        ? (rawServices as Record<string, Partial<Service>>)
        : undefined;
      return { services: services ?? {}, merchants };
    }

    const storedData = values[STORAGE_KEYS.feedData];
    if (isValidFeed(storedData)) {
      return storedData;
    }
    return null;
  }

  private async readCachedHostFeed(
    currentHost: string,
    preloaded?: Record<string, unknown>
  ): Promise<FeedData | null> {
    if (supportsAtomicBatch(this.storage)) {
      const bucketKeys = getCandidateBucketKeys(currentHost, DOMAIN_ALIASES);
      const neededKeys = [STORAGE_KEYS.feedServices, ...bucketKeys];
      const hasNativeBatchRead = typeof this.storage.getMany === "function";
      const missingKeys =
        hasNativeBatchRead && preloaded
          ? neededKeys.filter((key) => !(key in preloaded))
          : neededKeys;
      const source =
        missingKeys.length === 0
          ? preloaded!
          : (await this.readConsistentSnapshot(neededKeys)).values;

      if (bucketKeys.every((key) => isPlainObject(source[key]))) {
        const merchants: Record<string, Merchant> =
          bucketKeys.length === 1
            ? (source[bucketKeys[0]!] as Record<string, Merchant>)
            : Object.assign(
                {},
                ...bucketKeys.map((key) => source[key] as Record<string, Merchant>)
              );

        const rawServices = source[STORAGE_KEYS.feedServices];
        const services = isPlainObject(rawServices)
          ? (rawServices as Record<string, Partial<Service>>)
          : undefined;
        if (services) {
          this.services = mergeServices(services, SERVICES_FALLBACK);
        }
        return { services: services ?? {}, merchants };
      }
    }

    // Monolithic feed cache (primary on GMStorage, fallback on upgraded extension installs)
    const storedData =
      preloaded && STORAGE_KEYS.feedData in preloaded
        ? preloaded[STORAGE_KEYS.feedData]
        : await this.storage.get<FeedData | null>(STORAGE_KEYS.feedData, null);
    if (isValidFeed(storedData)) {
      this.updateServicesFromFeed(storedData);
      return storedData;
    }
    return null;
  }

  /**
   * Get only the relevant merchant bucket(s) for currentHost (from preloaded/sharded cache,
   * legacy monolithic fallback, or a fresh/conditional network fetch).
   */
  async getFeedForHost(
    currentHost: string,
    preloaded?: Record<string, unknown>
  ): Promise<FeedData | null> {
    const isAtomic = supportsAtomicBatch(this.storage);
    const hasNativeBatchRead = typeof this.storage.getMany === "function";

    // On adapters with native batched reads (e.g. ExtensionStorage), preloaded feed keys
    // come from one atomic storage.getMany call. On split-read adapters with atomic writes,
    // skip the unverified preload fast path so freshness, services, and buckets are read
    // together through the generation seqlock.
    if (!isAtomic || hasNativeBatchRead) {
      const storedTime =
        preloaded && STORAGE_KEYS.feedTime in preloaded
          ? preloaded[STORAGE_KEYS.feedTime]
          : await this.storage.get<number | null>(STORAGE_KEYS.feedTime, null);

      const hasStoredTime = typeof storedTime === "number" && storedTime > 0;
      const isFresh = hasStoredTime && Date.now() - storedTime < CONFIG.cacheDuration;

      if (isFresh) {
        const cached = await this.readCachedHostFeed(currentHost, preloaded);
        if (cached) {
          return cached;
        }
      }
    }

    // Cache expired, missing, or unverified split-read: capture generation + candidate
    // snapshot consistently before deciding whether to return fresh cache or fetch.
    const hasConditionalFetch = typeof this.fetcher.fetchFeedConditional === "function";

    if (isAtomic || hasConditionalFetch) {
      const bucketKeys = isAtomic ? getCandidateBucketKeys(currentHost, DOMAIN_ALIASES) : [];
      const dataKeys = isAtomic
        ? [STORAGE_KEYS.feedServices, ...bucketKeys]
        : [STORAGE_KEYS.feedData];

      // Read generation, validator, and candidate data consistently (one native batch when
      // getMany exists, or a generation seqlock for split reads), never pairing a fresh
      // ETag with older preloaded buckets written before another tab refreshed.
      // Split-read atomic adapters skipped readCachedHostFeed above, so include the legacy
      // monolithic blob key in the same seqlock snapshot as a fallback when shards are absent.
      const snapshotKeys =
        isAtomic && !hasNativeBatchRead
          ? [STORAGE_KEYS.feedTime, STORAGE_KEYS.feedEtag, ...dataKeys, STORAGE_KEYS.feedData]
          : [STORAGE_KEYS.feedTime, STORAGE_KEYS.feedEtag, ...dataKeys];
      const { values: snapshot, generation: capturedGeneration } =
        await this.readConsistentSnapshot(snapshotKeys);
      const snapshotFeed = this.extractHostFeedFromBatch(snapshot, isAtomic, bucketKeys);
      const latestTime = snapshot[STORAGE_KEYS.feedTime];

      // Another tab may have finished refreshing while we waited; reuse it directly.
      if (
        snapshotFeed &&
        typeof latestTime === "number" &&
        latestTime > 0 &&
        Date.now() - latestTime < CONFIG.cacheDuration
      ) {
        this.updateServicesFromFeed(snapshotFeed);
        return snapshotFeed;
      }

      if (hasConditionalFetch) {
        let staleCached: FeedData | null = null;
        let storedEtag: string | undefined;
        const rawEtag = snapshot[STORAGE_KEYS.feedEtag];
        if (snapshotFeed && typeof rawEtag === "string" && rawEtag.trim().length > 0) {
          staleCached = snapshotFeed;
          storedEtag = rawEtag.trim();
        }

        const conditional = await this.fetcher.fetchFeedConditional!<FeedData>(
          CONFIG.feedUrl,
          storedEtag,
          capturedGeneration
        );
        if (conditional?.notModified && staleCached && storedEtag) {
          const refreshItems: Record<string, unknown> = {
            [STORAGE_KEYS.feedTime]: Date.now(),
          };
          const responseEtag =
            typeof conditional.etag === "string" && conditional.etag.trim().length > 0
              ? conditional.etag.trim()
              : null;
          if (responseEtag && responseEtag !== storedEtag) {
            refreshItems[STORAGE_KEYS.feedEtag] = responseEtag;
          }

          let outcome: "committed" | "conflict" | "error" = "error";
          let conflictGeneration = capturedGeneration;
          try {
            const commit = await storageCommitFeedCache(
              this.storage,
              STORAGE_KEYS.feedGeneration,
              capturedGeneration,
              refreshItems
            );
            outcome = commit.committed ? "committed" : "conflict";
            conflictGeneration = commit.generation;
          } catch {
            outcome = "error";
          }

          if (outcome === "error") {
            // The commit outcome is unknown (e.g. a clear raced it). Keep the captured feed only
            // if the persisted generation is readable and still matches; otherwise treat it as a
            // conflict. ExtensionStorage/GMStorage reads swallow failures as "absent", so require
            // a present value: any feed cached with an ETag was committed with a generation.
            const genValues = await storageGetMany(this.storage, [STORAGE_KEYS.feedGeneration]);
            const persistedGen = genValues[STORAGE_KEYS.feedGeneration];
            if (persistedGen === undefined || persistedGen === null) {
              outcome = "conflict";
            } else {
              conflictGeneration = normalizeFeedGeneration(persistedGen);
              if (conflictGeneration !== capturedGeneration) {
                outcome = "conflict";
              }
            }
          }

          if (outcome !== "committed") {
            const newer = await this.readFreshHostFeed(isAtomic, bucketKeys, dataKeys);
            if (newer) {
              return newer;
            }
            if (outcome === "conflict") {
              // Cache was cleared while the 304 was in flight; discard the invalidated entry
              // and fetch once unconditionally against the new generation.
              const retry = await this.fetcher.fetchFeedConditional!<FeedData>(
                CONFIG.feedUrl,
                undefined,
                conflictGeneration
              );
              if (retry && !retry.notModified && isValidFeed(retry.feed)) {
                if (retry.fromFallback) {
                  // Display-only: the conflict may come from a newer remote feed that the read
                  // above failed to see, and caching the packaged copy would replace it.
                  const fresher = await this.readFreshHostFeed(isAtomic, bucketKeys, dataKeys);
                  if (fresher) {
                    return fresher;
                  }
                  this.updateServicesFromFeed(retry.feed);
                  return retry.feed;
                }
                return this.storeAndSliceFeed(
                  currentHost,
                  retry.feed,
                  retry.etag,
                  conflictGeneration,
                  isAtomic,
                  bucketKeys,
                  dataKeys
                );
              }
              return null;
            }
          }

          this.updateServicesFromFeed(staleCached);
          return staleCached;
        }

        if (conditional && !conditional.notModified && isValidFeed(conditional.feed)) {
          if (conditional.fromFallback) {
            return this.useFallbackFeed(
              currentHost,
              conditional.feed,
              snapshotFeed,
              capturedGeneration,
              isAtomic,
              bucketKeys,
              dataKeys
            );
          }
          return this.storeAndSliceFeed(
            currentHost,
            conditional.feed,
            conditional.etag,
            capturedGeneration,
            isAtomic,
            bucketKeys,
            dataKeys
          );
        }
        return null;
      }

      const feed = await this.fetcher.fetchFeed<FeedData>(
        CONFIG.feedUrl,
        undefined,
        capturedGeneration
      );
      if (feed && isValidFeed(feed)) {
        return this.storeAndSliceFeed(
          currentHost,
          feed,
          null,
          capturedGeneration,
          isAtomic,
          bucketKeys,
          dataKeys
        );
      }
      return null;
    }

    // Standard monolithic fetch on non-atomic adapters without conditional ETag (e.g. GMStorage)
    const feed = await this.fetcher.fetchFeed<FeedData>(CONFIG.feedUrl);
    if (feed && isValidFeed(feed)) {
      await this.cacheMonolithicFeed(feed);
      return feed;
    }

    return null;
  }

  private async readFreshHostFeed(
    isAtomic: boolean,
    bucketKeys: readonly string[],
    dataKeys: readonly string[]
  ): Promise<FeedData | null> {
    const { values: current } = await this.readConsistentSnapshot([
      STORAGE_KEYS.feedTime,
      ...dataKeys,
    ]);
    const currentTime = current[STORAGE_KEYS.feedTime];
    if (
      typeof currentTime === "number" &&
      currentTime > 0 &&
      Date.now() - currentTime < CONFIG.cacheDuration
    ) {
      const newerFeed = this.extractHostFeedFromBatch(current, isAtomic, bucketKeys);
      if (newerFeed) {
        this.updateServicesFromFeed(newerFeed);
        return newerFeed;
      }
    }
    return null;
  }

  /**
   * GitHub was unreachable and the worker returned the packaged feed. Cache the result for
   * CONFIG.fallbackCacheDuration so later pages don't each wait out the retry backoff: keep the
   * stale remote feed when there is one (migration clears the cache on every upgrade, so it is
   * always newer than the packaged copy), otherwise cache the packaged feed. Both commits are
   * generation-checked, so neither can overwrite a feed another tab just fetched or revive a
   * cleared cache.
   */
  private async useFallbackFeed(
    currentHost: string,
    packaged: FeedData,
    staleFeed: FeedData | null,
    expectedGeneration: number,
    isAtomic: boolean,
    bucketKeys: readonly string[],
    dataKeys: readonly string[]
  ): Promise<FeedData> {
    // Backdate feedTime so the entry counts as fresh for fallbackCacheDuration only
    const feedTime = Date.now() - CONFIG.cacheDuration + CONFIG.fallbackCacheDuration;

    if (!staleFeed) {
      return this.storeAndSliceFeed(
        currentHost,
        packaged,
        null,
        expectedGeneration,
        isAtomic,
        bucketKeys,
        dataKeys,
        feedTime
      );
    }

    let committed = false;
    try {
      const commit = await storageCommitFeedCache(
        this.storage,
        STORAGE_KEYS.feedGeneration,
        expectedGeneration,
        { [STORAGE_KEYS.feedTime]: feedTime }
      );
      committed = commit.committed;
    } catch {
      // Unknown outcome: handled like a conflict below
    }
    if (committed) {
      this.updateServicesFromFeed(staleFeed);
      return staleFeed;
    }

    // The stale feed may have been cleared meanwhile; never show it then
    const newer = await this.readFreshHostFeed(isAtomic, bucketKeys, dataKeys);
    if (newer) {
      return newer;
    }
    this.updateServicesFromFeed(packaged);
    return packaged;
  }

  private async storeAndSliceFeed(
    currentHost: string,
    feed: FeedData,
    etag: string | null,
    expectedGeneration: number | null,
    isAtomic: boolean,
    bucketKeys: readonly string[],
    dataKeys: readonly string[],
    feedTime = Date.now()
  ): Promise<FeedData> {
    if (isAtomic) {
      const buckets = partitionMerchantsByBucket(feed.merchants);
      const status = await this.commitShardedFeed(
        feed,
        buckets,
        etag,
        expectedGeneration,
        feedTime
      );

      if (status !== "committed") {
        const newer = await this.readFreshHostFeed(isAtomic, bucketKeys, dataKeys);
        if (newer) {
          return newer;
        }
        this.updateServicesFromFeed(feed);
      }

      const bucketIndices = getCandidateBucketIndices(currentHost, DOMAIN_ALIASES);
      const merchants: Record<string, Merchant> =
        bucketIndices.length === 1
          ? buckets[bucketIndices[0]!]!
          : Object.assign({}, ...bucketIndices.map((idx) => buckets[idx]!));

      return { services: feed.services, merchants };
    }

    // Non-atomic adapter with conditional fetch: serialize monolithic commit with generation check
    const normalizedEtag = typeof etag === "string" && etag.trim().length > 0 ? etag.trim() : null;
    const hosts = feed.merchants ? Object.keys(feed.merchants) : [];
    let status: "committed" | "conflict" | "error" = "error";
    try {
      const result = await storageCommitFeedCache(
        this.storage,
        STORAGE_KEYS.feedGeneration,
        expectedGeneration,
        {
          [STORAGE_KEYS.feedData]: feed,
          [STORAGE_KEYS.feedTime]: feedTime,
          [STORAGE_KEYS.hostIndex]: serializeHostIndex(hosts),
          [STORAGE_KEYS.feedEtag]: normalizedEtag,
        }
      );
      status = result.committed ? "committed" : "conflict";
    } catch {
      status = "error";
    }

    if (status !== "committed") {
      const newer = await this.readFreshHostFeed(false, [], dataKeys);
      if (newer) {
        return newer;
      }
    }
    this.updateServicesFromFeed(feed);
    return feed;
  }

  /**
   * Clear all persisted feed cache keys through the same single writer used for commits,
   * advancing the cache generation so in-flight refreshes cannot revive cleared data.
   */
  async clearCache(): Promise<void> {
    await storageClearFeedCache(this.storage, STORAGE_KEYS.feedGeneration, [...ALL_FEED_CACHE_KEYS]);
  }

  /**
   * Cache feed data to storage.
   * Uses 32 host-sharded buckets + Bloom filter + services map only when the adapter
   * supports atomic batch writes (setMany); otherwise keeps the feed monolithic so
   * interleaved refreshes cannot mix keys from different feed versions.
   */
  async cacheFeed(data: FeedData): Promise<void> {
    if (supportsAtomicBatch(this.storage)) {
      const buckets = partitionMerchantsByBucket(data.merchants ?? {});
      const status = await this.commitShardedFeed(data, buckets, null, null);
      if (status !== "committed") {
        this.updateServicesFromFeed(data);
      }
    } else {
      await this.cacheMonolithicFeed(data);
    }
  }

  private async commitShardedFeed(
    data: FeedData,
    buckets: Record<string, Merchant>[],
    etag: string | null = null,
    expectedGeneration: number | null = null,
    feedTime = Date.now()
  ): Promise<"committed" | "conflict" | "error"> {
    if (!supportsAtomicBatch(this.storage)) {
      await this.cacheMonolithicFeed(data);
      return "committed";
    }
    try {
      const hosts = data.merchants ? Object.keys(data.merchants) : [];
      const normalizedEtag = typeof etag === "string" && etag.trim().length > 0 ? etag.trim() : null;
      const items: Record<string, unknown> = {
        [STORAGE_KEYS.feedTime]: feedTime,
        [STORAGE_KEYS.feedServices]: data.services ?? {},
        [STORAGE_KEYS.hostBloom]: buildHostBloom(hosts),
        [STORAGE_KEYS.hostIndex]: serializeHostIndex(hosts),
        [STORAGE_KEYS.feedEtag]: normalizedEtag,
      };
      for (let i = 0; i < FEED_BUCKET_COUNT; i++) {
        items[getFeedBucketKey(i)] = buckets[i]!;
      }

      const result = await storageCommitFeedCache(
        this.storage,
        STORAGE_KEYS.feedGeneration,
        expectedGeneration,
        items,
        [STORAGE_KEYS.feedData]
      );
      if (result.committed) {
        this.updateServicesFromFeed(data);
        return "committed";
      }
      return "conflict";
    } catch {
      // Storage full or unavailable: keep failure distinct from a successful commit
      return "error";
    }
  }

  private async cacheMonolithicFeed(data: FeedData): Promise<void> {
    this.updateServicesFromFeed(data);
    try {
      await this.storage.set(STORAGE_KEYS.feedData, data);
      await this.storage.set(STORAGE_KEYS.feedTime, Date.now());
      if (data.merchants) {
        await this.storage.set(
          STORAGE_KEYS.hostIndex,
          serializeHostIndex(Object.keys(data.merchants))
        );
      }
    } catch {
      // Storage full or unavailable, continue without caching
    }
  }

  /**
   * Update service registry from feed data
   */
  private updateServicesFromFeed(feed: FeedData): void {
    if (feed.services) {
      this.services = mergeServices(feed.services, SERVICES_FALLBACK);
    }
  }

  /**
   * Get full feed (from cache or fetch) without pinning it in memory long-term
   */
  async getFeed(): Promise<FeedData | null> {
    const { feed: cached, generation: capturedGeneration } =
      await this.readCachedFeedWithGeneration();
    if (cached) {
      return cached;
    }

    const isAtomic = supportsAtomicBatch(this.storage);
    const feed = await this.fetcher.fetchFeed<FeedData>(
      CONFIG.feedUrl,
      undefined,
      isAtomic ? capturedGeneration : undefined
    );
    if (feed && isValidFeed(feed)) {
      if (isAtomic) {
        const buckets = partitionMerchantsByBucket(feed.merchants ?? {});
        const status = await this.commitShardedFeed(feed, buckets, null, capturedGeneration);
        if (status !== "committed") {
          const newer = await this.getCachedFeed();
          if (newer) {
            return newer;
          }
          this.updateServicesFromFeed(feed);
        }
      } else {
        await this.cacheMonolithicFeed(feed);
      }
      return feed;
    }

    return null;
  }
}

/**
 * Check if a host is in the cached host index (fast lookup).
 * Returns null when there is no usable index.
 */
export async function isKnownMerchantHost(
  storage: StorageAdapter,
  currentHost: string,
  domainAliases: Record<string, string>
): Promise<boolean | null> {
  const hostIndex = await storage.get<unknown>(STORAGE_KEYS.hostIndex, null);
  return checkHostIndexValue(hostIndex, currentHost, domainAliases);
}
