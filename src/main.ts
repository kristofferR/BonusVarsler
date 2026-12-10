/**
 * Main BonusVarsler initialization
 * Shared logic for both extension and userscript
 */

import type { StorageAdapter, SessionStorageAdapter } from "./storage/types.js";
import { storageGetMany, supportsAtomicBatch } from "./storage/types.js";
import type { FetchAdapter } from "./network/types.js";
import type { I18nAdapter } from "./i18n/types.js";
import {
  CURRENT_VERSION,
  STORAGE_KEYS,
  getMessageShownKey,
} from "./config/constants.js";
import { DOMAIN_ALIASES } from "./config/domain-aliases.js";
import { Settings, SETTINGS_STORAGE_KEYS } from "./core/settings.js";
import { FeedManager, isKnownMerchantHost } from "./core/feed.js";
import { getCandidateBucketKeys, mightContainHost } from "./core/host-filter.js";
import { findBestOffer } from "./core/merchant-matching.js";
import {
  checkHostIndexValue,
  evaluatePageGate,
  canSkipPage,
  countVisitAndCheckCooldown,
  isOnCashbackPage,
} from "./core/page-gate.js";
export type { PageGateResult } from "./core/page-gate.js";
export { evaluatePageGate, canSkipPage, countVisitAndCheckCooldown, isOnCashbackPage };

/**
 * Platform adapters interface
 */
export interface PlatformAdapters {
  storage: StorageAdapter;
  sessionStorage: SessionStorageAdapter;
  fetcher: FetchAdapter;
  i18n: I18nAdapter;
}

/**
 * Mark message as shown for this host
 */
export function markMessageShown(
  sessionStorage: SessionStorageAdapter,
  currentHost: string,
  currentPathname = "/"
): void {
  const messageShownKey = getMessageShownKey(currentHost, currentPathname);
  sessionStorage.set(messageShownKey, Date.now().toString());
}

export type InitializeResult =
  | { status: "blocked" }
  | { status: "no-match"; settings: Settings }
  | {
      status: "match";
      settings: Settings;
      feedManager: FeedManager;
      match: NonNullable<ReturnType<typeof findBestOffer>>;
    };

/**
 * Initialize BonusVarsler
 * This is the main entry point called by platform-specific code
 */
export async function initialize(
  adapters: PlatformAdapters,
  currentHost: string,
  currentPathname = "/",
  prefetched?: Record<string, unknown>
): Promise<InitializeResult> {
  const { storage, fetcher, i18n } = adapters;

  const settings = new Settings(storage, currentHost);
  const useShardedCache = supportsAtomicBatch(storage);
  const canPreloadShardedFeed = useShardedCache && typeof storage.getMany === "function";
  const candidateBucketKeys = canPreloadShardedFeed
    ? getCandidateBucketKeys(currentHost, DOMAIN_ALIASES)
    : [];
  let preloaded: Record<string, unknown> | undefined;

  if (prefetched && STORAGE_KEYS.version in prefetched) {
    if (prefetched[STORAGE_KEYS.version] !== CURRENT_VERSION) {
      // Pending migration: run migrations and load post-migration settings first.
      // Migration clears all feed cache keys, so feed will be fetched fresh below.
      await settings.load(prefetched);
    } else {
      const hostMightMatch = useShardedCache
        ? mightContainHost(prefetched[STORAGE_KEYS.hostBloom], currentHost, DOMAIN_ALIASES) !== false
        : checkHostIndexValue(prefetched[STORAGE_KEYS.hostIndex], currentHost, DOMAIN_ALIASES) !== false;
      const keysToFetch: string[] = [];
      for (const key of SETTINGS_STORAGE_KEYS) {
        if (!(key in prefetched)) {
          keysToFetch.push(key);
        }
      }
      if (hostMightMatch) {
        const feedKeys = canPreloadShardedFeed
          ? [STORAGE_KEYS.feedTime, STORAGE_KEYS.feedServices, ...candidateBucketKeys]
          : useShardedCache
            ? []
            : [STORAGE_KEYS.feedTime];
        for (const key of feedKeys) {
          if (!(key in prefetched)) {
            keysToFetch.push(key);
          }
        }
      }

      const fetched = keysToFetch.length > 0 ? await storageGetMany(storage, keysToFetch) : {};
      preloaded = { ...prefetched };
      for (const key of keysToFetch) {
        preloaded[key] = fetched[key];
      }
      await settings.load(preloaded);
    }
  } else {
    // No gate prefetch (e.g., cashback portal page or direct caller): batch everything in 1 IPC
    const base = prefetched ?? {};
    const desiredKeys = canPreloadShardedFeed
      ? [
          STORAGE_KEYS.version,
          ...SETTINGS_STORAGE_KEYS,
          STORAGE_KEYS.hostBloom,
          STORAGE_KEYS.feedTime,
          STORAGE_KEYS.feedServices,
          ...candidateBucketKeys,
        ]
      : useShardedCache
        ? [STORAGE_KEYS.version, ...SETTINGS_STORAGE_KEYS, STORAGE_KEYS.hostBloom]
        : [
            STORAGE_KEYS.version,
            ...SETTINGS_STORAGE_KEYS,
            STORAGE_KEYS.hostIndex,
            STORAGE_KEYS.feedTime,
          ];
    const keysToFetch = desiredKeys.filter((key) => !(key in base));
    const fetched = keysToFetch.length > 0 ? await storageGetMany(storage, keysToFetch) : {};
    const combined: Record<string, unknown> = { ...base };
    for (const key of keysToFetch) {
      combined[key] = fetched[key];
    }

    await settings.load(combined);
    if (combined[STORAGE_KEYS.version] === CURRENT_VERSION) {
      preloaded = combined;
    }
  }

  // Check if site is hidden or blacklisted
  if (settings.isSiteHidden(currentHost) || settings.isSiteBlacklisted(currentHost)) {
    return { status: "blocked" };
  }

  // Initialize feed manager
  const feedManager = new FeedManager(storage, fetcher);

  // Quick host check: use Bloom filter on sharded adapters, else check hostIndex
  let bloomCheck =
    useShardedCache && preloaded
      ? mightContainHost(preloaded[STORAGE_KEYS.hostBloom], currentHost, DOMAIN_ALIASES)
      : null;

  // During incomplete first-run setup, Stage 1 admits non-merchant pages despite a Bloom
  // miss. Re-check the current Bloom filter once before returning no-match so a feed
  // refresh completed by another tab between Stage 1 and Stage 2 is not missed.
  if (bloomCheck === false && !settings.isSetupComplete()) {
    const freshBloom = await storage.get<unknown>(STORAGE_KEYS.hostBloom, null);
    bloomCheck = mightContainHost(freshBloom, currentHost, DOMAIN_ALIASES);
    if (bloomCheck !== false && preloaded) {
      // Drop potentially stale feed keys so FeedManager reads fresh buckets for the match
      preloaded = undefined;
    }
  }

  if (bloomCheck === false) {
    return { status: "no-match", settings };
  }

  if (bloomCheck === null) {
    const isKnown =
      preloaded && STORAGE_KEYS.hostIndex in preloaded
        ? checkHostIndexValue(preloaded[STORAGE_KEYS.hostIndex], currentHost, DOMAIN_ALIASES)
        : await isKnownMerchantHost(storage, currentHost, DOMAIN_ALIASES);
    if (isKnown === false) {
      return { status: "no-match", settings }; // Definitely not a merchant
    }
  }

  // Get only the relevant merchant bucket(s) and find best offer
  const feed = await feedManager.getFeedForHost(currentHost, preloaded);
  if (!feed) {
    return { status: "no-match", settings };
  }

  const enabledServices = settings.getEnabledServices();
  const services = feedManager.getServices();
  const match = findBestOffer(feed, currentHost, enabledServices, services, currentPathname);

  if (!match) {
    return { status: "no-match", settings };
  }

  // Load language and messages only when we have a match and will show UI
  await i18n.loadMessages(settings.getLanguage());

  return { status: "match", settings, feedManager, match };
}
