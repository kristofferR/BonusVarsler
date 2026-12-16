"use strict";
(() => {
  // src/storage/local-session-storage.ts
  var LocalSessionStorage = class {
    get(key) {
      try {
        return sessionStorage.getItem(key);
      } catch {
        return null;
      }
    }
    set(key, value) {
      try {
        sessionStorage.setItem(key, value);
      } catch {
      }
    }
  };
  var localSessionStorageInstance = null;
  function getLocalSessionStorage() {
    if (!localSessionStorageInstance) {
      localSessionStorageInstance = new LocalSessionStorage();
    }
    return localSessionStorageInstance;
  }

  // src/storage/extension-storage.ts
  function getBrowserAPI() {
    return typeof browser !== "undefined" ? browser : chrome;
  }
  var ExtensionStorage = class {
    async get(key, defaultValue) {
      try {
        const result = await getBrowserAPI().storage.local.get(key);
        return result[key] !== void 0 ? result[key] : defaultValue;
      } catch {
        return defaultValue;
      }
    }
    async set(key, value) {
      try {
        await getBrowserAPI().storage.local.set({ [key]: value });
      } catch {
      }
    }
    async remove(keys) {
      try {
        await getBrowserAPI().storage.local.remove(keys);
      } catch {
      }
    }
    async getMany(keys) {
      if (keys.length === 0) {
        return {};
      }
      try {
        const result = await getBrowserAPI().storage.local.get(keys);
        return result ?? {};
      } catch {
        return {};
      }
    }
    async setMany(items) {
      if (Object.keys(items).length === 0) {
        return;
      }
      await getBrowserAPI().storage.local.set(items);
    }
    async commitFeedCache(expectedGeneration, items, removeKeys) {
      const response = await getBrowserAPI().runtime.sendMessage({
        type: "commitFeedCache",
        expectedGeneration,
        items,
        removeKeys
      });
      if (!response || response.error) {
        throw new Error(response?.error || "Feed cache commit failed");
      }
      return {
        committed: response.committed === true,
        generation: typeof response.generation === "number" ? response.generation : 0
      };
    }
    async clearFeedCache() {
      const response = await getBrowserAPI().runtime.sendMessage({
        type: "clearFeedCache"
      });
      if (!response?.cleared) {
        throw new Error(response?.error || "Feed cache clear failed");
      }
    }
  };
  var extensionStorageInstance = null;
  function getExtensionStorage() {
    if (!extensionStorageInstance) {
      extensionStorageInstance = new ExtensionStorage();
    }
    return extensionStorageInstance;
  }
  function getSessionStorage() {
    return getLocalSessionStorage();
  }
  var getExtensionSessionStorage = getSessionStorage;

  // src/storage/types.ts
  function isShardedStorage(storage) {
    return typeof storage.getMany === "function" && typeof storage.setMany === "function" && typeof storage.commitFeedCache === "function";
  }
  async function storageGetMany(storage, keys) {
    if (keys.length === 0) {
      return {};
    }
    if (typeof storage.getMany === "function") {
      return await storage.getMany(keys);
    }
    const entries = await Promise.all(
      keys.map(async (key) => [key, await storage.get(key, void 0)])
    );
    const result = {};
    for (const [key, value] of entries) {
      if (value !== void 0) {
        result[key] = value;
      }
    }
    return result;
  }

  // src/config/constants.ts
  var CONFIG = {
    feedUrl: "https://raw.githubusercontent.com/kristofferR/BonusVarsler/main/sitelist.json",
    cacheDuration: 48 * 60 * 60 * 1e3,
    // 48 hours
    fallbackCacheDuration: 60 * 60 * 1e3,
    // 1 hour: how often to retry GitHub while it is unreachable
    messageDuration: 10 * 60 * 1e3,
    // 10 minutes
    pageVisitsBeforeCooldown: 3,
    // Start cooldown after this many page visits per site
    maxRetries: 5,
    retryDelays: [100, 500, 1e3, 2e3, 4e3],
    // Exponential backoff
    adblockTimeout: 3e3
    // 3 seconds timeout for adblock checks
  };
  var STORAGE_KEYS = {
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
    version: "BonusVarsler_Version"
  };
  var SETTINGS_STORAGE_KEYS = [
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
    STORAGE_KEYS.language
  ];
  var FEED_BUCKET_COUNT = 32;
  function getFeedBucketKey(index) {
    return `${STORAGE_KEYS.feedBucketPrefix}${index}`;
  }
  var ALL_FEED_BUCKET_KEYS = Array.from(
    { length: FEED_BUCKET_COUNT },
    (_, index) => getFeedBucketKey(index)
  );
  var ALL_FEED_CACHE_KEYS = [
    STORAGE_KEYS.feedData,
    STORAGE_KEYS.feedTime,
    STORAGE_KEYS.feedServices,
    STORAGE_KEYS.hostIndex,
    STORAGE_KEYS.hostBloom,
    STORAGE_KEYS.feedEtag,
    ...ALL_FEED_BUCKET_KEYS
  ];
  var CURRENT_VERSION = "11.0";
  var MESSAGE_SHOWN_KEY_PREFIX = "BonusVarsler_MessageShown_";
  var PAGE_VISIT_COUNT_PREFIX = "BonusVarsler_PageVisits_";
  function getMessageShownKey(currentHost, currentPathname = "/") {
    return `${MESSAGE_SHOWN_KEY_PREFIX}${currentHost}|${currentPathname || "/"}`;
  }

  // src/config/domain-aliases.ts
  var DOMAIN_ALIASES = {
    "nordicfeel.com": "nordicfeel.no",
    "www.nordicfeel.com": "www.nordicfeel.no",
    "lekmer.com": "lekmer.no",
    "www.lekmer.com": "lekmer.no",
    "lyko.com": "lyko.no",
    "www.lyko.com": "www.lyko.no",
    "storytel.com": "storytel.no",
    "www.storytel.com": "www.storytel.no",
    "beckmann-norway.com": "beckmann.no",
    "www.beckmann-norway.com": "beckmann.no",
    "nordicnest.no": "id.nordicnest.no",
    "www.nordicnest.no": "id.nordicnest.no",
    "dbjourney.com": "dbjourney.no",
    "www.dbjourney.com": "dbjourney.no",
    "bookbeat.com": "bookbeat.no",
    "www.bookbeat.com": "www.bookbeat.no",
    "outnorth.com": "outnorth.no",
    "www.outnorth.com": "outnorth.no",
    "no-pin.loccitane.com": "no.loccitane.com",
    "bilglass.no": "booking.bilglass.no",
    "www.bilglass.no": "booking.bilglass.no",
    "booking.fyriresort.com": "fyriresort.com",
    "www.oakley.com": "no.oakley.com",
    "www.viator.com": "www.viatorcom.no",
    "www.scandichotels.com": "www.scandichotels.no",
    "www.omio.com": "www.omio.no",
    "trip.com": "www.trip.com",
    "no.trip.com": "www.trip.com",
    "comfort.no": "www.bademiljo.no",
    "www.comfort.no": "www.bademiljo.no",
    "blivakker.no": "www.blivakker.no",
    "addresshotels.com": "www.addresshotels.com",
    "bravofly.com": "www.bravofly.com",
    "computersalg.no": "csmegastore.no",
    "www.computersalg.no": "csmegastore.no",
    "www.csmegastore.no": "csmegastore.no",
    "www.houdinisportswear.com": "houdinisportswear.com",
    "ralphlauren.global": "www.ralphlauren.global"
  };

  // src/config/services.ts
  var SERVICES_FALLBACK = {
    trumf: {
      id: "trumf",
      name: "Trumf",
      clickthroughUrl: "https://trumfnetthandel.no/cashback/{urlName}",
      reminderDomain: "trumfnetthandel.no",
      color: "#4D4DFF",
      defaultEnabled: true
    },
    sas: {
      id: "sas",
      name: "SAS EuroBonus",
      clickthroughUrl: "https://onlineshopping.flysas.com/nb-NO/butikker/{urlName}",
      reminderDomain: "onlineshopping.flysas.com",
      cashbackPathPatterns: ["/nb-NO/butikker"],
      color: "#0F1E82",
      // EuroBonus points are typically worth 7-11 øre on award flights
      pointValueNok: 0.1,
      defaultEnabled: false
    },
    remember: {
      id: "remember",
      name: "re:member",
      clickthroughUrl: "https://www.remember.no/reward/rabatt/{urlName}",
      reminderDomain: "remember.no",
      color: "#f28d00",
      defaultEnabled: false
    },
    dnb: {
      id: "dnb",
      name: "DNB",
      clickthroughUrl: "https://www.dnb.no/kundeprogram/fordeler/faste-rabatter",
      color: "#007272",
      defaultEnabled: false,
      type: "code"
    },
    obos: {
      id: "obos",
      name: "OBOS",
      clickthroughUrl: "https://www.obos.no/medlem/medlemsfordeler/{urlName}",
      color: "#0047ba",
      defaultEnabled: false,
      type: "info"
    },
    naf: {
      id: "naf",
      name: "NAF",
      clickthroughUrl: "https://www.naf.no/medlemskap/medlemsfordeler/{urlName}",
      reminderDomain: "naf.no",
      cashbackPathPatterns: ["/medlemskap/medlemsfordeler"],
      color: "#c9a000",
      defaultEnabled: false,
      type: "info"
    },
    lofavor: {
      id: "lofavor",
      name: "LOfav\xF8r",
      clickthroughUrl: "https://www.lofavor.no/{urlName}",
      color: "#66083c",
      defaultEnabled: false,
      type: "info"
    },
    logbuy: {
      id: "logbuy",
      name: "Visma LogBuy",
      // CustomerId=101274 is the public browser-extension LogBuy account identifier
      // from the official extension, not a per-user secret.
      clickthroughUrl: "https://www.mylogbuy.com/WebPages/ShowDeal/Default.aspx?SupplierInfoId={urlName}&ContentSet=B2C&CustomerId=101274",
      reminderDomain: "mylogbuy.com",
      cashbackPathPatterns: ["/WebPages/ShowDeal/"],
      color: "#ee2e24",
      defaultEnabled: false
    },
    spareborsen: {
      id: "spareborsen",
      name: "Spareb\xF8rsen",
      clickthroughUrl: "https://spareborsen.no/partnere/{urlName}",
      reminderDomain: "spareborsen.no",
      // Store pages; the default /cashback/, /shop/, /reward/ prefixes don't exist on spareborsen.no
      cashbackPathPatterns: ["/partnere/"],
      color: "#B8903A",
      defaultEnabled: false
    },
    opra: {
      id: "opra",
      name: "OPRA",
      clickthroughUrl: "https://opra.no/stottespillere/{urlName}",
      color: "#a07a00",
      defaultEnabled: false,
      type: "info"
    },
    spenn: {
      id: "spenn",
      name: "Spenn",
      // Spenn's public Refunder click endpoint (site= is Spenn's Norwegian Refunder site,
      // shared by every store). {spennId} is filled with the user's own SpennID on click.
      clickthroughUrl: "https://spenn.refunder.com/click?site=4aefb3fa-6549-11ef-be75-0aaed722973b&store={urlName}&source=browser-extension&spennId={spennId}",
      color: "#E51E4F",
      // REMA 1000 redeems 100 Spenn for 10 kr, its stated minimum value
      pointValueNok: 0.1,
      defaultEnabled: false
    }
  };

  // src/core/host-filter.ts
  var BLOOM_BITS = 16384;
  var BLOOM_BYTES = BLOOM_BITS / 8;
  var BLOOM_HASHES = 7;
  var BLOOM_MASK = BLOOM_BITS - 1;
  var BLOOM_BASE64_LENGTH = Math.ceil(BLOOM_BYTES / 3) * 4;
  function stripWww(host) {
    const lower = host.toLowerCase();
    return lower.startsWith("www.") ? lower.slice(4) : lower;
  }
  function fnv1a32(str) {
    let hash = 2166136261;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }
  function djb2Hash32(str) {
    let hash = 5381;
    for (let i = 0; i < str.length; i++) {
      hash = (hash << 5) + hash + str.charCodeAt(i) | 0;
    }
    return hash >>> 0;
  }
  function testNormalizedHostInBloom(rawBytes, normalizedHost) {
    const h1 = fnv1a32(normalizedHost);
    const h2 = djb2Hash32(normalizedHost) | 1;
    for (let i = 0; i < BLOOM_HASHES; i++) {
      const bit = h1 + Math.imul(i, h2) & BLOOM_MASK;
      if ((rawBytes.charCodeAt(bit >>> 3) & 1 << (bit & 7)) === 0) {
        return false;
      }
    }
    return true;
  }
  function getOwnAlias(domainAliases, host) {
    if (!Object.hasOwn(domainAliases, host)) {
      return void 0;
    }
    const value = domainAliases[host];
    return typeof value === "string" && value.length > 0 ? value : void 0;
  }
  function mightContainHost(bloomBase64, host, domainAliases) {
    if (typeof bloomBase64 !== "string" || bloomBase64.length !== BLOOM_BASE64_LENGTH) {
      return null;
    }
    let rawBytes;
    try {
      rawBytes = atob(bloomBase64);
    } catch {
      return null;
    }
    if (rawBytes.length !== BLOOM_BYTES) {
      return null;
    }
    const lower = host.toLowerCase();
    const noWww = stripWww(lower);
    if (testNormalizedHostInBloom(rawBytes, noWww)) {
      return true;
    }
    const aliasedHost = getOwnAlias(domainAliases, host) ?? (lower !== host ? getOwnAlias(domainAliases, lower) : void 0);
    if (aliasedHost) {
      const aliasNormalized = stripWww(aliasedHost);
      if (aliasNormalized && aliasNormalized !== noWww && testNormalizedHostInBloom(rawBytes, aliasNormalized)) {
        return true;
      }
    }
    const aliasedNoWww = noWww !== lower ? getOwnAlias(domainAliases, noWww) : void 0;
    if (aliasedNoWww && aliasedNoWww !== aliasedHost) {
      const aliasNormalized = stripWww(aliasedNoWww);
      if (aliasNormalized && aliasNormalized !== noWww && testNormalizedHostInBloom(rawBytes, aliasNormalized)) {
        return true;
      }
    }
    return false;
  }
  function bucketIndexForHost(host) {
    return fnv1a32(stripWww(host)) % FEED_BUCKET_COUNT;
  }
  function getCandidateBucketIndices(currentHost, domainAliases) {
    const lower = currentHost.toLowerCase();
    const noWww = stripWww(lower);
    const indices = [fnv1a32(noWww) % FEED_BUCKET_COUNT];
    const aliasedHost = getOwnAlias(domainAliases, currentHost) ?? (lower !== currentHost ? getOwnAlias(domainAliases, lower) : void 0);
    if (aliasedHost) {
      const aliasIdx = bucketIndexForHost(aliasedHost);
      if (!indices.includes(aliasIdx)) {
        indices.push(aliasIdx);
      }
    }
    const aliasedNoWww = noWww !== lower ? getOwnAlias(domainAliases, noWww) : void 0;
    if (aliasedNoWww && aliasedNoWww !== aliasedHost) {
      const aliasIdx = bucketIndexForHost(aliasedNoWww);
      if (!indices.includes(aliasIdx)) {
        indices.push(aliasIdx);
      }
    }
    return indices;
  }
  function getCandidateBucketKeys(currentHost, domainAliases) {
    return getCandidateBucketIndices(currentHost, domainAliases).map(getFeedBucketKey);
  }

  // src/core/page-gate.ts
  var DEFAULT_CASHBACK_PATHS = ["/cashback/", "/shop/", "/reward/"];
  var ALL_FALLBACK_SERVICE_IDS = Object.keys(SERVICES_FALLBACK);
  var FALLBACK_REMINDER_BY_HOST = /* @__PURE__ */ new Map();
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
  function checkHostIndexValue(hostIndex, currentHost, domainAliases) {
    let has;
    if (typeof hostIndex === "string") {
      if (hostIndex.length < 2 || !hostIndex.startsWith("\n") || !hostIndex.endsWith("\n")) {
        return null;
      }
      has = (candidate) => hostIndex.includes(`
${candidate}
`);
    } else if (Array.isArray(hostIndex)) {
      has = (candidate) => hostIndex.includes(candidate);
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
    const aliasedHost = getOwnAlias(domainAliases, currentHost) ?? (lower !== currentHost ? getOwnAlias(domainAliases, lower) : void 0);
    if (aliasedHost) {
      const aliasNoWww = stripWww(aliasedHost);
      if (has(aliasedHost) || has(aliasNoWww) || has("www." + aliasNoWww)) {
        return true;
      }
    }
    const aliasedNoWww = noWww !== lower ? getOwnAlias(domainAliases, noWww) : void 0;
    if (aliasedNoWww && aliasedNoWww !== aliasedHost) {
      const aliasNoWww = stripWww(aliasedNoWww);
      if (has(aliasedNoWww) || has(aliasNoWww) || has("www." + aliasNoWww)) {
        return true;
      }
    }
    return false;
  }
  function isOnCashbackPage(currentHost, pathname, enabledServices, services) {
    if (services === SERVICES_FALLBACK) {
      const candidates = FALLBACK_REMINDER_BY_HOST.get(currentHost);
      if (!candidates) {
        return { isOnPage: false, service: null };
      }
      if (candidates.length === 1) {
        const service = candidates[0];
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
      const isServiceDomain = currentHost === service.reminderDomain || currentHost === "www." + service.reminderDomain;
      if (!isServiceDomain) continue;
      const patterns = service.cashbackPathPatterns ?? DEFAULT_CASHBACK_PATHS;
      if (patterns.some((pattern) => pathname.startsWith(pattern))) {
        return { isOnPage: true, service };
      }
    }
    return { isOnPage: false, service: null };
  }
  async function evaluatePageGate(storage, currentHost, currentPathname) {
    if (isOnCashbackPage(currentHost, currentPathname, ALL_FALLBACK_SERVICE_IDS, SERVICES_FALLBACK).isOnPage) {
      return { skip: false };
    }
    if (!isShardedStorage(storage)) {
      const batch2 = await storageGetMany(storage, [
        STORAGE_KEYS.version,
        STORAGE_KEYS.setupComplete,
        STORAGE_KEYS.hostIndex
      ]);
      const version2 = batch2[STORAGE_KEYS.version];
      const setupComplete2 = batch2[STORAGE_KEYS.setupComplete] === true;
      const isKnown2 = checkHostIndexValue(batch2[STORAGE_KEYS.hostIndex], currentHost, DOMAIN_ALIASES);
      if (version2 === CURRENT_VERSION && setupComplete2 && isKnown2 === false) {
        return { skip: true };
      }
      return {
        skip: false,
        prefetched: {
          [STORAGE_KEYS.version]: version2,
          [STORAGE_KEYS.setupComplete]: batch2[STORAGE_KEYS.setupComplete],
          [STORAGE_KEYS.hostIndex]: batch2[STORAGE_KEYS.hostIndex]
        }
      };
    }
    const batch = await storageGetMany(storage, [
      STORAGE_KEYS.version,
      STORAGE_KEYS.setupComplete,
      STORAGE_KEYS.hostBloom
    ]);
    const prefetched = {
      [STORAGE_KEYS.version]: batch[STORAGE_KEYS.version],
      [STORAGE_KEYS.setupComplete]: batch[STORAGE_KEYS.setupComplete],
      [STORAGE_KEYS.hostBloom]: batch[STORAGE_KEYS.hostBloom]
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
    if (version !== CURRENT_VERSION || !setupComplete) {
      return { skip: false, prefetched };
    }
    const rawHostIndex = await storage.get(STORAGE_KEYS.hostIndex, null);
    const isKnown = checkHostIndexValue(rawHostIndex, currentHost, DOMAIN_ALIASES);
    if (isKnown === false) {
      return { skip: true };
    }
    prefetched[STORAGE_KEYS.hostIndex] = rawHostIndex;
    return { skip: false, prefetched };
  }
  function countVisitAndCheckCooldown(sessionStorage2, currentHost, currentPathname = "/") {
    const pageVisitKey = `${PAGE_VISIT_COUNT_PREFIX}${currentHost}`;
    const currentVisits = parseInt(sessionStorage2.get(pageVisitKey) ?? "0", 10);
    const newVisitCount = currentVisits + 1;
    sessionStorage2.set(pageVisitKey, newVisitCount.toString());
    if (newVisitCount <= CONFIG.pageVisitsBeforeCooldown) {
      return false;
    }
    const messageShownKey = getMessageShownKey(currentHost, currentPathname);
    const messageShownTime = sessionStorage2.get(messageShownKey);
    if (messageShownTime) {
      const elapsed = Date.now() - parseInt(messageShownTime, 10);
      if (elapsed < CONFIG.messageDuration) return true;
    }
    return false;
  }
  async function prefetchStage2Data(storage, currentHost, gatePrefetched) {
    if (!isShardedStorage(storage)) {
      return gatePrefetched;
    }
    if (gatePrefetched && STORAGE_KEYS.version in gatePrefetched && gatePrefetched[STORAGE_KEYS.version] !== CURRENT_VERSION) {
      return gatePrefetched;
    }
    const base = gatePrefetched ?? {};
    const candidateBucketKeys = getCandidateBucketKeys(currentHost, DOMAIN_ALIASES);
    const desiredKeys = [
      STORAGE_KEYS.version,
      ...SETTINGS_STORAGE_KEYS,
      STORAGE_KEYS.hostBloom
    ];
    const bloomResult = STORAGE_KEYS.hostBloom in base ? mightContainHost(base[STORAGE_KEYS.hostBloom], currentHost, DOMAIN_ALIASES) : null;
    if (bloomResult !== false) {
      desiredKeys.push(STORAGE_KEYS.feedTime, STORAGE_KEYS.feedServices, ...candidateBucketKeys);
    }
    const keysToFetch = desiredKeys.filter((key) => !(key in base));
    if (keysToFetch.length === 0) {
      return base;
    }
    const fetched = await storage.getMany(keysToFetch);
    const combined = { ...base };
    for (const key of keysToFetch) {
      combined[key] = fetched[key];
    }
    return combined;
  }

  // src/platform/extension.ts
  (async function() {
    "use strict";
    if (window.top !== window.self) {
      return;
    }
    const currentHost = window.location.hostname;
    const currentPathname = window.location.pathname;
    const storage = getExtensionStorage();
    const gate = await evaluatePageGate(storage, currentHost, currentPathname);
    if (gate.skip) {
      return;
    }
    const sessionStorage2 = getExtensionSessionStorage();
    if (countVisitAndCheckCooldown(sessionStorage2, currentHost, currentPathname)) {
      return;
    }
    const browserAPI = typeof browser !== "undefined" ? browser : chrome;
    const uiModuleUrl = browserAPI.runtime.getURL("content-ui.js");
    try {
      const [{ runExtensionUI }, prefetched] = await Promise.all([
        import(uiModuleUrl),
        prefetchStage2Data(storage, currentHost, gate.prefetched)
      ]);
      await runExtensionUI({
        currentHost,
        currentPathname,
        storage,
        sessionStorage: sessionStorage2,
        prefetched
      });
    } catch (err) {
      console.error("[BonusVarsler] Failed to load Stage-2 UI module:", err);
    }
  })();
})();
