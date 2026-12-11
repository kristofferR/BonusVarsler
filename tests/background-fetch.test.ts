import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { ALL_FEED_CACHE_KEYS, AD_TEST_URLS, STORAGE_KEYS } from "../src/config/constants.ts";

const BACKGROUND_SOURCE = readFileSync(new URL("../background.js", import.meta.url), "utf8");

type MessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response: unknown) => void
) => boolean | undefined;

interface MockPort {
  name: string;
  postMessage: (msg: unknown) => void;
  disconnect: () => void;
  onMessage: {
    addListener: (fn: (msg: unknown) => void) => void;
    removeListener: (fn: (msg: unknown) => void) => void;
  };
  onDisconnect: {
    addListener: (fn: () => void) => void;
    removeListener: (fn: () => void) => void;
  };
}

type ConnectListener = (port: MockPort) => void;

interface FetchCall {
  url: string;
  init?: RequestInit;
}

interface BackgroundHarnessOptions {
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  fastTimers?: boolean;
  disableAbortSignalTimeout?: boolean;
  onStorageSet?: (items: Record<string, unknown>, proceed: () => void) => Promise<void> | void;
}

function createBackgroundHarness({
  fetchImpl,
  fastTimers = false,
  disableAbortSignalTimeout = false,
  onStorageSet,
}: BackgroundHarnessOptions) {
  let onMessageListener: MessageListener | null = null;
  let onConnectListener: ConnectListener | null = null;
  const fetchCalls: FetchCall[] = [];
  const storageMap = new Map<string, unknown>();

  const mockBrowser = {
    storage: {
      local: {
        async get(keys: string | string[] | null) {
          const out: Record<string, unknown> = {};
          const keyList =
            keys === null ? Array.from(storageMap.keys()) : Array.isArray(keys) ? keys : [keys];
          for (const key of keyList) {
            if (storageMap.has(key)) {
              out[key] = storageMap.get(key);
            }
          }
          return out;
        },
        async set(items: Record<string, unknown>) {
          const apply = () => {
            for (const [key, value] of Object.entries(items)) {
              storageMap.set(key, value);
            }
          };
          if (onStorageSet) {
            await onStorageSet(items, apply);
          } else {
            apply();
          }
        },
        async remove(keys: string | string[]) {
          const keyList = Array.isArray(keys) ? keys : [keys];
          for (const key of keyList) {
            storageMap.delete(key);
          }
        },
      },
    },
    runtime: {
      onMessage: {
        addListener(listener: MessageListener) {
          onMessageListener = listener;
        },
      },
      onConnect: {
        addListener(listener: ConnectListener) {
          onConnectListener = listener;
        },
      },
      onInstalled: {
        addListener() {},
      },
      getURL(path: string) {
        return `chrome-extension://test-id/${path}`;
      },
      getManifest() {
        return { version: "10.1" };
      },
      openOptionsPage() {},
    },
    action: {
      onClicked: {
        addListener() {},
      },
    },
  };

  const trackedFetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    fetchCalls.push({ url, init });
    return fetchImpl(url, init);
  };

  const sandboxAbortSignal = disableAbortSignalTimeout ? {} : AbortSignal;
  const scheduledDelays: number[] = [];
  const sandboxSetTimeout = (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    scheduledDelays.push(ms ?? 0);
    return setTimeout(fn, fastTimers ? Math.min(ms ?? 0, 1) : ms, ...args);
  };

  const sandbox: Record<string, unknown> = {
    browser: mockBrowser,
    fetch: trackedFetch,
    AbortController,
    AbortSignal: sandboxAbortSignal,
    setTimeout: sandboxSetTimeout,
    clearTimeout,
    console,
    Map,
    Promise,
    Error,
  };
  sandbox.globalThis = sandbox;

  vm.runInNewContext(BACKGROUND_SOURCE, sandbox, { filename: "background.js" });

  function sendMessage<T = unknown>(message: unknown): Promise<T> {
    if (!onMessageListener) {
      throw new Error("background.js did not register an onMessage listener");
    }
    return new Promise<T>((resolve, reject) => {
      const keepOpen = onMessageListener!(message, {}, (response) => {
        resolve(response as T);
      });
      if (keepOpen !== true) {
        reject(new Error("Listener did not return true for async response"));
      }
    });
  }

  function connectPort(name: string) {
    if (!onConnectListener) {
      throw new Error("background.js did not register an onConnect listener");
    }
    const clientMsgListeners = new Set<(msg: unknown) => void>();
    const clientDiscListeners = new Set<() => void>();
    const workerMsgListeners = new Set<(msg: unknown) => void>();
    const workerDiscListeners = new Set<() => void>();
    let closed = false;

    const workerPort: MockPort = {
      name,
      postMessage(msg: unknown) {
        if (closed) throw new Error("Port is disconnected");
        for (const fn of clientMsgListeners) fn(msg);
      },
      disconnect() {
        if (closed) return;
        closed = true;
        for (const fn of clientDiscListeners) fn();
      },
      onMessage: {
        addListener: (fn) => workerMsgListeners.add(fn),
        removeListener: (fn) => workerMsgListeners.delete(fn),
      },
      onDisconnect: {
        addListener: (fn) => workerDiscListeners.add(fn),
        removeListener: (fn) => workerDiscListeners.delete(fn),
      },
    };

    const clientPort: MockPort = {
      name,
      postMessage(msg: unknown) {
        if (closed) throw new Error("Port is disconnected");
        for (const fn of workerMsgListeners) fn(msg);
      },
      disconnect() {
        if (closed) return;
        closed = true;
        for (const fn of workerDiscListeners) fn();
      },
      onMessage: {
        addListener: (fn) => clientMsgListeners.add(fn),
        removeListener: (fn) => clientMsgListeners.delete(fn),
      },
      onDisconnect: {
        addListener: (fn) => clientDiscListeners.add(fn),
        removeListener: (fn) => clientDiscListeners.delete(fn),
      },
    };

    onConnectListener(workerPort);
    return {
      clientPort,
      isClosed: () => closed,
    };
  }

  return {
    sendMessage,
    connectPort,
    fetchCalls,
    scheduledDelays,
    storageMap,
    onMessageListener: onMessageListener!,
  };
}

const SAMPLE_FEED = {
  services: { trumf: { id: "trumf", name: "Trumf" } },
  merchants: { "komplett.no": { hostName: "komplett.no", name: "Komplett" } },
};

const BUNDLED_FEED = {
  services: { trumf: { id: "trumf", name: "Trumf" } },
  merchants: { "bundled.no": { hostName: "bundled.no", name: "Bundled" } },
};

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json", ...(init.headers as Record<string, string>) },
    ...init,
  });
}

describe("background.js fetchFeed hardening", () => {
  test("deduplicates concurrent fetchFeed requests to a single upstream fetch", async () => {
    let resolveFetch!: (res: Response) => void;
    const { sendMessage, fetchCalls } = createBackgroundHarness({
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    });

    const p1 = sendMessage<{ feed: typeof SAMPLE_FEED; etag: string | null }>({
      type: "fetchFeed",
    });
    const p2 = sendMessage<{ feed: typeof SAMPLE_FEED; etag: string | null }>({
      type: "fetchFeed",
    });
    const p3 = sendMessage<{ feed: typeof SAMPLE_FEED; etag: string | null }>({
      type: "fetchFeed",
    });

    expect(fetchCalls.length).toBe(1);
    expect(fetchCalls[0]?.init?.cache).toBe("no-cache");
    const headers = fetchCalls[0]?.init?.headers as Record<string, string>;
    expect(headers["Cache-Control"]).toBeUndefined();
    expect(headers["If-None-Match"]).toBeUndefined();
    expect(fetchCalls[0]?.init?.signal).toBeDefined();

    resolveFetch(jsonResponse(SAMPLE_FEED, { headers: { etag: '"abc123"' } }));
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(r1).toEqual({ feed: SAMPLE_FEED, etag: '"abc123"' });
    expect(r2).toEqual({ feed: SAMPLE_FEED, etag: '"abc123"' });
    expect(r3).toEqual({ feed: SAMPLE_FEED, etag: '"abc123"' });
  });

  test("returns { notModified: true, etag } on HTTP 304 and deduplicates same-ETag callers", async () => {
    let resolveFetch!: (res: Response) => void;
    const { sendMessage, fetchCalls } = createBackgroundHarness({
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    });

    const p1 = sendMessage({ type: "fetchFeed", etag: 'W/"etag-v1"' });
    const p2 = sendMessage({ type: "fetchFeed", etag: 'W/"etag-v1"' });

    expect(fetchCalls.length).toBe(1);
    const headers = fetchCalls[0]?.init?.headers as Record<string, string>;
    expect(headers["If-None-Match"]).toBe('W/"etag-v1"');
    expect(fetchCalls[0]?.init?.cache).toBe("no-cache");

    resolveFetch(new Response(null, { status: 304, headers: { etag: 'W/"etag-v1"' } }));
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toEqual({ notModified: true, etag: 'W/"etag-v1"' });
    expect(r2).toEqual({ notModified: true, etag: 'W/"etag-v1"' });
  });

  test("does not leak a 304 response to a concurrent caller that omitted etag", async () => {
    const pending: Array<(res: Response) => void> = [];
    const { sendMessage, fetchCalls } = createBackgroundHarness({
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          pending.push(resolve);
        }),
    });

    const conditionalPromise = sendMessage({ type: "fetchFeed", etag: '"v1"' });
    const unconditionalPromise = sendMessage({ type: "fetchFeed" });

    expect(fetchCalls.length).toBe(2);
    pending[0]!(new Response(null, { status: 304, headers: { etag: '"v1"' } }));
    pending[1]!(jsonResponse(SAMPLE_FEED, { headers: { etag: '"v1"' } }));

    expect(await conditionalPromise).toEqual({ notModified: true, etag: '"v1"' });
    expect(await unconditionalPromise).toEqual({ feed: SAMPLE_FEED, etag: '"v1"' });
  });

  test("retries immediately without If-None-Match when conditional request gets HTTP 403", async () => {
    const { sendMessage, fetchCalls, scheduledDelays } = createBackgroundHarness({
      fetchImpl: async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (headers["If-None-Match"]) {
          return new Response("Forbidden", { status: 403 });
        }
        return jsonResponse(SAMPLE_FEED, { headers: { etag: '"fresh"' } });
      },
    });

    const result = await sendMessage({ type: "fetchFeed", etag: '"stale"' });

    expect(result).toEqual({ feed: SAMPLE_FEED, etag: '"fresh"' });
    expect(fetchCalls.length).toBe(2);
    expect((fetchCalls[0]?.init?.headers as Record<string, string>)["If-None-Match"]).toBe('"stale"');
    expect((fetchCalls[1]?.init?.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
    // Immediate plain GET schedules no backoff sleep timer
    expect(scheduledDelays.filter((ms) => ms < 10000)).toEqual([]);
  });

  test("retries immediately without If-None-Match when conditional request throws a CORS/network error", async () => {
    const { sendMessage, fetchCalls, scheduledDelays } = createBackgroundHarness({
      fetchImpl: async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (headers["If-None-Match"]) {
          throw new TypeError("Failed to fetch");
        }
        return jsonResponse(SAMPLE_FEED, { headers: { etag: '"recovered"' } });
      },
    });

    const result = await sendMessage({ type: "fetchFeed", etag: '"stale"' });

    expect(result).toEqual({ feed: SAMPLE_FEED, etag: '"recovered"' });
    expect(fetchCalls.length).toBe(2);
    expect((fetchCalls[1]?.init?.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
    expect(scheduledDelays.filter((ms) => ms < 10000)).toEqual([]);
  });

  test("falls back to bundled data/sitelist.json marked fromFallback when remote retries fail or return array merchants", async () => {
    const { sendMessage, fetchCalls } = createBackgroundHarness({
      fastTimers: true,
      fetchImpl: async (url) => {
        if (url.endsWith("data/sitelist.json")) {
          return jsonResponse(BUNDLED_FEED);
        }
        // Invalid merchant array must be rejected in the worker so fallback runs
        return jsonResponse({ merchants: [] });
      },
    });

    const result = await sendMessage({ type: "fetchFeed" });
    expect(result).toEqual({ feed: BUNDLED_FEED, etag: null, fromFallback: true });
    expect(fetchCalls.length).toBe(6); // 5 retries + 1 bundled fallback
    expect(fetchCalls[5]?.url).toBe("chrome-extension://test-id/data/sitelist.json");
  });

  test("checkUrlBlocked passes timeout signal, distinguishes network block vs timeout, and enforces allowlist", async () => {
    const { sendMessage, fetchCalls, onMessageListener } = createBackgroundHarness({
      disableAbortSignalTimeout: true,
      fetchImpl: async (url) => {
        if (url === AD_TEST_URLS[0]) {
          return new Response(null, { status: 200 });
        }
        if (url === AD_TEST_URLS[1]) {
          throw new TypeError("ERR_BLOCKED_BY_CLIENT");
        }
        const err = new Error("Timed out");
        err.name = "TimeoutError";
        throw err;
      },
    });

    expect(await sendMessage({ type: "checkUrlBlocked", url: AD_TEST_URLS[0] })).toEqual({
      blocked: false,
    });
    expect(await sendMessage({ type: "checkUrlBlocked", url: AD_TEST_URLS[1] })).toEqual({
      blocked: true,
    });
    expect(await sendMessage({ type: "checkUrlBlocked", url: AD_TEST_URLS[2] })).toEqual({
      blocked: false,
    });
    expect(fetchCalls.every((call) => call.init?.signal instanceof AbortSignal)).toBe(true);

    // Non-allowlisted URL is ignored (does not return true / open async channel)
    let responded = false;
    const keepOpen = onMessageListener(
      { type: "checkUrlBlocked", url: "https://evil.example/probe.js" },
      {},
      () => {
        responded = true;
      }
    );
    expect(keepOpen).toBeUndefined();
    expect(responded).toBe(false);
  });

  test("conditional fetch timeout uses normal backoff retry instead of immediate plain GET", async () => {
    let attempt = 0;
    const { sendMessage, fetchCalls, scheduledDelays } = createBackgroundHarness({
      fastTimers: true,
      fetchImpl: async (_url, init) => {
        attempt += 1;
        if (attempt === 1) {
          const err = new Error("TimeoutError");
          err.name = "TimeoutError";
          throw err;
        }
        const headers = (init?.headers ?? {}) as Record<string, string>;
        expect(headers["If-None-Match"]).toBe('"v1"');
        return new Response(null, { status: 304, headers: { etag: '"v1"' } });
      },
    });

    const result = await sendMessage({ type: "fetchFeed", etag: '"v1"' });
    expect(result).toEqual({ notModified: true, etag: '"v1"' });
    expect(fetchCalls.length).toBe(2);
    // Attempt 2 requested retryDelays[0] (100ms) backoff instead of immediate plain GET
    expect(scheduledDelays.filter((ms) => ms < 10000)).toEqual([100]);
  });

  test("adblockProbe port disconnect aborts in-flight background fetch immediately", async () => {
    let fetchSignalAborted = false;
    const { connectPort, fetchCalls } = createBackgroundHarness({
      fetchImpl: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            fetchSignalAborted = true;
            const err = new Error("AbortError");
            err.name = "AbortError";
            reject(err);
          });
        }),
    });

    const { clientPort, isClosed } = connectPort("adblockProbe");
    clientPort.postMessage({ type: "checkUrlBlocked", url: AD_TEST_URLS[0] });

    expect(fetchCalls.length).toBe(1);
    expect(fetchCalls[0]?.init?.signal?.aborted).toBe(false);
    expect(fetchSignalAborted).toBe(false);

    // Disconnecting the probe port must immediately abort the worker's fetch signal
    clientPort.disconnect();
    expect(isClosed()).toBe(true);
    expect(fetchCalls[0]?.init?.signal?.aborted).toBe(true);
    expect(fetchSignalAborted).toBe(true);

    // Non-allowlisted URL on probe port disconnects without fetching
    const evil = connectPort("adblockProbe");
    evil.clientPort.postMessage({ type: "checkUrlBlocked", url: "https://evil.example/a.js" });
    expect(evil.isClosed()).toBe(true);
    expect(fetchCalls.length).toBe(1);
  });

  test("single-writer feed cache commit/clear serializes paused writes, rejects stale generations, and stays in sync with constants", async () => {
    expect(BACKGROUND_SOURCE).toContain(STORAGE_KEYS.feedGeneration);
    for (const key of ALL_FEED_CACHE_KEYS) {
      if (!key.startsWith(STORAGE_KEYS.feedBucketPrefix)) {
        expect(BACKGROUND_SOURCE).toContain(key);
      }
    }

    let pauseNextSet = false;
    let releasePausedSet!: () => void;
    let markSetPaused!: () => void;
    let setPausedPromise = new Promise<void>((resolve) => {
      markSetPaused = resolve;
    });

    const { sendMessage, storageMap } = createBackgroundHarness({
      fetchImpl: async () => new Response(null, { status: 204 }),
      onStorageSet: async (_items, proceed) => {
        if (pauseNextSet) {
          pauseNextSet = false;
          markSetPaused();
          await new Promise<void>((resolve) => {
            releasePausedSet = resolve;
          });
        }
        proceed();
      },
    });

    // 1. Seed V1 at gen 0 -> 1
    const v1Commit = await sendMessage<{ committed: boolean; generation: number }>({
      type: "commitFeedCache",
      expectedGeneration: 0,
      items: {
        [STORAGE_KEYS.feedTime]: 1000,
        [STORAGE_KEYS.feedEtag]: '"v1"',
        [STORAGE_KEYS.feedBucketPrefix + "0"]: { "a.no": { hostName: "a.no", name: "A" } },
      },
    });
    expect(v1Commit).toEqual({ committed: true, generation: 1 });

    // 2. Pause a 304 commit right AFTER its generation check (during set), then issue clearFeedCache
    pauseNextSet = true;
    const paused304 = sendMessage<{ committed: boolean; generation: number }>({
      type: "commitFeedCache",
      expectedGeneration: 1,
      items: { [STORAGE_KEYS.feedTime]: 2000, [STORAGE_KEYS.feedEtag]: 'W/"v1"' },
    });
    await setPausedPromise;

    const clearPromise = sendMessage<{ cleared: boolean; generation: number }>({
      type: "clearFeedCache",
    });

    releasePausedSet();
    const [commitRes, clearRes] = await Promise.all([paused304, clearPromise]);
    expect(commitRes).toEqual({ committed: true, generation: 2 });
    expect(clearRes).toEqual({ cleared: true, generation: 3 });

    // Clear ran strictly after paused commit — never leaves a fresh timestamp with no buckets
    expect(storageMap.get(STORAGE_KEYS.feedTime)).toBeUndefined();
    expect(storageMap.get(STORAGE_KEYS.feedEtag)).toBeUndefined();
    expect(storageMap.get(STORAGE_KEYS.feedBucketPrefix + "0")).toBeUndefined();
    expect(storageMap.get(STORAGE_KEYS.feedGeneration)).toBe(3);

    // 3. Stale generation commit and disallowed keys are rejected
    const staleCommit = await sendMessage<{ committed: boolean; generation: number }>({
      type: "commitFeedCache",
      expectedGeneration: 1,
      items: { [STORAGE_KEYS.feedTime]: 9999 },
    });
    expect(staleCommit).toEqual({ committed: false, generation: 3 });
    expect(storageMap.get(STORAGE_KEYS.feedTime)).toBeUndefined();

    const disallowed = await sendMessage<{ committed: boolean; error?: string }>({
      type: "commitFeedCache",
      expectedGeneration: 3,
      items: { BonusVarsler_Theme: "dark" },
    });
    expect(disallowed.committed).toBe(false);
    expect(disallowed.error).toBe("disallowed_key");
  });

  test("failed clearFeedCache invalidation preserves existing buckets and propagates worker error without deleting keys", async () => {
    let failSet = false;
    const { sendMessage, storageMap } = createBackgroundHarness({
      fetchImpl: async () => new Response(null, { status: 204 }),
      onStorageSet: (_items, proceed) => {
        if (failSet) {
          throw new Error("QuotaExceededError");
        }
        proceed();
      },
    });

    await sendMessage({
      type: "commitFeedCache",
      expectedGeneration: 0,
      items: {
        [STORAGE_KEYS.feedTime]: 1000,
        [STORAGE_KEYS.feedEtag]: '"v1"',
        [STORAGE_KEYS.feedBucketPrefix + "0"]: { "a.no": { hostName: "a.no", name: "A" } },
      },
    });

    failSet = true;
    const failedClear = await sendMessage<{ cleared: boolean; error?: string }>({
      type: "clearFeedCache",
    });
    expect(failedClear.cleared).toBe(false);
    expect(failedClear.error).toBe("storage_error");

    // Atomic invalidation failed before remove(), so buckets, timestamp, and generation stay consistent
    expect(storageMap.get(STORAGE_KEYS.feedGeneration)).toBe(1);
    expect(storageMap.get(STORAGE_KEYS.feedTime)).toBe(1000);
    expect(storageMap.get(STORAGE_KEYS.feedEtag)).toBe('"v1"');
    expect(storageMap.get(STORAGE_KEYS.feedBucketPrefix + "0")).toEqual({
      "a.no": { hostName: "a.no", name: "A" },
    });
  });

  test("fetchFeed deduplication is scoped to cache generation so post-clear callers never join a pre-clear fetch", async () => {
    const pending: Array<(res: Response) => void> = [];
    const { sendMessage, fetchCalls } = createBackgroundHarness({
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          pending.push(resolve);
        }),
    });

    // Same generation deduplicates
    const gen0a = sendMessage({ type: "fetchFeed", generation: 0 });
    const gen0b = sendMessage({ type: "fetchFeed", generation: 0 });
    expect(fetchCalls.length).toBe(1);

    // After cache clear/update advances generation to 1, a new caller must NOT join gen 0's fetch
    const gen1 = sendMessage({ type: "fetchFeed", generation: 1 });
    expect(fetchCalls.length).toBe(2);

    pending[0]!(jsonResponse(SAMPLE_FEED, { headers: { etag: '"old"' } }));
    pending[1]!(jsonResponse(BUNDLED_FEED, { headers: { etag: '"new"' } }));

    expect(await gen0a).toEqual({ feed: SAMPLE_FEED, etag: '"old"' });
    expect(await gen0b).toEqual({ feed: SAMPLE_FEED, etag: '"old"' });
    expect(await gen1).toEqual({ feed: BUNDLED_FEED, etag: '"new"' });
  });
});
