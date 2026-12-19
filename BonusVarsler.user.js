// ==UserScript==
// @name         BonusVarsler (for Trumf, SAS, OBOS, NAF, LOfavør, DNB, re:member++)
// @namespace    http://tampermonkey.net/
// @version      11.0
// @description  Varsler om bonuser, EuroBonus-poeng og cashback fra Trumf, SAS, OBOS, NAF, LOfavør, re:member, DNB, Sparebørsen og andre når du besøker nettsider som tilbyr dette. Norsk utvidelse.
// @author       kristofferR
// @match        *://*/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_xmlhttpRequest
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.deleteValue
// @grant        GM.xmlHttpRequest
// @grant        GM_setClipboard
// @grant        GM_registerMenuCommand
// @grant        GM.registerMenuCommand
// @connect      raw.githubusercontent.com
// @connect      *
// @run-at       document-start
// @downloadURL  https://github.com/kristofferR/BonusVarsler/raw/main/BonusVarsler.user.js
// @updateURL    https://github.com/kristofferR/BonusVarsler/raw/main/BonusVarsler.user.js
// @homepageURL  https://github.com/kristofferR/BonusVarsler
// ==/UserScript==

(() => {
  // src/config/constants.ts
  var CONFIG = {
    feedUrl: "https://raw.githubusercontent.com/kristofferR/BonusVarsler/main/sitelist.json",
    cacheDuration: 48 * 60 * 60 * 1000,
    fallbackCacheDuration: 60 * 60 * 1000,
    messageDuration: 10 * 60 * 1000,
    pageVisitsBeforeCooldown: 3,
    maxRetries: 5,
    retryDelays: [100, 500, 1000, 2000, 4000],
    adblockTimeout: 3000,
    blockyTimeout: 5000,
    blockyStatusTimeout: 2000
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
    blockyUrl: "BonusVarsler_BlockyUrl",
    blockyDuration: "BonusVarsler_BlockyDuration",
    blockyGroups: "BonusVarsler_BlockyGroups",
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
    STORAGE_KEYS.language,
    STORAGE_KEYS.blockyUrl,
    STORAGE_KEYS.blockyDuration,
    STORAGE_KEYS.blockyGroups
  ];
  var FEED_BUCKET_COUNT = 32;
  function getFeedBucketKey(index) {
    return `${STORAGE_KEYS.feedBucketPrefix}${index}`;
  }
  var ALL_FEED_BUCKET_KEYS = Array.from({ length: FEED_BUCKET_COUNT }, (_, index) => getFeedBucketKey(index));
  var ALL_FEED_CACHE_KEYS = [
    STORAGE_KEYS.feedData,
    STORAGE_KEYS.feedTime,
    STORAGE_KEYS.feedServices,
    STORAGE_KEYS.hostIndex,
    STORAGE_KEYS.hostBloom,
    STORAGE_KEYS.feedEtag,
    ...ALL_FEED_BUCKET_KEYS
  ];
  var LEGACY_KEYS = {
    feedData_v3: "BonusVarsler_FeedData_v3",
    feedTime_v3: "BonusVarsler_FeedTime_v3",
    hostIndex_v3: "BonusVarsler_HostIndex_v3",
    feedData_v4: "BonusVarsler_FeedData_v4",
    feedTime_v4: "BonusVarsler_FeedTime_v4",
    hostIndex_v4: "BonusVarsler_HostIndex_v4"
  };
  var CURRENT_VERSION = "11.0";
  var MESSAGE_SHOWN_KEY_PREFIX = "BonusVarsler_MessageShown_";
  var PAGE_VISIT_COUNT_PREFIX = "BonusVarsler_PageVisits_";
  function getMessageShownKey(currentHost, currentPathname = "/") {
    return `${MESSAGE_SHOWN_KEY_PREFIX}${currentHost}|${currentPathname || "/"}`;
  }
  var DEFAULT_POSITION = "bottom-right";
  var DEFAULT_THEME = "light";
  var AD_TEST_URLS = [
    "https://widgets.outbrain.com/outbrain.js",
    "https://adligature.com/",
    "https://secure.quantserve.com/quant.js",
    "https://srvtrck.com/assets/css/LineIcons.css"
  ];
  var AD_BANNER_IDS = [
    "AdHeader",
    "AdContainer",
    "AD_Top",
    "homead",
    "ad-lead",
    "ad_banner",
    "carbonads"
  ];

  // src/storage/local-session-storage.ts
  class LocalSessionStorage {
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
      } catch {}
    }
  }
  var localSessionStorageInstance = null;
  function getLocalSessionStorage() {
    if (!localSessionStorageInstance) {
      localSessionStorageInstance = new LocalSessionStorage;
    }
    return localSessionStorageInstance;
  }

  // src/storage/gm-storage.ts
  class GMStorage {
    async get(key, defaultValue) {
      try {
        if (typeof GM !== "undefined" && GM.getValue) {
          const value = await GM.getValue(key, defaultValue);
          return value;
        } else if (typeof GM_getValue === "function") {
          return GM_getValue(key, defaultValue);
        }
        return defaultValue;
      } catch {
        return defaultValue;
      }
    }
    async set(key, value) {
      try {
        if (typeof GM !== "undefined" && GM.setValue) {
          await GM.setValue(key, value);
        } else if (typeof GM_setValue === "function") {
          GM_setValue(key, value);
        }
      } catch {}
    }
    async remove(keys) {
      try {
        if (typeof GM !== "undefined" && GM.deleteValue) {
          await Promise.all(keys.map((key) => GM.deleteValue(key)));
        } else if (typeof GM_deleteValue === "function") {
          for (const key of keys) {
            GM_deleteValue(key);
          }
        }
      } catch {}
    }
    async clearFeedCache() {
      const keys = [...ALL_FEED_CACHE_KEYS];
      if (typeof GM !== "undefined" && typeof GM.deleteValue === "function") {
        const results = await Promise.allSettled(keys.map((key) => GM.deleteValue(key)));
        const firstError = results.find((r) => r.status === "rejected");
        if (firstError && firstError.status === "rejected") {
          throw firstError.reason;
        }
      } else if (typeof GM_deleteValue === "function") {
        for (const key of keys) {
          GM_deleteValue(key);
        }
      } else {
        throw new Error("GM storage unavailable");
      }
    }
  }
  var gmStorageInstance = null;
  function getGMStorage() {
    if (!gmStorageInstance) {
      gmStorageInstance = new GMStorage;
    }
    return gmStorageInstance;
  }
  function getSessionStorage() {
    return getLocalSessionStorage();
  }
  var getGMSessionStorage = getSessionStorage;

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
    const entries = await Promise.all(keys.map(async (key) => [key, await storage.get(key, undefined)]));
    const result = {};
    for (const [key, value] of entries) {
      if (value !== undefined) {
        result[key] = value;
      }
    }
    return result;
  }
  function normalizeFeedGeneration(value) {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
  }

  // src/core/blocky.ts
  var DEFAULT_BLOCKY_DURATION = "5m";
  var GO_DURATION_PATTERN = /^(?:\d+(?:ms|s|m|h))+$/;
  function sanitizeBlockyBaseUrl(raw) {
    const trimmed = raw.trim();
    if (!trimmed) {
      return null;
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname}`;
  }
  function normalizeBlockyUrl(raw) {
    const base = sanitizeBlockyBaseUrl(raw);
    if (!base) {
      return null;
    }
    const parsed = new URL(base);
    let pathname = parsed.pathname.replace(/\/+$/, "");
    pathname = pathname.replace(/\/api\/blocking(?:\/(?:disable|enable|status))?$/i, "");
    pathname = pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname}`;
  }
  function normalizeBlockyDuration(raw) {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) {
      return "";
    }
    if (!GO_DURATION_PATTERN.test(trimmed)) {
      return null;
    }
    if (!/[1-9]/.test(trimmed)) {
      return null;
    }
    return trimmed;
  }
  function normalizeBlockyGroups(raw) {
    return raw.split(",").map((group) => group.trim()).filter(Boolean).join(",");
  }
  function buildBlockyDisableUrl(baseUrl, duration, groups) {
    const normalizedBase = sanitizeBlockyBaseUrl(baseUrl);
    if (!normalizedBase) {
      return null;
    }
    const endpoint = new URL(`${normalizedBase}/api/blocking/disable`);
    if (duration !== undefined) {
      const normalizedDuration = normalizeBlockyDuration(duration);
      if (normalizedDuration === null) {
        return null;
      }
      if (normalizedDuration) {
        endpoint.searchParams.set("duration", normalizedDuration);
      }
    }
    if (groups) {
      const normalizedGroups = normalizeBlockyGroups(groups);
      if (normalizedGroups) {
        endpoint.searchParams.set("groups", normalizedGroups);
      }
    }
    return endpoint.toString();
  }
  function buildBlockyStatusUrl(baseUrl) {
    const normalizedBase = sanitizeBlockyBaseUrl(baseUrl);
    if (!normalizedBase) {
      return null;
    }
    return `${normalizedBase}/api/blocking/status`;
  }
  function isBlockyBlockingActive(status, configuredGroups = "") {
    if (status.enabled) {
      return true;
    }
    const required = normalizeBlockyGroups(configuredGroups).split(",").filter(Boolean);
    if (required.length === 0 || !Array.isArray(status.disabledGroups) || status.disabledGroups.length === 0) {
      return false;
    }
    const disabledSet = new Set(status.disabledGroups);
    return !required.every((group) => disabledSet.has(group));
  }

  // src/network/gm-fetch.ts
  function gmFetch(url, timeout = 1e4, nocache = false) {
    return new Promise((resolve, reject) => {
      const details = {
        method: "GET",
        url,
        timeout,
        nocache,
        onload: (response) => {
          resolve({
            ok: response.status >= 200 && response.status < 300,
            status: response.status,
            data: response.responseText
          });
        },
        onerror: () => reject(new Error("Network error")),
        ontimeout: () => reject(new Error("Timeout"))
      };
      if (typeof GM !== "undefined" && GM.xmlHttpRequest) {
        Promise.resolve(GM.xmlHttpRequest(details)).catch(() => {});
      } else if (typeof GM_xmlhttpRequest === "function") {
        GM_xmlhttpRequest(details);
      } else {
        reject(new Error("GM.xmlHttpRequest not available"));
      }
    });
  }

  class GMFetch {
    async fetchJSON(url) {
      try {
        const response = await gmFetch(url);
        if (!response.ok) {
          return null;
        }
        return JSON.parse(response.data);
      } catch {
        return null;
      }
    }
    async fetchFeed(primaryUrl, fallbackUrl) {
      const primary = await this.fetchJSON(primaryUrl);
      if (primary) {
        return primary;
      }
      if (fallbackUrl) {
        const fallback = await this.fetchJSON(fallbackUrl);
        if (fallback) {
          return fallback;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return this.fetchJSON(primaryUrl);
    }
    async checkUrlBlocked(url, signal) {
      if (signal?.aborted) {
        return false;
      }
      try {
        await fetch(url, { mode: "no-cors", referrerPolicy: "no-referrer", cache: "no-store", signal });
        return false;
      } catch (err) {
        if (signal?.aborted || typeof err === "object" && err !== null && "name" in err && err.name === "AbortError") {
          return false;
        }
        return true;
      }
    }
    async getBlockyStatus(baseUrl) {
      const endpoint = buildBlockyStatusUrl(baseUrl);
      if (!endpoint) {
        return null;
      }
      try {
        const response = await gmFetch(endpoint, CONFIG.blockyStatusTimeout, true);
        if (!response.ok) {
          return null;
        }
        const parsed = JSON.parse(response.data);
        if (!parsed || typeof parsed.enabled !== "boolean") {
          return null;
        }
        return {
          enabled: parsed.enabled,
          autoEnableInSec: typeof parsed.autoEnableInSec === "number" ? parsed.autoEnableInSec : undefined,
          disabledGroups: Array.isArray(parsed.disabledGroups) ? parsed.disabledGroups.filter((g) => typeof g === "string") : undefined
        };
      } catch {
        return null;
      }
    }
    async disableBlocky(baseUrl, duration, groups) {
      const endpoint = buildBlockyDisableUrl(baseUrl, duration, groups);
      if (!endpoint) {
        return { ok: false, error: "Invalid Blocky configuration" };
      }
      try {
        const response = await gmFetch(endpoint, CONFIG.blockyTimeout, true);
        if (!response.ok) {
          return { ok: false, error: `HTTP ${response.status}` };
        }
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Network error"
        };
      }
    }
  }
  var instance = null;
  function getGMFetch() {
    if (!instance) {
      instance = new GMFetch;
    }
    return instance;
  }
  // _locales/no/messages.json
  var messages_default = {
    extensionDescription: {
      message: "Varsler om cashback og bonus fra Trumf, SAS EuroBonus, DNB, OBOS, Spenn og flere bonusprogrammer. Ingen sporing."
    },
    language: {
      message: "Språk"
    },
    languageSaved: {
      message: "Språk lagret"
    },
    optionsTitle: {
      message: "BonusVarsler - Innstillinger"
    },
    appearance: {
      message: "Utseende"
    },
    theme: {
      message: "Tema"
    },
    themeLight: {
      message: "Lys"
    },
    themeDark: {
      message: "Mørk"
    },
    themeSystem: {
      message: "System"
    },
    behavior: {
      message: "Oppførsel"
    },
    startMinimized: {
      message: "Start minimert"
    },
    startMinimizedDescription: {
      message: "Når aktivert, vises varselet i minimert tilstand."
    },
    adblockDetection: {
      message: "Sjekk etter adblocker"
    },
    adblockDetectionWarning: {
      message: "Advarsel: Slår du av sjekken, får du mest sannsynlig ikke bonusen i de fleste tilfeller. Adblockere stopper sporingen som registrerer kjøpet ditt, og du får ikke lenger beskjed når en er aktiv."
    },
    defaultPosition: {
      message: "Posisjon"
    },
    positionTopLeft: {
      message: "Øverst til venstre"
    },
    positionTopRight: {
      message: "Øverst til høyre"
    },
    positionBottomLeft: {
      message: "Nederst til venstre"
    },
    positionBottomRight: {
      message: "Nederst til høyre"
    },
    dragPositionHint: {
      message: "Du kan dra varselet til en annen posisjon på spesifikke sider."
    },
    hiddenSites: {
      message: "Skjulte sider"
    },
    noHiddenSites: {
      message: "Ingen sider er skjult."
    },
    blacklistedSites: {
      message: "Blokkerte sider"
    },
    blacklistDescription: {
      message: "Sider hvor utvidelsen aldri skal kjøre."
    },
    addSite: {
      message: "Legg til"
    },
    blacklistPlaceholder: {
      message: "eksempel.no"
    },
    noBlacklistedSites: {
      message: "Ingen sider er blokkert."
    },
    siteBlacklisted: {
      message: "$SITE$ blokkert",
      placeholders: {
        site: {
          content: "$1"
        }
      }
    },
    siteUnblacklisted: {
      message: "$SITE$ fjernet fra blokkeringslisten",
      placeholders: {
        site: {
          content: "$1"
        }
      }
    },
    siteAlreadyBlacklisted: {
      message: "Siden er allerede blokkert"
    },
    invalidDomain: {
      message: "Ugyldig domene"
    },
    confirmResetBlacklist: {
      message: "Er du sikker på at du vil nullstille alle blokkerte sider?"
    },
    allBlacklistedSitesRemoved: {
      message: "Alle blokkerte sider fjernet"
    },
    resetAll: {
      message: "Nullstill alle"
    },
    reset: {
      message: "Nullstill"
    },
    cache: {
      message: "Cache"
    },
    cacheDescription: {
      message: "Butikklisten caches i 48 timer for raskere lasting."
    },
    clearCache: {
      message: "Tøm cache"
    },
    cashbackServices: {
      message: "Cashback-tjenester"
    },
    servicesDescription: {
      message: "Velg hvilke cashback-tjenester du vil bruke."
    },
    servicesSaved: {
      message: "Innstillinger lagret"
    },
    cannotDisableAllServices: {
      message: "Du må ha minst én tjeneste aktivert"
    },
    comingSoon: {
      message: "(kommer snart)"
    },
    reportIssue: {
      message: "Rapporter problem"
    },
    themeSaved: {
      message: "Tema lagret"
    },
    startMinimizedEnabled: {
      message: "Start minimert aktivert"
    },
    startMinimizedDisabled: {
      message: "Start minimert deaktivert"
    },
    adblockDetectionEnabled: {
      message: "Adblocker-sjekk aktivert"
    },
    adblockDetectionDisabled: {
      message: "Adblocker-sjekk deaktivert"
    },
    positionSaved: {
      message: "Posisjon lagret"
    },
    remove: {
      message: "Fjern"
    },
    confirmResetHiddenSites: {
      message: "Er du sikker på at du vil nullstille alle skjulte sider?"
    },
    siteRemoved: {
      message: "$SITE$ fjernet",
      placeholders: {
        site: {
          content: "$1"
        }
      }
    },
    allHiddenSitesRemoved: {
      message: "Alle skjulte sider fjernet"
    },
    cacheCleared: {
      message: "Cache tømt"
    },
    ariaReminderLabel: {
      message: "Cashback-bonus påminnelse"
    },
    ariaNotificationLabel: {
      message: "Cashback-bonus varsling"
    },
    ariaMinimize: {
      message: "Minimer"
    },
    ariaClose: {
      message: "Lukk"
    },
    settings: {
      message: "Innstillinger"
    },
    services: {
      message: "Tjenester"
    },
    importantReminder: {
      message: "Viktig påminnelse!"
    },
    reminderMessage: {
      message: "For å være sikker på at bonusen registreres, må du logge inn og klikke på knappen som tar deg til butikken."
    },
    reminderAdblockWarning: {
      message: "Det er viktig at adblocker-utvidelser er helt deaktivert, ikke bare hvitelistet."
    },
    reminderTip: {
      message: "Tips: Vent til siden laster ferdig, og trykk deretter på den store knappen som tar deg til butikken."
    },
    infoReminderTitle: {
      message: "Påminnelse"
    },
    infoReminderMessage: {
      message: "Logg inn på $SERVICE$ for å se rabattkoden din.",
      placeholders: {
        service: {
          content: "$1"
        }
      }
    },
    trumfBonusAt: {
      message: "Trumf-bonus hos $STORE$",
      placeholders: {
        store: {
          content: "$1"
        }
      }
    },
    serviceBonusAt: {
      message: "$SERVICE$-bonus hos $STORE$",
      placeholders: {
        service: {
          content: "$1"
        },
        store: {
          content: "$2"
        }
      }
    },
    rememberTo: {
      message: "Husk å:"
    },
    disableAdblockers: {
      message: "Deaktivere uBlock/AdGuard Home/Pi-Hole"
    },
    acceptAllCookies: {
      message: "Akseptere alle cookies"
    },
    emptyCart: {
      message: "Tømme handlevognen"
    },
    getTrumfBonus: {
      message: "Få Trumf-bonus"
    },
    getServiceBonus: {
      message: "Få $SERVICE$-bonus",
      placeholders: {
        service: {
          content: "$1"
        }
      }
    },
    dontShowOnThisSite: {
      message: "Ikke vis på denne siden"
    },
    aboutExtension: {
      message: "Om denne utvidelsen"
    },
    purchaseRegistered: {
      message: "Hvis alt ble gjort riktig, skal kjøpet ha blitt registrert."
    },
    adblockerDetected: {
      message: "Adblocker funnet!"
    },
    checkingAdblock: {
      message: "Sjekker..."
    },
    checkAdblockAgain: {
      message: "Sjekk på nytt"
    },
    trackingUnavailable: {
      message: "Sporing utilgjengelig"
    },
    spennIdLabel: {
      message: "SpennID"
    },
    spennIdPlaceholder: {
      message: "9 siffer"
    },
    spennIdHint: {
      message: "Står øverst på profilen din i Spenn-appen."
    },
    spennIdInvalid: {
      message: "SpennID må være 9 siffer."
    },
    spennIdDescription: {
      message: "Spenn registrerer kjøp på SpennID-en din. Den står øverst på profilen din i Spenn-appen."
    },
    spennIdSave: {
      message: "Lagre"
    },
    spennIdSaved: {
      message: "SpennID lagret"
    },
    spennIdRemoved: {
      message: "SpennID fjernet"
    },
    back: {
      message: "← Tilbake"
    },
    hiddenSitesCount: {
      message: "$COUNT$ side skjult",
      placeholders: {
        count: {
          content: "$1"
        }
      }
    },
    hiddenSitesCountPlural: {
      message: "$COUNT$ sider skjult",
      placeholders: {
        count: {
          content: "$1"
        }
      }
    },
    dragToOverridePosition: {
      message: "Dra varselet for å overstyre posisjonen på denne siden."
    },
    thisStore: {
      message: "denne butikken"
    },
    dnbInstruction1: {
      message: "Registrer rabattkoden i handlekurven"
    },
    dnbInstruction2: {
      message: "Sjekk at rabatten trekkes fra før du betaler"
    },
    dnbInstruction3: {
      message: "Betal med ditt DNB-kort (Visa eller Mastercard)"
    },
    copyCode: {
      message: "Kopier kode"
    },
    copyFailed: {
      message: "Kopiering feilet"
    },
    selectServices: {
      message: "Velg bonusprogrammer"
    },
    saveServices: {
      message: "Lagre tjenester"
    },
    serviceDiscountAt: {
      message: "$SERVICE$-rabatt hos $STORE$",
      placeholders: {
        service: {
          content: "$1"
        },
        store: {
          content: "$2"
        }
      }
    },
    readMoreAboutDiscount: {
      message: "Les mer om rabatten"
    },
    infoInstruction1: {
      message: "Vis at du er medlem"
    },
    infoInstruction2: {
      message: "Sjekk vilkårene for rabatten"
    },
    disableBlocky: {
      message: "Deaktiver Blocky"
    },
    disableBlockyFor: {
      message: "Deaktiver Blocky ($DURATION$)",
      placeholders: {
        duration: {
          content: "$1",
          example: "5m"
        }
      }
    },
    disablingBlocky: {
      message: "Deaktiverer Blocky..."
    },
    blockyDisabledRecheck: {
      message: "Blocky deaktivert. Sjekk på nytt eller deaktiver nettleser-adblocker."
    },
    blockyDisableFailed: {
      message: "Kunne ikke nå Blocky"
    },
    blockyLabel: {
      message: "Blocky DNS"
    },
    blockyDescription: {
      message: "Viser en knapp for å midlertidig deaktivere Blocky når en adblocker oppdages."
    },
    blockyUrlLabel: {
      message: "Blocky-adresse"
    },
    blockyUrlPlaceholder: {
      message: "http://192.168.1.2:4000"
    },
    blockyDurationLabel: {
      message: "Varighet"
    },
    blockyGroupsLabel: {
      message: "Grupper"
    },
    blockyGroupsPlaceholder: {
      message: "Grupper (valgfritt, f.eks. ads)"
    },
    blockyHint: {
      message: "Adresse og varighet (f.eks. 5m, tomt = permanent)."
    },
    blockyUrlInvalid: {
      message: "Ugyldig adresse. Bruk http:// eller https://."
    },
    blockyDurationInvalid: {
      message: "Ugyldig varighet. Bruk f.eks. 30s, 5m eller 1h."
    },
    blockySaved: {
      message: "Blocky-innstillinger lagret"
    },
    blockyRemoved: {
      message: "Blocky fjernet"
    }
  };

  // src/i18n/static-i18n.ts
  class StaticI18n {
    messages = messages_default;
    async loadMessages(_lang) {}
    getMessage(key, substitutions) {
      const entry = this.messages[key];
      if (!entry || !entry.message) {
        return key;
      }
      let msg = entry.message;
      if (substitutions !== undefined) {
        const subs = Array.isArray(substitutions) ? substitutions : [substitutions];
        subs.forEach((sub, index) => {
          const placeholder = `$${index + 1}`;
          msg = msg.replace(placeholder, () => sub);
          if (entry.placeholders) {
            for (const [name, config] of Object.entries(entry.placeholders)) {
              if (config.content === placeholder) {
                msg = msg.replaceAll(`$${name.toUpperCase()}$`, () => sub);
              }
            }
          }
        });
      }
      return msg;
    }
  }
  var instance2 = null;
  function getStaticI18n() {
    if (!instance2) {
      instance2 = new StaticI18n;
    }
    return instance2;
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
      name: "LOfavør",
      clickthroughUrl: "https://www.lofavor.no/{urlName}",
      color: "#66083c",
      defaultEnabled: false,
      type: "info"
    },
    logbuy: {
      id: "logbuy",
      name: "Visma LogBuy",
      clickthroughUrl: "https://www.mylogbuy.com/WebPages/ShowDeal/Default.aspx?SupplierInfoId={urlName}&ContentSet=B2C&CustomerId=101274",
      reminderDomain: "mylogbuy.com",
      cashbackPathPatterns: ["/WebPages/ShowDeal/"],
      color: "#ee2e24",
      defaultEnabled: false
    },
    spareborsen: {
      id: "spareborsen",
      name: "Sparebørsen",
      clickthroughUrl: "https://spareborsen.no/partnere/{urlName}",
      reminderDomain: "spareborsen.no",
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
      clickthroughUrl: "https://spenn.refunder.com/click?site=4aefb3fa-6549-11ef-be75-0aaed722973b&store={urlName}&source=browser-extension&spennId={spennId}",
      color: "#E51E4F",
      pointValueNok: 0.1,
      defaultEnabled: false
    }
  };
  var SERVICE_ORDER = ["trumf", "sas", "remember", "dnb", "obos", "naf", "lofavor", "logbuy", "spareborsen", "opra", "spenn"];
  function getDefaultEnabledServices(services = SERVICES_FALLBACK) {
    return Object.values(services).filter((s) => s.defaultEnabled).map((s) => s.id);
  }
  function isValidService(service) {
    return typeof service.name === "string" && service.name.length > 0 && typeof service.color === "string" && service.color.length > 0;
  }
  function mergeServices(feedServices, fallback = SERVICES_FALLBACK) {
    if (!feedServices) {
      return { ...fallback };
    }
    const merged = { ...fallback };
    for (const [id, service] of Object.entries(feedServices)) {
      const existing = merged[id] || {};
      const candidate = { ...existing, ...service, id };
      if (isValidService(candidate)) {
        merged[id] = candidate;
      } else {
        console.warn(`BonusVarsler: Skipping invalid service "${id}" - missing required fields`);
      }
    }
    return merged;
  }

  // src/core/settings.ts
  var MAX_SITE_POSITIONS = 100;
  function createDefaultSettings() {
    return {
      hiddenSites: new Set,
      blacklistedSites: new Set,
      theme: DEFAULT_THEME,
      startMinimized: true,
      adblockDetection: true,
      position: DEFAULT_POSITION,
      sitePositions: {},
      enabledServices: null,
      setupComplete: false,
      setupShowCount: 0,
      spennId: null,
      language: "no",
      blockyUrl: null,
      blockyDuration: DEFAULT_BLOCKY_DURATION,
      blockyGroups: ""
    };
  }

  class Settings {
    cache;
    storage;
    currentHost;
    constructor(storage, currentHost) {
      this.cache = createDefaultSettings();
      this.storage = storage;
      this.currentHost = currentHost;
    }
    async runMigrations(preloadedVersion) {
      if (preloadedVersion === CURRENT_VERSION) {
        return false;
      }
      try {
        const storedVersion = await this.storage.get(STORAGE_KEYS.version, null);
        if (storedVersion !== CURRENT_VERSION) {
          const legacyData = await storageGetMany(this.storage, [
            STORAGE_KEYS.enabledServices,
            LEGACY_KEYS.feedData_v3,
            LEGACY_KEYS.feedTime_v3,
            LEGACY_KEYS.feedData_v4,
            LEGACY_KEYS.feedTime_v4
          ]);
          const existingEnabledServices = legacyData[STORAGE_KEYS.enabledServices] ?? null;
          const legacyFeedData = legacyData[LEGACY_KEYS.feedData_v3] ?? null;
          const legacyFeedTime = legacyData[LEGACY_KEYS.feedTime_v3] ?? null;
          const legacyFeedDataV4 = legacyData[LEGACY_KEYS.feedData_v4] ?? null;
          const legacyFeedTimeV4 = legacyData[LEGACY_KEYS.feedTime_v4] ?? null;
          const isLegacyUser = existingEnabledServices === null && (legacyFeedData !== null || legacyFeedTime !== null || legacyFeedDataV4 !== null || legacyFeedTimeV4 !== null);
          const isExistingUser = storedVersion !== null || existingEnabledServices !== null || isLegacyUser;
          await this.storage.clearFeedCache();
          await this.storage.remove([
            LEGACY_KEYS.feedData_v3,
            LEGACY_KEYS.feedTime_v3,
            LEGACY_KEYS.hostIndex_v3,
            LEGACY_KEYS.feedData_v4,
            LEGACY_KEYS.feedTime_v4,
            LEGACY_KEYS.hostIndex_v4,
            STORAGE_KEYS.reminderShown
          ]);
          if (this.storage.setMany) {
            const updates = {
              [STORAGE_KEYS.version]: CURRENT_VERSION
            };
            if (isLegacyUser) {
              updates[STORAGE_KEYS.enabledServices] = ["trumf"];
            }
            if (isExistingUser) {
              updates[STORAGE_KEYS.setupComplete] = true;
            }
            await this.storage.setMany(updates);
          } else {
            if (isLegacyUser) {
              await this.storage.set(STORAGE_KEYS.enabledServices, ["trumf"]);
            }
            if (isExistingUser) {
              await this.storage.set(STORAGE_KEYS.setupComplete, true);
            }
            await this.storage.set(STORAGE_KEYS.version, CURRENT_VERSION);
          }
          console.log("[BonusVarsler] Migrated to version", CURRENT_VERSION);
          return true;
        }
      } catch (err) {
        console.error("[BonusVarsler] Settings migration failed:", err);
      }
      return false;
    }
    async load(preloaded) {
      let source = preloaded;
      if (source === undefined) {
        const initial = await storageGetMany(this.storage, [
          STORAGE_KEYS.version,
          ...SETTINGS_STORAGE_KEYS
        ]);
        const preloadedVersion = initial[STORAGE_KEYS.version] ?? null;
        const migrated = await this.runMigrations(preloadedVersion);
        if (!migrated && preloadedVersion === CURRENT_VERSION) {
          source = {};
          for (const key of SETTINGS_STORAGE_KEYS) {
            source[key] = initial[key];
          }
        }
      } else {
        const hasPreloadedVersion = STORAGE_KEYS.version in source;
        const preloadedVersion = hasPreloadedVersion ? source[STORAGE_KEYS.version] ?? null : undefined;
        const migrated = await this.runMigrations(preloadedVersion);
        if (migrated || preloadedVersion !== CURRENT_VERSION) {
          source = undefined;
        }
      }
      const missingKeys = [];
      for (const key of SETTINGS_STORAGE_KEYS) {
        if (!source || !(key in source)) {
          missingKeys.push(key);
        }
      }
      const fetched = missingKeys.length > 0 ? await storageGetMany(this.storage, missingKeys) : {};
      const read = (key, defaultValue) => {
        if (source && key in source) {
          return source[key] !== undefined ? source[key] : defaultValue;
        }
        return fetched[key] !== undefined ? fetched[key] : defaultValue;
      };
      const hiddenSitesArray = read(STORAGE_KEYS.hiddenSites, []);
      this.cache.hiddenSites = new Set(Array.isArray(hiddenSitesArray) ? hiddenSitesArray : []);
      const blacklistedSitesArray = read(STORAGE_KEYS.blacklistedSites, []);
      this.cache.blacklistedSites = new Set(Array.isArray(blacklistedSitesArray) ? blacklistedSitesArray : []);
      this.cache.theme = read(STORAGE_KEYS.theme, DEFAULT_THEME) ?? DEFAULT_THEME;
      const rawStartMinimized = read(STORAGE_KEYS.startMinimized, true);
      this.cache.startMinimized = typeof rawStartMinimized === "boolean" ? rawStartMinimized : true;
      this.cache.adblockDetection = read(STORAGE_KEYS.adblockDetection, true) !== false;
      this.cache.position = read(STORAGE_KEYS.position, DEFAULT_POSITION) ?? DEFAULT_POSITION;
      const rawSitePositions = read(STORAGE_KEYS.sitePositions, {});
      this.cache.sitePositions = rawSitePositions !== null && typeof rawSitePositions === "object" && !Array.isArray(rawSitePositions) ? rawSitePositions : {};
      const storedServices = read(STORAGE_KEYS.enabledServices, null);
      this.cache.enabledServices = Array.isArray(storedServices) ? storedServices : null;
      this.cache.setupComplete = read(STORAGE_KEYS.setupComplete, false) === true;
      const rawSetupShowCount = read(STORAGE_KEYS.setupShowCount, 0);
      this.cache.setupShowCount = typeof rawSetupShowCount === "number" ? rawSetupShowCount : 0;
      const rawSpennId = read(STORAGE_KEYS.spennId, null);
      this.cache.spennId = typeof rawSpennId === "string" ? rawSpennId : null;
      const rawLanguage = read(STORAGE_KEYS.language, "no");
      this.cache.language = typeof rawLanguage === "string" && rawLanguage.length > 0 ? rawLanguage : "no";
      const rawBlockyUrl = read(STORAGE_KEYS.blockyUrl, null);
      this.cache.blockyUrl = typeof rawBlockyUrl === "string" ? rawBlockyUrl : null;
      const rawBlockyDuration = read(STORAGE_KEYS.blockyDuration, DEFAULT_BLOCKY_DURATION);
      this.cache.blockyDuration = typeof rawBlockyDuration === "string" ? rawBlockyDuration : DEFAULT_BLOCKY_DURATION;
      const rawBlockyGroups = read(STORAGE_KEYS.blockyGroups, "");
      this.cache.blockyGroups = typeof rawBlockyGroups === "string" ? rawBlockyGroups : "";
    }
    getHiddenSites() {
      return this.cache.hiddenSites;
    }
    isSiteHidden(host) {
      const normalized = this.normalizeHost(host);
      return this.cache.hiddenSites.has(normalized);
    }
    async hideSite(host) {
      const normalized = this.normalizeHost(host);
      if (!this.cache.hiddenSites.has(normalized)) {
        this.cache.hiddenSites.add(normalized);
        await this.storage.set(STORAGE_KEYS.hiddenSites, [...this.cache.hiddenSites]);
      }
    }
    async resetHiddenSites() {
      this.cache.hiddenSites = new Set;
      await this.storage.set(STORAGE_KEYS.hiddenSites, []);
    }
    normalizeHost(host) {
      let h = host.trim().toLowerCase();
      if (h.startsWith("www.")) {
        h = h.slice(4);
      }
      h = h.replace(/^\.+|\.+$/g, "");
      return h;
    }
    getBlacklistedSites() {
      return this.cache.blacklistedSites;
    }
    isSiteBlacklisted(host) {
      return this.cache.blacklistedSites.has(this.normalizeHost(host));
    }
    async blacklistSite(host) {
      const normalized = this.normalizeHost(host);
      if (!this.cache.blacklistedSites.has(normalized)) {
        this.cache.blacklistedSites.add(normalized);
        await this.storage.set(STORAGE_KEYS.blacklistedSites, [...this.cache.blacklistedSites]);
      }
    }
    async unblacklistSite(host) {
      const normalized = this.normalizeHost(host);
      if (this.cache.blacklistedSites.has(normalized)) {
        this.cache.blacklistedSites.delete(normalized);
        await this.storage.set(STORAGE_KEYS.blacklistedSites, [...this.cache.blacklistedSites]);
      }
    }
    async resetBlacklistedSites() {
      this.cache.blacklistedSites = new Set;
      await this.storage.set(STORAGE_KEYS.blacklistedSites, []);
    }
    getTheme() {
      return this.cache.theme;
    }
    async setTheme(theme) {
      this.cache.theme = theme;
      await this.storage.set(STORAGE_KEYS.theme, theme);
    }
    getStartMinimized() {
      return this.cache.startMinimized;
    }
    async setStartMinimized(value) {
      this.cache.startMinimized = value;
      await this.storage.set(STORAGE_KEYS.startMinimized, value);
    }
    getAdblockDetection() {
      return this.cache.adblockDetection;
    }
    async setAdblockDetection(value) {
      this.cache.adblockDetection = value;
      await this.storage.set(STORAGE_KEYS.adblockDetection, value);
    }
    getPosition() {
      return this.cache.sitePositions[this.currentHost] || this.cache.position;
    }
    getDefaultPosition() {
      return this.cache.position;
    }
    async setDefaultPosition(position) {
      this.cache.position = position;
      await this.storage.set(STORAGE_KEYS.position, position);
    }
    async setPositionForSite(position) {
      this.cache.sitePositions[this.currentHost] = position;
      const hosts = Object.keys(this.cache.sitePositions);
      if (hosts.length > MAX_SITE_POSITIONS) {
        const toRemove = hosts.slice(0, hosts.length - MAX_SITE_POSITIONS);
        for (const host of toRemove) {
          delete this.cache.sitePositions[host];
        }
      }
      await this.storage.set(STORAGE_KEYS.sitePositions, this.cache.sitePositions);
    }
    getEnabledServices() {
      return this.cache.enabledServices || getDefaultEnabledServices();
    }
    isServiceEnabled(serviceId) {
      return this.getEnabledServices().includes(serviceId);
    }
    async setServiceEnabled(serviceId, enabled) {
      const current = this.getEnabledServices();
      let updated;
      if (enabled && !current.includes(serviceId)) {
        updated = [...current, serviceId];
      } else if (!enabled && current.includes(serviceId)) {
        updated = current.filter((s) => s !== serviceId);
      } else {
        return;
      }
      this.cache.enabledServices = updated;
      await this.storage.set(STORAGE_KEYS.enabledServices, updated);
    }
    cacheEnabledServices(services) {
      this.cache.enabledServices = services;
    }
    async setEnabledServices(services) {
      this.cache.enabledServices = services;
      await this.storage.set(STORAGE_KEYS.enabledServices, services);
    }
    isSetupComplete() {
      return this.cache.setupComplete;
    }
    getSetupShowCount() {
      return this.cache.setupShowCount;
    }
    async setSetupComplete(complete) {
      this.cache.setupComplete = complete;
      await this.storage.set(STORAGE_KEYS.setupComplete, complete);
    }
    async verifySetupSelection(expectedServices) {
      try {
        const data = await storageGetMany(this.storage, [
          STORAGE_KEYS.setupComplete,
          STORAGE_KEYS.enabledServices
        ]);
        const persistedSetupComplete = data[STORAGE_KEYS.setupComplete] === true;
        const persistedServices = Array.isArray(data[STORAGE_KEYS.enabledServices]) ? data[STORAGE_KEYS.enabledServices] : null;
        if (!persistedSetupComplete || !persistedServices) {
          return false;
        }
        const normalizeServices = (services) => [...new Set(services)].sort((a, b) => a.localeCompare(b));
        const actual = normalizeServices(persistedServices);
        const expected = normalizeServices(expectedServices);
        return actual.length === expected.length && actual.every((serviceId, index) => serviceId === expected[index]);
      } catch {
        return false;
      }
    }
    async incrementSetupShowCount() {
      this.cache.setupShowCount++;
      await this.storage.set(STORAGE_KEYS.setupShowCount, this.cache.setupShowCount);
    }
    getLanguage() {
      return this.cache.language;
    }
    getSpennId() {
      return this.cache.spennId;
    }
    async setSpennId(spennId) {
      this.cache.spennId = spennId;
      if (spennId) {
        await this.storage.set(STORAGE_KEYS.spennId, spennId);
      } else {
        await this.storage.remove([STORAGE_KEYS.spennId]);
      }
    }
    getBlockyUrl() {
      return this.cache.blockyUrl;
    }
    async setBlockyUrl(url) {
      if (url) {
        await this.storage.set(STORAGE_KEYS.blockyUrl, url);
      } else {
        await this.storage.remove([STORAGE_KEYS.blockyUrl]);
      }
      this.cache.blockyUrl = url;
    }
    getBlockyDuration() {
      return this.cache.blockyDuration;
    }
    async setBlockyDuration(duration) {
      await this.storage.set(STORAGE_KEYS.blockyDuration, duration);
      this.cache.blockyDuration = duration;
    }
    getBlockyGroups() {
      return this.cache.blockyGroups;
    }
    async setBlockyGroups(groups) {
      if (groups) {
        await this.storage.set(STORAGE_KEYS.blockyGroups, groups);
      } else {
        await this.storage.remove([STORAGE_KEYS.blockyGroups]);
      }
      this.cache.blockyGroups = groups;
    }
  }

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
    for (let i = 0;i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }
  function djb2Hash32(str) {
    let hash = 5381;
    for (let i = 0;i < str.length; i++) {
      hash = (hash << 5) + hash + str.charCodeAt(i) | 0;
    }
    return hash >>> 0;
  }
  function buildHostBloom(hosts) {
    const bytes = new Uint8Array(BLOOM_BYTES);
    for (const host of hosts) {
      const normalized = stripWww(host);
      const h1 = fnv1a32(normalized);
      const h2 = djb2Hash32(normalized) | 1;
      for (let i = 0;i < BLOOM_HASHES; i++) {
        const bit = h1 + Math.imul(i, h2) & BLOOM_MASK;
        bytes[bit >>> 3] = (bytes[bit >>> 3] ?? 0) | 1 << (bit & 7);
      }
    }
    let binary = "";
    for (let i = 0;i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }
  function testNormalizedHostInBloom(rawBytes, normalizedHost) {
    const h1 = fnv1a32(normalizedHost);
    const h2 = djb2Hash32(normalizedHost) | 1;
    for (let i = 0;i < BLOOM_HASHES; i++) {
      const bit = h1 + Math.imul(i, h2) & BLOOM_MASK;
      if ((rawBytes.charCodeAt(bit >>> 3) & 1 << (bit & 7)) === 0) {
        return false;
      }
    }
    return true;
  }
  function getOwnAlias(domainAliases, host) {
    if (!Object.hasOwn(domainAliases, host)) {
      return;
    }
    const value = domainAliases[host];
    return typeof value === "string" && value.length > 0 ? value : undefined;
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
    const aliasedHost = getOwnAlias(domainAliases, host) ?? (lower !== host ? getOwnAlias(domainAliases, lower) : undefined);
    if (aliasedHost) {
      const aliasNormalized = stripWww(aliasedHost);
      if (aliasNormalized && aliasNormalized !== noWww && testNormalizedHostInBloom(rawBytes, aliasNormalized)) {
        return true;
      }
    }
    const aliasedNoWww = noWww !== lower ? getOwnAlias(domainAliases, noWww) : undefined;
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
    const aliasedHost = getOwnAlias(domainAliases, currentHost) ?? (lower !== currentHost ? getOwnAlias(domainAliases, lower) : undefined);
    if (aliasedHost) {
      const aliasIdx = bucketIndexForHost(aliasedHost);
      if (!indices.includes(aliasIdx)) {
        indices.push(aliasIdx);
      }
    }
    const aliasedNoWww = noWww !== lower ? getOwnAlias(domainAliases, noWww) : undefined;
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
  var FALLBACK_REMINDER_BY_HOST = new Map;
  for (const service of Object.values(SERVICES_FALLBACK)) {
    if (!service.reminderDomain)
      continue;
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
      if (hostIndex.length < 2 || !hostIndex.startsWith(`
`) || !hostIndex.endsWith(`
`)) {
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
    const aliasedHost = getOwnAlias(domainAliases, currentHost) ?? (lower !== currentHost ? getOwnAlias(domainAliases, lower) : undefined);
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
      if (!service?.reminderDomain)
        continue;
      const isServiceDomain = currentHost === service.reminderDomain || currentHost === "www." + service.reminderDomain;
      if (!isServiceDomain)
        continue;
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
      if (elapsed < CONFIG.messageDuration)
        return true;
    }
    return false;
  }

  // src/core/feed.ts
  function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }
  function isValidFeed(feed) {
    return feed !== null && typeof feed === "object" && "merchants" in feed && isPlainObject(feed.merchants);
  }
  function isUnifiedFeedFormat(feed) {
    return feed.services !== undefined && typeof feed.services === "object";
  }
  function serializeHostIndex(hosts) {
    const hostList = Array.isArray(hosts) ? hosts : Array.from(hosts);
    return `
${hostList.join(`
`)}
`;
  }
  function partitionMerchantsByBucket(merchants) {
    const buckets = Array.from({ length: FEED_BUCKET_COUNT }, () => ({}));
    for (const [hostKey, merchant] of Object.entries(merchants)) {
      const bucketIdx = bucketIndexForHost(hostKey);
      buckets[bucketIdx][hostKey] = merchant;
    }
    return buckets;
  }
  function isFreshFeedTime(value) {
    return typeof value === "number" && value > 0 && Date.now() - value < CONFIG.cacheDuration;
  }

  class FeedManager {
    storage;
    fetcher;
    services = { ...SERVICES_FALLBACK };
    constructor(storage, fetcher) {
      this.storage = storage;
      this.fetcher = fetcher;
    }
    getServices() {
      return this.services;
    }
    async getFeedForHost(currentHost, preloaded) {
      if (isShardedStorage(this.storage) && this.fetcher.fetchFeedConditional) {
        return this.getShardedFeedForHost(this.storage, currentHost, preloaded);
      }
      return this.getMonolithicFeed(preloaded);
    }
    async getMonolithicFeed(preloaded) {
      const storedTime = preloaded && STORAGE_KEYS.feedTime in preloaded ? preloaded[STORAGE_KEYS.feedTime] : await this.storage.get(STORAGE_KEYS.feedTime, null);
      if (isFreshFeedTime(storedTime)) {
        const storedData = preloaded && STORAGE_KEYS.feedData in preloaded ? preloaded[STORAGE_KEYS.feedData] : await this.storage.get(STORAGE_KEYS.feedData, null);
        if (isValidFeed(storedData)) {
          this.updateServicesFromFeed(storedData);
          return storedData;
        }
      }
      const feed = await this.fetcher.fetchFeed(CONFIG.feedUrl);
      if (feed && isValidFeed(feed)) {
        await this.cacheMonolithicFeed(feed);
        return feed;
      }
      return null;
    }
    async cacheMonolithicFeed(data) {
      this.updateServicesFromFeed(data);
      try {
        await this.storage.set(STORAGE_KEYS.feedData, data);
        await this.storage.set(STORAGE_KEYS.feedTime, Date.now());
        await this.storage.set(STORAGE_KEYS.hostIndex, serializeHostIndex(Object.keys(data.merchants)));
      } catch {}
    }
    async getShardedFeedForHost(storage, currentHost, preloaded) {
      const bucketKeys = getCandidateBucketKeys(currentHost, DOMAIN_ALIASES);
      const dataKeys = [STORAGE_KEYS.feedServices, ...bucketKeys];
      const storedTime = preloaded && STORAGE_KEYS.feedTime in preloaded ? preloaded[STORAGE_KEYS.feedTime] : await storage.get(STORAGE_KEYS.feedTime, null);
      if (isFreshFeedTime(storedTime)) {
        const source = preloaded && dataKeys.every((key) => (key in preloaded)) ? preloaded : await storage.getMany(dataKeys);
        const cached = this.extractHostFeed(source, bucketKeys);
        if (cached) {
          this.updateServicesFromFeed(cached);
          return cached;
        }
      }
      const snapshot = await storage.getMany([
        STORAGE_KEYS.feedGeneration,
        STORAGE_KEYS.feedTime,
        STORAGE_KEYS.feedEtag,
        ...dataKeys
      ]);
      const capturedGeneration = normalizeFeedGeneration(snapshot[STORAGE_KEYS.feedGeneration]);
      const snapshotFeed = this.extractHostFeed(snapshot, bucketKeys);
      if (snapshotFeed && isFreshFeedTime(snapshot[STORAGE_KEYS.feedTime])) {
        this.updateServicesFromFeed(snapshotFeed);
        return snapshotFeed;
      }
      let staleCached = null;
      let storedEtag;
      const rawEtag = snapshot[STORAGE_KEYS.feedEtag];
      if (snapshotFeed && typeof rawEtag === "string" && rawEtag.trim().length > 0) {
        staleCached = snapshotFeed;
        storedEtag = rawEtag.trim();
      }
      const conditional = await this.fetcher.fetchFeedConditional(CONFIG.feedUrl, storedEtag, capturedGeneration);
      if (conditional?.notModified && staleCached && storedEtag) {
        const refreshItems = {
          [STORAGE_KEYS.feedTime]: Date.now()
        };
        const responseEtag = typeof conditional.etag === "string" && conditional.etag.trim().length > 0 ? conditional.etag.trim() : null;
        if (responseEtag && responseEtag !== storedEtag) {
          refreshItems[STORAGE_KEYS.feedEtag] = responseEtag;
        }
        let outcome = "error";
        let conflictGeneration = capturedGeneration;
        try {
          const commit = await storage.commitFeedCache(capturedGeneration, refreshItems);
          outcome = commit.committed ? "committed" : "conflict";
          conflictGeneration = commit.generation;
        } catch {
          outcome = "error";
        }
        if (outcome === "error") {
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
            const retry = await this.fetcher.fetchFeedConditional(CONFIG.feedUrl, undefined, conflictGeneration);
            if (retry && !retry.notModified && isValidFeed(retry.feed)) {
              if (retry.fromFallback) {
                const fresher = await this.readFreshHostFeed(storage, bucketKeys, dataKeys);
                if (fresher) {
                  return fresher;
                }
                this.updateServicesFromFeed(retry.feed);
                return retry.feed;
              }
              return this.storeAndSliceFeed(storage, currentHost, retry.feed, retry.etag, conflictGeneration, bucketKeys, dataKeys);
            }
            return null;
          }
        }
        this.updateServicesFromFeed(staleCached);
        return staleCached;
      }
      if (conditional && !conditional.notModified && isValidFeed(conditional.feed)) {
        if (conditional.fromFallback) {
          return this.useFallbackFeed(storage, currentHost, conditional.feed, snapshotFeed, capturedGeneration, bucketKeys, dataKeys);
        }
        return this.storeAndSliceFeed(storage, currentHost, conditional.feed, conditional.etag, capturedGeneration, bucketKeys, dataKeys);
      }
      return null;
    }
    extractHostFeed(values, bucketKeys) {
      if (!bucketKeys.every((key) => isPlainObject(values[key]))) {
        return null;
      }
      const merchants = bucketKeys.length === 1 ? values[bucketKeys[0]] : Object.assign({}, ...bucketKeys.map((key) => values[key]));
      const rawServices = values[STORAGE_KEYS.feedServices];
      const services = isPlainObject(rawServices) ? rawServices : {};
      return { services, merchants };
    }
    async readFreshHostFeed(storage, bucketKeys, dataKeys) {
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
    async useFallbackFeed(storage, currentHost, packaged, staleFeed, expectedGeneration, bucketKeys, dataKeys) {
      const feedTime = Date.now() - CONFIG.cacheDuration + CONFIG.fallbackCacheDuration;
      if (!staleFeed) {
        return this.storeAndSliceFeed(storage, currentHost, packaged, null, expectedGeneration, bucketKeys, dataKeys, feedTime);
      }
      let committed = false;
      try {
        const commit = await storage.commitFeedCache(expectedGeneration, {
          [STORAGE_KEYS.feedTime]: feedTime
        });
        committed = commit.committed;
      } catch {}
      if (committed) {
        this.updateServicesFromFeed(staleFeed);
        return staleFeed;
      }
      const newer = await this.readFreshHostFeed(storage, bucketKeys, dataKeys);
      if (newer) {
        return newer;
      }
      this.updateServicesFromFeed(packaged);
      return packaged;
    }
    async storeAndSliceFeed(storage, currentHost, feed, etag, expectedGeneration, bucketKeys, dataKeys, feedTime = Date.now()) {
      const buckets = partitionMerchantsByBucket(feed.merchants);
      const normalizedEtag = typeof etag === "string" && etag.trim().length > 0 ? etag.trim() : null;
      const items = {
        [STORAGE_KEYS.feedTime]: feedTime,
        [STORAGE_KEYS.feedServices]: feed.services ?? {},
        [STORAGE_KEYS.hostBloom]: buildHostBloom(Object.keys(feed.merchants)),
        [STORAGE_KEYS.feedEtag]: normalizedEtag,
        [STORAGE_KEYS.feedData]: null,
        [STORAGE_KEYS.hostIndex]: null
      };
      for (let i = 0;i < FEED_BUCKET_COUNT; i++) {
        items[getFeedBucketKey(i)] = buckets[i];
      }
      let committed = false;
      try {
        const result = await storage.commitFeedCache(expectedGeneration, items, [
          STORAGE_KEYS.feedData,
          STORAGE_KEYS.hostIndex
        ]);
        committed = result.committed;
      } catch {}
      if (!committed) {
        const newer = await this.readFreshHostFeed(storage, bucketKeys, dataKeys);
        if (newer) {
          return newer;
        }
      }
      this.updateServicesFromFeed(feed);
      const bucketIndices = getCandidateBucketIndices(currentHost, DOMAIN_ALIASES);
      const merchants = bucketIndices.length === 1 ? buckets[bucketIndices[0]] : Object.assign({}, ...bucketIndices.map((idx) => buckets[idx]));
      return { services: feed.services, merchants };
    }
    updateServicesFromFeed(feed) {
      if (feed.services) {
        this.services = mergeServices(feed.services, SERVICES_FALLBACK);
      }
    }
  }
  async function isKnownMerchantHost(storage, currentHost, domainAliases) {
    const hostIndex = await storage.get(STORAGE_KEYS.hostIndex, null);
    return checkHostIndexValue(hostIndex, currentHost, domainAliases);
  }

  // src/core/merchant-matching.ts
  var WHITESPACE_RE = /\s/g;
  var RANGE_NUMBER_RE = /\d+\s*[-\u2013]\s*\d+/;
  var VARIABLE_PREFIX_RE = /^(opptil|opp til|up to)\s*/i;
  var RANGE_PERCENT_RE = /(\d+[,.]?\d*)\s*[-\u2013]\s*(\d+[,.]?\d*)\s*%/;
  var PERCENT_RE = /(\d+[,.]?\d*)\s*%/;
  var POINTS_PER_SPEND_RE = /^([\d\s]+(?:[,.]\d+)?)\s*(?!kr)\p{L}[^/]*\/\s*([\d\s]+(?:[,.]\d+)?)\s*kr/iu;
  var FIXED_POINTS_RE = /^([\d\s]+(?:[,.]\d+)?)\s*(?!kr)\p{L}/iu;
  var FIXED_KR_RE = /(\d+[,.]?\d*)\s*kr/i;
  var TRAILING_SLASHES_RE = /\/+$/;
  function parseNorwegianNumber(text) {
    return parseFloat(text.replace(WHITESPACE_RE, "").replace(",", "."));
  }
  function parseCashbackRate(description, pointValueNok) {
    if (!description)
      return { value: 0, type: "percent", isVariable: false };
    const normalized = description.toLowerCase().trim();
    const isVariable = normalized.startsWith("opptil") || normalized.startsWith("opp til") || normalized.startsWith("up to") || RANGE_NUMBER_RE.test(normalized);
    const cleanDesc = description.replace(VARIABLE_PREFIX_RE, "").trim();
    const rangePercentMatch = cleanDesc.match(RANGE_PERCENT_RE);
    if (rangePercentMatch?.[2]) {
      const value = parseFloat(rangePercentMatch[2].replace(",", "."));
      return { value, type: "percent", isVariable };
    }
    const percentMatch = cleanDesc.match(PERCENT_RE);
    if (percentMatch?.[1]) {
      const value = parseFloat(percentMatch[1].replace(",", "."));
      return { value, type: "percent", isVariable };
    }
    if (pointValueNok) {
      const rateMatch = cleanDesc.match(POINTS_PER_SPEND_RE);
      if (rateMatch?.[1] && rateMatch[2]) {
        const points = parseNorwegianNumber(rateMatch[1]);
        const spend = parseNorwegianNumber(rateMatch[2]);
        return { value: points * pointValueNok / spend * 100, type: "percent", isVariable };
      }
      const pointsMatch = cleanDesc.match(FIXED_POINTS_RE);
      if (pointsMatch?.[1]) {
        return { value: parseNorwegianNumber(pointsMatch[1]) * pointValueNok, type: "fixed", isVariable };
      }
    }
    const fixedMatch = cleanDesc.match(FIXED_KR_RE);
    if (fixedMatch?.[1]) {
      const value = parseFloat(fixedMatch[1].replace(",", "."));
      return { value, type: "fixed", isVariable };
    }
    return { value: 0, type: "percent", isVariable: false };
  }
  function compareCashbackRates(a, b, avgPurchaseAmount = 500) {
    if (a.type !== b.type) {
      const monetaryA = a.type === "percent" ? a.value / 100 * avgPurchaseAmount : a.value;
      const monetaryB = b.type === "percent" ? b.value / 100 * avgPurchaseAmount : b.value;
      if (monetaryA > monetaryB)
        return -1;
      if (monetaryA < monetaryB)
        return 1;
      if (a.type === "percent")
        return -1;
      return 1;
    }
    if (a.value > b.value)
      return -1;
    if (a.value < b.value)
      return 1;
    if (!a.isVariable && b.isVariable)
      return -1;
    if (a.isVariable && !b.isVariable)
      return 1;
    return 0;
  }
  function tryHost(merchants, host) {
    if (merchants[host]) {
      return merchants[host];
    }
    if (host.startsWith("www.")) {
      const noWww = host.slice(4);
      if (merchants[noWww]) {
        return merchants[noWww];
      }
    } else {
      const withWww = "www." + host;
      if (merchants[withWww]) {
        return merchants[withWww];
      }
    }
    return null;
  }
  function normalizePathPrefix(pathname, caseSensitive = false) {
    const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
    const withoutTrailingSlash = normalized.replace(TRAILING_SLASHES_RE, "") || "/";
    return caseSensitive ? withoutTrailingSlash : withoutTrailingSlash.toLowerCase();
  }
  function offerMatchesNormalizedPath(offerPath, currentPath) {
    if (offerPath === "/") {
      return currentPath === "/";
    }
    return currentPath === offerPath || currentPath.startsWith(`${offerPath}/`);
  }
  function findBestOffer(feed, currentHost, enabledServices, services = SERVICES_FALLBACK, currentPathname = "/") {
    if (!feed?.merchants || enabledServices.length === 0) {
      return null;
    }
    const { merchants } = feed;
    const isUnified = isUnifiedFeedFormat(feed);
    let merchant = tryHost(merchants, currentHost);
    if (!merchant) {
      const aliasedHost = DOMAIN_ALIASES[currentHost];
      if (aliasedHost) {
        merchant = tryHost(merchants, aliasedHost);
      }
    }
    if (!merchant && currentHost.startsWith("www.")) {
      const aliasedNoWww = DOMAIN_ALIASES[currentHost.slice(4)];
      if (aliasedNoWww) {
        merchant = tryHost(merchants, aliasedNoWww);
      }
    }
    if (!merchant) {
      return null;
    }
    if (isUnified && merchant.offers) {
      const offers = merchant.offers;
      if (offers.length === 0) {
        return null;
      }
      const enabledSet = offers.length > 1 ? new Set(enabledServices) : null;
      let normalizedCurrentLower = null;
      let normalizedCurrentSensitive = null;
      let bestOffer = null;
      let bestSpecificity = -1;
      let bestRate = null;
      for (let i = 0;i < offers.length; i++) {
        const offer = offers[i];
        const isEnabled = enabledSet ? enabledSet.has(offer.serviceId) : enabledServices.includes(offer.serviceId);
        if (!isEnabled) {
          continue;
        }
        let specificity = -1;
        if (offer.matchPathPrefix) {
          const caseSensitive = Boolean(offer.matchPathCaseSensitive);
          let currentPath;
          if (caseSensitive) {
            normalizedCurrentSensitive ??= normalizePathPrefix(currentPathname, true);
            currentPath = normalizedCurrentSensitive;
          } else {
            normalizedCurrentLower ??= normalizePathPrefix(currentPathname, false);
            currentPath = normalizedCurrentLower;
          }
          const offerPath = normalizePathPrefix(offer.matchPathPrefix, caseSensitive);
          if (!offerMatchesNormalizedPath(offerPath, currentPath)) {
            continue;
          }
          specificity = offerPath.length;
        }
        if (!bestOffer) {
          bestOffer = offer;
          bestSpecificity = specificity;
          continue;
        }
        if (specificity !== bestSpecificity) {
          if (specificity > bestSpecificity) {
            bestOffer = offer;
            bestSpecificity = specificity;
            bestRate = null;
          }
          continue;
        }
        if (!bestRate) {
          bestRate = parseCashbackRate(bestOffer.cashbackDescription, services[bestOffer.serviceId]?.pointValueNok);
        }
        const candidateRate = parseCashbackRate(offer.cashbackDescription, services[offer.serviceId]?.pointValueNok);
        if (compareCashbackRates(candidateRate, bestRate) < 0) {
          bestOffer = offer;
          bestRate = candidateRate;
        }
      }
      if (!bestOffer) {
        return null;
      }
      const service2 = services[bestOffer.serviceId] || services.trumf;
      if (!service2) {
        return null;
      }
      return {
        merchant: {
          hostName: merchant.hostName,
          name: merchant.name
        },
        offer: bestOffer,
        service: service2,
        name: merchant.name,
        urlName: bestOffer.urlName,
        cashbackDescription: bestOffer.cashbackDescription,
        cashbackDetails: bestOffer.cashbackDetails || null
      };
    }
    const service = services.trumf;
    if (!service || !enabledServices.includes("trumf")) {
      return null;
    }
    return {
      merchant: {
        hostName: merchant.hostName,
        name: merchant.name
      },
      offer: {
        serviceId: "trumf",
        urlName: merchant.urlName || "",
        cashbackDescription: merchant.cashbackDescription || ""
      },
      service,
      name: merchant.name,
      urlName: merchant.urlName || "",
      cashbackDescription: merchant.cashbackDescription || "",
      cashbackDetails: null
    };
  }

  // src/main.ts
  function markMessageShown(sessionStorage2, currentHost, currentPathname = "/") {
    const messageShownKey = getMessageShownKey(currentHost, currentPathname);
    sessionStorage2.set(messageShownKey, Date.now().toString());
  }
  async function initialize(adapters, currentHost, currentPathname = "/", prefetched) {
    const { storage, fetcher, i18n } = adapters;
    const settings = new Settings(storage, currentHost);
    const useShardedCache = isShardedStorage(storage);
    const candidateBucketKeys = useShardedCache ? getCandidateBucketKeys(currentHost, DOMAIN_ALIASES) : [];
    let preloaded;
    if (prefetched && STORAGE_KEYS.version in prefetched) {
      if (prefetched[STORAGE_KEYS.version] !== CURRENT_VERSION) {
        await settings.load(prefetched);
      } else {
        const hostMightMatch = useShardedCache ? mightContainHost(prefetched[STORAGE_KEYS.hostBloom], currentHost, DOMAIN_ALIASES) !== false : checkHostIndexValue(prefetched[STORAGE_KEYS.hostIndex], currentHost, DOMAIN_ALIASES) !== false;
        const keysToFetch = [];
        for (const key of SETTINGS_STORAGE_KEYS) {
          if (!(key in prefetched)) {
            keysToFetch.push(key);
          }
        }
        if (hostMightMatch) {
          const feedKeys = useShardedCache ? [STORAGE_KEYS.feedTime, STORAGE_KEYS.feedServices, ...candidateBucketKeys] : [STORAGE_KEYS.feedTime];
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
      const base = prefetched ?? {};
      const desiredKeys = useShardedCache ? [
        STORAGE_KEYS.version,
        ...SETTINGS_STORAGE_KEYS,
        STORAGE_KEYS.hostBloom,
        STORAGE_KEYS.feedTime,
        STORAGE_KEYS.feedServices,
        ...candidateBucketKeys
      ] : [STORAGE_KEYS.version, ...SETTINGS_STORAGE_KEYS, STORAGE_KEYS.hostIndex, STORAGE_KEYS.feedTime];
      const keysToFetch = desiredKeys.filter((key) => !(key in base));
      const fetched = keysToFetch.length > 0 ? await storageGetMany(storage, keysToFetch) : {};
      const combined = { ...base };
      for (const key of keysToFetch) {
        combined[key] = fetched[key];
      }
      await settings.load(combined);
      if (combined[STORAGE_KEYS.version] === CURRENT_VERSION) {
        preloaded = combined;
      }
    }
    if (settings.isSiteHidden(currentHost) || settings.isSiteBlacklisted(currentHost)) {
      return { status: "blocked" };
    }
    const feedManager = new FeedManager(storage, fetcher);
    let bloomCheck = useShardedCache && preloaded ? mightContainHost(preloaded[STORAGE_KEYS.hostBloom], currentHost, DOMAIN_ALIASES) : null;
    if (bloomCheck === false && !settings.isSetupComplete()) {
      const freshBloom = await storage.get(STORAGE_KEYS.hostBloom, null);
      bloomCheck = mightContainHost(freshBloom, currentHost, DOMAIN_ALIASES);
      if (bloomCheck !== false && preloaded) {
        preloaded = undefined;
      }
    }
    if (bloomCheck === false) {
      return { status: "no-match", settings };
    }
    if (bloomCheck === null) {
      const isKnown = preloaded && STORAGE_KEYS.hostIndex in preloaded ? checkHostIndexValue(preloaded[STORAGE_KEYS.hostIndex], currentHost, DOMAIN_ALIASES) : await isKnownMerchantHost(storage, currentHost, DOMAIN_ALIASES);
      if (isKnown === false) {
        return { status: "no-match", settings };
      }
    }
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
    await i18n.loadMessages(settings.getLanguage());
    return { status: "match", settings, feedManager, match };
  }

  // src/ui/styles/base.css
  var base_default = `/**
 * Base CSS for BonusVarsler notifications
 * Shared styles for all notification types
 */

:host {
    all: initial;
    direction: ltr;
    text-align: left;
    font-family: 'Segoe UI', system-ui, sans-serif;
    font-size: 15px;
    line-height: 1.6;
    --bg: #fff;
    --bg-transparent: rgba(255, 255, 255, 0.97);
    --bg-header: #f3f3f3;
    --border: #ececec;
    --text: #333;
    --text-muted: #666;
    --accent: #4D4DFF;
    --accent-hover: #3232ff;
    --shadow: rgba(0,0,0,0.3);
    --info-bg: #ccc;
    --btn-bg: #e8e8e8;
    --btn-bg-active: #4D4DFF;
    color: var(--text);
}

:host(.tbvl-dark) {
    --bg: #2a2a2a;
    --bg-transparent: rgba(42, 42, 42, 0.97);
    --bg-header: #363636;
    --border: #4a4a4a;
    --text: #e0e0e0;
    --text-muted: #a0a0a0;
    --accent: #8c8cff;
    --accent-hover: #7a7aff;
    --shadow: rgba(0,0,0,0.4);
    --info-bg: #5a5a5a;
    --btn-bg: #4a4a4a;
    --btn-bg-active: #8c8cff;
}

@media (prefers-color-scheme: dark) {
    :host(.tbvl-system) {
        --bg: #2a2a2a;
        --bg-transparent: rgba(42, 42, 42, 0.97);
        --bg-header: #363636;
        --border: #4a4a4a;
        --text: #e0e0e0;
        --text-muted: #a0a0a0;
        --accent: #8c8cff;
        --accent-hover: #7a7aff;
        --shadow: rgba(0,0,0,0.4);
        --info-bg: #5a5a5a;
        --btn-bg: #4a4a4a;
        --btn-bg-active: #8c8cff;
    }
}

*,
*::before,
*::after {
    box-sizing: border-box;
}

button,
input {
    font-family: inherit;
    font-size: inherit;
    line-height: inherit;
    color: inherit;
    margin: 0;
}

button {
    background: transparent;
    border: none;
    padding: 0;
    text-align: left;
}

a {
    color: inherit;
    text-decoration: none;
}

p,
ol,
li {
    margin: 0;
    padding: 0;
}

button,
a,
input,
[tabindex],
[role="button"],
[role="switch"] {
    outline: none;
}

/* Restore accessible focus indicators for keyboard users */
:host button:focus-visible,
:host a:focus-visible,
:host [tabindex]:focus-visible,
:host [role="button"]:focus-visible,
:host [role="switch"]:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
}

/* Container */
.container {
    position: fixed;
    z-index: 2147483647;
    width: 360px;
    max-width: calc(100vw - 40px);
    background: var(--bg);
    color: var(--text);
    font-family: 'Segoe UI', system-ui, sans-serif;
    font-size: 16px;
    line-height: normal;
    font-weight: 400;
    direction: ltr;
    text-align: left;
    border-radius: 8px;
    box-shadow: 0 8px 24px var(--shadow);
    overflow: hidden;
}

.container.animate-in {
    animation: slideIn 0.4s ease-out;
}

.container.dragging {
    transition: none;
    opacity: 0.9;
}

.container.snapping {
    transition: transform 0.35s cubic-bezier(0.25, 0.46, 0.45, 0.94);
}

/* Position classes */
.container.bottom-right { bottom: 20px; right: 20px; }
.container.bottom-left { bottom: 20px; left: 20px; }
.container.top-right { top: 20px; right: 20px; }
.container.top-left { top: 20px; left: 20px; }

@keyframes slideIn {
    from { opacity: 0; transform: translateY(40px); }
    to { opacity: 1; transform: translateY(0); }
}

/* Header */
.header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 12px 16px;
    background: var(--bg-header);
    border-bottom: 1px solid var(--border);
    user-select: none;
}

.logo {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 18px;
    font-weight: 400;
    color: var(--text);
}

.logo-icon {
    display: inline-block;
    width: 32px;
    height: 32px;
    flex-shrink: 0;
    object-fit: contain;
}

.header-right {
    display: flex;
    align-items: center;
}

/* Close button */
.close-btn {
    width: 22px;
    height: 22px;
    cursor: pointer;
    transition: transform 0.2s;
    position: relative;
    border: none;
    background: transparent;
    padding: 0;
}

.close-btn::before,
.close-btn::after {
    content: '';
    position: absolute;
    top: 50%;
    left: 50%;
    width: 16px;
    height: 2px;
    background: var(--text-muted);
    border-radius: 1px;
}

.close-btn::before {
    transform: translate(-50%, -50%) rotate(45deg);
}

.close-btn::after {
    transform: translate(-50%, -50%) rotate(-45deg);
}

.close-btn:hover {
    transform: scale(1.15);
}

.close-btn:hover::before,
.close-btn:hover::after {
    background: var(--text);
}

/* Body */
.body {
    padding: 16px;
    /* Leave room for the header and the 20px corner offsets so the end stays scrollable into view */
    max-height: min(540px, calc(100vh - 100px));
    opacity: 1;
    visibility: visible;
    overflow-y: auto;
    transition: max-height 0.3s ease, opacity 0.2s ease, padding 0.3s ease, visibility 0s linear 0s;
}
`;

  // src/ui/styles/notification.css
  var notification_default = `/**
 * Main notification CSS
 * Extends base.css for the main cashback notification
 */

/* Settings button */
.settings-btn {
    width: 20px;
    height: 20px;
    cursor: pointer;
    opacity: 0.6;
    transition: opacity 0.2s, transform 0.2s;
    margin-right: 12px;
}

.settings-btn:hover {
    opacity: 1;
    transform: rotate(30deg);
}

:host(.tbvl-dark) .settings-btn {
    filter: invert(1);
}

@media (prefers-color-scheme: dark) {
    :host(.tbvl-system) .settings-btn {
        filter: invert(1);
    }
}

/* Minimize button */
.minimize-btn {
    width: 20px;
    height: 20px;
    cursor: pointer;
    opacity: 0.6;
    transition: opacity 0.2s ease, transform 0.2s ease;
    margin-right: 12px;
    display: flex;
    align-items: center;
    justify-content: center;
}

.minimize-btn:hover {
    opacity: 1;
}

.minimize-btn::before {
    content: '';
    width: 12px;
    height: 2px;
    background: var(--text-muted);
    border-radius: 1px;
}

.minimize-btn:hover::before {
    background: var(--text);
}

/* Cashback display */
.cashback {
    display: block;
    font-size: 20px;
    font-weight: 700;
    color: var(--accent);
    margin-bottom: 6px;
}

.cashback.has-details {
    cursor: pointer;
    position: relative;
}

/* Cashback tooltip */
.cashback-tooltip {
    display: none;
    position: fixed;
    width: 320px;
    max-height: 70vh;
    overflow-y: auto;
    padding: 12px;
    background: var(--bg-transparent, rgba(30, 30, 30, 0.97));
    border: 1px solid var(--border);
    border-radius: 10px;
    box-shadow: 0 4px 12px rgba(0,0,0,0.15);
    font-size: 13px;
    font-weight: 400;
    color: var(--text);
    z-index: 10;
    white-space: normal;
    line-height: 1.4;
}

.cashback.has-details:hover .cashback-tooltip,
.cashback.has-details.tooltip-visible .cashback-tooltip {
    display: block;
}

.cashback-tooltip-item {
    display: flex;
    gap: 8px;
    margin-bottom: 8px;
}

.cashback-tooltip-item:last-child {
    margin-bottom: 0;
}

.cashback-tooltip-value {
    font-weight: 600;
    color: var(--accent);
    white-space: nowrap;
    min-width: 45px;
}

.cashback-tooltip-desc {
    flex: 1;
}

/* Subtitle and reminder */
.subtitle {
    display: block;
    font-size: 16px;
    font-weight: 600;
    margin-bottom: 10px;
    color: var(--text);
}

.reminder {
    margin: 0 0 6px;
    font-weight: 500;
    color: var(--text);
}

/* Checklist */
.checklist {
    list-style: decimal;
    margin: 8px 0 0 20px;
    padding: 0;
    font-size: 13px;
    color: var(--text);
}

.checklist li {
    display: list-item;
    margin: 6px 0;
}

/* Action button */
.action-btn {
    display: block;
    margin: 16px auto 0;
    padding: 12px 24px;
    background: var(--accent);
    color: #fff;
    text-decoration: none;
    border-radius: 6px;
    font-weight: 600;
    text-align: center;
    cursor: pointer;
    transition: background 0.2s;
}

.action-btn:hover {
    background: var(--accent-hover);
}

.action-btn[aria-disabled="true"] {
    background: var(--text-muted);
    cursor: not-allowed;
    opacity: 0.72;
}

.action-btn[aria-disabled="true"]:hover {
    background: var(--text-muted);
}

/* Adblock warning state */
.action-btn.adblock {
    background: #c50000;
    cursor: default;
    position: relative;
    padding-right: 36px;
    border: 2px solid #900;
}

/* Start the finite attention pulse only once the notification is visible (not minimized) */
.container:not(.minimized) .action-btn.adblock {
    animation: pulse 0.6s ease-in-out 4 alternate;
}

@media (prefers-reduced-motion: reduce) {
    .container:not(.minimized) .action-btn.adblock {
        animation: none;
    }
}

.action-btn.adblock::before {
    content: "⚠ ";
    font-weight: 400;
}

@keyframes pulse {
    from { transform: scale(1); }
    to { transform: scale(1.03); }
}

@keyframes shake {
    0%, 100% { transform: translateX(0); }
    25% { transform: translateX(-5px); }
    75% { transform: translateX(5px); }
}

/* Recheck icon */
.recheck-icon {
    display: none;
    position: absolute;
    right: 8px;
    top: 50%;
    transform: translateY(-50%);
    font-size: 18px;
    font-weight: 400;
    cursor: pointer;
    pointer-events: auto;
    opacity: 0.8;
    transition: opacity 0.2s, transform 0.2s;
}

.recheck-icon:hover {
    opacity: 1;
}

.action-btn.adblock .recheck-icon {
    display: inline-block;
}

.recheck-icon.spinning {
    animation: spin 0.8s linear infinite;
}

@keyframes spin {
    from { transform: translateY(-50%) rotate(0deg); }
    to { transform: translateY(-50%) rotate(360deg); }
}

/* Code button */
.action-btn.has-code {
    position: relative;
    padding-right: 40px;
}

.copy-icon {
    position: absolute;
    right: 12px;
    top: 50%;
    transform: translateY(-50%);
    font-size: 14px;
    font-weight: 400;
    cursor: pointer;
    opacity: 0.7;
    transition: opacity 0.2s;
}

.copy-icon:hover {
    opacity: 1;
}

.copy-icon.copied {
    opacity: 1;
}

/* Disable Blocky action embedded in Adblocker warning button */
.action-btn.adblock.has-blocky {
    cursor: pointer;
}

.action-btn.adblock.has-blocky:hover {
    background: #a80000;
}

.action-btn.adblock.blocky-busy {
    cursor: wait;
    opacity: 0.85;
}

.blocky-action {
    display: block;
    margin-top: 6px;
    padding: 4px 10px;
    background: rgba(255, 255, 255, 0.18);
    border: 1px solid rgba(255, 255, 255, 0.35);
    border-radius: 4px;
    font-size: 12px;
    font-weight: 600;
    color: #fff;
    transition: background 0.2s;
}

.action-btn.adblock.has-blocky:hover .blocky-action {
    background: rgba(255, 255, 255, 0.28);
}

.blocky-action:focus-visible {
    outline: 2px solid #fff;
    outline-offset: 2px;
}

.blocky-action[hidden],
.blocky-status[hidden] {
    display: none;
}

.blocky-status {
    display: block;
    margin-top: 6px;
    font-size: 11px;
    color: var(--text-muted);
    text-align: center;
}

.blocky-status.error {
    color: #c50000;
    font-weight: 600;
}

:host(.tbvl-dark) .blocky-status.error {
    color: #ff6b6b;
}

@media (prefers-color-scheme: dark) {
    :host(.tbvl-system) .blocky-status.error {
        color: #ff6b6b;
    }
}

/* Hide site link */
.hide-site {
    display: block;
    margin-top: 12px;
    font-size: 11px;
    color: var(--text-muted);
    text-align: center;
    cursor: pointer;
    text-decoration: none;
    transition: color 0.2s;
}

.hide-site:hover {
    color: var(--text);
    text-decoration: underline;
}

/* SpennID field (Spenn click links need the user's SpennID) */
.spenn-id {
    margin-top: 14px;
}

.spenn-id[hidden] {
    display: none;
}

.spenn-id .setting-label {
    margin-bottom: 0;
}

.spenn-id-input {
    display: block;
    width: 100%;
    margin-top: 6px;
    padding: 8px 10px;
    background: var(--btn-bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--text);
    font-size: 14px;
    letter-spacing: 0.04em;
}

.spenn-id-input:focus {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
}

.spenn-id-input[aria-invalid="true"] {
    border-color: #c50000;
}

.blocky-inputs {
    display: flex;
    gap: 8px;
}

.blocky-inputs .blocky-url-input {
    flex: 1;
    width: auto;
    min-width: 0;
    font-size: 13px;
    letter-spacing: normal;
}

.blocky-inputs .blocky-duration-input {
    width: 70px;
    flex-shrink: 0;
    font-size: 13px;
    letter-spacing: normal;
}

.spenn-id-hint {
    display: block;
    margin-top: 4px;
    font-size: 11px;
    color: var(--text-muted);
}

/* Text color stays theme-aware for contrast; the red input border marks the error. */
.spenn-id-hint.invalid {
    color: var(--text);
    font-weight: 600;
}

/* Info link */
.info-link {
    position: absolute;
    bottom: 8px;
    right: 8px;
    width: 16px;
    height: 16px;
    font-size: 9px;
    font-weight: bold;
    color: var(--text);
    background: var(--info-bg);
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    text-decoration: none;
    opacity: 0.2;
    cursor: pointer;
    transition: opacity 0.2s ease;
}

.info-link:hover {
    opacity: 0.45;
}

/* Confirmation state */
.confirmation {
    text-align: center;
    padding: 8px 0;
    color: var(--text);
}

/* Settings panel */
.settings {
    display: none;
}

.settings.active {
    display: block;
}

.content.hidden {
    display: none;
}

.settings-title {
    font-size: 16px;
    font-weight: 600;
    margin-bottom: 16px;
}

:host(.tbvl-dark) .settings-title {
    color: #fff;
}

@media (prefers-color-scheme: dark) {
    :host(.tbvl-system) .settings-title {
        color: #fff;
    }
}

.setting-row {
    margin-bottom: 16px;
}

.setting-label {
    display: block;
    font-size: 13px;
    color: var(--text-muted);
    margin-bottom: 8px;
}

.settings-grid {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 12px 16px;
    align-items: start;
    margin-bottom: 16px;
}

.settings-grid .setting-row {
    margin-bottom: 0;
}

.settings-grid .setting-row:nth-child(2) {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
}

.settings-grid .setting-label {
    margin-bottom: 6px;
}

/* Theme buttons */
.theme-buttons {
    display: flex;
    gap: 8px;
}

.theme-btn {
    flex: 1;
    padding: 8px 12px;
    background: var(--btn-bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--text);
    font-size: 13px;
    cursor: pointer;
    transition: border-color 0.2s, background-color 0.2s, color 0.2s;
    text-align: center;
}

.theme-btn:hover {
    border-color: var(--accent);
}

.theme-btn.active {
    background: var(--btn-bg-active);
    color: #fff;
    border-color: var(--btn-bg-active);
}

/* Position buttons */
.position-buttons {
    flex-wrap: wrap;
    width: 80px;
}

.position-buttons .theme-btn {
    flex: 0 0 calc(50% - 4px);
    padding: 6px;
    font-size: 16px;
}

/* Settings back link */
.settings-back {
    display: inline-block;
    margin-top: 12px;
    font-size: 13px;
    color: var(--accent);
    cursor: pointer;
    text-decoration: none;
}

.settings-back:hover {
    text-decoration: underline;
}

/* Hidden sites info */
.hidden-sites-info {
    font-size: 12px;
    color: var(--text-muted);
    margin-top: 8px;
}

.reset-hidden {
    font-size: 12px;
    color: var(--accent);
    cursor: pointer;
    text-decoration: none;
}

.reset-hidden:hover {
    text-decoration: underline;
}

/* Toggle switch */
.toggle-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
}

.toggle-switch {
    position: relative;
    width: 44px;
    height: 24px;
    background: var(--btn-bg);
    border: 1px solid var(--border);
    border-radius: 12px;
    cursor: pointer;
    transition: background 0.2s, border-color 0.2s;
    flex-shrink: 0;
}

.toggle-switch::after {
    content: '';
    position: absolute;
    top: 2px;
    left: 2px;
    width: 18px;
    height: 18px;
    background: var(--text-muted);
    border-radius: 50%;
    transition: transform 0.2s, background 0.2s;
}

.toggle-switch.active {
    background: var(--btn-bg-active);
    border-color: var(--btn-bg-active);
}

.toggle-switch.active::after {
    transform: translateX(20px);
    background: #fff;
}

/* Adblock detection warning: outlined while the check is on, solid red once it is off */
.adblock-detection-warning {
    margin-top: 8px;
    padding: 8px 10px;
    border: 1px solid #c50000;
    border-radius: 6px;
    font-size: 12px;
    line-height: 1.4;
    color: var(--text);
}

.adblock-detection-warning.off {
    background: #c50000;
    border-color: #900;
    color: #fff;
    font-weight: 600;
}

/* Service toggle rows */
.service-toggle-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 0;
}

.service-toggle-row:first-child {
    padding-top: 0;
}

.service-info {
    display: flex;
    align-items: center;
    gap: 8px;
}

.service-dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    flex-shrink: 0;
}

.service-name {
    font-size: 14px;
    color: var(--text);
}

.coming-soon {
    font-size: 12px;
    color: var(--text-muted);
    margin-left: 4px;
}

/* Minimized state */
.container.minimized {
    width: auto;
    min-width: 270px;
    cursor: pointer;
}

.container.minimized .body {
    max-height: 0;
    opacity: 0;
    visibility: hidden;
    padding: 0 16px;
    transition: max-height 0.3s ease, opacity 0.2s ease, padding 0.3s ease, visibility 0s linear 0.3s;
}

.container.minimized .info-link {
    opacity: 0;
    pointer-events: none;
}

/* Cashback badge for minimized state */
.cashback-mini {
    font-weight: 700;
    font-size: 15px;
    color: var(--accent);
    margin-left: auto;
    padding: 0 16px;
    opacity: 0;
    max-width: 0;
    height: 0;
    overflow: hidden;
    text-align: center;
    transition: opacity 0.2s ease, max-width 0.3s ease, height 0.3s ease;
}

.container.minimized .cashback-mini {
    opacity: 1;
    max-width: 150px;
    height: auto;
}

.container.minimized .settings-btn,
.container.minimized .minimize-btn {
    opacity: 0;
    pointer-events: none;
    width: 0;
    margin: 0;
    overflow: hidden;
}

/* Mobile responsive */
@media (max-width: 700px) {
    .checklist { display: none; }
    .reminder { display: none; }
}
`;

  // src/ui/styles/reminder.css
  var reminder_default = `/**
 * Reminder notification CSS
 * Extends base.css for the reminder notification on cashback portal pages
 */

/* Title */
.title {
    display: block;
    font-size: 16px;
    font-weight: 600;
    margin-bottom: 10px;
    color: var(--accent);
}

/* Message */
.message {
    margin: 0 0 12px;
    color: var(--text);
}

/* Tip */
.tip {
    font-size: 13px;
    color: var(--text-muted);
    margin: 0;
}

/* Minimize button */
.minimize-btn {
    width: 20px;
    height: 20px;
    cursor: pointer;
    opacity: 0.6;
    transition: opacity 0.2s ease, transform 0.2s ease;
    margin-right: 12px;
    display: flex;
    align-items: center;
    justify-content: center;
}

.minimize-btn:hover {
    opacity: 1;
}

.minimize-btn::before {
    content: '';
    width: 12px;
    height: 2px;
    background: var(--text-muted);
    border-radius: 1px;
}

.minimize-btn:hover::before {
    background: var(--text);
}

/* Minimized state */
.container {
    transition: width 0.3s ease, min-width 0.3s ease;
}

.container.minimized {
    width: auto;
    min-width: 270px;
    cursor: pointer;
}

.container.minimized .body {
    max-height: 0;
    opacity: 0;
    visibility: hidden;
    padding: 0 16px;
    transition: max-height 0.3s ease, opacity 0.2s ease, padding 0.3s ease, visibility 0s linear 0.3s;
}

/* Reminder badge for minimized state */
.reminder-mini {
    font-weight: 700;
    font-size: 16px;
    color: var(--accent);
    margin-left: auto;
    padding: 0 16px;
    opacity: 0;
    max-width: 0;
    overflow: hidden;
    text-align: center;
    transition: opacity 0.2s ease, max-width 0.3s ease;
}

.container.minimized .reminder-mini {
    opacity: 1;
    max-width: 50px;
}

.container.minimized .minimize-btn {
    opacity: 0;
    pointer-events: none;
    width: 0;
    margin: 0;
    overflow: hidden;
}
`;

  // src/ui/styles/service-selector.css
  var service_selector_default = `/**
 * Service selector CSS
 * Extends base.css for the first-run service selector
 */

.header {
    cursor: default;
}

.settings-title {
    font-size: 16px;
    font-weight: 600;
    margin-bottom: 16px;
    color: var(--text);
}

.service-toggle-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 0;
}

.service-toggle-row:first-child {
    padding-top: 0;
}

.service-info {
    display: flex;
    align-items: center;
    gap: 8px;
}

.service-dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    flex-shrink: 0;
}

.service-name {
    font-size: 14px;
    color: var(--text);
}

.coming-soon {
    font-size: 12px;
    color: var(--text-muted);
    margin-left: 4px;
}

.toggle-switch {
    position: relative;
    width: 44px;
    height: 24px;
    background: var(--btn-bg);
    border: 1px solid var(--border);
    border-radius: 12px;
    cursor: pointer;
    transition: background 0.2s, border-color 0.2s;
    flex-shrink: 0;
}

.toggle-switch::after {
    content: '';
    position: absolute;
    top: 2px;
    left: 2px;
    width: 18px;
    height: 18px;
    background: var(--text-muted);
    border-radius: 50%;
    transition: transform 0.2s, background 0.2s;
}

.toggle-switch.active {
    background: var(--btn-bg-active);
    border-color: var(--btn-bg-active);
}

.toggle-switch.active::after {
    transform: translateX(20px);
    background: var(--accent-contrast, #fff);
}

@keyframes shake {
    0%, 100% { transform: translateX(0); }
    20% { transform: translateX(-3px); }
    40% { transform: translateX(3px); }
    60% { transform: translateX(-3px); }
    80% { transform: translateX(3px); }
}

.toggle-switch.shake {
    animation: shake 0.3s ease-in-out;
}

.action-btn {
    display: block;
    margin: 20px auto 0;
    padding: 12px 24px;
    background: var(--accent);
    color: #fff;
    text-decoration: none;
    border-radius: 6px;
    font-weight: 600;
    text-align: center;
    cursor: pointer;
    transition: background 0.2s;
    max-width: 200px;
    border: none;
}

.action-btn:hover {
    background: var(--accent-hover);
}
`;

  // src/ui/styles/index.ts
  function getNotificationStyles() {
    return base_default + notification_default;
  }
  function getReminderStyles() {
    return base_default + reminder_default;
  }
  function getServiceSelectorStyles() {
    return base_default + service_selector_default;
  }

  // src/ui/components/shadow-host.ts
  function createShadowHost() {
    const shadowHost = document.createElement("div");
    shadowHost.style.cssText = "all:initial !important;position:fixed !important;bottom:0 !important;right:0 !important;z-index:2147483647 !important;display:block !important;visibility:visible !important;opacity:1 !important;pointer-events:auto !important;";
    return shadowHost;
  }
  function applyThemeClass(shadowHost, theme) {
    shadowHost.className = `tbvl-${theme}`;
  }
  function applyServiceColor(shadowHost, color) {
    shadowHost.style.setProperty("--accent", color);
    shadowHost.style.setProperty("--btn-bg-active", color);
    const hoverColor = color.replace(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i, (_, r, g, b) => {
      const darken = (hex) => Math.max(0, parseInt(hex, 16) - 30).toString(16).padStart(2, "0");
      return `#${darken(r)}${darken(g)}${darken(b)}`;
    });
    shadowHost.style.setProperty("--accent-hover", hoverColor);
  }
  function injectStyles(shadowRoot, css) {
    const styleEl = document.createElement("style");
    styleEl.textContent = css;
    shadowRoot.appendChild(styleEl);
  }
  function appendToBody(element) {
    if (document.body) {
      document.body.appendChild(element);
      return () => {};
    }
    let cancelled = false;
    const onReady = () => {
      if (!cancelled && document.body) {
        document.body.appendChild(element);
      }
    };
    document.addEventListener("DOMContentLoaded", onReady, { once: true });
    return () => {
      cancelled = true;
      document.removeEventListener("DOMContentLoaded", onReady);
    };
  }

  // icons/icon-64.png
  var icon_64_default = "data:image/png;base64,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";

  // icons/icon-64-remember.png
  var icon_64_remember_default = "data:image/png;base64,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";

  // icons/icon-64-sas.png
  var icon_64_sas_default = "data:image/png;base64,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";

  // icons/icon-64-dnb.png
  var icon_64_dnb_default = "data:image/png;base64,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";

  // icons/icon-64-obos.png
  var icon_64_obos_default = "data:image/png;base64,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";

  // icons/icon-64-naf.png
  var icon_64_naf_default = "data:image/png;base64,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";

  // icons/icon-64-lofavor.png
  var icon_64_lofavor_default = "data:image/png;base64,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";

  // icons/icon-64-logbuy.png
  var icon_64_logbuy_default = "data:image/png;base64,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";

  // icons/icon-64-spareborsen.png
  var icon_64_spareborsen_default = "data:image/png;base64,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";

  // icons/icon-64-opra.png
  var icon_64_opra_default = "data:image/png;base64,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";

  // icons/icon-64-spenn.png
  var icon_64_spenn_default = "data:image/png;base64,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";

  // src/ui/components/icons.ts
  var SERVICE_LOGO_ICONS = {
    trumf: icon_64_default,
    sas: icon_64_sas_default,
    remember: icon_64_remember_default,
    dnb: icon_64_dnb_default,
    obos: icon_64_obos_default,
    naf: icon_64_naf_default,
    lofavor: icon_64_lofavor_default,
    logbuy: icon_64_logbuy_default,
    spareborsen: icon_64_spareborsen_default,
    opra: icon_64_opra_default,
    spenn: icon_64_spenn_default
  };
  var SETTINGS_ICON_URI = "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2024%2024%22%20fill%3D%22none%22%20stroke%3D%22currentColor%22%20stroke-width%3D%222%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Ccircle%20cx%3D%2212%22%20cy%3D%2212%22%20r%3D%223%22%2F%3E%3Cpath%20d%3D%22M19.4%2015a1.65%201.65%200%200%200%20.33%201.82l.06.06a2%202%200%200%201%200%202.83%202%202%200%200%201-2.83%200l-.06-.06a1.65%201.65%200%200%200-1.82-.33%201.65%201.65%200%200%200-1%201.51V21a2%202%200%200%201-2%202%202%202%200%200%201-2-2v-.09A1.65%201.65%200%200%200%209%2019.4a1.65%201.65%200%200%200-1.82.33l-.06.06a2%202%200%200%201-2.83%200%202%202%200%200%201%200-2.83l.06-.06a1.65%201.65%200%200%200%20.33-1.82%201.65%201.65%200%200%200-1.51-1H3a2%202%200%200%201-2-2%202%202%200%200%201%202-2h.09A1.65%201.65%200%200%200%204.6%209a1.65%201.65%200%200%200-.33-1.82l-.06-.06a2%202%200%200%201%200-2.83%202%202%200%200%201%202.83%200l.06.06a1.65%201.65%200%200%200%201.82.33H9a1.65%201.65%200%200%200%201-1.51V3a2%202%200%200%201%202-2%202%202%200%200%201%202%202v.09a1.65%201.65%200%200%200%201%201.51%201.65%201.65%200%200%200%201.82-.33l.06-.06a2%202%200%200%201%202.83%200%202%202%200%200%201%200%202.83l-.06.06a1.65%201.65%200%200%200-.33%201.82V9a1.65%201.65%200%200%200%201.51%201H21a2%202%200%200%201%202%202%202%202%200%200%201-2%202h-.09a1.65%201.65%200%200%200-1.51%201z%22%2F%3E%3C%2Fsvg%3E";
  function getLogoIconForService(service) {
    return SERVICE_LOGO_ICONS[service] ?? icon_64_default;
  }

  // src/ui/components/draggable.ts
  var DRAG_THRESHOLD = 5;
  var SNAPPING_DURATION_MS = 350;
  function makeCornerDraggable(container, onPositionChange) {
    let isDragging = false;
    let hasMoved = false;
    let wasMidSnap = false;
    let pendingSnapPosition = null;
    let docListenersAttached = false;
    let snapTimer = null;
    let startX = 0;
    let startY = 0;
    let startLeft = 0;
    let startTop = 0;
    let touchId = null;
    let activeIsTouch = false;
    function getContainerRect() {
      return container.getBoundingClientRect();
    }
    function clearSnapTimer() {
      if (snapTimer !== null) {
        clearTimeout(snapTimer);
        snapTimer = null;
      }
    }
    function attachDocumentListeners(isTouch) {
      if (docListenersAttached)
        return;
      docListenersAttached = true;
      if (isTouch) {
        document.addEventListener("touchmove", onDragMove, { passive: false });
        document.addEventListener("touchend", onDragEnd, true);
        document.addEventListener("touchcancel", onDragEnd, true);
      } else {
        document.addEventListener("mousemove", onDragMove);
        document.addEventListener("mouseup", onDragEnd, true);
      }
    }
    function detachDocumentListeners() {
      if (!docListenersAttached)
        return;
      docListenersAttached = false;
      document.removeEventListener("mousemove", onDragMove);
      document.removeEventListener("mouseup", onDragEnd, true);
      document.removeEventListener("touchmove", onDragMove);
      document.removeEventListener("touchend", onDragEnd, true);
      document.removeEventListener("touchcancel", onDragEnd, true);
    }
    function onDragStart(e) {
      const isTouch = e.type === "touchstart";
      if (isDragging) {
        const releaseWasMissed = isTouch ? activeIsTouch && e.touches.length === 1 : !activeIsTouch && e.button === 0;
        if (!releaseWasMissed)
          return;
        finishDrag();
      }
      hasMoved = false;
      if (!isTouch && e.button !== 0) {
        return;
      }
      const target = e.target;
      if (target.closest("button, a, .settings-btn, .minimize-btn, .close-btn")) {
        return;
      }
      const isMinimized = container.classList.contains("minimized");
      if (!isMinimized && !target.closest(".header")) {
        return;
      }
      if (isTouch) {
        const touch = e.changedTouches[0];
        if (!touch) {
          return;
        }
        touchId = touch.identifier;
        startX = touch.clientX;
        startY = touch.clientY;
      } else {
        startX = e.clientX;
        startY = e.clientY;
      }
      container.classList.remove("animate-in");
      const rect = getContainerRect();
      startLeft = rect.left;
      startTop = rect.top;
      if (snapTimer !== null) {
        clearSnapTimer();
        wasMidSnap = true;
        container.classList.remove("snapping");
        container.style.left = startLeft + "px";
        container.style.top = startTop + "px";
        container.style.right = "auto";
        container.style.bottom = "auto";
        container.style.transform = "";
      } else {
        wasMidSnap = false;
      }
      isDragging = true;
      activeIsTouch = isTouch;
      attachDocumentListeners(isTouch);
    }
    function onDragMove(e) {
      if (!isDragging)
        return;
      if (e.type === "mousemove" && (e.buttons & 1) === 0) {
        finishDrag();
        return;
      }
      let clientX;
      let clientY;
      if (e.type === "touchmove") {
        const touch = Array.from(e.touches).find((t) => t.identifier === touchId);
        if (touch) {
          clientX = touch.clientX;
          clientY = touch.clientY;
        } else {
          return;
        }
      } else {
        clientX = e.clientX;
        clientY = e.clientY;
      }
      const deltaX = clientX - startX;
      const deltaY = clientY - startY;
      if (!hasMoved) {
        if (Math.abs(deltaX) < DRAG_THRESHOLD && Math.abs(deltaY) < DRAG_THRESHOLD) {
          return;
        }
        hasMoved = true;
        container.classList.add("dragging");
        container.classList.remove("bottom-right", "bottom-left", "top-right", "top-left");
        container.style.left = startLeft + "px";
        container.style.top = startTop + "px";
        container.style.right = "auto";
        container.style.bottom = "auto";
      }
      e.preventDefault();
      container.style.transform = `translate3d(${deltaX}px, ${deltaY}px, 0)`;
    }
    function onDragEnd(e) {
      if (!isDragging)
        return;
      if (e.type === "mouseup") {
        if (e.button !== 0)
          return;
      } else if (touchId !== null && !Array.from(e.changedTouches).some((t) => t.identifier === touchId)) {
        return;
      }
      finishDrag();
    }
    function finishDrag() {
      isDragging = false;
      touchId = null;
      detachDocumentListeners();
      const shouldSnap = hasMoved || wasMidSnap;
      const didMove = hasMoved;
      const wasInterruptedSnap = wasMidSnap;
      const previousSnapPosition = pendingSnapPosition;
      wasMidSnap = false;
      if (!shouldSnap) {
        return;
      }
      container.classList.remove("dragging");
      const rect = getContainerRect();
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const isRight = centerX > viewportWidth / 2;
      const isBottom = centerY > viewportHeight / 2;
      let position;
      if (isBottom && isRight)
        position = "bottom-right";
      else if (isBottom && !isRight)
        position = "bottom-left";
      else if (!isBottom && isRight)
        position = "top-right";
      else
        position = "top-left";
      const margin = 20;
      const targetLeft = isRight ? viewportWidth - rect.width - margin : margin;
      const targetTop = isBottom ? viewportHeight - rect.height - margin : margin;
      const snapDeltaX = targetLeft - startLeft;
      const snapDeltaY = targetTop - startTop;
      container.classList.add("snapping");
      container.style.transform = `translate3d(${snapDeltaX}px, ${snapDeltaY}px, 0)`;
      clearSnapTimer();
      pendingSnapPosition = position;
      snapTimer = setTimeout(() => {
        snapTimer = null;
        pendingSnapPosition = null;
        container.classList.remove("snapping");
        container.style.left = "";
        container.style.top = "";
        container.style.right = "";
        container.style.bottom = "";
        container.style.transform = "";
        container.classList.add(position);
      }, SNAPPING_DURATION_MS);
      if (didMove || wasInterruptedSnap && position !== previousSnapPosition) {
        onPositionChange(position);
      }
    }
    function onClickCapture(e) {
      if (hasMoved) {
        e.stopPropagation();
        hasMoved = false;
      }
    }
    container.addEventListener("mousedown", onDragStart);
    container.addEventListener("click", onClickCapture, true);
    container.addEventListener("touchstart", onDragStart, { passive: true });
    return function cleanup() {
      isDragging = false;
      touchId = null;
      wasMidSnap = false;
      pendingSnapPosition = null;
      clearSnapTimer();
      detachDocumentListeners();
      container.removeEventListener("mousedown", onDragStart);
      container.removeEventListener("click", onClickCapture, true);
      container.removeEventListener("touchstart", onDragStart);
    };
  }

  // src/core/adblock-detection.ts
  var CSP_VIOLATION_GRACE_MS = 50;
  var BANNER_CHECK_TIMEOUT_MS = 100;
  var BANNER_INITIAL_FALLBACK_MS = 16;
  var BANNER_RAF_CAP_MS = 25;
  function nowMs() {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
  }
  function originOf(url) {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  }
  function safeProbe(fn) {
    try {
      return fn();
    } catch {
      return Promise.resolve(false);
    }
  }
  function waitMs(ms, signal) {
    if (signal?.aborted)
      return Promise.resolve(false);
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve(true);
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  function waitAnimationFrame(signal) {
    if (signal?.aborted)
      return Promise.resolve(false);
    if (typeof requestAnimationFrame !== "function") {
      return waitMs(BANNER_INITIAL_FALLBACK_MS, signal);
    }
    return new Promise((resolve) => {
      let done = false;
      let rafId = 0;
      const finish = (completed) => {
        if (done)
          return;
        done = true;
        clearTimeout(timer);
        if (typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(rafId);
        }
        signal?.removeEventListener("abort", onAbort);
        resolve(completed);
      };
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(true), BANNER_RAF_CAP_MS);
      signal?.addEventListener("abort", onAbort, { once: true });
      rafId = requestAnimationFrame(() => finish(true));
    });
  }
  function settled(probe, timeoutMs, signal) {
    if (signal?.aborted)
      return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done)
          return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      probe.then((blocked) => finish(signal?.aborted ? false : blocked), () => finish(false));
    });
  }
  function raceAnyTrue(tasks, parentSignal) {
    if (tasks.length === 0 || parentSignal?.aborted) {
      return Promise.resolve(false);
    }
    const controller = new AbortController;
    return new Promise((resolve) => {
      let remaining = tasks.length;
      let done = false;
      const finish = (value) => {
        if (done)
          return;
        done = true;
        parentSignal?.removeEventListener("abort", onParentAbort);
        controller.abort();
        resolve(value);
      };
      const onParentAbort = () => finish(false);
      parentSignal?.addEventListener("abort", onParentAbort, { once: true });
      for (const task of tasks) {
        if (done)
          break;
        let promise;
        try {
          promise = task(controller.signal);
        } catch {
          remaining -= 1;
          if (remaining === 0) {
            finish(false);
          }
          continue;
        }
        promise.then((result) => {
          if (done)
            return;
          if (result && !parentSignal?.aborted) {
            finish(true);
            return;
          }
          remaining -= 1;
          if (remaining === 0) {
            finish(false);
          }
        }, () => {
          if (done)
            return;
          remaining -= 1;
          if (remaining === 0) {
            finish(false);
          }
        });
      }
    });
  }
  async function checkAdUrlsBlocked(fetcher, violationTarget = document, timeoutMs = CONFIG.adblockTimeout, signal) {
    if (signal?.aborted)
      return false;
    const cspBlockedOrigins = new Set;
    const onViolation = (event) => {
      const violation = event;
      const origin = originOf(violation.blockedURI);
      if (violation.disposition === "enforce" && origin)
        cspBlockedOrigins.add(origin);
    };
    violationTarget.addEventListener("securitypolicyviolation", onViolation);
    const probeOutside = fetcher.checkUrlBlockedOutsidePage?.bind(fetcher);
    try {
      return await raceAnyTrue(AD_TEST_URLS.map((url) => async (probeSignal) => {
        const blocked = await settled(safeProbe(() => fetcher.checkUrlBlocked(url, probeSignal)), timeoutMs, probeSignal);
        if (!blocked || probeSignal.aborted) {
          return false;
        }
        const origin = originOf(url);
        let blockedByCsp = Boolean(origin && cspBlockedOrigins.has(origin));
        if (!blockedByCsp) {
          const waited = await waitMs(CSP_VIOLATION_GRACE_MS, probeSignal);
          if (!waited || probeSignal.aborted) {
            return false;
          }
          blockedByCsp = Boolean(origin && cspBlockedOrigins.has(origin));
        }
        if (blockedByCsp) {
          if (!probeOutside || probeSignal.aborted) {
            return false;
          }
          return settled(safeProbe(() => probeOutside(url, probeSignal)), timeoutMs, probeSignal);
        }
        return true;
      }), signal);
    } finally {
      violationTarget.removeEventListener("securitypolicyviolation", onViolation);
    }
  }
  function hasLayout(element) {
    return element.isConnected && element.offsetHeight > 0 && element.offsetParent !== null;
  }
  function isAnyBaitHidden(baits) {
    return baits.some((bait) => !hasLayout(bait));
  }
  async function waitForDomReady(signal) {
    if (signal?.aborted || typeof document === "undefined") {
      return false;
    }
    if (document.readyState !== "loading" && document.body) {
      return true;
    }
    return new Promise((resolve) => {
      const onReady = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve(true);
      };
      const onAbort = () => {
        document.removeEventListener("DOMContentLoaded", onReady);
        resolve(false);
      };
      document.addEventListener("DOMContentLoaded", onReady, { once: true });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  async function checkBannerIds(signal) {
    if (!await waitForDomReady(signal) || signal?.aborted || !document.body) {
      return false;
    }
    const container = document.createElement("div");
    container.style.cssText = "position:absolute;left:-9999px;top:-9999px;";
    const control = document.createElement("div");
    control.innerHTML = "&nbsp;";
    container.appendChild(control);
    const baits = AD_BANNER_IDS.map((id) => {
      const div = document.createElement("div");
      div.id = id;
      div.innerHTML = "&nbsp;";
      container.appendChild(div);
      return div;
    });
    const startTime = nowMs();
    document.body.appendChild(container);
    try {
      const firstWait = await waitAnimationFrame(signal);
      if (!firstWait || signal?.aborted) {
        return false;
      }
      if (hasLayout(control) && isAnyBaitHidden(baits)) {
        return true;
      }
      const elapsed = nowMs() - startTime;
      const remainingMs = Math.max(0, Math.min(BANNER_CHECK_TIMEOUT_MS, BANNER_CHECK_TIMEOUT_MS - elapsed));
      if (remainingMs > 0) {
        const secondWait = await waitMs(remainingMs, signal);
        if (!secondWait || signal?.aborted) {
          return false;
        }
      }
      return hasLayout(control) && isAnyBaitHidden(baits);
    } finally {
      container.remove();
    }
  }
  async function detectAdblock(fetcher, signal) {
    if (signal?.aborted) {
      return false;
    }
    return raceAnyTrue([
      (childSignal) => checkAdUrlsBlocked(fetcher, document, CONFIG.adblockTimeout, childSignal),
      (childSignal) => checkBannerIds(childSignal)
    ], signal);
  }

  // src/ui/utils/clickthrough.ts
  function encodePathSegment(segment) {
    let decodedSegment = segment;
    try {
      decodedSegment = decodeURIComponent(segment);
    } catch {}
    if (decodedSegment === ".") {
      return "%252E";
    }
    if (decodedSegment === "..") {
      return "%252E%252E";
    }
    return encodeURIComponent(decodedSegment);
  }
  function getSafeUrlNameForTemplate(templateUrl, urlName) {
    const placeholderIndex = templateUrl.indexOf("{urlName}");
    const queryIndex = templateUrl.indexOf("?");
    if (queryIndex !== -1 && placeholderIndex > queryIndex) {
      return encodeURIComponent(urlName);
    }
    return urlName.split("/").map(encodePathSegment).join("/");
  }
  function buildClickthroughUrl(templateUrl, urlName) {
    if (!templateUrl) {
      return "";
    }
    return templateUrl.includes("{urlName}") ? templateUrl.replace("{urlName}", getSafeUrlNameForTemplate(templateUrl, urlName)) : templateUrl;
  }
  function addAllowedHost(allowedHosts, hostname) {
    if (hostname) {
      allowedHosts.add(hostname.toLowerCase());
    }
  }
  function collectAllowedClickthroughHosts(service) {
    const allowedHosts = new Set;
    addAllowedHost(allowedHosts, service.reminderDomain);
    try {
      addAllowedHost(allowedHosts, new URL(buildClickthroughUrl(service.clickthroughUrl || "", "")).hostname);
    } catch {}
    return allowedHosts;
  }
  function isAllowedClickthroughHost(hostname, allowedHosts) {
    if (allowedHosts.size === 0) {
      return false;
    }
    return allowedHosts.has(hostname.toLowerCase());
  }
  function toSafeHttpsUrl(rawUrl, allowedHosts) {
    const trimmedUrl = rawUrl.trim();
    if (!trimmedUrl) {
      return "";
    }
    try {
      const parsedUrl = new URL(trimmedUrl);
      if (parsedUrl.protocol !== "https:" || !parsedUrl.hostname || !isAllowedClickthroughHost(parsedUrl.hostname, allowedHosts)) {
        return "";
      }
      return parsedUrl.toString();
    } catch {
      return "";
    }
  }
  function resolveClickthroughUrl(offerClickthroughUrl, service, urlName) {
    const allowedHosts = collectAllowedClickthroughHosts(service);
    const fallbackUrl = buildClickthroughUrl(service.clickthroughUrl || "", urlName);
    return toSafeHttpsUrl(offerClickthroughUrl || "", allowedHosts) || toSafeHttpsUrl(fallbackUrl, allowedHosts);
  }
  function restoreActionButtonHref(actionBtn, href) {
    if (href) {
      actionBtn.href = href;
      actionBtn.target = "_blank";
      actionBtn.rel = "noopener noreferrer";
      actionBtn.removeAttribute("aria-disabled");
    } else {
      actionBtn.removeAttribute("href");
      actionBtn.removeAttribute("target");
      actionBtn.removeAttribute("rel");
      actionBtn.setAttribute("aria-disabled", "true");
    }
  }

  // src/core/spenn-id.ts
  var SPENN_ID_PLACEHOLDER = "{spennId}";
  function normalizeSpennId(raw) {
    const digits = raw.replace(/\s/g, "");
    return /^\d{9}$/.test(digits) && !/^0+$/.test(digits) ? digits : null;
  }
  function needsSpennId(url) {
    return url.includes(SPENN_ID_PLACEHOLDER);
  }
  function fillSpennId(url, spennId) {
    return url.replaceAll(SPENN_ID_PLACEHOLDER, encodeURIComponent(spennId));
  }

  // src/ui/views/notification.ts
  function createNotification(options) {
    const { match, settings, services, i18n, fetcher, sessionStorage: sessionStorage2, currentHost, currentPathname, onClose } = options;
    const service = match.service;
    const shadowHost = createShadowHost();
    const shadowRoot = shadowHost.attachShadow({ mode: "closed" });
    injectStyles(shadowRoot, getNotificationStyles());
    const container = document.createElement("div");
    container.className = `container ${settings.getPosition()}`;
    container.setAttribute("role", "dialog");
    container.setAttribute("aria-label", i18n.getMessage("ariaNotificationLabel"));
    applyThemeClass(shadowHost, settings.getTheme());
    if (service.color) {
      applyServiceColor(shadowHost, service.color);
    }
    const header = createHeader(service, i18n);
    const cashbackText = formatCashbackDescription(match);
    const { settingsBtn, minimizeBtn, closeBtn, headerRight } = createHeaderControls(cashbackText, i18n);
    header.appendChild(headerRight);
    const body = document.createElement("div");
    body.className = "body";
    const content = document.createElement("div");
    content.className = "content";
    const cashback = createCashbackDisplay(match, container, cashbackText);
    const subtitle = document.createElement("span");
    subtitle.className = "subtitle";
    const subtitleKey = service.type === "info" ? "serviceDiscountAt" : "serviceBonusAt";
    subtitle.textContent = i18n.getMessage(subtitleKey, [
      service.name,
      match.name || i18n.getMessage("thisStore")
    ]);
    const reminder = document.createElement("p");
    reminder.className = "reminder";
    reminder.textContent = i18n.getMessage("rememberTo");
    const checklist = createChecklist(service, i18n);
    const { actionBtn, recheckIcon, spennIdField } = createActionButton(match, service, settings, i18n, sessionStorage2, currentHost, currentPathname, content);
    const blockyAction = document.createElement("span");
    blockyAction.className = "blocky-action";
    blockyAction.setAttribute("role", "button");
    blockyAction.setAttribute("tabindex", "0");
    blockyAction.hidden = true;
    actionBtn.appendChild(blockyAction);
    const blockyStatus = document.createElement("span");
    blockyStatus.className = "blocky-status";
    blockyStatus.setAttribute("aria-live", "polite");
    blockyStatus.hidden = true;
    let isDisablingBlocky = false;
    let blockyActive = null;
    let blockyConfigGen = 0;
    const getBlockyUrl = () => settings.getBlockyUrl?.() ?? null;
    const getBlockyDuration = () => settings.getBlockyDuration?.() ?? DEFAULT_BLOCKY_DURATION;
    const getBlockyGroups = () => settings.getBlockyGroups?.() ?? "";
    const getBlockyButtonLabel = () => {
      const duration = getBlockyDuration();
      return duration ? i18n.getMessage("disableBlockyFor", duration) : i18n.getMessage("disableBlocky");
    };
    const updateBlockyButton = () => {
      const hasBlocky = Boolean(getBlockyUrl());
      const isAdblocked = actionBtn.classList.contains("adblock");
      if (hasBlocky && isAdblocked && blockyActive !== false) {
        actionBtn.classList.add("has-blocky");
        if (!isDisablingBlocky) {
          blockyAction.textContent = getBlockyButtonLabel();
        }
        blockyAction.hidden = false;
      } else {
        actionBtn.classList.remove("has-blocky", "blocky-busy");
        blockyAction.hidden = true;
        if (!isAdblocked) {
          blockyStatus.hidden = true;
          blockyStatus.classList.remove("error");
        }
      }
    };
    const hideSiteLink = document.createElement("span");
    hideSiteLink.className = "hide-site";
    hideSiteLink.textContent = i18n.getMessage("dontShowOnThisSite");
    hideSiteLink.setAttribute("role", "button");
    hideSiteLink.setAttribute("tabindex", "0");
    hideSiteLink.setAttribute("aria-label", i18n.getMessage("dontShowOnThisSite"));
    content.appendChild(cashback);
    content.appendChild(subtitle);
    content.appendChild(reminder);
    content.appendChild(checklist);
    if (spennIdField) {
      content.appendChild(spennIdField.element);
    }
    content.appendChild(actionBtn);
    content.appendChild(blockyStatus);
    content.appendChild(hideSiteLink);
    body.appendChild(content);
    let settingsPanel = null;
    let lastBlockyUrl = getBlockyUrl();
    const infoLink = document.createElement("a");
    infoLink.className = "info-link";
    infoLink.href = "https://github.com/kristofferR/BonusVarsler";
    infoLink.target = "_blank";
    infoLink.rel = "noopener noreferrer";
    infoLink.textContent = "i";
    infoLink.title = i18n.getMessage("aboutExtension");
    container.appendChild(header);
    container.appendChild(body);
    container.appendChild(infoLink);
    shadowRoot.appendChild(container);
    if (settings.getStartMinimized()) {
      container.classList.add("minimized");
    }
    const cancelMount = appendToBody(shadowHost);
    let draggableCleanup = null;
    let adblockController = null;
    let onAdblockDetectionChange = null;
    let isClosed = false;
    function closeNotification() {
      if (isClosed)
        return;
      isClosed = true;
      cancelMount();
      adblockController?.abort();
      adblockController = null;
      draggableCleanup?.();
      shadowHost.remove();
      document.removeEventListener("keydown", handleKeydown);
      onClose?.();
    }
    function handleKeydown(e) {
      if (e.key === "Escape") {
        closeNotification();
      }
    }
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeNotification();
    });
    document.addEventListener("keydown", handleKeydown);
    let triggerBlockyUrlRecheck = null;
    const openSettings = (e) => {
      e.stopPropagation();
      if (!settingsPanel) {
        settingsPanel = createSettingsPanel(settings, services, i18n, shadowHost, container, (enabled) => onAdblockDetectionChange?.(enabled), () => {
          const currentBlockyUrl = getBlockyUrl();
          if (currentBlockyUrl !== lastBlockyUrl) {
            lastBlockyUrl = currentBlockyUrl;
            blockyConfigGen++;
            isDisablingBlocky = false;
            actionBtn.classList.remove("blocky-busy");
            blockyActive = null;
            if (triggerBlockyUrlRecheck && settings.getAdblockDetection()) {
              triggerBlockyUrlRecheck();
              return;
            }
          }
          updateBlockyButton();
        });
        body.appendChild(settingsPanel);
      }
      content.classList.add("hidden");
      settingsPanel.classList.add("active");
      const spennIdInput = settingsPanel.querySelector(".spenn-id-input");
      if (spennIdInput) {
        spennIdInput.value = settings.getSpennId() ?? "";
        spennIdInput.dispatchEvent(new Event("input"));
      }
    };
    settingsBtn.addEventListener("click", openSettings);
    settingsBtn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openSettings(e);
      }
    });
    minimizeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      container.classList.add("minimized");
    });
    container.addEventListener("click", (e) => {
      const clickedHeader = e.target.closest(".header");
      if (container.classList.contains("minimized")) {
        container.classList.remove("minimized");
      } else if (clickedHeader) {
        container.classList.add("minimized");
      }
    });
    const handleHideSite = async () => {
      await settings.hideSite(currentHost);
      closeNotification();
    };
    hideSiteLink.addEventListener("click", handleHideSite);
    hideSiteLink.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        handleHideSite();
      }
    });
    if (service.type !== "code" && service.type !== "info" && actionBtn.getAttribute("aria-disabled") !== "true") {
      const originalHref = actionBtn.getAttribute("href") || "";
      const originalText = actionBtn.childNodes[0]?.textContent || "";
      let isChecking = false;
      const startAdblockController = () => {
        adblockController?.abort();
        const controller = new AbortController;
        adblockController = controller;
        return controller;
      };
      const showAdblockWarning = () => {
        actionBtn.classList.add("adblock");
        if (actionBtn.childNodes[0]) {
          actionBtn.childNodes[0].textContent = i18n.getMessage("adblockerDetected");
        }
        restoreActionButtonHref(actionBtn, "");
        updateBlockyButton();
      };
      const clearAdblockWarning = () => {
        actionBtn.classList.remove("adblock");
        actionBtn.style.animation = "";
        if (actionBtn.childNodes[0]) {
          actionBtn.childNodes[0].textContent = originalText;
        }
        restoreActionButtonHref(actionBtn, originalHref);
        updateBlockyButton();
      };
      const checkBlockingState = async (signal, skipUrlProbesOnNullStatus = false) => {
        const blockyUrl = getBlockyUrl();
        if (blockyUrl && typeof fetcher.getBlockyStatus === "function") {
          const status = await fetcher.getBlockyStatus(blockyUrl);
          if (isClosed || signal.aborted) {
            return { blocked: false, blockyActive: null };
          }
          if (status !== null) {
            const active = isBlockyBlockingActive(status, getBlockyGroups());
            if (active) {
              return { blocked: true, blockyActive: true };
            }
            const bannerBlocked = await checkBannerIds(signal);
            return { blocked: bannerBlocked, blockyActive: false };
          }
          if (skipUrlProbesOnNullStatus) {
            const bannerBlocked = await checkBannerIds(signal);
            return { blocked: bannerBlocked, blockyActive: null };
          }
        }
        const blocked = await detectAdblock(fetcher, signal);
        return { blocked, blockyActive: null };
      };
      const runAdblockRecheck = async (force = false, skipUrlProbesOnNullStatus = false) => {
        if (isClosed || !force && isChecking)
          return false;
        isChecking = true;
        if (actionBtn.childNodes[0]) {
          actionBtn.childNodes[0].textContent = i18n.getMessage("checkingAdblock");
        }
        recheckIcon.classList.add("spinning");
        const controller = startAdblockController();
        try {
          const state = await checkBlockingState(controller.signal, skipUrlProbesOnNullStatus);
          if (isClosed || controller.signal.aborted)
            return false;
          blockyActive = state.blockyActive;
          if (state.blocked) {
            showAdblockWarning();
          } else {
            clearAdblockWarning();
          }
          return state.blocked;
        } catch {
          if (isClosed || controller.signal.aborted)
            return false;
          blockyActive = null;
          clearAdblockWarning();
          return false;
        } finally {
          if (adblockController === controller) {
            isChecking = false;
            if (!isClosed) {
              recheckIcon.classList.remove("spinning");
            }
          }
        }
      };
      triggerBlockyUrlRecheck = () => {
        blockyStatus.hidden = true;
        blockyStatus.classList.remove("error");
        runAdblockRecheck(true);
      };
      const handleRecheck = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        blockyStatus.hidden = true;
        blockyStatus.classList.remove("error");
        await runAdblockRecheck();
      };
      recheckIcon.addEventListener("click", handleRecheck);
      recheckIcon.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          handleRecheck(e);
        }
      });
      const handleDisableBlocky = async () => {
        const blockyUrl = getBlockyUrl();
        if (!blockyUrl || isDisablingBlocky || isClosed || typeof fetcher.disableBlocky !== "function")
          return;
        const opGen = blockyConfigGen;
        isDisablingBlocky = true;
        actionBtn.classList.add("blocky-busy");
        blockyAction.textContent = i18n.getMessage("disablingBlocky");
        blockyStatus.hidden = true;
        blockyStatus.classList.remove("error");
        const result = await fetcher.disableBlocky(blockyUrl, getBlockyDuration(), getBlockyGroups());
        if (isClosed || opGen !== blockyConfigGen)
          return;
        if (result.ok) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          if (isClosed || opGen !== blockyConfigGen)
            return;
          const stillBlocked = await runAdblockRecheck(true, true);
          if (isClosed || opGen !== blockyConfigGen)
            return;
          isDisablingBlocky = false;
          actionBtn.classList.remove("blocky-busy");
          blockyAction.textContent = getBlockyButtonLabel();
          if (stillBlocked) {
            blockyStatus.textContent = i18n.getMessage("blockyDisabledRecheck");
            blockyStatus.classList.remove("error");
            blockyStatus.hidden = false;
          }
        } else {
          isDisablingBlocky = false;
          actionBtn.classList.remove("blocky-busy");
          blockyAction.textContent = getBlockyButtonLabel();
          blockyStatus.textContent = i18n.getMessage("blockyDisableFailed");
          blockyStatus.classList.add("error");
          blockyStatus.hidden = false;
        }
      };
      actionBtn.addEventListener("click", (e) => {
        if (!actionBtn.classList.contains("adblock") || !actionBtn.classList.contains("has-blocky")) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        handleDisableBlocky();
      });
      blockyAction.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          handleDisableBlocky();
        }
      });
      const runInitialCheck = () => {
        const controller = startAdblockController();
        checkBlockingState(controller.signal).then((state) => {
          if (isClosed || controller.signal.aborted)
            return;
          blockyActive = state.blockyActive;
          if (state.blocked) {
            showAdblockWarning();
          }
        }).catch(() => {});
      };
      onAdblockDetectionChange = (enabled) => {
        if (enabled) {
          runInitialCheck();
        } else {
          blockyConfigGen++;
          isDisablingBlocky = false;
          isChecking = false;
          blockyActive = null;
          adblockController?.abort();
          adblockController = null;
          recheckIcon.classList.remove("spinning");
          clearAdblockWarning();
        }
      };
      if (settings.getAdblockDetection()) {
        runInitialCheck();
      }
    }
    draggableCleanup = makeCornerDraggable(container, async (position) => {
      await settings.setPositionForSite(position);
    });
    return shadowHost;
  }
  function createHeader(service, _i18n) {
    const header = document.createElement("div");
    header.className = "header";
    const logo = document.createElement("div");
    logo.className = "logo";
    const logoIcon = document.createElement("img");
    logoIcon.className = "logo-icon";
    logoIcon.src = getLogoIconForService(service.id);
    logoIcon.alt = "";
    const logoText = document.createElement("span");
    logoText.textContent = "BonusVarsler";
    logo.appendChild(logoIcon);
    logo.appendChild(logoText);
    header.appendChild(logo);
    return header;
  }
  function createHeaderControls(cashbackText, i18n) {
    const headerRight = document.createElement("div");
    headerRight.className = "header-right";
    const cashbackMini = document.createElement("span");
    cashbackMini.className = "cashback-mini";
    cashbackMini.textContent = cashbackText;
    const settingsBtn = document.createElement("img");
    settingsBtn.className = "settings-btn";
    settingsBtn.src = SETTINGS_ICON_URI;
    settingsBtn.alt = i18n.getMessage("settings");
    settingsBtn.setAttribute("role", "button");
    settingsBtn.setAttribute("tabindex", "0");
    settingsBtn.setAttribute("aria-label", i18n.getMessage("settings"));
    const minimizeBtn = document.createElement("button");
    minimizeBtn.className = "minimize-btn";
    minimizeBtn.setAttribute("aria-label", i18n.getMessage("ariaMinimize"));
    const closeBtn = document.createElement("button");
    closeBtn.className = "close-btn";
    closeBtn.setAttribute("aria-label", i18n.getMessage("ariaClose"));
    headerRight.appendChild(cashbackMini);
    headerRight.appendChild(settingsBtn);
    headerRight.appendChild(minimizeBtn);
    headerRight.appendChild(closeBtn);
    return { cashbackMini, settingsBtn, minimizeBtn, closeBtn, headerRight };
  }
  function formatCashbackDescription(match) {
    const description = match.cashbackDescription || "";
    if (match.offer.serviceId !== "sas") {
      return description;
    }
    return description.replace(/\s+nivåpoeng\s*\/\s*/gi, " nivåp/").replace(/\s+nivåpoeng\b/gi, " nivåp").replace(/\s+poeng\s*\/\s*/gi, " p/").replace(/\s+poeng\b/gi, " p");
  }
  function createCashbackDisplay(match, container, cashbackText) {
    const cashback = document.createElement("span");
    cashback.className = "cashback";
    cashback.textContent = cashbackText;
    const details = match.cashbackDetails;
    if (details && details.length > 1) {
      cashback.classList.add("has-details");
      let tooltip = null;
      const ensureTooltip = () => {
        if (tooltip)
          return tooltip;
        tooltip = document.createElement("div");
        tooltip.className = "cashback-tooltip";
        for (const detail of details) {
          const item = document.createElement("div");
          item.className = "cashback-tooltip-item";
          const value = document.createElement("span");
          value.className = "cashback-tooltip-value";
          value.textContent = detail.type === "PERCENTAGE" ? `${detail.value}%` : `${detail.value} kr`;
          const desc = document.createElement("span");
          desc.className = "cashback-tooltip-desc";
          desc.textContent = detail.description || "";
          item.appendChild(value);
          item.appendChild(desc);
          tooltip.appendChild(item);
        }
        cashback.appendChild(tooltip);
        return tooltip;
      };
      const positionTooltip = () => {
        const tooltipEl = ensureTooltip();
        const containerRect = container.getBoundingClientRect();
        const isRightSide = container.classList.contains("bottom-right") || container.classList.contains("top-right");
        const bottom = window.innerHeight - containerRect.bottom;
        tooltipEl.style.bottom = `${bottom}px`;
        tooltipEl.style.top = "auto";
        if (isRightSide) {
          tooltipEl.style.right = `${window.innerWidth - containerRect.left + 12}px`;
          tooltipEl.style.left = "auto";
        } else {
          tooltipEl.style.left = `${containerRect.right + 12}px`;
          tooltipEl.style.right = "auto";
        }
        const maxHeight = containerRect.bottom - 20;
        tooltipEl.style.maxHeight = `${Math.min(maxHeight, window.innerHeight * 0.7)}px`;
      };
      cashback.addEventListener("mouseenter", positionTooltip);
      cashback.addEventListener("click", (e) => {
        e.stopPropagation();
        cashback.classList.toggle("tooltip-visible");
        if (cashback.classList.contains("tooltip-visible")) {
          positionTooltip();
        }
      });
    }
    return cashback;
  }
  function createChecklist(service, i18n) {
    const checklist = document.createElement("ol");
    checklist.className = "checklist";
    let items;
    if (service.type === "info") {
      items = [
        i18n.getMessage("infoInstruction2")
      ];
    } else if (service.id === "dnb") {
      items = [
        i18n.getMessage("dnbInstruction1"),
        i18n.getMessage("dnbInstruction2"),
        i18n.getMessage("dnbInstruction3")
      ];
    } else {
      items = [
        i18n.getMessage("disableAdblockers"),
        i18n.getMessage("acceptAllCookies"),
        i18n.getMessage("emptyCart")
      ];
    }
    items.forEach((text) => {
      const li = document.createElement("li");
      li.textContent = text;
      checklist.appendChild(li);
    });
    return checklist;
  }
  var spennIdFieldCount = 0;
  function createSpennIdField(i18n, initialValue, onEnter) {
    const element = document.createElement("div");
    element.className = "spenn-id";
    const label = document.createElement("label");
    label.className = "setting-label";
    label.textContent = i18n.getMessage("spennIdLabel");
    const input = document.createElement("input");
    input.className = "spenn-id-input";
    input.type = "text";
    input.inputMode = "numeric";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = i18n.getMessage("spennIdPlaceholder");
    input.value = initialValue;
    label.appendChild(input);
    const hintText = i18n.getMessage("spennIdHint");
    const hint = document.createElement("span");
    hint.className = "spenn-id-hint";
    hint.id = `spenn-id-hint-${++spennIdFieldCount}`;
    hint.setAttribute("aria-live", "polite");
    hint.textContent = hintText;
    input.setAttribute("aria-describedby", hint.id);
    input.addEventListener("input", () => {
      input.removeAttribute("aria-invalid");
      hint.classList.remove("invalid");
      hint.textContent = hintText;
    });
    if (onEnter) {
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          onEnter();
        }
      });
    }
    element.append(label, hint);
    return {
      element,
      input,
      showInvalid: (focus = true) => {
        input.setAttribute("aria-invalid", "true");
        hint.classList.add("invalid");
        hint.textContent = i18n.getMessage("spennIdInvalid");
        if (focus) {
          input.focus();
        }
      }
    };
  }
  function createActionButton(match, service, settings, i18n, sessionStorage2, currentHost, currentPathname, content) {
    const actionBtn = document.createElement("a");
    actionBtn.className = "action-btn";
    const resolvedUrl = resolveClickthroughUrl(match.offer.clickthroughUrl, service, match.urlName || "");
    const spennTemplate = needsSpennId(resolvedUrl) ? resolvedUrl : null;
    const savedSpennId = settings.getSpennId();
    const clickthroughUrl = spennTemplate && savedSpennId ? fillSpennId(spennTemplate, savedSpennId) : resolvedUrl;
    restoreActionButtonHref(actionBtn, clickthroughUrl);
    let spennIdField = spennTemplate && !savedSpennId ? createSpennIdField(i18n, "", () => actionBtn.click()) : null;
    const prepareSpennLink = (e) => {
      if (!spennTemplate)
        return true;
      const spennId = settings.getSpennId() ?? normalizeSpennId(spennIdField?.input.value ?? "");
      if (!spennId) {
        e.preventDefault();
        if (spennIdField) {
          spennIdField.showInvalid();
        } else {
          spennIdField = createSpennIdField(i18n, "", () => actionBtn.click());
          actionBtn.before(spennIdField.element);
          spennIdField.input.focus();
        }
        return false;
      }
      actionBtn.href = fillSpennId(spennTemplate, spennId);
      if (spennIdField) {
        settings.setSpennId(spennId);
        spennIdField.element.remove();
        spennIdField = null;
      }
      return true;
    };
    if (spennTemplate) {
      const onOtherNavigation = (e) => {
        if (e.type === "auxclick" && e.button !== 1)
          return;
        if (!actionBtn.hasAttribute("href"))
          return;
        prepareSpennLink(e);
      };
      actionBtn.addEventListener("auxclick", onOtherNavigation);
      actionBtn.addEventListener("contextmenu", onOtherNavigation);
    }
    if (service.type === "code" && match.offer?.code) {
      actionBtn.classList.add("has-code");
      actionBtn.dataset.copied = "false";
      const codeText = document.createTextNode(match.offer.code);
      actionBtn.appendChild(codeText);
      const copyIcon = document.createElement("span");
      copyIcon.className = "copy-icon";
      copyIcon.textContent = "\uD83D\uDCCB";
      copyIcon.title = i18n.getMessage("copyCode") || "Kopier kode";
      actionBtn.appendChild(copyIcon);
    } else if (!clickthroughUrl) {
      const trackingUnavailable = i18n.getMessage("trackingUnavailable");
      actionBtn.textContent = trackingUnavailable;
      actionBtn.title = trackingUnavailable;
      actionBtn.setAttribute("aria-label", trackingUnavailable);
    } else if (service.type === "info") {
      actionBtn.textContent = i18n.getMessage("readMoreAboutDiscount");
    } else {
      actionBtn.textContent = i18n.getMessage("getServiceBonus", service.name);
    }
    const recheckIcon = document.createElement("span");
    recheckIcon.className = "recheck-icon";
    recheckIcon.textContent = "↻";
    recheckIcon.title = i18n.getMessage("checkAdblockAgain");
    recheckIcon.setAttribute("role", "button");
    recheckIcon.setAttribute("tabindex", "0");
    recheckIcon.setAttribute("aria-label", i18n.getMessage("checkAdblockAgain"));
    if (service.type === "info") {
      recheckIcon.style.display = "none";
    }
    actionBtn.appendChild(recheckIcon);
    const replayAdblockFeedback = () => {
      actionBtn.style.animation = "none";
      actionBtn.offsetWidth;
      actionBtn.style.animation = "shake 0.3s ease-in-out";
    };
    actionBtn.addEventListener("click", (e) => {
      if (actionBtn.classList.contains("adblock")) {
        e.preventDefault();
        if (!actionBtn.classList.contains("has-blocky")) {
          replayAdblockFeedback();
        }
        return;
      }
      const isDisabled = actionBtn.getAttribute("aria-disabled") === "true";
      if (isDisabled && service.type !== "code") {
        e.preventDefault();
        return;
      }
      if (isDisabled) {
        e.preventDefault();
      }
      if (!prepareSpennLink(e)) {
        return;
      }
      sessionStorage2.set(getMessageShownKey(currentHost, currentPathname), Date.now().toString());
      if (service.type === "info") {
        return;
      }
      if (service.type === "code" && match.offer?.code) {
        const copyIcon = actionBtn.querySelector(".copy-icon");
        if (actionBtn.dataset.copied !== "true") {
          e.preventDefault();
          if (!navigator.clipboard || !navigator.clipboard.writeText) {
            if (copyIcon) {
              copyIcon.textContent = "⚠";
              copyIcon.title = i18n.getMessage("copyFailed") || "Kopiering feilet";
            }
            actionBtn.dataset.copied = "true";
            return;
          }
          navigator.clipboard.writeText(match.offer.code).then(() => {
            if (copyIcon) {
              copyIcon.textContent = "✓";
            }
            actionBtn.dataset.copied = "true";
            window.getSelection()?.removeAllRanges();
          }).catch(() => {
            if (copyIcon) {
              copyIcon.textContent = "⚠";
              copyIcon.title = i18n.getMessage("copyFailed") || "Kopiering feilet";
            }
            actionBtn.dataset.copied = "true";
          });
          return;
        }
        return;
      }
      content.replaceChildren();
      const confirmation = document.createElement("div");
      confirmation.className = "confirmation";
      confirmation.textContent = i18n.getMessage("purchaseRegistered");
      content.appendChild(confirmation);
    });
    return { actionBtn, recheckIcon, spennIdField };
  }
  function createSettingsPanel(settings, services, i18n, shadowHost, container, onAdblockDetectionChange, onSettingsChanged) {
    const panel = document.createElement("div");
    panel.className = "settings";
    const servicesRow = document.createElement("div");
    servicesRow.className = "setting-row";
    const servicesContainer = document.createElement("div");
    const spennIdField = services.spenn ? createSpennIdSettingsField(settings, i18n) : null;
    if (spennIdField) {
      spennIdField.hidden = !settings.isServiceEnabled("spenn");
    }
    for (const svc of Object.values(services)) {
      const row = document.createElement("div");
      row.className = "service-toggle-row";
      const info = document.createElement("div");
      info.className = "service-info";
      const dot = document.createElement("span");
      dot.className = "service-dot";
      dot.style.background = svc.color;
      const name = document.createElement("span");
      name.className = "service-name";
      name.textContent = svc.name;
      info.appendChild(dot);
      info.appendChild(name);
      if (svc.comingSoon) {
        const comingSoon = document.createElement("span");
        comingSoon.className = "coming-soon";
        comingSoon.textContent = i18n.getMessage("comingSoon");
        info.appendChild(comingSoon);
      }
      const toggle = document.createElement("span");
      toggle.className = "toggle-switch" + (settings.isServiceEnabled(svc.id) ? " active" : "");
      toggle.dataset.serviceId = svc.id;
      toggle.addEventListener("click", async () => {
        const isActive = toggle.classList.toggle("active");
        if (svc.id === "spenn" && spennIdField) {
          spennIdField.hidden = !isActive;
        }
        await settings.setServiceEnabled(svc.id, isActive);
      });
      row.appendChild(info);
      row.appendChild(toggle);
      servicesContainer.appendChild(row);
    }
    servicesRow.appendChild(servicesContainer);
    if (spennIdField) {
      servicesRow.appendChild(spennIdField);
    }
    const settingsGrid = document.createElement("div");
    settingsGrid.className = "settings-grid";
    const themeRow = createThemeRow(settings, i18n, shadowHost);
    settingsGrid.appendChild(themeRow);
    const positionRow = createPositionRow(settings, i18n, container);
    settingsGrid.appendChild(positionRow);
    panel.appendChild(servicesRow);
    panel.appendChild(settingsGrid);
    panel.appendChild(createAdblockDetectionRow(settings, i18n, onAdblockDetectionChange));
    panel.appendChild(createBlockySettingsRow(settings, i18n, onSettingsChanged));
    const hiddenSites = settings.getHiddenSites();
    if (hiddenSites.size > 0) {
      panel.appendChild(createHiddenSitesRow(settings, i18n, hiddenSites.size));
    }
    const backLink = document.createElement("span");
    backLink.className = "settings-back";
    backLink.textContent = i18n.getMessage("back");
    backLink.addEventListener("click", () => {
      panel.classList.remove("active");
      const content = panel.parentElement?.querySelector(".content");
      content?.classList.remove("hidden");
      onSettingsChanged?.();
    });
    panel.appendChild(backLink);
    return panel;
  }
  function createBlockySettingsRow(settings, i18n, onSettingsChanged) {
    const row = document.createElement("div");
    row.className = "setting-row blocky-settings";
    const label = document.createElement("label");
    label.className = "setting-label";
    label.textContent = i18n.getMessage("blockyLabel");
    const inputs = document.createElement("div");
    inputs.className = "blocky-inputs";
    const urlInput = document.createElement("input");
    urlInput.className = "spenn-id-input blocky-url-input";
    urlInput.type = "url";
    urlInput.autocomplete = "off";
    urlInput.spellcheck = false;
    urlInput.placeholder = i18n.getMessage("blockyUrlPlaceholder");
    urlInput.value = settings.getBlockyUrl?.() ?? "";
    urlInput.setAttribute("aria-label", i18n.getMessage("blockyUrlLabel"));
    const durationInput = document.createElement("input");
    durationInput.className = "spenn-id-input blocky-duration-input";
    durationInput.type = "text";
    durationInput.autocomplete = "off";
    durationInput.spellcheck = false;
    durationInput.placeholder = DEFAULT_BLOCKY_DURATION;
    durationInput.value = settings.getBlockyDuration?.() ?? DEFAULT_BLOCKY_DURATION;
    durationInput.setAttribute("aria-label", i18n.getMessage("blockyDurationLabel"));
    const hint = document.createElement("span");
    hint.className = "spenn-id-hint";
    hint.setAttribute("aria-live", "polite");
    const defaultHint = i18n.getMessage("blockyHint");
    hint.textContent = defaultHint;
    const clearError = () => {
      urlInput.removeAttribute("aria-invalid");
      durationInput.removeAttribute("aria-invalid");
      hint.classList.remove("invalid");
      hint.textContent = defaultHint;
    };
    urlInput.addEventListener("input", clearError);
    durationInput.addEventListener("input", clearError);
    urlInput.addEventListener("change", async () => {
      const raw = urlInput.value.trim();
      if (!raw) {
        await settings.setBlockyUrl(null);
        onSettingsChanged?.();
        return;
      }
      const normalized = normalizeBlockyUrl(raw);
      if (!normalized) {
        urlInput.setAttribute("aria-invalid", "true");
        hint.classList.add("invalid");
        hint.textContent = i18n.getMessage("blockyUrlInvalid");
        return;
      }
      urlInput.value = normalized;
      await settings.setBlockyUrl(normalized);
      onSettingsChanged?.();
    });
    durationInput.addEventListener("change", async () => {
      const normalized = normalizeBlockyDuration(durationInput.value);
      if (normalized === null) {
        durationInput.setAttribute("aria-invalid", "true");
        hint.classList.add("invalid");
        hint.textContent = i18n.getMessage("blockyDurationInvalid");
        return;
      }
      durationInput.value = normalized;
      await settings.setBlockyDuration(normalized);
      onSettingsChanged?.();
    });
    inputs.append(urlInput, durationInput);
    row.append(label, inputs, hint);
    return row;
  }
  function createSpennIdSettingsField(settings, i18n) {
    const field = createSpennIdField(i18n, settings.getSpennId() ?? "");
    field.input.addEventListener("change", async () => {
      if (!field.input.value.trim()) {
        await settings.setSpennId(null);
        return;
      }
      const spennId = normalizeSpennId(field.input.value);
      if (!spennId) {
        field.showInvalid(false);
        return;
      }
      field.input.value = spennId;
      await settings.setSpennId(spennId);
    });
    return field.element;
  }
  function createThemeRow(settings, i18n, shadowHost) {
    const themeRow = document.createElement("div");
    themeRow.className = "setting-row";
    const themeLabel = document.createElement("span");
    themeLabel.className = "setting-label";
    themeLabel.textContent = i18n.getMessage("appearance");
    const themeButtons = document.createElement("div");
    themeButtons.className = "theme-buttons";
    const themes = [
      { id: "light", label: i18n.getMessage("themeLight") },
      { id: "dark", label: i18n.getMessage("themeDark") },
      { id: "system", label: i18n.getMessage("themeSystem") }
    ];
    const currentTheme = settings.getTheme();
    themes.forEach((theme) => {
      const btn = document.createElement("span");
      btn.className = "theme-btn" + (currentTheme === theme.id ? " active" : "");
      btn.textContent = theme.label;
      btn.dataset.theme = theme.id;
      themeButtons.appendChild(btn);
    });
    themeButtons.addEventListener("click", async (e) => {
      const btn = e.target.closest(".theme-btn");
      if (!btn?.dataset.theme)
        return;
      const newTheme = btn.dataset.theme;
      await settings.setTheme(newTheme);
      applyThemeClass(shadowHost, newTheme);
      themeButtons.querySelectorAll(".theme-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
    });
    const minimizeRow = document.createElement("div");
    minimizeRow.className = "toggle-row";
    minimizeRow.style.marginTop = "12px";
    const minimizeLabel = document.createElement("span");
    minimizeLabel.className = "setting-label";
    minimizeLabel.style.marginBottom = "0";
    minimizeLabel.textContent = i18n.getMessage("startMinimized");
    const minimizeToggle = document.createElement("span");
    minimizeToggle.className = "toggle-switch" + (settings.getStartMinimized() ? " active" : "");
    minimizeToggle.addEventListener("click", async () => {
      const isActive = minimizeToggle.classList.toggle("active");
      await settings.setStartMinimized(isActive);
    });
    minimizeRow.appendChild(minimizeLabel);
    minimizeRow.appendChild(minimizeToggle);
    themeRow.appendChild(themeLabel);
    themeRow.appendChild(themeButtons);
    themeRow.appendChild(minimizeRow);
    return themeRow;
  }
  function createPositionRow(settings, i18n, container) {
    const positionRow = document.createElement("div");
    positionRow.className = "setting-row";
    const positionLabel = document.createElement("span");
    positionLabel.className = "setting-label";
    positionLabel.textContent = i18n.getMessage("defaultPosition");
    const positionButtons = document.createElement("div");
    positionButtons.className = "theme-buttons position-buttons";
    const defaultPosition = settings.getDefaultPosition();
    const positions = [
      { id: "top-left", label: "↖" },
      { id: "top-right", label: "↗" },
      { id: "bottom-left", label: "↙" },
      { id: "bottom-right", label: "↘" }
    ];
    positions.forEach((pos) => {
      const btn = document.createElement("span");
      btn.className = "theme-btn" + (defaultPosition === pos.id ? " active" : "");
      btn.textContent = pos.label;
      btn.dataset.position = pos.id;
      positionButtons.appendChild(btn);
    });
    positionButtons.addEventListener("click", async (e) => {
      const btn = e.target.closest(".theme-btn");
      if (!btn?.dataset.position)
        return;
      const newPosition = btn.dataset.position;
      await settings.setDefaultPosition(newPosition);
      positionButtons.querySelectorAll(".theme-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      container.classList.remove("bottom-right", "bottom-left", "top-right", "top-left");
      container.classList.add(newPosition);
    });
    positionRow.appendChild(positionLabel);
    positionRow.appendChild(positionButtons);
    return positionRow;
  }
  function createAdblockDetectionRow(settings, i18n, onChange) {
    const row = document.createElement("div");
    row.className = "setting-row";
    const toggleRow = document.createElement("div");
    toggleRow.className = "toggle-row";
    const label = document.createElement("span");
    label.className = "setting-label";
    label.style.marginBottom = "0";
    label.textContent = i18n.getMessage("adblockDetection");
    const enabled = settings.getAdblockDetection();
    const warning = document.createElement("p");
    warning.id = "adblock-detection-warning";
    warning.className = "adblock-detection-warning" + (enabled ? "" : " off");
    warning.textContent = i18n.getMessage("adblockDetectionWarning");
    const toggle = document.createElement("span");
    toggle.className = "toggle-switch" + (enabled ? " active" : "");
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("tabindex", "0");
    toggle.setAttribute("aria-checked", String(enabled));
    toggle.setAttribute("aria-label", label.textContent);
    toggle.setAttribute("aria-describedby", warning.id);
    const handleToggle = async () => {
      const isActive = toggle.classList.toggle("active");
      toggle.setAttribute("aria-checked", String(isActive));
      warning.classList.toggle("off", !isActive);
      onChange(isActive);
      await settings.setAdblockDetection(isActive);
    };
    toggle.addEventListener("click", handleToggle);
    toggle.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (!e.repeat)
          handleToggle();
      }
    });
    toggleRow.appendChild(label);
    toggleRow.appendChild(toggle);
    row.appendChild(toggleRow);
    row.appendChild(warning);
    return row;
  }
  function createHiddenSitesRow(settings, i18n, hiddenCount) {
    const hiddenRow = document.createElement("div");
    hiddenRow.className = "setting-row";
    const hiddenLabel = document.createElement("span");
    hiddenLabel.className = "setting-label";
    hiddenLabel.textContent = i18n.getMessage("hiddenSites");
    const hiddenInfo = document.createElement("div");
    hiddenInfo.className = "hidden-sites-info";
    hiddenInfo.textContent = hiddenCount > 1 ? i18n.getMessage("hiddenSitesCountPlural", hiddenCount.toString()) : i18n.getMessage("hiddenSitesCount", hiddenCount.toString());
    const resetHidden = document.createElement("span");
    resetHidden.className = "reset-hidden";
    resetHidden.textContent = i18n.getMessage("reset");
    resetHidden.addEventListener("click", async () => {
      await settings.resetHiddenSites();
      hiddenRow.remove();
    });
    hiddenInfo.appendChild(document.createTextNode(" - "));
    hiddenInfo.appendChild(resetHidden);
    hiddenRow.appendChild(hiddenLabel);
    hiddenRow.appendChild(hiddenInfo);
    return hiddenRow;
  }

  // src/ui/views/reminder.ts
  function isValidHexColor(color) {
    return /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/.test(color);
  }
  function createReminderNotification(options) {
    const { service, settings, i18n, onClose } = options;
    let previousActiveElement = document.activeElement;
    const shadowHost = createShadowHost();
    const shadowRoot = shadowHost.attachShadow({ mode: "open" });
    const safeColor = isValidHexColor(service.color) ? service.color : "#4D4DFF";
    const styleOverride = `
    :host {
      --accent: ${safeColor};
      --accent-hover: ${safeColor};
    }
  `;
    injectStyles(shadowRoot, getReminderStyles() + styleOverride);
    const container = document.createElement("div");
    container.className = `container animate-in ${settings.getPosition()}`;
    container.setAttribute("role", "dialog");
    container.setAttribute("aria-label", i18n.getMessage("ariaReminderLabel"));
    applyThemeClass(shadowHost, settings.getTheme());
    const header = document.createElement("div");
    header.className = "header";
    const logo = document.createElement("div");
    logo.className = "logo";
    const logoIcon = document.createElement("img");
    logoIcon.className = "logo-icon";
    logoIcon.src = getLogoIconForService(service.id);
    logoIcon.alt = "";
    const logoText = document.createElement("span");
    logoText.textContent = "BonusVarsler";
    logo.appendChild(logoIcon);
    logo.appendChild(logoText);
    const headerRight = document.createElement("div");
    headerRight.className = "header-right";
    const reminderMini = document.createElement("span");
    reminderMini.className = "reminder-mini";
    reminderMini.textContent = "!";
    const minimizeBtn = document.createElement("button");
    minimizeBtn.className = "minimize-btn";
    minimizeBtn.setAttribute("aria-label", i18n.getMessage("ariaMinimize"));
    const closeBtn = document.createElement("button");
    closeBtn.className = "close-btn";
    closeBtn.setAttribute("aria-label", i18n.getMessage("ariaClose"));
    headerRight.appendChild(reminderMini);
    headerRight.appendChild(minimizeBtn);
    headerRight.appendChild(closeBtn);
    header.appendChild(logo);
    header.appendChild(headerRight);
    const body = document.createElement("div");
    body.className = "body";
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = service.type === "info" ? i18n.getMessage("infoReminderTitle") : i18n.getMessage("importantReminder");
    body.appendChild(title);
    if (service.type === "info") {
      const message = document.createElement("p");
      message.className = "message";
      message.textContent = i18n.getMessage("infoReminderMessage", service.name);
      body.appendChild(message);
    } else {
      const message = document.createElement("p");
      message.className = "message";
      message.textContent = i18n.getMessage("reminderMessage");
      const adblockWarning = document.createElement("p");
      adblockWarning.className = "message";
      adblockWarning.textContent = i18n.getMessage("reminderAdblockWarning");
      const tip = document.createElement("p");
      tip.className = "tip";
      tip.textContent = i18n.getMessage("reminderTip");
      body.appendChild(message);
      body.appendChild(adblockWarning);
      body.appendChild(tip);
    }
    container.appendChild(header);
    container.appendChild(body);
    shadowRoot.appendChild(container);
    const cancelMount = appendToBody(shadowHost);
    let draggableCleanup = null;
    let isClosed = false;
    function closeNotification() {
      if (isClosed)
        return;
      isClosed = true;
      cancelMount();
      draggableCleanup?.();
      shadowHost.remove();
      document.removeEventListener("keydown", handleKeydown);
      const elementToFocus = previousActiveElement;
      previousActiveElement = null;
      if (elementToFocus && typeof elementToFocus.focus === "function") {
        elementToFocus.focus();
      }
      onClose?.();
    }
    function handleKeydown(e) {
      if (e.key === "Escape") {
        closeNotification();
        return;
      }
      if (e.key === "Tab") {
        const focusableElements = shadowRoot.querySelectorAll('button, [href], [tabindex]:not([tabindex="-1"])');
        const firstFocusable = focusableElements[0];
        const lastFocusable = focusableElements[focusableElements.length - 1];
        if (e.shiftKey && shadowRoot.activeElement === firstFocusable) {
          e.preventDefault();
          lastFocusable?.focus();
        } else if (!e.shiftKey && shadowRoot.activeElement === lastFocusable) {
          e.preventDefault();
          firstFocusable?.focus();
        }
      }
    }
    closeBtn.addEventListener("click", closeNotification);
    document.addEventListener("keydown", handleKeydown);
    closeBtn.focus();
    minimizeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      container.classList.add("minimized");
    });
    container.addEventListener("click", (e) => {
      if (container.classList.contains("minimized")) {
        if (!e.target.closest(".close-btn")) {
          container.classList.remove("minimized");
        }
      }
    });
    draggableCleanup = makeCornerDraggable(container, async (position) => {
      await settings.setPositionForSite(position);
    });
    return shadowHost;
  }

  // src/ui/views/service-selector.ts
  var STRINGS = {
    selectServices: "Velg bonusprogrammer",
    comingSoon: "(kommer snart)",
    saveServices: "Lagre",
    saveFailed: "Kunne ikke lagre. Prøv igjen."
  };
  function createServiceSelector(options) {
    const { settings, services, onSave } = options;
    const shadowHost = createShadowHost();
    const shadowRoot = shadowHost.attachShadow({ mode: "open" });
    injectStyles(shadowRoot, getServiceSelectorStyles());
    const container = document.createElement("div");
    container.className = `container animate-in ${settings.getPosition()}`;
    container.setAttribute("role", "dialog");
    container.setAttribute("aria-label", STRINGS.selectServices);
    shadowHost.className = "tbvl-light";
    const header = document.createElement("div");
    header.className = "header";
    const logo = document.createElement("div");
    logo.className = "logo";
    const logoIcon = document.createElement("img");
    logoIcon.className = "logo-icon";
    logoIcon.src = icon_64_default;
    logoIcon.alt = "";
    const logoText = document.createElement("span");
    logoText.textContent = "BonusVarsler";
    logo.appendChild(logoIcon);
    logo.appendChild(logoText);
    header.appendChild(logo);
    const body = document.createElement("div");
    body.className = "body";
    const content = document.createElement("div");
    content.className = "content";
    const title = document.createElement("div");
    title.className = "settings-title";
    title.textContent = STRINGS.selectServices;
    content.appendChild(title);
    const toggleStates = {};
    let hasActiveDefault = false;
    SERVICE_ORDER.forEach((serviceId) => {
      const service = services[serviceId];
      const enabledByDefault = Boolean(service?.defaultEnabled) && !service?.comingSoon;
      toggleStates[serviceId] = enabledByDefault;
      if (enabledByDefault) {
        hasActiveDefault = true;
      }
    });
    if (!hasActiveDefault) {
      const fallbackServiceId = SERVICE_ORDER.find((serviceId) => services[serviceId] && !services[serviceId]?.comingSoon);
      if (fallbackServiceId) {
        toggleStates[fallbackServiceId] = true;
      }
    }
    SERVICE_ORDER.forEach((serviceId) => {
      const service = services[serviceId];
      if (!service)
        return;
      const row = document.createElement("div");
      row.className = "service-toggle-row";
      const info = document.createElement("div");
      info.className = "service-info";
      const dot = document.createElement("span");
      dot.className = "service-dot";
      dot.style.backgroundColor = service.color;
      const name = document.createElement("span");
      name.className = "service-name";
      name.textContent = service.name;
      info.appendChild(dot);
      info.appendChild(name);
      if (service.comingSoon) {
        const comingSoon = document.createElement("span");
        comingSoon.className = "coming-soon";
        comingSoon.textContent = STRINGS.comingSoon;
        info.appendChild(comingSoon);
      }
      const nameId = `service-name-${serviceId}`;
      name.id = nameId;
      const toggle = document.createElement("div");
      toggle.className = "toggle-switch";
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("tabindex", "0");
      toggle.setAttribute("aria-checked", String(toggleStates[serviceId]));
      toggle.setAttribute("aria-labelledby", nameId);
      if (toggleStates[serviceId]) {
        toggle.classList.add("active");
      }
      const handleToggle = () => {
        if (toggleStates[serviceId]) {
          const activeEnabledCount = SERVICE_ORDER.filter((id) => toggleStates[id] && !services[id]?.comingSoon).length;
          if (activeEnabledCount <= 1 && !services[serviceId]?.comingSoon) {
            toggle.classList.remove("shake");
            toggle.offsetWidth;
            toggle.classList.add("shake");
            return;
          }
        }
        toggleStates[serviceId] = !toggleStates[serviceId];
        toggle.classList.toggle("active", toggleStates[serviceId]);
        toggle.setAttribute("aria-checked", String(toggleStates[serviceId]));
      };
      toggle.addEventListener("click", handleToggle);
      toggle.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleToggle();
        }
      });
      row.appendChild(info);
      row.appendChild(toggle);
      content.appendChild(row);
    });
    const saveBtn = document.createElement("button");
    saveBtn.className = "action-btn";
    saveBtn.textContent = STRINGS.saveServices;
    const errorDisplay = document.createElement("div");
    errorDisplay.className = "error-message";
    errorDisplay.style.cssText = "color: #c50000; font-size: 13px; margin-top: 8px; display: none;";
    saveBtn.addEventListener("click", async () => {
      const enabledServices = SERVICE_ORDER.filter((serviceId) => toggleStates[serviceId]);
      const hasActiveService = enabledServices.some((id) => !services[id]?.comingSoon);
      if (!hasActiveService) {
        enabledServices.push("trumf");
      }
      errorDisplay.style.display = "none";
      try {
        await settings.setEnabledServices(enabledServices);
        await settings.setSetupComplete(true);
        const verified = await settings.verifySetupSelection(enabledServices);
        if (!verified) {
          throw new Error("Save verification failed — setup state did not persist");
        }
        if (onSave) {
          onSave(enabledServices);
        } else {
          window.location.reload();
        }
      } catch (error) {
        console.error("[BonusVarsler] Failed to save service selection:", error);
        errorDisplay.textContent = STRINGS.saveFailed;
        errorDisplay.style.display = "block";
      }
    });
    content.appendChild(saveBtn);
    content.appendChild(errorDisplay);
    body.appendChild(content);
    container.appendChild(header);
    container.appendChild(body);
    shadowRoot.appendChild(container);
    appendToBody(shadowHost);
    return shadowHost;
  }

  // src/platform/userscript.ts
  function registerMenuCommand(label, callback) {
    try {
      if (typeof GM_registerMenuCommand === "function") {
        GM_registerMenuCommand(label, callback);
      } else if (typeof GM !== "undefined" && typeof GM.registerMenuCommand === "function") {
        GM.registerMenuCommand(label, callback);
      }
    } catch {}
  }
  (async function() {
    if (window.top !== window.self) {
      return;
    }
    const currentHost = window.location.hostname;
    const currentPathname = window.location.pathname;
    const adapters = {
      storage: getGMStorage(),
      sessionStorage: getGMSessionStorage(),
      fetcher: getGMFetch(),
      i18n: getStaticI18n()
    };
    const { storage, sessionStorage: sessionStorage2, fetcher, i18n } = adapters;
    let activeSettings = null;
    registerMenuCommand(i18n.getMessage("disableBlocky"), async () => {
      const url = await storage.get(STORAGE_KEYS.blockyUrl, null);
      if (!url) {
        alert(i18n.getMessage("blockyUrlInvalid"));
        return;
      }
      const duration = await storage.get(STORAGE_KEYS.blockyDuration, DEFAULT_BLOCKY_DURATION);
      const groups = await storage.get(STORAGE_KEYS.blockyGroups, "");
      const res = await fetcher.disableBlocky(url, duration, groups);
      if (res.ok) {
        alert(duration ? `${i18n.getMessage("disableBlockyFor", duration)}: OK` : `${i18n.getMessage("disableBlocky")}: OK`);
      } else {
        alert(`${i18n.getMessage("blockyDisableFailed")}${res.error ? ` (${res.error})` : ""}`);
      }
    });
    registerMenuCommand(`${i18n.getMessage("blockyLabel")}…`, async () => {
      const currentUrl = await storage.get(STORAGE_KEYS.blockyUrl, null) || "";
      const rawUrl = prompt(`${i18n.getMessage("blockyUrlLabel")} (${i18n.getMessage("blockyUrlPlaceholder")})`, currentUrl);
      if (rawUrl === null)
        return;
      if (!rawUrl.trim()) {
        if (activeSettings) {
          await activeSettings.setBlockyUrl(null);
          await activeSettings.setBlockyGroups("");
        } else {
          await storage.remove([STORAGE_KEYS.blockyUrl, STORAGE_KEYS.blockyGroups]);
        }
        alert(i18n.getMessage("blockyRemoved"));
        return;
      }
      const normalizedUrl = normalizeBlockyUrl(rawUrl);
      if (!normalizedUrl) {
        alert(i18n.getMessage("blockyUrlInvalid"));
        return;
      }
      const currentDuration = await storage.get(STORAGE_KEYS.blockyDuration, DEFAULT_BLOCKY_DURATION);
      const rawDuration = prompt(`${i18n.getMessage("blockyDurationLabel")} (f.eks. 5m, tomt = permanent)`, currentDuration);
      if (rawDuration === null)
        return;
      const normalizedDuration = normalizeBlockyDuration(rawDuration);
      if (normalizedDuration === null) {
        alert(i18n.getMessage("blockyDurationInvalid"));
        return;
      }
      const currentGroups = await storage.get(STORAGE_KEYS.blockyGroups, "");
      const rawGroups = prompt(i18n.getMessage("blockyGroupsPlaceholder"), currentGroups);
      if (rawGroups === null)
        return;
      const normalizedGroups = normalizeBlockyGroups(rawGroups);
      if (activeSettings) {
        await activeSettings.setBlockyUrl(normalizedUrl);
        await activeSettings.setBlockyDuration(normalizedDuration);
        await activeSettings.setBlockyGroups(normalizedGroups);
      } else {
        await storage.set(STORAGE_KEYS.blockyUrl, normalizedUrl);
        await storage.set(STORAGE_KEYS.blockyDuration, normalizedDuration);
        if (normalizedGroups) {
          await storage.set(STORAGE_KEYS.blockyGroups, normalizedGroups);
        } else {
          await storage.remove([STORAGE_KEYS.blockyGroups]);
        }
      }
      alert(i18n.getMessage("blockySaved"));
    });
    const gate = await evaluatePageGate(storage, currentHost, currentPathname);
    if (gate.skip) {
      return;
    }
    if (countVisitAndCheckCooldown(sessionStorage2, currentHost, currentPathname)) {
      return;
    }
    const result = await initialize(adapters, currentHost, currentPathname, gate.prefetched);
    if (result.status === "blocked") {
      return;
    }
    activeSettings = result.settings;
    if (!result.settings.isSetupComplete()) {
      const freshSetup = await storageGetMany(storage, [
        STORAGE_KEYS.setupComplete,
        STORAGE_KEYS.setupShowCount
      ]);
      const setupComplete = Boolean(freshSetup[STORAGE_KEYS.setupComplete] ?? false);
      const setupShowCount = typeof freshSetup[STORAGE_KEYS.setupShowCount] === "number" ? freshSetup[STORAGE_KEYS.setupShowCount] : 0;
      if (!setupComplete) {
        if (setupShowCount === 0) {
          const services = result.status === "match" ? result.feedManager.getServices() : SERVICES_FALLBACK;
          await storage.set(STORAGE_KEYS.setupShowCount, 1);
          createServiceSelector({
            settings: result.settings,
            services
          });
          return;
        }
        if (result.status !== "match") {
          return;
        }
        if (setupShowCount === 1) {
          await storage.set(STORAGE_KEYS.setupShowCount, 2);
          createServiceSelector({
            settings: result.settings,
            services: result.feedManager.getServices()
          });
          return;
        }
        const loadedServices = [...result.settings.getEnabledServices()];
        const allServices = Object.values(result.feedManager.getServices()).filter((s) => !s.comingSoon).map((s) => s.id);
        await result.settings.setEnabledServices(allServices);
        const storedServices = await storage.get(STORAGE_KEYS.enabledServices, null);
        const expectedSorted = [...new Set(allServices)].sort((a, b) => a.localeCompare(b));
        const persisted = Array.isArray(storedServices) ? storedServices.filter((id) => typeof id === "string") : null;
        const persistedSorted = persisted !== null ? [...new Set(persisted)].sort((a, b) => a.localeCompare(b)) : null;
        const servicesPersisted = persistedSorted !== null && persistedSorted.length === expectedSorted.length && persistedSorted.every((id, index) => id === expectedSorted[index]);
        if (servicesPersisted) {
          await result.settings.setSetupComplete(true);
        } else {
          result.settings.cacheEnabledServices(persisted ?? loadedServices);
        }
      }
    }
    const reminderServices = result.status === "match" ? result.feedManager.getServices() : SERVICES_FALLBACK;
    const reminderResult = isOnCashbackPage(currentHost, window.location.pathname, result.settings.getEnabledServices(), reminderServices);
    const reminderShown = sessionStorage2.get(STORAGE_KEYS.reminderShown);
    if (reminderResult.isOnPage && reminderResult.service && !reminderShown) {
      sessionStorage2.set(STORAGE_KEYS.reminderShown, "true");
      createReminderNotification({
        service: reminderResult.service,
        settings: result.settings,
        i18n
      });
      return;
    }
    if (result.status !== "match") {
      return;
    }
    const { settings, feedManager, match } = result;
    markMessageShown(sessionStorage2, currentHost, currentPathname);
    createNotification({
      match,
      settings,
      services: feedManager.getServices(),
      i18n,
      fetcher,
      sessionStorage: sessionStorage2,
      currentHost,
      currentPathname
    });
  })();
})();
