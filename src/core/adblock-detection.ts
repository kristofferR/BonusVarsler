/**
 * Adblock detection
 * Detects if user has an adblocker that might interfere with tracking
 */

import type { FetchAdapter } from "../network/types.js";
import { AD_TEST_URLS, AD_BANNER_IDS, CONFIG } from "../config/constants.js";

// Firefox reports the CSP violation just after the blocked fetch rejects
const CSP_VIOLATION_GRACE_MS = 50;
const BANNER_CHECK_TIMEOUT_MS = 100;
const BANNER_INITIAL_FALLBACK_MS = 16;
const BANNER_RAF_CAP_MS = 25;

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null; // e.g. "inline" or "eval"
  }
}

function safeProbe(fn: () => Promise<boolean>): Promise<boolean> {
  try {
    return fn();
  } catch {
    return Promise.resolve(false);
  }
}

/**
 * Abortable timeout; resolves true when elapsed, false if aborted.
 */
function waitMs(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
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

/**
 * Wait one animation frame (capped so throttled background tabs cannot stall).
 * Falls back to a 16ms timer when requestAnimationFrame is unavailable.
 */
function waitAnimationFrame(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (typeof requestAnimationFrame !== "function") {
    return waitMs(BANNER_INITIAL_FALLBACK_MS, signal);
  }

  return new Promise((resolve) => {
    let done = false;
    let rafId = 0;

    const finish = (completed: boolean) => {
      if (done) return;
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

/**
 * A probe that has not answered in time (or is aborted) counts as not blocked, to avoid false positives.
 */
function settled(
  probe: Promise<boolean>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    probe.then(
      (blocked) => finish(signal?.aborted ? false : blocked),
      () => finish(false)
    );
  });
}

/**
 * Run boolean tasks concurrently with a shared child AbortController.
 * Short-circuits to true (and aborts siblings) as soon as any task resolves true;
 * resolves false once all settle false or parentSignal aborts.
 */
function raceAnyTrue(
  tasks: readonly ((signal: AbortSignal) => Promise<boolean>)[],
  parentSignal?: AbortSignal
): Promise<boolean> {
  if (tasks.length === 0 || parentSignal?.aborted) {
    return Promise.resolve(false);
  }

  const controller = new AbortController();

  return new Promise<boolean>((resolve) => {
    let remaining = tasks.length;
    let done = false;

    const finish = (value: boolean) => {
      if (done) return;
      done = true;
      parentSignal?.removeEventListener("abort", onParentAbort);
      controller.abort();
      resolve(value);
    };

    const onParentAbort = () => finish(false);
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });

    for (const task of tasks) {
      if (done) break;
      let promise: Promise<boolean>;
      try {
        promise = task(controller.signal);
      } catch {
        remaining -= 1;
        if (remaining === 0) {
          finish(false);
        }
        continue;
      }
      promise.then(
        (result) => {
          if (done) return;
          if (result && !parentSignal?.aborted) {
            finish(true);
            return;
          }
          remaining -= 1;
          if (remaining === 0) {
            finish(false);
          }
        },
        () => {
          if (done) return;
          remaining -= 1;
          if (remaining === 0) {
            finish(false);
          }
        }
      );
    }
  });
}

/**
 * Check if any ad test URL is blocked.
 * Firefox applies the page's CSP to content-script requests and userscripts may run in the
 * page itself, so a probe can fail without any adblocker. Those failures come with a
 * securitypolicyviolation event. Report-only policies fire the event too but block nothing,
 * so only enforced violations count.
 */
export async function checkAdUrlsBlocked(
  fetcher: Pick<FetchAdapter, "checkUrlBlocked" | "checkUrlBlockedOutsidePage">,
  violationTarget: EventTarget = document,
  timeoutMs: number = CONFIG.adblockTimeout,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) return false;

  const cspBlockedOrigins = new Set<string>();
  const onViolation = (event: Event) => {
    const violation = event as SecurityPolicyViolationEvent;
    const origin = originOf(violation.blockedURI);
    if (violation.disposition === "enforce" && origin) cspBlockedOrigins.add(origin);
  };
  violationTarget.addEventListener("securitypolicyviolation", onViolation);

  const probeOutside = fetcher.checkUrlBlockedOutsidePage?.bind(fetcher);
  try {
    return await raceAnyTrue(
      AD_TEST_URLS.map((url) => async (probeSignal: AbortSignal) => {
        const blocked = await settled(
          safeProbe(() => fetcher.checkUrlBlocked(url, probeSignal)),
          timeoutMs,
          probeSignal
        );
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
          // The page's CSP stopped this probe before an adblocker could. Repeat it outside
          // the page inside this raced task so a stalled sibling cannot delay confirmation.
          if (!probeOutside || probeSignal.aborted) {
            return false;
          }
          return settled(
            safeProbe(() => probeOutside(url, probeSignal)),
            timeoutMs,
            probeSignal
          );
        }

        // A failure the page's CSP does not explain is an adblocker
        return true;
      }),
      signal
    );
  } finally {
    violationTarget.removeEventListener("securitypolicyviolation", onViolation);
  }
}

function hasLayout(element: HTMLElement): boolean {
  return element.isConnected && element.offsetHeight > 0 && element.offsetParent !== null;
}

function isAnyBaitHidden(baits: readonly HTMLElement[]): boolean {
  return baits.some((bait) => !hasLayout(bait));
}

async function waitForDomReady(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted || typeof document === "undefined") {
    return false;
  }
  if (document.readyState !== "loading" && document.body) {
    return true;
  }
  return new Promise<boolean>((resolve) => {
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

/**
 * Check if banner IDs are hidden (DOM-based detection).
 * Checks once after a single animation frame to catch static cosmetic filters quickly
 * (only accepting an early positive when an unfiltered control in the same container
 * has layout, so temporarily hidden pages do not trigger false positives), then waits
 * up to 100ms total for slower script-based filters.
 */
export async function checkBannerIds(signal?: AbortSignal): Promise<boolean> {
  if (!(await waitForDomReady(signal)) || signal?.aborted || !document.body) {
    return false;
  }

  const container = document.createElement("div");
  container.style.cssText = "position:absolute;left:-9999px;top:-9999px;";

  // Control element with no ad-related ID/class: if layout hasn't run yet
  // (e.g. render-blocking stylesheets or hidden/unrendered body at document-start),
  // the control also has zero height, avoiding false positives on new tabs.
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

    // Measure our own elements: the page may have one with the same id.
    // Only short-circuit early when the unfiltered control actually has layout;
    // otherwise the page itself may still be hidden (e.g. anti-FOUC).
    if (hasLayout(control) && isAnyBaitHidden(baits)) {
      return true;
    }

    const elapsed = nowMs() - startTime;
    const remainingMs = Math.max(
      0,
      Math.min(BANNER_CHECK_TIMEOUT_MS, BANNER_CHECK_TIMEOUT_MS - elapsed)
    );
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

/**
 * Detect if adblock is enabled.
 * Runs URL and DOM bait checks concurrently and short-circuits as soon as either
 * confirms a blocker, aborting the sibling check.
 */
export async function detectAdblock(
  fetcher: Pick<FetchAdapter, "checkUrlBlocked" | "checkUrlBlockedOutsidePage">,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) {
    return false;
  }

  return raceAnyTrue(
    [
      (childSignal) =>
        checkAdUrlsBlocked(fetcher, document, CONFIG.adblockTimeout, childSignal),
      (childSignal) => checkBannerIds(childSignal),
    ],
    signal
  );
}
