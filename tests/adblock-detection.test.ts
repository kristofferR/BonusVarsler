import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { AD_BANNER_IDS, AD_TEST_URLS } from "../src/config/constants.ts";
import { checkAdUrlsBlocked, checkBannerIds, detectAdblock } from "../src/core/adblock-detection.ts";
import { ExtensionFetch } from "../src/network/extension-fetch.ts";
import { GMFetch } from "../src/network/gm-fetch.ts";

interface Scenario {
  /** Probes that fail in the page */
  failed?: readonly string[];
  /** Probes that get a CSP violation event right after settling, the way Firefox reports them */
  violations?: readonly string[];
  disposition?: "enforce" | "report";
  /** Probes that never answer */
  stalled?: readonly string[];
  /** Result of the same probes outside the page; omitted on platforms without that context */
  outsideBlocked?: boolean;
}

function probe({ failed = [], violations = [], disposition = "enforce", stalled = [], outsideBlocked }: Scenario) {
  const page = new EventTarget();
  const checkUrlBlocked = (url: string) => {
    if (stalled.includes(url)) return new Promise<boolean>(() => {});
    if (violations.includes(url)) {
      setTimeout(() => {
        page.dispatchEvent(
          Object.assign(new Event("securitypolicyviolation"), { blockedURI: url, disposition })
        );
      }, 0);
    }
    return Promise.resolve(failed.includes(url));
  };
  const fetcher =
    outsideBlocked === undefined
      ? { checkUrlBlocked }
      : { checkUrlBlocked, checkUrlBlockedOutsidePage: async () => outsideBlocked };
  return checkAdUrlsBlocked(fetcher, page, 20);
}

describe("checkAdUrlsBlocked", () => {
  const [first, ...rest] = AD_TEST_URLS;
  const all = AD_TEST_URLS;

  test("reports a probe that failed without a CSP violation", async () => {
    expect(await probe({ failed: [first] })).toBe(true);
  });

  test("ignores probes the page's CSP blocked", async () => {
    expect(await probe({ failed: all, violations: all })).toBe(false);
  });

  test("still reports an adblocked probe when the others hit the CSP", async () => {
    expect(await probe({ failed: all, violations: rest })).toBe(true);
  });

  test("reports a failed probe whose violation was only report-only", async () => {
    expect(await probe({ failed: [first], violations: [first], disposition: "report" })).toBe(true);
  });

  test("reports a blocker found outside the page when the CSP blocked every probe", async () => {
    expect(await probe({ failed: all, violations: all, outsideBlocked: true })).toBe(true);
  });

  test("reports nothing when the CSP-blocked probes get through outside the page", async () => {
    expect(await probe({ failed: all, violations: all, outsideBlocked: false })).toBe(false);
  });

  test("a stalled probe does not hide a blocked one", async () => {
    expect(await probe({ failed: rest, stalled: [first] })).toBe(true);
  });

  test("reports nothing when every probe succeeds", async () => {
    expect(await probe({})).toBe(false);
  });
});

// background.js is hand-written and cannot import the constants
test("background.js allows exactly the probe URLs", () => {
  const source = readFileSync(new URL("../background.js", import.meta.url), "utf8");
  const list = source.match(/const AD_TEST_URLS = \[([^\]]*)\]/)?.[1] ?? "";
  const allowed = [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  expect(allowed).toEqual([...AD_TEST_URLS]);
});

interface MockElement {
  id: string;
  innerHTML: string;
  style: { cssText: string };
  children: MockElement[];
  isConnected: boolean;
  offsetHeight: number;
  offsetParent: object | null;
  appendChild: (child: MockElement) => MockElement;
  remove: () => void;
}

function createMockDocument(
  hiddenIds: readonly string[] = [],
  options: { pageHidden?: boolean } = {}
) {
  const hiddenSet = new Set(hiddenIds);
  const target = new EventTarget();
  const bodyChildren: MockElement[] = [];
  let pageHidden = Boolean(options.pageHidden);

  const setConnected = (el: MockElement, connected: boolean) => {
    el.isConnected = connected;
    if (connected) {
      const hidden = pageHidden || hiddenSet.has(el.id);
      el.offsetHeight = hidden ? 0 : 16;
      el.offsetParent = hidden ? null : body;
    } else {
      el.offsetHeight = 0;
      el.offsetParent = null;
    }
    for (const child of el.children) {
      setConnected(child, connected);
    }
  };

  const setPageHidden = (hidden: boolean) => {
    pageHidden = hidden;
    for (const child of bodyChildren) {
      setConnected(child, true);
    }
  };

  const body = {
    children: bodyChildren,
    appendChild(child: MockElement) {
      bodyChildren.push(child);
      setConnected(child, true);
      return child;
    },
  };

  const createElement = (): MockElement => {
    const el: MockElement = {
      id: "",
      innerHTML: "",
      style: { cssText: "" },
      children: [],
      isConnected: false,
      offsetHeight: 0,
      offsetParent: null,
      appendChild(child: MockElement) {
        el.children.push(child);
        if (el.isConnected) {
          setConnected(child, true);
        }
        return child;
      },
      remove() {
        const idx = bodyChildren.indexOf(el);
        if (idx >= 0) {
          bodyChildren.splice(idx, 1);
        }
        setConnected(el, false);
      },
    };
    return el;
  };

  const mockDocument = Object.assign(target, {
    body,
    createElement,
  });

  return { mockDocument, bodyChildren, setPageHidden };
}

async function withMockDom<T>(
  hiddenIds: readonly string[],
  fn: (ctx: ReturnType<typeof createMockDocument>) => Promise<T>,
  options: { pageHidden?: boolean } = {}
): Promise<T> {
  const ctx = createMockDocument(hiddenIds, options);
  const originalDocument = (globalThis as { document?: unknown }).document;
  const originalRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  const originalCancelRaf = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;

  (globalThis as { document?: unknown }).document = ctx.mockDocument;
  // Simulate ~16ms frame tick
  (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = (cb: () => void) =>
    setTimeout(cb, 10);
  (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) =>
    clearTimeout(id);

  try {
    return await fn(ctx);
  } finally {
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
    if (originalRaf === undefined) {
      delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    } else {
      (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = originalRaf;
    }
    if (originalCancelRaf === undefined) {
      delete (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
    } else {
      (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = originalCancelRaf;
    }
  }
}

describe("short-circuiting & abortable adblock detection", () => {
  const [first, second, ...rest] = AD_TEST_URLS;

  test("stalled 3s probe + fast failing probe resolves in <150ms and aborts stalled sibling", async () => {
    const page = new EventTarget();
    let stalledAborted = false;

    const fetcher = {
      checkUrlBlocked: (url: string, signal?: AbortSignal) => {
        if (url === first) {
          return new Promise<boolean>((resolve) => {
            signal?.addEventListener("abort", () => {
              stalledAborted = true;
              resolve(false);
            });
          });
        }
        if (url === second) {
          return Promise.resolve(true);
        }
        return Promise.resolve(false);
      },
    };

    const start = performance.now();
    const blocked = await checkAdUrlsBlocked(fetcher, page, 3000);
    const elapsed = performance.now() - start;

    expect(blocked).toBe(true);
    expect(elapsed).toBeLessThan(150);
    expect(stalledAborted).toBe(true);
  });

  test("outside-page CSP fallback short-circuits immediately and aborts stalled siblings", async () => {
    const page = new EventTarget();
    let outsideAbortedCount = 0;

    const fetcher = {
      checkUrlBlocked: (url: string) => {
        setTimeout(() => {
          page.dispatchEvent(
            Object.assign(new Event("securitypolicyviolation"), {
              blockedURI: url,
              disposition: "enforce",
            })
          );
        }, 0);
        return Promise.resolve(true);
      },
      checkUrlBlockedOutsidePage: (url: string, signal?: AbortSignal) => {
        if (url === second) {
          return new Promise<boolean>((resolve) => {
            setTimeout(() => resolve(true), 10);
          });
        }
        return new Promise<boolean>((resolve) => {
          signal?.addEventListener("abort", () => {
            outsideAbortedCount += 1;
            resolve(false);
          });
        });
      },
    };

    const start = performance.now();
    const blocked = await checkAdUrlsBlocked(fetcher, page, 3000);
    const elapsed = performance.now() - start;

    expect(blocked).toBe(true);
    expect(elapsed).toBeLessThan(200);
    expect(outsideAbortedCount).toBe(rest.length + 1);
  });

  test("CSP-blocked probe retries outside the page without waiting for a stalled in-page sibling", async () => {
    const page = new EventTarget();
    let stalledInPageAborted = false;
    const outsideProbed: string[] = [];

    const fetcher = {
      checkUrlBlocked: (url: string, signal?: AbortSignal) => {
        if (url === first) {
          return new Promise<boolean>((resolve) => {
            signal?.addEventListener("abort", () => {
              stalledInPageAborted = true;
              resolve(false);
            });
          });
        }
        if (url === second) {
          setTimeout(() => {
            page.dispatchEvent(
              Object.assign(new Event("securitypolicyviolation"), {
                blockedURI: url,
                disposition: "enforce",
              })
            );
          }, 0);
          return Promise.resolve(true);
        }
        return Promise.resolve(false);
      },
      checkUrlBlockedOutsidePage: async (url: string) => {
        outsideProbed.push(url);
        return url === second;
      },
    };

    const start = performance.now();
    const blocked = await checkAdUrlsBlocked(fetcher, page, 3000);
    const elapsed = performance.now() - start;

    expect(blocked).toBe(true);
    expect(elapsed).toBeLessThan(200);
    expect(outsideProbed).toEqual([second]);
    expect(stalledInPageAborted).toBe(true);
  });

  test("fast cosmetic bait hides immediately without waiting for slow 500ms URL probes", async () => {
    await withMockDom([AD_BANNER_IDS[0]], async ({ bodyChildren }) => {
      let abortedProbes = 0;
      const fetcher = {
        checkUrlBlocked: (_url: string, signal?: AbortSignal) =>
          new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(false), 500);
            signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              abortedProbes += 1;
              resolve(false);
            });
          }),
      };

      const start = performance.now();
      const blocked = await detectAdblock(fetcher);
      const elapsed = performance.now() - start;

      expect(blocked).toBe(true);
      expect(elapsed).toBeLessThan(80);
      expect(abortedProbes).toBe(AD_TEST_URLS.length);
      expect(bodyChildren.length).toBe(0);
    });
  });

  test("temporarily hidden page does not trigger early cosmetic false positive before reveal", async () => {
    await withMockDom(
      [],
      async ({ bodyChildren, setPageHidden }) => {
        // Reveal page after 70ms (well after first animation frame, before 100ms final check)
        const revealTimer = setTimeout(() => setPageHidden(false), 70);
        try {
          const start = performance.now();
          const blocked = await checkBannerIds();
          const elapsed = performance.now() - start;

          expect(blocked).toBe(false);
          expect(elapsed).toBeGreaterThanOrEqual(85);
          expect(bodyChildren.length).toBe(0);
        } finally {
          clearTimeout(revealTimer);
        }
      },
      { pageHidden: true }
    );
  });

  test("external AbortSignal aborts cleanly with no false positive and cleans up DOM/listeners", async () => {
    await withMockDom([], async ({ bodyChildren }) => {
      const controller = new AbortController();
      let abortedProbes = 0;

      const fetcher = {
        checkUrlBlocked: (_url: string, signal?: AbortSignal) =>
          new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(true), 500);
            signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              abortedProbes += 1;
              resolve(false);
            });
          }),
      };

      setTimeout(() => controller.abort(), 15);
      const start = performance.now();
      const blocked = await detectAdblock(fetcher, controller.signal);
      const elapsed = performance.now() - start;

      expect(blocked).toBe(false);
      expect(elapsed).toBeLessThan(100);
      expect(abortedProbes).toBe(AD_TEST_URLS.length);
      expect(bodyChildren.length).toBe(0);
    });
  });

  test("pre-aborted signal short-circuits checkAdUrlsBlocked and checkBannerIds without work", async () => {
    const controller = new AbortController();
    controller.abort();

    let called = 0;
    const urlResult = await checkAdUrlsBlocked(
      {
        checkUrlBlocked: async () => {
          called += 1;
          return true;
        },
      },
      new EventTarget(),
      3000,
      controller.signal
    );
    expect(urlResult).toBe(false);
    expect(called).toBe(0);

    await withMockDom([AD_BANNER_IDS[0]], async ({ bodyChildren }) => {
      const bannerResult = await checkBannerIds(controller.signal);
      expect(bannerResult).toBe(false);
      expect(bodyChildren.length).toBe(0);
    });
  });

  test("ExtensionFetch and GMFetch treat AbortError as not blocked (false)", async () => {
    const originalFetch = globalThis.fetch;
    try {
      const controller = new AbortController();
      globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        })) as unknown as typeof fetch;

      const ext = new ExtensionFetch();
      const gm = new GMFetch();

      const extPromise = ext.checkUrlBlocked(first, controller.signal);
      const gmPromise = gm.checkUrlBlocked(first, controller.signal);
      controller.abort();

      expect(await extPromise).toBe(false);
      expect(await gmPromise).toBe(false);

      // Genuine network failure without abort still counts as blocked
      globalThis.fetch = (() => Promise.reject(new TypeError("Failed to fetch"))) as unknown as typeof fetch;
      expect(await ext.checkUrlBlocked(first)).toBe(true);
      expect(await gm.checkUrlBlocked(first)).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("ExtensionFetch.fetchFeedConditional and checkUrlBlockedOutsidePage handle 304, 200, and abort", async () => {
    const originalBrowser = (globalThis as { browser?: unknown }).browser;
    const sentMessages: unknown[] = [];
    let pendingResolve: ((v: unknown) => void) | null = null;

    (globalThis as { browser?: unknown }).browser = {
      runtime: {
        sendMessage: (msg: unknown) => {
          sentMessages.push(msg);
          const typed = msg as { type: string; etag?: string };
          if (typed.type === "fetchFeed" && typed.etag === '"v1"') {
            return Promise.resolve({ notModified: true, etag: '"v1"' });
          }
          if (typed.type === "fetchFeed") {
            return Promise.resolve({ feed: { merchants: {} }, etag: '"v2"' });
          }
          return new Promise((resolve) => {
            pendingResolve = resolve;
          });
        },
      },
    };

    try {
      const ext = new ExtensionFetch();
      expect(await ext.fetchFeedConditional("https://example.test/feed.json", '"v1"')).toEqual({
        notModified: true,
        etag: '"v1"',
      });
      expect(await ext.fetchFeedConditional("https://example.test/feed.json")).toEqual({
        notModified: false,
        feed: { merchants: {} },
        etag: '"v2"',
      });

      const controller = new AbortController();
      const outsidePromise = ext.checkUrlBlockedOutsidePage(first, controller.signal);
      controller.abort();
      expect(await outsidePromise).toBe(false);
      // Resolving the underlying message after abort has no effect
      pendingResolve?.({ blocked: true });
      expect(sentMessages.length).toBe(3);
    } finally {
      if (originalBrowser === undefined) {
        delete (globalThis as { browser?: unknown }).browser;
      } else {
        (globalThis as { browser?: unknown }).browser = originalBrowser;
      }
    }
  });

  test("ExtensionFetch.checkUrlBlockedOutsidePage uses probe port and disconnects immediately on abort", async () => {
    const originalBrowser = (globalThis as { browser?: unknown }).browser;
    const ports: Array<{
      name: string;
      posted: unknown[];
      disconnected: boolean;
      emitMessage: (msg: unknown) => void;
    }> = [];

    (globalThis as { browser?: unknown }).browser = {
      runtime: {
        lastError: undefined,
        connect: ({ name }: { name: string }) => {
          const messageListeners = new Set<(msg: unknown) => void>();
          const disconnectListeners = new Set<() => void>();
          const record = {
            name,
            posted: [] as unknown[],
            disconnected: false,
            emitMessage(msg: unknown) {
              for (const fn of messageListeners) fn(msg);
            },
          };
          ports.push(record);
          return {
            name,
            postMessage(msg: unknown) {
              record.posted.push(msg);
            },
            disconnect() {
              record.disconnected = true;
            },
            onMessage: {
              addListener(fn: (msg: unknown) => void) {
                messageListeners.add(fn);
              },
              removeListener(fn: (msg: unknown) => void) {
                messageListeners.delete(fn);
              },
            },
            onDisconnect: {
              addListener(fn: () => void) {
                disconnectListeners.add(fn);
              },
              removeListener(fn: () => void) {
                disconnectListeners.delete(fn);
              },
            },
          };
        },
      },
    };

    try {
      const ext = new ExtensionFetch();

      // 1. Aborting disconnects the port immediately and resolves false
      const controller = new AbortController();
      const abortedPromise = ext.checkUrlBlockedOutsidePage(first, controller.signal);
      expect(ports.length).toBe(1);
      expect(ports[0]?.name).toBe("adblockProbe");
      expect(ports[0]?.posted).toEqual([{ type: "checkUrlBlocked", url: first }]);
      expect(ports[0]?.disconnected).toBe(false);

      controller.abort();
      expect(await abortedPromise).toBe(false);
      expect(ports[0]?.disconnected).toBe(true);

      // 2. Normal response resolves blocked value and closes the port
      const okPromise = ext.checkUrlBlockedOutsidePage(second);
      expect(ports.length).toBe(2);
      ports[1]!.emitMessage({ blocked: true });
      expect(await okPromise).toBe(true);
      expect(ports[1]?.disconnected).toBe(true);
    } finally {
      if (originalBrowser === undefined) {
        delete (globalThis as { browser?: unknown }).browser;
      } else {
        (globalThis as { browser?: unknown }).browser = originalBrowser;
      }
    }
  });
});
