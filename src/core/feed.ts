/**
 * Feed management
 * Handles feed caching, sharding, validation, and fetching
 */

import type { ShardedStorageAdapter, StorageAdapter } from "../storage/types.js";
import { isShardedStorage, normalizeFeedGeneration } from "../storage/types.js";
import type { FetchAdapter } from "../network/types.js";
import {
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
 * Whether a stored feed timestamp is younger than the cache duration
 */
function isFreshFeedTime(value: unknown): boolean {
  return typeof value === "number" && value > 0 && Date.now() - value < CONFIG.cacheDuration;
}

/**
 * Feed manager.
 *
 * The extension (sharded storage plus conditional fetch through the background worker)
 * keeps the feed in host-hashed buckets and refreshes it with ETags; every cache write goes
 * through the worker's generation-checked commit. The userscript keeps one monolithic feed.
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
   * Get only the relevant merchant bucket(s) for currentHost (the whole feed on the
   * userscript), from cache or the network.
   */
  async getFeedForHost(
    currentHost: string,
    preloaded?: Record<string, unknown>
  ): Promise<FeedData | null> {
    if (isShardedStorage(this.storage) && this.fetcher.fetchFeedConditional) {
      return this.getShardedFeedForHost(this.storage, currentHost, preloaded);
    }
    return this.getMonolithicFeed(preloaded);
  }

  private async getMonolithicFeed(preloaded?: Record<string, unknown>): Promise<FeedData | null> {
    const storedTime =
      preloaded && STORAGE_KEYS.feedTime in preloaded
        ? preloaded[STORAGE_KEYS.feedTime]
        : await this.storage.get<number | null>(STORAGE_KEYS.feedTime, null);
    if (isFreshFeedTime(storedTime)) {
      const storedData =
        preloaded && STORAGE_KEYS.feedData in preloaded
          ? preloaded[STORAGE_KEYS.feedData]
          : await this.storage.get<FeedData | null>(STORAGE_KEYS.feedData, null);
      if (isValidFeed(storedData)) {
        this.updateServicesFromFeed(storedData);
        return storedData;
      }
    }

    const feed = await this.fetcher.fetchFeed<FeedData>(CONFIG.feedUrl);
    if (feed && isValidFeed(feed)) {
      await this.cacheMonolithicFeed(feed);
      return feed;
    }
    return null;
  }

  private async cacheMonolithicFeed(data: FeedData): Promise<void> {
    this.updateServicesFromFeed(data);
    try {
      await this.storage.set(STORAGE_KEYS.feedData, data);
      await this.storage.set(STORAGE_KEYS.feedTime, Date.now());
      await this.storage.set(
        STORAGE_KEYS.hostIndex,
        serializeHostIndex(Object.keys(data.merchants))
      );
    } catch {
      // Storage full or unavailable, continue without caching
    }
  }

  private async getShardedFeedForHost(
    storage: ShardedStorageAdapter,
    currentHost: string,
    preloaded?: Record<string, unknown>
  ): Promise<FeedData | null> {
    const bucketKeys = getCandidateBucketKeys(currentHost, DOMAIN_ALIASES);
    const dataKeys = [STORAGE_KEYS.feedServices, ...bucketKeys];

    // Fresh cache. Preloaded keys come from one atomic getMany in the page gate / initialize.
    const storedTime =
      preloaded && STORAGE_KEYS.feedTime in preloaded
        ? preloaded[STORAGE_KEYS.feedTime]
        : await storage.get<number | null>(STORAGE_KEYS.feedTime, null);
    if (isFreshFeedTime(storedTime)) {
      const source =
        preloaded && dataKeys.every((key) => key in preloaded)
          ? preloaded
          : await storage.getMany(dataKeys);
      const cached = this.extractHostFeed(source, bucketKeys);
      if (cached) {
        this.updateServicesFromFeed(cached);
        return cached;
      }
    }

    // Cache expired or missing: read generation, validator, and buckets in one atomic read,
    // never pairing a fresh ETag with older preloaded buckets written before another tab
    // refreshed.
    const snapshot = await storage.getMany([
      STORAGE_KEYS.feedGeneration,
      STORAGE_KEYS.feedTime,
      STORAGE_KEYS.feedEtag,
      ...dataKeys,
    ]);
    const capturedGeneration = normalizeFeedGeneration(snapshot[STORAGE_KEYS.feedGeneration]);
    const snapshotFeed = this.extractHostFeed(snapshot, bucketKeys);

    // Another tab may have finished refreshing while we waited; reuse it directly.
    if (snapshotFeed && isFreshFeedTime(snapshot[STORAGE_KEYS.feedTime])) {
      this.updateServicesFromFeed(snapshotFeed);
      return snapshotFeed;
    }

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
        const commit = await storage.commitFeedCache(capturedGeneration, refreshItems);
        outcome = commit.committed ? "committed" : "conflict";
        conflictGeneration = commit.generation;
      } catch {
        outcome = "error";
      }

      if (outcome === "error") {
        // The commit outcome is unknown (e.g. a clear raced it). Keep the captured feed only
        // if the persisted generation is readable and still matches; otherwise treat it as a
        // conflict. ExtensionStorage reads swallow failures as "absent", so require a present
        // value: any feed cached with an ETag was committed with a generation.
        const genValues = await storage.getMany([STORAGE_KEYS.feedGeneration]);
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
        const newer = await this.readFreshHostFeed(storage, bucketKeys, dataKeys);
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
              const fresher = await this.readFreshHostFeed(storage, bucketKeys, dataKeys);
              if (fresher) {
                return fresher;
              }
              this.updateServicesFromFeed(retry.feed);
              return retry.feed;
            }
            return this.storeAndSliceFeed(
              storage,
              currentHost,
              retry.feed,
              retry.etag,
              conflictGeneration,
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
          storage,
          currentHost,
          conditional.feed,
          snapshotFeed,
          capturedGeneration,
          bucketKeys,
          dataKeys
        );
      }
      return this.storeAndSliceFeed(
        storage,
        currentHost,
        conditional.feed,
        conditional.etag,
        capturedGeneration,
        bucketKeys,
        dataKeys
      );
    }
    return null;
  }

  /**
   * The candidate merchant buckets plus services from a batch read, or null when any bucket
   * is missing.
   */
  private extractHostFeed(
    values: Record<string, unknown>,
    bucketKeys: readonly string[]
  ): FeedData | null {
    if (!bucketKeys.every((key) => isPlainObject(values[key]))) {
      return null;
    }
    const merchants: Record<string, Merchant> =
      bucketKeys.length === 1
        ? (values[bucketKeys[0]!] as Record<string, Merchant>)
        : Object.assign({}, ...bucketKeys.map((key) => values[key] as Record<string, Merchant>));

    const rawServices = values[STORAGE_KEYS.feedServices];
    const services = isPlainObject(rawServices)
      ? (rawServices as Record<string, Partial<Service>>)
      : {};
    return { services, merchants };
  }

  private async readFreshHostFeed(
    storage: ShardedStorageAdapter,
    bucketKeys: readonly string[],
    dataKeys: readonly string[]
  ): Promise<FeedData | null> {
    const current = await storage.getMany([STORAGE_KEYS.feedTime, ...dataKeys]);
    if (!isFreshFeedTime(current[STORAGE_KEYS.feedTime])) {
      return null;
    }
    const feed = this.extractHostFeed(current, bucketKeys);
    if (feed) {
      this.updateServicesFromFeed(feed);
    }
    return feed;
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
    storage: ShardedStorageAdapter,
    currentHost: string,
    packaged: FeedData,
    staleFeed: FeedData | null,
    expectedGeneration: number,
    bucketKeys: readonly string[],
    dataKeys: readonly string[]
  ): Promise<FeedData> {
    // Backdate feedTime so the entry counts as fresh for fallbackCacheDuration only
    const feedTime = Date.now() - CONFIG.cacheDuration + CONFIG.fallbackCacheDuration;

    if (!staleFeed) {
      return this.storeAndSliceFeed(
        storage,
        currentHost,
        packaged,
        null,
        expectedGeneration,
        bucketKeys,
        dataKeys,
        feedTime
      );
    }

    let committed = false;
    try {
      const commit = await storage.commitFeedCache(expectedGeneration, {
        [STORAGE_KEYS.feedTime]: feedTime,
      });
      committed = commit.committed;
    } catch {
      // Unknown outcome: handled like a conflict below
    }
    if (committed) {
      this.updateServicesFromFeed(staleFeed);
      return staleFeed;
    }

    // The stale feed may have been cleared meanwhile; never show it then
    const newer = await this.readFreshHostFeed(storage, bucketKeys, dataKeys);
    if (newer) {
      return newer;
    }
    this.updateServicesFromFeed(packaged);
    return packaged;
  }

  /**
   * Commit a fetched feed as 32 buckets + Bloom filter + services in one generation-checked
   * write, and return the slice for currentHost (or a fresher feed another tab committed).
   */
  private async storeAndSliceFeed(
    storage: ShardedStorageAdapter,
    currentHost: string,
    feed: FeedData,
    etag: string | null,
    expectedGeneration: number,
    bucketKeys: readonly string[],
    dataKeys: readonly string[],
    feedTime = Date.now()
  ): Promise<FeedData> {
    const buckets = partitionMerchantsByBucket(feed.merchants);
    const normalizedEtag = typeof etag === "string" && etag.trim().length > 0 ? etag.trim() : null;
    const items: Record<string, unknown> = {
      [STORAGE_KEYS.feedTime]: feedTime,
      [STORAGE_KEYS.feedServices]: feed.services ?? {},
      [STORAGE_KEYS.hostBloom]: buildHostBloom(Object.keys(feed.merchants)),
      [STORAGE_KEYS.feedEtag]: normalizedEtag,
      // Invalidate a pre-sharding monolithic cache in the same write that publishes the Bloom
      // filter, so the page gate can never pair a missing Bloom read with a stale host index
      [STORAGE_KEYS.feedData]: null,
      [STORAGE_KEYS.hostIndex]: null,
    };
    for (let i = 0; i < FEED_BUCKET_COUNT; i++) {
      items[getFeedBucketKey(i)] = buckets[i]!;
    }

    let committed = false;
    try {
      // Removing the nulled keys afterwards is best-effort cleanup
      const result = await storage.commitFeedCache(expectedGeneration, items, [
        STORAGE_KEYS.feedData,
        STORAGE_KEYS.hostIndex,
      ]);
      committed = result.committed;
    } catch {
      // Storage full or unavailable: still show the fetched feed
    }

    if (!committed) {
      const newer = await this.readFreshHostFeed(storage, bucketKeys, dataKeys);
      if (newer) {
        return newer;
      }
    }
    this.updateServicesFromFeed(feed);

    const bucketIndices = getCandidateBucketIndices(currentHost, DOMAIN_ALIASES);
    const merchants: Record<string, Merchant> =
      bucketIndices.length === 1
        ? buckets[bucketIndices[0]!]!
        : Object.assign({}, ...bucketIndices.map((idx) => buckets[idx]!));

    return { services: feed.services, merchants };
  }

  /**
   * Update service registry from feed data
   */
  private updateServicesFromFeed(feed: FeedData): void {
    if (feed.services) {
      this.services = mergeServices(feed.services, SERVICES_FALLBACK);
    }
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
