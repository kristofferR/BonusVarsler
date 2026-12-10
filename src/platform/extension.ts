/**
 * Extension platform entry point
 * Wires extension-specific adapters and initializes BonusVarsler
 */

import { getExtensionStorage, getExtensionSessionStorage } from "../storage/extension-storage.js";
import { storageGetMany } from "../storage/types.js";
import { getExtensionFetch } from "../network/extension-fetch.js";
import { getExtensionI18n } from "../i18n/extension-i18n.js";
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

// Immediate IIFE for early bailout
(async function () {
  "use strict";

  // Skip iframes entirely
  if (window.top !== window.self) {
    return;
  }

  const currentHost = window.location.hostname;
  const currentPathname = window.location.pathname;

  // Create platform adapters
  const adapters: PlatformAdapters = {
    storage: getExtensionStorage(),
    sessionStorage: getExtensionSessionStorage(),
    fetcher: getExtensionFetch(),
    i18n: getExtensionI18n(),
  };
  const { storage, sessionStorage, fetcher, i18n } = adapters;

  // Most pages need nothing from us; decide that before touching the page's storage
  const gate = await evaluatePageGate(storage, currentHost, currentPathname);
  if (gate.skip) {
    return;
  }

  if (countVisitAndCheckCooldown(sessionStorage, currentHost, currentPathname)) {
    return;
  }

  // Initialize core (reusing prefetched gate data to avoid duplicate storage IPCs)
  const result = await initialize(adapters, currentHost, currentPathname, gate.prefetched);

  // Blocked sites get no UI at all
  if (result.status === "blocked") {
    return;
  }

  // Check for first-run setup flow.
  // When setup was incomplete in the pre-fetch snapshot, re-read setup state in one batch
  // so another tab finishing setup during feed loading cannot be overwritten.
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
        // Get services - either from result or use fallback
        const services = result.status === "match" ? result.feedManager.getServices() : null;
        const hasServices = services && Object.keys(services).length > 0;

        if (!hasServices) {
          // No services available yet - use fallback to ensure selector has content
          await storage.set(STORAGE_KEYS.setupShowCount, 1);
          createServiceSelector({
            settings: result.settings,
            services: SERVICES_FALLBACK,
          });
          return;
        }

        // Services available - proceed with selector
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

      // Count 2+: Auto-enable all services and complete setup
      const allServices = Object.values(result.feedManager.getServices())
        .filter((s) => !s.comingSoon)
        .map((s) => s.id);
      await result.settings.setEnabledServices(allServices);
      await result.settings.setSetupComplete(true);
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
    // Ensure i18n messages are loaded (initialize() skips this on no-match pages)
    await i18n.loadMessages(result.settings.getLanguage());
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
