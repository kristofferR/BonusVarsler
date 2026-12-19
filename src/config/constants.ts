/**
 * Shared constants for BonusVarsler
 * Storage keys, timeouts, and cache durations
 */

// Feed configuration
export const CONFIG = {
  feedUrl:
    "https://raw.githubusercontent.com/kristofferR/BonusVarsler/main/sitelist.json",
  cacheDuration: 48 * 60 * 60 * 1000, // 48 hours
  fallbackCacheDuration: 60 * 60 * 1000, // 1 hour: how often to retry GitHub while it is unreachable
  messageDuration: 10 * 60 * 1000, // 10 minutes
  pageVisitsBeforeCooldown: 3, // Start cooldown after this many page visits per site
  maxRetries: 5,
  retryDelays: [100, 500, 1000, 2000, 4000], // Exponential backoff
  adblockTimeout: 3000, // 3 seconds timeout for adblock checks
  blockyTimeout: 5000, // 5 seconds timeout for Blocky API calls
  blockyStatusTimeout: 2000, // 2 seconds timeout for Blocky status probes
} as const;

// Storage keys
export const STORAGE_KEYS = {
  feedData: "BonusVarsler_FeedData_v1",
  feedTime: "BonusVarsler_FeedTime_v1",
  feedServices: "BonusVarsler_Services_v1",
  hostIndex: "BonusVarsler_HostIndex_v1",
  hostBloom: "BonusVarsler_HostBloom_v1",
  feedBucketPrefix: "BonusVarsler_FeedBucket_",
  feedEtag: "BonusVarsler_FeedEtag_v1",
  feedGeneration: "BonusVarsler_FeedGen_v1",
  hiddenSites: "BonusVarsler_HiddenSites",
  blacklistedSites: "BonusVarsler_BlacklistedSites",
  theme: "BonusVarsler_Theme",
  startMinimized: "BonusVarsler_StartMinimized",
  adblockDetection: "BonusVarsler_AdblockDetection",
  position: "BonusVarsler_Position",
  sitePositions: "BonusVarsler_SitePositions",
  reminderShown: "BonusVarsler_ReminderShown",
  language: "BonusVarsler_Language",
  enabledServices: "BonusVarsler_EnabledServices",
  setupComplete: "BonusVarsler_SetupComplete",
  setupShowCount: "BonusVarsler_SetupShowCount",
  spennId: "BonusVarsler_SpennId",
  blockyUrl: "BonusVarsler_BlockyUrl",
  blockyDuration: "BonusVarsler_BlockyDuration",
  blockyGroups: "BonusVarsler_BlockyGroups",
  version: "BonusVarsler_Version",
} as const;

export const SETTINGS_STORAGE_KEYS = [
  STORAGE_KEYS.hiddenSites,
  STORAGE_KEYS.blacklistedSites,
  STORAGE_KEYS.theme,
  STORAGE_KEYS.startMinimized,
  STORAGE_KEYS.adblockDetection,
  STORAGE_KEYS.position,
  STORAGE_KEYS.sitePositions,
  STORAGE_KEYS.enabledServices,
  STORAGE_KEYS.setupComplete,
  STORAGE_KEYS.setupShowCount,
  STORAGE_KEYS.spennId,
  STORAGE_KEYS.language,
  STORAGE_KEYS.blockyUrl,
  STORAGE_KEYS.blockyDuration,
  STORAGE_KEYS.blockyGroups,
] as const;

// Number of sharded merchant buckets in local storage
export const FEED_BUCKET_COUNT = 32;

export function getFeedBucketKey(index: number): string {
  return `${STORAGE_KEYS.feedBucketPrefix}${index}`;
}

export const ALL_FEED_BUCKET_KEYS: readonly string[] = Array.from(
  { length: FEED_BUCKET_COUNT },
  (_, index) => getFeedBucketKey(index)
);

/**
 * All persisted feed cache keys cleared on cache invalidation or migration.
 * Deliberately excludes STORAGE_KEYS.feedGeneration so clearing advances the generation
 * counter instead of resetting it.
 */
export const ALL_FEED_CACHE_KEYS: readonly string[] = [
  STORAGE_KEYS.feedData,
  STORAGE_KEYS.feedTime,
  STORAGE_KEYS.feedServices,
  STORAGE_KEYS.hostIndex,
  STORAGE_KEYS.hostBloom,
  STORAGE_KEYS.feedEtag,
  ...ALL_FEED_BUCKET_KEYS,
];

// Legacy storage keys for migration cleanup (v3 and v4)
export const LEGACY_KEYS = {
  feedData_v3: "BonusVarsler_FeedData_v3",
  feedTime_v3: "BonusVarsler_FeedTime_v3",
  hostIndex_v3: "BonusVarsler_HostIndex_v3",
  feedData_v4: "BonusVarsler_FeedData_v4",
  feedTime_v4: "BonusVarsler_FeedTime_v4",
  hostIndex_v4: "BonusVarsler_HostIndex_v4",
} as const;

// Version tracking
export const CURRENT_VERSION = "11.0";

// Per-host session key prefixes (used with localStorage)
export const MESSAGE_SHOWN_KEY_PREFIX = "BonusVarsler_MessageShown_";
export const PAGE_VISIT_COUNT_PREFIX = "BonusVarsler_PageVisits_";

export function getMessageShownKey(currentHost: string, currentPathname = "/"): string {
  return `${MESSAGE_SHOWN_KEY_PREFIX}${currentHost}|${currentPathname || "/"}`;
}

// Position options
export type Position = "bottom-right" | "bottom-left" | "top-right" | "top-left";
export const DEFAULT_POSITION: Position = "bottom-right";

// Theme options
export type Theme = "light" | "dark" | "system";
export const DEFAULT_THEME: Theme = "light";

// Ad test URLs for adblock detection
export const AD_TEST_URLS = [
  "https://widgets.outbrain.com/outbrain.js",
  "https://adligature.com/",
  "https://secure.quantserve.com/quant.js",
  "https://srvtrck.com/assets/css/LineIcons.css",
] as const;

// Banner IDs for DOM-based adblock detection
// Bait elements adblockers hide. uBlock Origin's default lists hide ad_banner and carbonads
// (checked 2026-11), which matters where the page's CSP leaves the URL probes inconclusive.
export const AD_BANNER_IDS = [
  "AdHeader",
  "AdContainer",
  "AD_Top",
  "homead",
  "ad-lead",
  "ad_banner",
  "carbonads",
] as const;
