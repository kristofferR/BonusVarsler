/**
 * Feed management
 * Handles feed caching, sharding, validation, and fetching
 */

import type { StorageAdapter } from "../storage/types.js";
import { storageGetMany, supportsAtomicBatch } from "../storage/types.js";
import type { FetchAdapter } from "../network/types.js";
import {
  ALL_FEED_BUCKET_KEYS,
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
  getOwnAlias,
  stripWww,
} from "./host-filter.js";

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
   * Get cached feed from storage (supports both sharded buckets and legacy monolithic cache)
   */
  async getCachedFeed(): Promise<FeedData | null> {
    const storedTime = await this.storage.get<number | null>(STORAGE_KEYS.feedTime, null);
    if (typeof storedTime !== "number" || storedTime <= 0) {
      return null;
    }

    const elapsed = Date.now() - storedTime;
    if (elapsed >= CONFIG.cacheDuration) {
      return null;
    }

    // Try sharded bucket cache only on adapters that support atomic batch writes
    if (supportsAtomicBatch(this.storage)) {
      const sharded = await storageGetMany(this.storage, [
        STORAGE_KEYS.feedServices,
        ...ALL_FEED_BUCKET_KEYS,
      ]);
      const hasAllBuckets = ALL_FEED_BUCKET_KEYS.every((key) => isPlainObject(sharded[key]));
      if (hasAllBuckets) {
        const merchants: Record<string, Merchant> = {};
        for (const key of ALL_FEED_BUCKET_KEYS) {
          Object.assign(merchants, sharded[key] as Record<string, Merchant>);
        }
        const rawServices = sharded[STORAGE_KEYS.feedServices];
        const services = isPlainObject(rawServices)
          ? (rawServices as Record<string, Partial<Service>>)
          : undefined;
        if (services) {
          this.services = mergeServices(services, SERVICES_FALLBACK);
        }
        return { services: services ?? {}, merchants };
      }
    }

    // Fallback to monolithic feed cache (primary path on non-atomic adapters like GMStorage)
    const storedData = await this.storage.get<FeedData | null>(STORAGE_KEYS.feedData, null);
    if (isValidFeed(storedData)) {
      this.updateServicesFromFeed(storedData);
      return storedData;
    }
    return null;
  }

  /**
   * Get only the relevant merchant bucket(s) for currentHost (from preloaded/sharded cache,
   * legacy monolithic fallback, or a fresh network fetch).
   */
  async getFeedForHost(
    currentHost: string,
    preloaded?: Record<string, unknown>
  ): Promise<FeedData | null> {
    const storedTime =
      preloaded && STORAGE_KEYS.feedTime in preloaded
        ? preloaded[STORAGE_KEYS.feedTime]
        : await this.storage.get<number | null>(STORAGE_KEYS.feedTime, null);

    if (typeof storedTime === "number" && storedTime > 0) {
      const elapsed = Date.now() - storedTime;
      if (elapsed < CONFIG.cacheDuration) {
        if (supportsAtomicBatch(this.storage)) {
          const bucketKeys = getCandidateBucketKeys(currentHost, DOMAIN_ALIASES);
          const neededKeys = [STORAGE_KEYS.feedServices, ...bucketKeys];
          const missingKeys = preloaded
            ? neededKeys.filter((key) => !(key in preloaded))
            : neededKeys;
          const fetched =
            missingKeys.length > 0 ? await storageGetMany(this.storage, missingKeys) : {};

          const read = (key: string): unknown =>
            preloaded && key in preloaded ? preloaded[key] : fetched[key];

          if (bucketKeys.every((key) => isPlainObject(read(key)))) {
            const merchants: Record<string, Merchant> =
              bucketKeys.length === 1
                ? (read(bucketKeys[0]!) as Record<string, Merchant>)
                : Object.assign(
                    {},
                    ...bucketKeys.map((key) => read(key) as Record<string, Merchant>)
                  );

            const rawServices = read(STORAGE_KEYS.feedServices);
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
      }
    }

    // Cache expired or missing: fetch fresh feed from network
    const feed = await this.fetcher.fetchFeed<FeedData>(CONFIG.feedUrl);
    if (feed && isValidFeed(feed)) {
      if (typeof this.storage.setMany === "function") {
        const buckets = partitionMerchantsByBucket(feed.merchants);
        await this.cacheShardedFeed(feed, buckets);

        const bucketIndices = getCandidateBucketIndices(currentHost, DOMAIN_ALIASES);
        const merchants: Record<string, Merchant> =
          bucketIndices.length === 1
            ? buckets[bucketIndices[0]!]!
            : Object.assign({}, ...bucketIndices.map((idx) => buckets[idx]!));

        return { services: feed.services, merchants };
      }

      await this.cacheMonolithicFeed(feed);
      return feed;
    }

    return null;
  }

  /**
   * Cache feed data to storage.
   * Uses 32 host-sharded buckets + Bloom filter + services map only when the adapter
   * supports atomic batch writes (setMany); otherwise keeps the feed monolithic so
   * interleaved refreshes cannot mix keys from different feed versions.
   */
  async cacheFeed(data: FeedData): Promise<void> {
    if (typeof this.storage.setMany === "function") {
      const buckets = partitionMerchantsByBucket(data.merchants ?? {});
      await this.cacheShardedFeed(data, buckets);
    } else {
      await this.cacheMonolithicFeed(data);
    }
  }

  private async cacheShardedFeed(
    data: FeedData,
    buckets: Record<string, Merchant>[]
  ): Promise<void> {
    this.updateServicesFromFeed(data);
    const setMany = this.storage.setMany?.bind(this.storage);
    if (!setMany) {
      await this.cacheMonolithicFeed(data);
      return;
    }
    try {
      const hosts = data.merchants ? Object.keys(data.merchants) : [];
      const items: Record<string, unknown> = {
        [STORAGE_KEYS.feedTime]: Date.now(),
        [STORAGE_KEYS.feedServices]: data.services ?? {},
        [STORAGE_KEYS.hostBloom]: buildHostBloom(hosts),
        [STORAGE_KEYS.hostIndex]: serializeHostIndex(hosts),
      };
      for (let i = 0; i < FEED_BUCKET_COUNT; i++) {
        items[getFeedBucketKey(i)] = buckets[i]!;
      }

      await setMany(items);

      // Free the old monolithic feed blob only after the atomic shard batch succeeds
      try {
        await this.storage.remove([STORAGE_KEYS.feedData]);
      } catch {
        // Ignore cleanup failures
      }
    } catch {
      // Storage full or unavailable, continue without caching or deleting legacy cache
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
    const cached = await this.getCachedFeed();
    if (cached) {
      return cached;
    }

    const feed = await this.fetcher.fetchFeed<FeedData>(CONFIG.feedUrl);
    if (feed && isValidFeed(feed)) {
      await this.cacheFeed(feed);
      return feed;
    }

    return null;
  }
}

/**
 * Check a raw hostIndex value (either compact "\n"-delimited string or legacy string[])
 * without allocating a Set. Returns null when the value is not a usable index.
 */
export function checkHostIndexValue(
  hostIndex: unknown,
  currentHost: string,
  domainAliases: Record<string, string>
): boolean | null {
  let has: (candidate: string) => boolean;

  if (typeof hostIndex === "string") {
    if (hostIndex.length < 2 || !hostIndex.startsWith("\n") || !hostIndex.endsWith("\n")) {
      return null;
    }
    has = (candidate: string) => hostIndex.includes(`\n${candidate}\n`);
  } else if (Array.isArray(hostIndex)) {
    has = (candidate: string) => hostIndex.includes(candidate);
  } else {
    return null;
  }

  const lower = currentHost.toLowerCase();
  const noWww = stripWww(lower);
  const withWww = "www." + noWww;

  if (has(noWww) || has(withWww)) {
    return true;
  }
  if (currentHost !== lower && has(currentHost)) {
    return true;
  }

  const aliasedHost =
    getOwnAlias(domainAliases, currentHost) ??
    (lower !== currentHost ? getOwnAlias(domainAliases, lower) : undefined);
  if (aliasedHost) {
    const aliasNoWww = stripWww(aliasedHost);
    if (has(aliasedHost) || has(aliasNoWww) || has("www." + aliasNoWww)) {
      return true;
    }
  }

  const aliasedNoWww = noWww !== lower ? getOwnAlias(domainAliases, noWww) : undefined;
  if (aliasedNoWww && aliasedNoWww !== aliasedHost) {
    const aliasNoWww = stripWww(aliasedNoWww);
    if (has(aliasedNoWww) || has(aliasNoWww) || has("www." + aliasNoWww)) {
      return true;
    }
  }

  return false;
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
