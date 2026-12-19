/**
 * Extension fetch adapter using background messaging
 */

import type { BlockyDisableResult, ConditionalFeedResult, FetchAdapter } from "./types.js";
import type { BlockyStatus } from "../core/blocky.js";

// Use browser API (Firefox) or chrome API (Chrome/Edge), resolved lazily for testability
function getBrowserAPI(): typeof chrome {
  return typeof browser !== "undefined" ? browser : chrome;
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "name" in err &&
    (err as { name?: unknown }).name === "AbortError"
  );
}

export class ExtensionFetch implements FetchAdapter {
  async fetchJSON<T>(url: string): Promise<T | null> {
    try {
      const response = await fetch(url);
      if (!response.ok) {
        return null;
      }
      return (await response.json()) as T;
    } catch {
      return null;
    }
  }

  // URL params are intentionally unused here because the background script manages
  // feed URLs and handles CORS/fallback logic internally via its own configuration.
  async fetchFeed<T>(_primaryUrl: string, _fallbackUrl?: string): Promise<T | null> {
    try {
      // Request feed from background script (handles CORS and fallback)
      const response = (await getBrowserAPI().runtime.sendMessage({ type: "fetchFeed" })) as {
        feed?: T;
      } | null;
      return response?.feed || null;
    } catch {
      return null;
    }
  }

  async fetchFeedConditional<T>(
    _primaryUrl: string,
    etag?: string,
    generation?: number
  ): Promise<ConditionalFeedResult<T> | null> {
    try {
      const message: Record<string, unknown> = { type: "fetchFeed" };
      if (etag) {
        message.etag = etag;
      }
      if (typeof generation === "number") {
        message.generation = generation;
      }
      const response = (await getBrowserAPI().runtime.sendMessage(message)) as {
        feed?: T | null;
        notModified?: boolean;
        etag?: string | null;
        fromFallback?: boolean;
      } | null;
      if (response?.notModified) {
        return { notModified: true, etag: response.etag ?? etag ?? null };
      }
      if (response?.feed) {
        return {
          notModified: false,
          feed: response.feed,
          etag: response.etag ?? null,
          ...(response.fromFallback ? { fromFallback: true } : {}),
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  async checkUrlBlocked(url: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
      return false;
    }
    try {
      // no-referrer: the ad network must not learn which shop the user is on
      await fetch(url, { mode: "no-cors", referrerPolicy: "no-referrer", cache: "no-store", signal });
      // With no-cors, we can't read the response, but if we get here, it wasn't blocked
      return false;
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        return false;
      }
      return true;
    }
  }

  async checkUrlBlockedOutsidePage(url: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
      return false;
    }
    try {
      const api = getBrowserAPI();
      // Prefer a dedicated probe port so aborting (or unloading the tab) disconnects
      // the port and immediately aborts the service worker's in-flight fetch.
      if (typeof api.runtime.connect === "function") {
        return await new Promise<boolean>((resolve) => {
          let done = false;
          const port = api.runtime.connect({ name: "adblockProbe" });

          const finish = (blocked: boolean, disconnectPort: boolean) => {
            if (done) return;
            done = true;
            signal?.removeEventListener("abort", onAbort);
            port.onMessage.removeListener(onMessage);
            port.onDisconnect.removeListener(onDisconnect);
            if (disconnectPort) {
              try {
                port.disconnect();
              } catch {
                // Port may already be closed
              }
            }
            resolve(blocked);
          };

          const onAbort = () => finish(false, true);
          const onMessage = (msg: unknown) => {
            const blocked =
              typeof msg === "object" &&
              msg !== null &&
              (msg as { blocked?: unknown }).blocked === true;
            finish(signal?.aborted ? false : blocked, true);
          };
          const onDisconnect = () => {
            // Read lastError so Chrome MV3 does not log an unchecked error on worker closure
            void api.runtime.lastError;
            finish(false, false);
          };

          port.onMessage.addListener(onMessage);
          port.onDisconnect.addListener(onDisconnect);
          signal?.addEventListener("abort", onAbort, { once: true });

          if (signal?.aborted) {
            finish(false, true);
            return;
          }

          try {
            port.postMessage({ type: "checkUrlBlocked", url });
          } catch {
            finish(false, true);
          }
        });
      }

      const request = api.runtime.sendMessage({
        type: "checkUrlBlocked",
        url,
      }) as Promise<{ blocked?: boolean } | null>;
      if (!signal) {
        const response = await request;
        return response?.blocked === true;
      }
      const response = await new Promise<{ blocked?: boolean } | null>((resolve, reject) => {
        const onAbort = () => resolve(null);
        signal.addEventListener("abort", onAbort, { once: true });
        request.then(
          (res) => {
            signal.removeEventListener("abort", onAbort);
            resolve(res);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          }
        );
      });
      if (signal.aborted) {
        return false;
      }
      return response?.blocked === true;
    } catch {
      return false; // no answer from the background is no evidence of a blocker
    }
  }

  async getBlockyStatus(_baseUrl: string): Promise<BlockyStatus | null> {
    try {
      const response = (await getBrowserAPI().runtime.sendMessage({
        type: "getBlockyStatus",
      })) as { status?: BlockyStatus | null } | null;
      return response?.status ?? null;
    } catch {
      return null;
    }
  }

  // URL/duration/groups are read by the background script directly from storage
  // so content scripts cannot redirect background fetches to arbitrary hosts.
  async disableBlocky(
    _baseUrl: string,
    _duration?: string,
    _groups?: string
  ): Promise<BlockyDisableResult> {
    try {
      const response = (await getBrowserAPI().runtime.sendMessage({
        type: "disableBlocky",
      })) as BlockyDisableResult | null;
      if (response?.ok) {
        return { ok: true };
      }
      return { ok: false, error: response?.error || "Request failed" };
    } catch {
      return { ok: false, error: "Background script unavailable" };
    }
  }
}

// Singleton instance
let instance: ExtensionFetch | null = null;

export function getExtensionFetch(): ExtensionFetch {
  if (!instance) {
    instance = new ExtensionFetch();
  }
  return instance;
}
