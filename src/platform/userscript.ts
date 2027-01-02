/**
 * Userscript platform entry point
 * Wires GM-specific adapters and initializes BonusVarsler
 */

import { getGMStorage, getGMSessionStorage } from "../storage/gm-storage.js";
import { storageGetMany } from "../storage/types.js";
import { getGMFetch } from "../network/gm-fetch.js";
import { getStaticI18n } from "../i18n/static-i18n.js";
import {
  evaluatePageGate,
  countVisitAndCheckCooldown,
  markMessageShown,
  initialize,
  isOnCashbackPage,
} from "../main.js";
import type { PlatformAdapters } from "../main.js";
import { createNotification } from "../ui/views/notification.js";
import { createReminderNotification } from "../ui/views/reminder.js";
import { createServiceSelector } from "../ui/views/service-selector.js";
import { STORAGE_KEYS } from "../config/constants.js";
import { SERVICES_FALLBACK } from "../config/services.js";
import {
  DEFAULT_BLOCKY_DURATION,
  normalizeBlockyDuration,
  normalizeBlockyGroups,
  normalizeBlockyUrl,
} from "../core/blocky.js";

declare function GM_registerMenuCommand(name: string, callback: () => void): void;
declare const GM: {
  registerMenuCommand?: (name: string, callback: () => void) => void;
};

function registerMenuCommand(label: string, callback: () => void): void {
  try {
    if (typeof GM_registerMenuCommand === "function") {
      GM_registerMenuCommand(label, callback);
    } else if (typeof GM !== "undefined" && typeof GM.registerMenuCommand === "function") {
      GM.registerMenuCommand(label, callback);
    }
  } catch {
    // Menu commands not supported in this userscript manager
  }
}

// Immediate IIFE for early bailout
(async function () {
  // Skip iframes entirely
  if (window.top !== window.self) {
    return;
  }

  const currentHost = window.location.hostname;
  const currentPathname = window.location.pathname;

  // Create platform adapters
  const adapters: PlatformAdapters = {
    storage: getGMStorage(),
    sessionStorage: getGMSessionStorage(),
    fetcher: getGMFetch(),
    i18n: getStaticI18n(),
  };
  const { storage, sessionStorage, fetcher, i18n } = adapters;

  let activeSettings: import("../core/settings.js").Settings | null = null;

  // Register Violentmonkey/Tampermonkey menu commands so Blocky can be configured
  // or disabled from the userscript menu on any page.
  registerMenuCommand(i18n.getMessage("disableBlocky"), async () => {
    const url = await storage.get<string | null>(STORAGE_KEYS.blockyUrl, null);
    if (!url) {
      alert(i18n.getMessage("blockyUrlInvalid"));
      return;
    }
    const duration = await storage.get<string>(
      STORAGE_KEYS.blockyDuration,
      DEFAULT_BLOCKY_DURATION
    );
    const groups = await storage.get<string>(STORAGE_KEYS.blockyGroups, "");
    const res = await fetcher.disableBlocky(url, duration, groups);
    if (res.ok) {
      alert(
        duration
          ? `${i18n.getMessage("disableBlockyFor", duration)}: OK`
          : `${i18n.getMessage("disableBlocky")}: OK`
      );
    } else {
      alert(`${i18n.getMessage("blockyDisableFailed")}${res.error ? ` (${res.error})` : ""}`);
    }
  });

  registerMenuCommand(`${i18n.getMessage("blockyLabel")}…`, async () => {
    const currentUrl = (await storage.get<string | null>(STORAGE_KEYS.blockyUrl, null)) || "";
    const rawUrl = prompt(`${i18n.getMessage("blockyUrlLabel")} (${i18n.getMessage("blockyUrlPlaceholder")})`, currentUrl);
    if (rawUrl === null) return;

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

    const currentDuration = await storage.get<string>(
      STORAGE_KEYS.blockyDuration,
      DEFAULT_BLOCKY_DURATION
    );
    const rawDuration = prompt(
      `${i18n.getMessage("blockyDurationLabel")} (f.eks. 5m, tomt = permanent)`,
      currentDuration
    );
    if (rawDuration === null) return;
    const normalizedDuration = normalizeBlockyDuration(rawDuration);
    if (normalizedDuration === null) {
      alert(i18n.getMessage("blockyDurationInvalid"));
      return;
    }

    const currentGroups = await storage.get<string>(STORAGE_KEYS.blockyGroups, "");
    const rawGroups = prompt(i18n.getMessage("blockyGroupsPlaceholder"), currentGroups);
    if (rawGroups === null) return;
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

  // Most pages need nothing from us; decide that before touching the page's storage
  const gate = await evaluatePageGate(storage, currentHost, currentPathname);
  if (gate.skip) {
    return;
  }

  if (countVisitAndCheckCooldown(sessionStorage, currentHost, currentPathname)) {
    return;
  }

  // Initialize core (reusing prefetched gate data to avoid duplicate storage reads)
  const result = await initialize(adapters, currentHost, currentPathname, gate.prefetched);

  // Blocked sites get no UI at all
  if (result.status === "blocked") {
    return;
  }
  activeSettings = result.settings;

  // Check for first-run setup flow.
  // Re-read setup state when the pre-fetch snapshot says setup is incomplete so
  // another tab completing setup during feed loading cannot be overwritten.
  if (!result.settings.isSetupComplete()) {
    const freshSetup = await storageGetMany(storage, [
      STORAGE_KEYS.setupComplete,
      STORAGE_KEYS.setupShowCount,
    ]);
    const setupComplete = Boolean(freshSetup[STORAGE_KEYS.setupComplete] ?? false);
    const setupShowCount =
      typeof freshSetup[STORAGE_KEYS.setupShowCount] === "number"
        ? freshSetup[STORAGE_KEYS.setupShowCount]
        : 0;

    if (!setupComplete) {
      // First-run flow
      if (setupShowCount === 0) {
        // Count 0: Show selector on any page
        const services = result.status === "match" ? result.feedManager.getServices() : SERVICES_FALLBACK;
        await storage.set(STORAGE_KEYS.setupShowCount, 1);
        createServiceSelector({
          settings: result.settings,
          services,
        });
        return;
      }

      // Count 1+: Only show on merchant pages
      if (result.status !== "match") {
        return;
      }

      if (setupShowCount === 1) {
        // Count 1: Show selector on merchant page
        await storage.set(STORAGE_KEYS.setupShowCount, 2);
        createServiceSelector({
          settings: result.settings,
          services: result.feedManager.getServices(),
        });
        return;
      }

      // Count 2+: Auto-enable all services and complete setup only after confirming persistence
      const loadedServices = [...result.settings.getEnabledServices()];
      const allServices = Object.values(result.feedManager.getServices())
        .filter((s) => !s.comingSoon)
        .map((s) => s.id);
      await result.settings.setEnabledServices(allServices);
      const storedServices = await storage.get<unknown>(STORAGE_KEYS.enabledServices, null);
      const expectedSorted = [...new Set(allServices)].sort((a, b) => a.localeCompare(b));
      const persisted = Array.isArray(storedServices)
        ? storedServices.filter((id): id is string => typeof id === "string")
        : null;
      const persistedSorted =
        persisted !== null ? [...new Set(persisted)].sort((a, b) => a.localeCompare(b)) : null;
      const servicesPersisted =
        persistedSorted !== null &&
        persistedSorted.length === expectedSorted.length &&
        persistedSorted.every((id, index) => id === expectedSorted[index]);
      if (servicesPersisted) {
        await result.settings.setSetupComplete(true);
      } else {
        // Silent GM write failure (or another tab saved its own selection meanwhile): adopt
        // what storage holds without writing (or keep the loaded selection if the read-back
        // failed too), and leave setup retryable.
        result.settings.cacheEnabledServices(persisted ?? loadedServices);
      }
      // Continue to show notification
    }
  }

  // Check if we should show reminder on cashback portal.
  // This must run even on "no-match" pages, since cashback portals are not merchant pages.
  const reminderServices = result.status === "match" ? result.feedManager.getServices() : SERVICES_FALLBACK;
  const reminderResult = isOnCashbackPage(
    currentHost,
    window.location.pathname,
    result.settings.getEnabledServices(),
    reminderServices
  );

  // Check if reminder already shown this session
  const reminderShown = sessionStorage.get(STORAGE_KEYS.reminderShown);

  if (reminderResult.isOnPage && reminderResult.service && !reminderShown) {
    sessionStorage.set(STORAGE_KEYS.reminderShown, "true");
    createReminderNotification({
      service: reminderResult.service,
      settings: result.settings,
      i18n,
    });
    return;
  }

  if (result.status !== "match") {
    return;
  }

  const { settings, feedManager, match } = result;

  // Mark message as shown
  markMessageShown(sessionStorage, currentHost, currentPathname);

  // Create and show notification
  createNotification({
    match,
    settings,
    services: feedManager.getServices(),
    i18n,
    fetcher,
    sessionStorage,
    currentHost,
    currentPathname,
  });
})();
