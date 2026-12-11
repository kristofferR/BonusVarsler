/**
 * Lightweight per-page gate for BonusVarsler.
 * Kept free of UI, settings, feed-manager, i18n, and adblock imports so the
 * Stage-1 extension content script stays minimal on the 99% of non-merchant pages.
 */

import type { StorageAdapter, SessionStorageAdapter } from "../storage/types.js";
import { storageGetMany, supportsAtomicBatch } from "../storage/types.js";
import {
  CONFIG,
  CURRENT_VERSION,
  PAGE_VISIT_COUNT_PREFIX,
  SETTINGS_STORAGE_KEYS,
  STORAGE_KEYS,
  getMessageShownKey,
} from "../config/constants.js";
import { DOMAIN_ALIASES } from "../config/domain-aliases.js";
import type { Service, ServiceRegistry } from "../config/services.js";
import { SERVICES_FALLBACK } from "../config/services.js";
import {
  getCandidateBucketKeys,
  getOwnAlias,
  mightContainHost,
  stripWww,
} from "./host-filter.js";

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
 * Check if we're on a cashback portal page for any enabled service
 */
export function isOnCashbackPage(
  currentHost: string,
  pathname: string,
  enabledServices: string[],
  services: ServiceRegistry
): { isOnPage: boolean; service: Service | null } {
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
 * Prefetch Stage-2 settings and candidate merchant bucket(s) in one storage IPC
 * so the storage read runs in parallel with dynamic import("content-ui.js").
 */
export async function prefetchStage2Data(
  storage: StorageAdapter,
  currentHost: string,
  gatePrefetched?: Record<string, unknown>
): Promise<Record<string, unknown> | undefined> {
  if (!supportsAtomicBatch(storage)) {
    return gatePrefetched;
  }

  // Pending migration clears feed cache keys; let Settings.load() handle it in Stage 2
  if (
    gatePrefetched &&
    STORAGE_KEYS.version in gatePrefetched &&
    gatePrefetched[STORAGE_KEYS.version] !== CURRENT_VERSION
  ) {
    return gatePrefetched;
  }

  const base = gatePrefetched ?? {};
  const candidateBucketKeys = getCandidateBucketKeys(currentHost, DOMAIN_ALIASES);
  const desiredKeys: string[] = [
    STORAGE_KEYS.version,
    ...SETTINGS_STORAGE_KEYS,
    STORAGE_KEYS.hostBloom,
  ];

  const bloomResult =
    STORAGE_KEYS.hostBloom in base
      ? mightContainHost(base[STORAGE_KEYS.hostBloom], currentHost, DOMAIN_ALIASES)
      : null;
  // Only preload sharded feed keys when the adapter has native atomic batched reads (getMany);
  // split-read adapters defer to FeedManager's generation seqlock to avoid mixed-version reads.
  if (bloomResult !== false && typeof storage.getMany === "function") {
    desiredKeys.push(STORAGE_KEYS.feedTime, STORAGE_KEYS.feedServices, ...candidateBucketKeys);
  }

  const keysToFetch = desiredKeys.filter((key) => !(key in base));
  if (keysToFetch.length === 0) {
    return base;
  }

  const fetched = await storageGetMany(storage, keysToFetch);
  const combined: Record<string, unknown> = { ...base };
  for (const key of keysToFetch) {
    combined[key] = fetched[key];
  }
  return combined;
}
