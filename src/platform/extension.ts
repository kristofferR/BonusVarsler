/**
 * Extension Stage-1 content script (bundled to content.js).
 * Runs on every HTTP(S) page and keeps its footprint minimal: decides via the
 * Bloom/hostIndex gate and session cooldown whether any UI can be needed, and
 * only dynamically imports content-ui.js when a page actually passes the gate.
 */

import { getExtensionStorage, getExtensionSessionStorage } from "../storage/extension-storage.js";
import {
  countVisitAndCheckCooldown,
  evaluatePageGate,
  prefetchStage2Data,
} from "../core/page-gate.js";

// Immediate IIFE for early bailout
(async function () {
  "use strict";

  // Skip iframes entirely
  if (window.top !== window.self) {
    return;
  }

  const currentHost = window.location.hostname;
  const currentPathname = window.location.pathname;
  const storage = getExtensionStorage();

  // Most pages need nothing from us; decide that before touching page storage or loading Stage-2 UI
  const gate = await evaluatePageGate(storage, currentHost, currentPathname);
  if (gate.skip) {
    return;
  }

  const sessionStorage = getExtensionSessionStorage();
  if (countVisitAndCheckCooldown(sessionStorage, currentHost, currentPathname)) {
    return;
  }

  // Overlap the Stage-2 ESM import with the batched settings + merchant bucket storage IPC
  const browserAPI = typeof browser !== "undefined" ? browser : chrome;
  const uiModuleUrl = browserAPI.runtime.getURL("content-ui.js");
  try {
    const [{ runExtensionUI }, prefetched] = await Promise.all([
      import(uiModuleUrl) as Promise<typeof import("./extension-ui.js")>,
      prefetchStage2Data(storage, currentHost, gate.prefetched),
    ]);
    await runExtensionUI({
      currentHost,
      currentPathname,
      storage,
      sessionStorage,
      prefetched,
    });
  } catch (err) {
    console.error("[BonusVarsler] Failed to load Stage-2 UI module:", err);
  }
})();
