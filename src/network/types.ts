/**
 * Network adapter interface
 * Abstracts extension background messaging and GM.xmlHttpRequest
 */

export interface FetchResponse {
  ok: boolean;
  status: number;
  data: string;
}

export type ConditionalFeedResult<T> =
  | { notModified: true; etag: string | null }
  | { notModified: false; feed: T; etag: string | null; fromFallback?: boolean };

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
   * @param generation - Optional cache generation to scope in-flight deduplication
   * @returns Feed data or null
   */
  fetchFeed<T>(primaryUrl: string, fallbackUrl?: string, generation?: number): Promise<T | null>;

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
}
