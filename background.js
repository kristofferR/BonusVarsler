// BonusVarsler - Background Service Worker
// Handles cross-origin requests to bypass CORS restrictions

const browser = globalThis.browser || globalThis.chrome;

const CONFIG = {
  feedUrl:
    "https://raw.githubusercontent.com/kristofferR/BonusVarsler/main/sitelist.json",
  maxRetries: 5,
  retryDelays: [100, 500, 1000, 2000, 4000],
  feedFetchTimeoutMs: 10000,
  adblockFetchTimeoutMs: 3000,
};

// The only URLs the adblock probe may fetch. Keep in sync with AD_TEST_URLS in
// src/config/constants.ts (tests/adblock-detection.test.ts compares the two).
const AD_TEST_URLS = [
  "https://widgets.outbrain.com/outbrain.js",
  "https://adligature.com/",
  "https://secure.quantserve.com/quant.js",
  "https://srvtrck.com/assets/css/LineIcons.css",
];

// Keep in sync with STORAGE_KEYS / ALL_FEED_CACHE_KEYS in src/config/constants.ts
const FEED_GEN_KEY = "BonusVarsler_FeedGen_v1";
const FEED_BUCKET_PREFIX = "BonusVarsler_FeedBucket_";
const FEED_BUCKET_COUNT = 32;
const FEED_CACHE_KEYS = [
  "BonusVarsler_FeedData_v1",
  "BonusVarsler_FeedTime_v1",
  "BonusVarsler_Services_v1",
  "BonusVarsler_HostIndex_v1",
  "BonusVarsler_HostBloom_v1",
  "BonusVarsler_FeedEtag_v1",
  ...Array.from({ length: FEED_BUCKET_COUNT }, (_, i) => `${FEED_BUCKET_PREFIX}${i}`),
];
const ALLOWED_FEED_CACHE_KEYS = new Set(FEED_CACHE_KEYS);

// Single-writer queue serializing all generation-checked feed cache commits and clears
let feedCacheQueue = Promise.resolve();

function enqueueFeedCacheOp(fn) {
  const next = feedCacheQueue.then(fn, fn);
  feedCacheQueue = next.catch(() => {});
  return next;
}

function normalizeGeneration(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function commitFeedCacheOp(expectedGeneration, items, removeKeys) {
  return enqueueFeedCacheOp(async () => {
    if (
      (expectedGeneration !== null &&
        !(typeof expectedGeneration === "number" && Number.isInteger(expectedGeneration) && expectedGeneration >= 0)) ||
      !items ||
      typeof items !== "object" ||
      Array.isArray(items)
    ) {
      return { committed: false, generation: 0, error: "invalid_payload" };
    }

    for (const key of Object.keys(items)) {
      if (!ALLOWED_FEED_CACHE_KEYS.has(key)) {
        return { committed: false, generation: 0, error: "disallowed_key" };
      }
    }

    const safeRemoveKeys = Array.isArray(removeKeys)
      ? removeKeys.filter((k) => typeof k === "string" && ALLOWED_FEED_CACHE_KEYS.has(k))
      : [];

    const current = await browser.storage.local.get([FEED_GEN_KEY]);
    const currentGen = normalizeGeneration(current?.[FEED_GEN_KEY]);
    if (expectedGeneration !== null && currentGen !== expectedGeneration) {
      return { committed: false, generation: currentGen };
    }

    const nextGen = currentGen + 1;
    await browser.storage.local.set({
      ...items,
      [FEED_GEN_KEY]: nextGen,
    });

    if (safeRemoveKeys.length > 0) {
      try {
        await browser.storage.local.remove(safeRemoveKeys);
      } catch {
        // Ignore legacy cleanup failures after atomic commit succeeded
      }
    }

    return { committed: true, generation: nextGen };
  });
}

function clearFeedCacheOp() {
  return enqueueFeedCacheOp(async () => {
    const current = await browser.storage.local.get([FEED_GEN_KEY]);
    const nextGen = normalizeGeneration(current?.[FEED_GEN_KEY]) + 1;
    // Atomically invalidate every cache key and advance the generation in one write so a
    // storage failure can never delete buckets while leaving the old generation behind.
    const invalidation = { [FEED_GEN_KEY]: nextGen };
    for (const key of FEED_CACHE_KEYS) {
      invalidation[key] = null;
    }
    await browser.storage.local.set(invalidation);
    try {
      await browser.storage.local.remove(FEED_CACHE_KEYS);
    } catch {
      // Keys are already invalidated and generation bumped; best-effort cleanup
    }
    return { cleared: true, generation: nextGen };
  });
}

// In-flight feed request deduplication keyed by normalized ETag ("" for unconditional).
// An unconditional fetch satisfies any caller; a conditional fetch is shared only with
// callers presenting the same ETag so a 304 response never leaves a tab without feed data.
const pendingFeedRequests = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createTimeoutSignal(ms) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return { signal: AbortSignal.timeout(ms), cleanup: () => {} };
  }
  if (typeof AbortController === "undefined") {
    return { signal: undefined, cleanup: () => {} };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const err = new Error("TimeoutError");
    err.name = "TimeoutError";
    controller.abort(err);
  }, ms);
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

function isValidFeed(feed) {
  return (
    feed !== null &&
    typeof feed === "object" &&
    typeof feed.merchants === "object" &&
    feed.merchants !== null &&
    !Array.isArray(feed.merchants)
  );
}

function normalizeEtag(etag) {
  return typeof etag === "string" && etag.trim() ? etag.trim() : null;
}

async function fetchFeedOnce(url, etag) {
  const headers = {
    Accept: "application/json",
  };
  if (etag) {
    headers["If-None-Match"] = etag;
  }

  const { signal, cleanup } = createTimeoutSignal(CONFIG.feedFetchTimeoutMs);
  try {
    let response;
    try {
      response = await fetch(url, {
        cache: "no-cache",
        headers,
        signal,
      });
    } catch (err) {
      const timedOut =
        signal?.aborted ||
        (err && (err.name === "TimeoutError" || err.name === "AbortError"));
      if (timedOut) {
        return { kind: "failed" };
      }
      return etag ? { kind: "retry-plain" } : { kind: "failed" };
    }

    if (etag && response.status === 403) {
      return { kind: "retry-plain" };
    }

    if (etag && response.status === 304) {
      return {
        kind: "result",
        value: {
          notModified: true,
          etag: response.headers?.get("etag") || etag,
        },
      };
    }

    if (response.ok) {
      try {
        const feed = await response.json();
        if (isValidFeed(feed)) {
          return {
            kind: "result",
            value: {
              feed,
              etag: response.headers?.get("etag") || null,
            },
          };
        }
      } catch {
        // Invalid JSON response
      }
    }

    return { kind: "failed" };
  } finally {
    cleanup();
  }
}

async function fetchFeedWithRetry(url, etag = null, retries = CONFIG.maxRetries) {
  let activeEtag = etag;

  for (let attempt = 0; attempt < retries; attempt++) {
    let outcome = await fetchFeedOnce(url, activeEtag);
    if (outcome.kind === "retry-plain") {
      // raw.githubusercontent.com rejects CORS preflights with HTTP 403 (or network
      // TypeError) when host_permissions are revoked; retry immediately as a simple GET.
      activeEtag = null;
      outcome = await fetchFeedOnce(url, null);
    }

    if (outcome.kind === "result") {
      return outcome.value;
    }

    if (attempt < retries - 1) {
      await sleep(CONFIG.retryDelays[attempt] || 4000);
    }
  }
  return null;
}

async function fetchBundledFallback() {
  const { signal, cleanup } = createTimeoutSignal(CONFIG.feedFetchTimeoutMs);
  try {
    const url = browser.runtime.getURL("data/sitelist.json");
    const response = await fetch(url, { signal });
    if (response.ok) {
      const feed = await response.json();
      if (isValidFeed(feed)) {
        return feed;
      }
    }
  } catch {
    // Bundled file not available
  } finally {
    cleanup();
  }
  return null;
}

async function fetchFeedResult(etag) {
  // Try primary feed (GitHub, updated daily)
  const remoteResult = await fetchFeedWithRetry(CONFIG.feedUrl, etag);
  if (remoteResult) {
    return remoteResult;
  }

  // Fallback: bundled feed packaged with the extension (marked so callers cache it for
  // an hour instead of 48, and keep a stale remote feed over it)
  const bundled = await fetchBundledFallback();
  return { feed: bundled, etag: null, fromFallback: true };
}

function getFeed(rawEtag, rawGeneration) {
  const etag = normalizeEtag(rawEtag);
  const genScope =
    typeof rawGeneration === "number" && Number.isInteger(rawGeneration) && rawGeneration >= 0
      ? String(rawGeneration)
      : "none";
  const unconditionalKey = `${genScope}:`;
  const key = `${genScope}:${etag || ""}`;

  // Reuse an in-flight unconditional fetch or exact-ETag match ONLY within the same
  // cache generation, so post-clear/post-update callers never join an older pre-change fetch.
  const existing = pendingFeedRequests.get(unconditionalKey) || pendingFeedRequests.get(key);
  if (existing) {
    return existing;
  }

  const request = fetchFeedResult(etag).finally(() => {
    pendingFeedRequests.delete(key);
  });
  pendingFeedRequests.set(key, request);
  return request;
}

function probeAdblockUrl(url, externalSignal) {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => {
        const err = new Error("TimeoutError");
        err.name = "TimeoutError";
        controller.abort(err);
      }, CONFIG.adblockFetchTimeoutMs)
    : null;

  const onExternalAbort = () => {
    if (controller && !controller.signal.aborted) {
      const err = new Error("AbortError");
      err.name = "AbortError";
      controller.abort(err);
    }
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  };

  if (controller?.signal.aborted) {
    cleanup();
    return Promise.resolve({ blocked: false });
  }

  // No referrer or credentials: the ad network learns nothing about the user.
  return fetch(url, {
    mode: "no-cors",
    referrerPolicy: "no-referrer",
    credentials: "omit",
    cache: "no-store",
    signal: controller?.signal,
  }).then(
    () => {
      cleanup();
      return { blocked: false };
    },
    (err) => {
      cleanup();
      const aborted =
        controller?.signal.aborted ||
        (err && (err.name === "TimeoutError" || err.name === "AbortError"));
      return { blocked: !aborted };
    }
  );
}

// Handle abortable adblock probe ports: disconnecting cancels the in-flight fetch immediately
if (browser.runtime.onConnect) {
  browser.runtime.onConnect.addListener((port) => {
    if (!port || port.name !== "adblockProbe") {
      return;
    }

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    let disconnected = false;
    let started = false;

    const onDisconnect = () => {
      disconnected = true;
      if (controller && !controller.signal.aborted) {
        const err = new Error("AbortError");
        err.name = "AbortError";
        controller.abort(err);
      }
    };

    port.onDisconnect.addListener(onDisconnect);

    port.onMessage.addListener((message) => {
      if (
        started ||
        disconnected ||
        !message ||
        message.type !== "checkUrlBlocked" ||
        !AD_TEST_URLS.includes(message.url)
      ) {
        if (!started && !disconnected) {
          try {
            port.disconnect();
          } catch {
            // Already closed
          }
        }
        return;
      }
      started = true;

      probeAdblockUrl(message.url, controller?.signal).then((result) => {
        if (disconnected) {
          return;
        }
        try {
          port.postMessage(result);
        } catch {
          // Port closed before reply
        }
        try {
          port.disconnect();
        } catch {
          // Already disconnected
        }
      });
    });
  });
}

const BLOCKY_STORAGE_KEYS = {
  url: "BonusVarsler_BlockyUrl",
  duration: "BonusVarsler_BlockyDuration",
  groups: "BonusVarsler_BlockyGroups",
};
const DEFAULT_BLOCKY_DURATION = "5m";
const BLOCKY_TIMEOUT_MS = 5000;
const BLOCKY_STATUS_TIMEOUT_MS = 2000;
const GO_DURATION_PATTERN = /^(?:\d+(?:ms|s|m|h))+$/;

// Keep validation in sync with sanitizeBlockyBaseUrl in src/core/blocky.ts
function sanitizeBlockyBaseUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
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

function buildBlockyDisableUrl(rawUrl, rawDuration, rawGroups) {
  const baseUrl = sanitizeBlockyBaseUrl(rawUrl);
  if (!baseUrl) {
    return null;
  }

  const endpoint = new URL(`${baseUrl}/api/blocking/disable`);

  if (typeof rawDuration === "string") {
    const duration = rawDuration.trim().toLowerCase();
    if (duration) {
      if (!GO_DURATION_PATTERN.test(duration) || !/[1-9]/.test(duration)) {
        return null;
      }
      endpoint.searchParams.set("duration", duration);
    }
  }

  if (typeof rawGroups === "string" && rawGroups.trim()) {
    const groups = rawGroups
      .split(",")
      .map((g) => g.trim())
      .filter(Boolean)
      .join(",");
    if (groups) {
      endpoint.searchParams.set("groups", groups);
    }
  }

  return endpoint;
}

async function getBlockyStatus() {
  let stored;
  try {
    stored = await browser.storage.local.get([BLOCKY_STORAGE_KEYS.url]);
  } catch {
    return { status: null };
  }

  const baseUrl = sanitizeBlockyBaseUrl(stored[BLOCKY_STORAGE_KEYS.url]);
  if (!baseUrl) {
    return { status: null };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), BLOCKY_STATUS_TIMEOUT_MS);

  try {
    const response = await fetch(`${baseUrl}/api/blocking/status`, {
      method: "GET",
      mode: "cors",
      referrerPolicy: "no-referrer",
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) {
      return { status: null };
    }
    const data = await response.json();
    if (!data || typeof data.enabled !== "boolean") {
      return { status: null };
    }
    return {
      status: {
        enabled: data.enabled,
        autoEnableInSec:
          typeof data.autoEnableInSec === "number" ? data.autoEnableInSec : undefined,
        disabledGroups: Array.isArray(data.disabledGroups)
          ? data.disabledGroups.filter((g) => typeof g === "string")
          : undefined,
      },
    };
  } catch {
    return { status: null };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function disableBlocky() {
  let stored;
  try {
    stored = await browser.storage.local.get([
      BLOCKY_STORAGE_KEYS.url,
      BLOCKY_STORAGE_KEYS.duration,
      BLOCKY_STORAGE_KEYS.groups,
    ]);
  } catch {
    return { ok: false, error: "Storage unavailable" };
  }

  const rawUrl = stored[BLOCKY_STORAGE_KEYS.url];
  const rawDuration =
    stored[BLOCKY_STORAGE_KEYS.duration] !== undefined
      ? stored[BLOCKY_STORAGE_KEYS.duration]
      : DEFAULT_BLOCKY_DURATION;
  const rawGroups = stored[BLOCKY_STORAGE_KEYS.groups] || "";

  const endpoint = buildBlockyDisableUrl(rawUrl, rawDuration, rawGroups);
  if (!endpoint) {
    return { ok: false, error: "Invalid Blocky configuration" };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), BLOCKY_TIMEOUT_MS);

  try {
    // Always use cors mode so HTTP errors (e.g. 401/403/404) are never mistaken
    // for success via an opaque no-cors response.
    const response = await fetch(endpoint.toString(), {
      method: "GET",
      mode: "cors",
      referrerPolicy: "no-referrer",
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });

    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}` };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Network error",
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

// Handle messages from content script
browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message) {
    return;
  }

  if (message.type === "fetchFeed") {
    getFeed(message.etag, message.generation).then((result) => {
      sendResponse(result);
    });
    return true; // Keep the message channel open for async response
  }

  if (message.type === "commitFeedCache") {
    const expectedGeneration =
      message.expectedGeneration === undefined ? null : message.expectedGeneration;
    commitFeedCacheOp(expectedGeneration, message.items, message.removeKeys).then(
      (result) => sendResponse(result),
      () => sendResponse({ committed: false, generation: 0, error: "storage_error" })
    );
    return true;
  }

  if (message.type === "clearFeedCache") {
    clearFeedCacheOp().then(
      (result) => sendResponse(result),
      () => sendResponse({ cleared: false, generation: 0, error: "storage_error" })
    );
    return true;
  }

  if (message.type === "checkUrlBlocked" && AD_TEST_URLS.includes(message.url)) {
    // Adblock probe repeated here when the page's CSP blocked it in the content script.
    probeAdblockUrl(message.url).then((result) => {
      sendResponse(result);
    });
    return true;
  }

  if (message.type === "getBlockyStatus") {
    getBlockyStatus().then((result) => {
      sendResponse(result);
    });
    return true;
  }

  if (message.type === "disableBlocky") {
    disableBlocky().then((result) => {
      sendResponse(result);
    });
    return true;
  }
});

// Handle extension icon click - open options page
browser.action.onClicked.addListener(() => {
  browser.runtime.openOptionsPage();
});

// Handle extension installation
browser.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") {
    console.log("BonusVarsler installed");
  } else if (details.reason === "update") {
    console.log(
      "BonusVarsler updated to version",
      browser.runtime.getManifest().version,
    );
  }
});
