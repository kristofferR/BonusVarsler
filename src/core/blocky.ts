/**
 * Blocky DNS ad-blocker integration (https://github.com/0xERR0R/blocky)
 * Normalizes user settings and builds Blocky REST API disable URLs.
 */

export const DEFAULT_BLOCKY_DURATION = "5m";

// Matches positive Go time.ParseDuration values supported by Blocky (e.g. 30s, 5m, 10m30s, 1h)
const GO_DURATION_PATTERN = /^(?:\d+(?:ms|s|m|h))+$/;

/**
 * Validate a canonical Blocky base URL (preserving any reverse-proxy subpath
 * such as /api or /blocky), or return null if invalid.
 */
export function sanitizeBlockyBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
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

/**
 * Normalize a user-supplied Blocky base URL, or return null if invalid.
 * Accepts http:// and https:// URLs without embedded credentials and strips
 * a pasted /api/blocking(/disable|/enable|/status) suffix while preserving
 * any reverse-proxy subpath (including /api).
 */
export function normalizeBlockyUrl(raw: string): string | null {
  const base = sanitizeBlockyBaseUrl(raw);
  if (!base) {
    return null;
  }

  const parsed = new URL(base);
  let pathname = parsed.pathname.replace(/\/+$/, "");
  pathname = pathname.replace(/\/api\/blocking(?:\/(?:disable|enable|status))?$/i, "");
  pathname = pathname.replace(/\/+$/, "");

  return `${parsed.origin}${pathname}`;
}

/**
 * Normalize a Blocky duration string.
 * Returns "" for empty input (disables blocking indefinitely), a normalized
 * Go duration string when valid, or null when invalid.
 */
export function normalizeBlockyDuration(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return "";
  }
  if (!GO_DURATION_PATTERN.test(trimmed)) {
    return null;
  }
  // Reject zero-only durations such as "0s" or "0m0s"
  if (!/[1-9]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Normalize a comma-separated list of Blocky group names.
 */
export function normalizeBlockyGroups(raw: string): string {
  return raw
    .split(",")
    .map((group) => group.trim())
    .filter(Boolean)
    .join(",");
}

/**
 * Build the Blocky GET /api/blocking/disable URL with optional duration and groups.
 */
export function buildBlockyDisableUrl(
  baseUrl: string,
  duration?: string,
  groups?: string
): string | null {
  const normalizedBase = sanitizeBlockyBaseUrl(baseUrl);
  if (!normalizedBase) {
    return null;
  }

  const endpoint = new URL(`${normalizedBase}/api/blocking/disable`);

  if (duration !== undefined) {
    const normalizedDuration = normalizeBlockyDuration(duration);
    if (normalizedDuration === null) {
      return null;
    }
    if (normalizedDuration) {
      endpoint.searchParams.set("duration", normalizedDuration);
    }
  }

  if (groups) {
    const normalizedGroups = normalizeBlockyGroups(groups);
    if (normalizedGroups) {
      endpoint.searchParams.set("groups", normalizedGroups);
    }
  }

  return endpoint.toString();
}

export interface BlockyStatus {
  enabled: boolean;
  autoEnableInSec?: number;
  disabledGroups?: string[];
}

/**
 * Build the Blocky GET /api/blocking/status URL.
 */
export function buildBlockyStatusUrl(baseUrl: string): string | null {
  const normalizedBase = sanitizeBlockyBaseUrl(baseUrl);
  if (!normalizedBase) {
    return null;
  }
  return `${normalizedBase}/api/blocking/status`;
}

/**
 * Determine whether Blocky blocking is currently active for the configured groups.
 */
export function isBlockyBlockingActive(status: BlockyStatus, configuredGroups = ""): boolean {
  if (status.enabled) {
    return true;
  }
  const required = normalizeBlockyGroups(configuredGroups)
    .split(",")
    .filter(Boolean);
  if (
    required.length === 0 ||
    !Array.isArray(status.disabledGroups) ||
    status.disabledGroups.length === 0
  ) {
    return false;
  }
  const disabledSet = new Set(status.disabledGroups);
  return !required.every((group) => disabledSet.has(group));
}
