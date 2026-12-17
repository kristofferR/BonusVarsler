/**
 * Greasemonkey/Tampermonkey fetch adapter using GM.xmlHttpRequest
 */

import type { BlockyDisableResult, FetchAdapter, FetchResponse } from "./types.js";
import type { BlockyStatus } from "../core/blocky.js";
import { CONFIG } from "../config/constants.js";
import { buildBlockyDisableUrl, buildBlockyStatusUrl } from "../core/blocky.js";

// GM API declarations
interface GMXMLHttpRequestDetails {
  method: string;
  url: string;
  nocache?: boolean;
  onload?: (response: GMXMLHttpResponse) => void;
  onerror?: () => void;
  ontimeout?: () => void;
  timeout?: number;
}

interface GMXMLHttpResponse {
  status: number;
  responseText: string;
}

declare const GM: {
  xmlHttpRequest(details: GMXMLHttpRequestDetails): unknown;
};

declare function GM_xmlhttpRequest(details: GMXMLHttpRequestDetails): void;

/**
 * Wrapper around GM.xmlHttpRequest that returns a Promise
 */
function gmFetch(url: string, timeout = 10000, nocache = false): Promise<FetchResponse> {
  return new Promise((resolve, reject) => {
    const details: GMXMLHttpRequestDetails = {
      method: "GET",
      url,
      timeout,
      nocache,
      onload: (response) => {
        resolve({
          ok: response.status >= 200 && response.status < 300,
          status: response.status,
          data: response.responseText,
        });
      },
      onerror: () => reject(new Error("Network error")),
      ontimeout: () => reject(new Error("Timeout")),
    };

    // Try GM.xmlHttpRequest first (Greasemonkey 4+), fall back to GM_xmlhttpRequest
    if (typeof GM !== "undefined" && GM.xmlHttpRequest) {
      Promise.resolve(GM.xmlHttpRequest(details)).catch(() => {});
    } else if (typeof GM_xmlhttpRequest === "function") {
      GM_xmlhttpRequest(details);
    } else {
      reject(new Error("GM.xmlHttpRequest not available"));
    }
  });
}

export class GMFetch implements FetchAdapter {
  async fetchJSON<T>(url: string): Promise<T | null> {
    try {
      const response = await gmFetch(url);
      if (!response.ok) {
        return null;
      }
      return JSON.parse(response.data) as T;
    } catch {
      return null;
    }
  }

  async fetchFeed<T>(primaryUrl: string, fallbackUrl?: string): Promise<T | null> {
    // Try primary URL first
    const primary = await this.fetchJSON<T>(primaryUrl);
    if (primary) {
      return primary;
    }

    // Try fallback URL if provided
    if (fallbackUrl) {
      const fallback = await this.fetchJSON<T>(fallbackUrl);
      if (fallback) {
        return fallback;
      }
    }

    // Retry primary once after brief delay (handles transient network issues)
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return this.fetchJSON<T>(primaryUrl);
  }

  async checkUrlBlocked(url: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
      return false;
    }
    try {
      // For userscript, use regular fetch with no-cors mode
      // no-referrer: the ad network must not learn which shop the user is on
      await fetch(url, { mode: "no-cors", referrerPolicy: "no-referrer", cache: "no-store", signal });
      return false;
    } catch (err) {
      if (
        signal?.aborted ||
        (typeof err === "object" &&
          err !== null &&
          "name" in err &&
          (err as { name?: unknown }).name === "AbortError")
      ) {
        return false;
      }
      return true;
    }
  }

  async getBlockyStatus(baseUrl: string): Promise<BlockyStatus | null> {
    const endpoint = buildBlockyStatusUrl(baseUrl);
    if (!endpoint) {
      return null;
    }
    try {
      const response = await gmFetch(endpoint, CONFIG.blockyStatusTimeout, true);
      if (!response.ok) {
        return null;
      }
      const parsed = JSON.parse(response.data) as Partial<BlockyStatus> | null;
      if (!parsed || typeof parsed.enabled !== "boolean") {
        return null;
      }
      return {
        enabled: parsed.enabled,
        autoEnableInSec:
          typeof parsed.autoEnableInSec === "number" ? parsed.autoEnableInSec : undefined,
        disabledGroups: Array.isArray(parsed.disabledGroups)
          ? parsed.disabledGroups.filter((g): g is string => typeof g === "string")
          : undefined,
      };
    } catch {
      return null;
    }
  }

  async disableBlocky(
    baseUrl: string,
    duration?: string,
    groups?: string
  ): Promise<BlockyDisableResult> {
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
        error: err instanceof Error ? err.message : "Network error",
      };
    }
  }
}

// Singleton instance
let instance: GMFetch | null = null;

export function getGMFetch(): GMFetch {
  if (!instance) {
    instance = new GMFetch();
  }
  return instance;
}
