/**
 * Main BonusVarsler initialization
 * Shared logic for both extension and userscript
 */

import type { StorageAdapter, SessionStorageAdapter } from "./storage/types.js";
import { storageGetMany, supportsAtomicBatch } from "./storage/types.js";
import type { FetchAdapter } from "./network/types.js";
import type { I18nAdapter } from "./i18n/types.js";
import {
  PAGE_VISIT_COUNT_PREFIX,
  CONFIG,
  CURRENT_VERSION,
  STORAGE_KEYS,
  getMessageShownKey,
} from "./config/constants.js";
import { DOMAIN_ALIASES } from "./config/domain-aliases.js";
import type { Service } from "./config/services.js";
import { SERVICES_FALLBACK } from "./config/services.js";
import { Settings, SETTINGS_STORAGE_KEYS } from "./core/settings.js";
import { FeedManager, checkHostIndexValue, isKnownMerchantHost } from "./core/feed.js";
import { getCandidateBucketKeys, mightContainHost } from "./core/host-filter.js";
import { findBestOffer } from "./core/merchant-matching.js";

/**
 * Platform adapters interface
 */
export interface PlatformAdapters {
  storage: StorageAdapter;
  sessionStorage: SessionStorageAdapter;
  fetcher: FetchAdapter;
  i18n: I18nAdapter;
}

export interface PageGateResult {
  skip: boolean;
  prefetched?: Record<string, unknown>;
}

// Default cashback path patterns if service doesn't specify its own
const DEFAULT_CASHBACK_PATHS = ["/cashback/", "/shop/", "/reward/"];

// Precomputed O(1) reminder host lookup for SERVICES_FALLBACK
const ALL_FALLBACK_SERVICE_IDS = Object.keys(SERVICES_FALLBACK);
const FALLBACK_REMINDER_BY_HOST = new Map<string, Service[]>();
for (const service of Object.values(SERVICES_FALLBACK)) {
  if (!service.reminderDomain) continue;
  for (const host of [service.reminderDomain, "www." + service.reminderDomain]) {
    const existing = FALLBACK_REMINDER_BY_HOST.get(host);
    if (existing) {
      existing.push(service);
    } else {
      FALLBACK_REMINDER_BY_HOST.set(host, [service]);
    }
  }
}

/**
 * Cheap gate that runs on every page, before anything is written to the page.
 * Returns { skip: true } when the page cannot need any UI (1 storage IPC / ~2.8 KB),
 * or { skip: false, prefetched } so initialize() can reuse the already-read keys.
 */
export async function evaluatePageGate(
  storage: StorageAdapter,
  currentHost: string,
  currentPathname: string
): Promise<PageGateResult> {
  // Cashback portals get a reminder even though they are not merchants (pure memory, 0 IPCs)
  if (
    isOnCashbackPage(currentHost, currentPathname, ALL_FALLBACK_SERVICE_IDS, SERVICES_FALLBACK)
      .isOnPage
  ) {
    return { skip: false };
  }

  if (!supportsAtomicBatch(storage)) {
    // Non-atomic adapters (e.g., GMStorage) keep the feed monolithic and do not write a Bloom filter;
    // batch version, setupComplete, and hostIndex directly with zero wasted Bloom probes.
    const batch = await storageGetMany(storage, [
      STORAGE_KEYS.version,
      STORAGE_KEYS.setupComplete,
      STORAGE_KEYS.hostIndex,
    ]);
    const version = batch[STORAGE_KEYS.version];
    const setupComplete = batch[STORAGE_KEYS.setupComplete] === true;
    const isKnown = checkHostIndexValue(batch[STORAGE_KEYS.hostIndex], currentHost, DOMAIN_ALIASES);
    if (version === CURRENT_VERSION && setupComplete && isKnown === false) {
      return { skip: true };
    }
    return {
      skip: false,
      prefetched: {
        [STORAGE_KEYS.version]: version,
        [STORAGE_KEYS.setupComplete]: batch[STORAGE_KEYS.setupComplete],
        [STORAGE_KEYS.hostIndex]: batch[STORAGE_KEYS.hostIndex],
      },
    };
  }

  const batch = await storageGetMany(storage, [
    STORAGE_KEYS.version,
    STORAGE_KEYS.setupComplete,
    STORAGE_KEYS.hostBloom,
  ]);

  const prefetched: Record<string, unknown> = {
    [STORAGE_KEYS.version]: batch[STORAGE_KEYS.version],
    [STORAGE_KEYS.setupComplete]: batch[STORAGE_KEYS.setupComplete],
    [STORAGE_KEYS.hostBloom]: batch[STORAGE_KEYS.hostBloom],
  };

  const version = batch[STORAGE_KEYS.version];
  const setupComplete = batch[STORAGE_KEYS.setupComplete] === true;
  const maybeKnown = mightContainHost(batch[STORAGE_KEYS.hostBloom], currentHost, DOMAIN_ALIASES);

  if (maybeKnown !== null) {
    if (version === CURRENT_VERSION && setupComplete && maybeKnown === false) {
      return { skip: true };
    }
    return { skip: false, prefetched };
  }

  // Pending migration or unfinished first-run setup always needs the full flow
  if (version !== CURRENT_VERSION || !setupComplete) {
    return { skip: false, prefetched };
  }

  // Fallback for installs or tests that only have hostIndex (no Bloom filter yet)
  const rawHostIndex = await storage.get<unknown>(STORAGE_KEYS.hostIndex, null);
  const isKnown = checkHostIndexValue(rawHostIndex, currentHost, DOMAIN_ALIASES);
  if (isKnown === false) {
    return { skip: true };
  }

  prefetched[STORAGE_KEYS.hostIndex] = rawHostIndex;
  return { skip: false, prefetched };
}

/**
 * Cheap gate that runs on every page, before anything is written to the page.
 * Returns true when the page cannot need any UI: not a known merchant, not a
 * cashback portal, and no migration or first-run setup pending.
 */
export async function canSkipPage(
  storage: StorageAdapter,
  currentHost: string,
  currentPathname: string
): Promise<boolean> {
  const result = await evaluatePageGate(storage, currentHost, currentPathname);
  return result.skip;
}

/**
 * Count this page visit and check the per-page cooldown.
 * Returns true if we should skip the notification
 */
export function countVisitAndCheckCooldown(
  sessionStorage: SessionStorageAdapter,
  currentHost: string,
  currentPathname = "/"
): boolean {
  // Track page visits per host
  const pageVisitKey = `${PAGE_VISIT_COUNT_PREFIX}${currentHost}`;
  const currentVisits = parseInt(sessionStorage.get(pageVisitKey) ?? "0", 10);
  const newVisitCount = currentVisits + 1;
  sessionStorage.set(pageVisitKey, newVisitCount.toString());

  // Only apply cooldown after enough page visits
  if (newVisitCount <= CONFIG.pageVisitsBeforeCooldown) {
    return false; // Show notification for first N visits
  }

  // Check cooldown after N visits
  const messageShownKey = getMessageShownKey(currentHost, currentPathname);
  const messageShownTime = sessionStorage.get(messageShownKey);
  if (messageShownTime) {
    const elapsed = Date.now() - parseInt(messageShownTime, 10);
    if (elapsed < CONFIG.messageDuration) return true; // 10 minute cooldown
  }

  return false;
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
  const candidateBucketKeys = useShardedCache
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
        const feedKeys = useShardedCache
          ? [STORAGE_KEYS.feedTime, STORAGE_KEYS.feedServices, ...candidateBucketKeys]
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
    const desiredKeys = useShardedCache
      ? [
          STORAGE_KEYS.version,
          ...SETTINGS_STORAGE_KEYS,
          STORAGE_KEYS.hostBloom,
          STORAGE_KEYS.feedTime,
          STORAGE_KEYS.feedServices,
          ...candidateBucketKeys,
        ]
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
  const bloomCheck =
    useShardedCache && preloaded
      ? mightContainHost(preloaded[STORAGE_KEYS.hostBloom], currentHost, DOMAIN_ALIASES)
      : null;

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

/**
 * Check if we're on a cashback portal page for any enabled service
 */
export function isOnCashbackPage(
  currentHost: string,
  pathname: string,
  enabledServices: string[],
  services: ReturnType<FeedManager["getServices"]>
): { isOnPage: boolean; service: (typeof services)[string] | null } {
  if (services === SERVICES_FALLBACK) {
    const candidates = FALLBACK_REMINDER_BY_HOST.get(currentHost);
    if (!candidates) {
      return { isOnPage: false, service: null };
    }
    if (candidates.length === 1) {
      const service = candidates[0]!;
      if (enabledServices.includes(service.id)) {
        const patterns = service.cashbackPathPatterns ?? DEFAULT_CASHBACK_PATHS;
        if (patterns.some((pattern) => pathname.startsWith(pattern))) {
          return { isOnPage: true, service };
        }
      }
      return { isOnPage: false, service: null };
    }
  }

  for (const serviceId of enabledServices) {
    const service = services[serviceId];
    if (!service?.reminderDomain) continue;

    const isServiceDomain =
      currentHost === service.reminderDomain ||
      currentHost === "www." + service.reminderDomain;
    if (!isServiceDomain) continue;

    // Check for cashback path patterns (service-specific or defaults)
    const patterns = service.cashbackPathPatterns ?? DEFAULT_CASHBACK_PATHS;
    if (patterns.some((pattern) => pathname.startsWith(pattern))) {
      return { isOnPage: true, service };
    }
  }

  return { isOnPage: false, service: null };
}
