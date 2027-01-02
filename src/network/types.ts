/**
 * Network adapter interface
 * Abstracts extension background messaging and GM.xmlHttpRequest
 */

import type { BlockyStatus } from "../core/blocky.js";

export interface FetchResponse {
  ok: boolean;
  status: number;
  data: string;
}

export type ConditionalFeedResult<T> =
  | { notModified: true; etag: string | null }
  | { notModified: false; feed: T; etag: string | null; fromFallback?: boolean };

export interface BlockyDisableResult {
  ok: boolean;
  error?: string;
}

export interface FetchAdapter {
  /**
   * Fetch JSON data from a URL
   * @param url - URL to fetch
   * @returns Parsed JSON data or null on error
   */
  fetchJSON<T>(url: string): Promise<T | null>;

  /**
   * Fetch feed data (with fallback support)
   * @param primaryUrl - Primary URL to try first
   * @param fallbackUrl - Fallback URL if primary fails
   * @returns Feed data or null
   */
  fetchFeed<T>(primaryUrl: string, fallbackUrl?: string): Promise<T | null>;

  /**
   * Conditionally fetch feed data using an ETag (HTTP 304 support).
   * Optional because not all platforms expose response ETags reliably.
   */
  fetchFeedConditional?<T>(
    primaryUrl: string,
    etag?: string,
    generation?: number
  ): Promise<ConditionalFeedResult<T> | null>;

  /**
   * Check if a URL is blocked (for adblock detection)
   * @param url - URL to check
   * @param signal - Optional abort signal to cancel the probe
   * @returns true if blocked, false otherwise (including when aborted)
   */
  checkUrlBlocked(url: string, signal?: AbortSignal): Promise<boolean>;

  /**
   * The same check from outside the page, where the page's CSP does not apply.
   * Absent on platforms without such a context.
   */
  checkUrlBlockedOutsidePage?(url: string, signal?: AbortSignal): Promise<boolean>;

  /**
   * Query Blocky's current blocking status via GET /api/blocking/status.
   * Returns null if unreachable or unreadable.
   */
  getBlockyStatus(baseUrl: string): Promise<BlockyStatus | null>;

  /**
   * Temporarily disable Blocky DNS ad-blocking via its REST API.
   */
  disableBlocky(baseUrl: string, duration?: string, groups?: string): Promise<BlockyDisableResult>;
}
