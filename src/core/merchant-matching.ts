/**
 * Merchant matching
 * Find merchants by host and compare cashback rates
 */

import type { FeedData, Merchant, MerchantOffer } from "./feed.js";
import { isUnifiedFeedFormat } from "./feed.js";
import type { Service, ServiceRegistry } from "../config/services.js";
import { SERVICES_FALLBACK } from "../config/services.js";
import { DOMAIN_ALIASES } from "../config/domain-aliases.js";

/**
 * Match result with merchant, offer, and service info
 */
export interface MatchResult {
  merchant: {
    hostName: string;
    name: string;
  };
  offer: MerchantOffer;
  service: Service;
  // Convenience accessors for backward compatibility
  name: string;
  urlName: string;
  cashbackDescription: string;
  cashbackDetails: MerchantOffer["cashbackDetails"] | null;
}

/**
 * Parsed cashback rate for comparison
 */
export interface ParsedCashbackRate {
  value: number;
  type: "percent" | "fixed";
  isVariable: boolean;
}

const WHITESPACE_RE = /\s/g;
const RANGE_NUMBER_RE = /\d+\s*[-\u2013]\s*\d+/;
const VARIABLE_PREFIX_RE = /^(opptil|opp til|up to)\s*/i;
const RANGE_PERCENT_RE = /(\d+[,.]?\d*)\s*[-\u2013]\s*(\d+[,.]?\d*)\s*%/;
const PERCENT_RE = /(\d+[,.]?\d*)\s*%/;
const POINTS_PER_SPEND_RE = /^([\d\s]+(?:[,.]\d+)?)\s*(?!kr)\p{L}[^/]*\/\s*([\d\s]+(?:[,.]\d+)?)\s*kr/iu;
const FIXED_POINTS_RE = /^([\d\s]+(?:[,.]\d+)?)\s*(?!kr)\p{L}/iu;
const FIXED_KR_RE = /(\d+[,.]?\d*)\s*kr/i;
const TRAILING_SLASHES_RE = /\/+$/;

/** Parse a Norwegian-formatted number ("1,4", "1 020"; nb-NO groups thousands with spaces) */
function parseNorwegianNumber(text: string): number {
  return parseFloat(text.replace(WHITESPACE_RE, "").replace(",", "."));
}

/**
 * Parse a cashback description into a comparable value
 * Handles: "5,4%", "Opptil 4,6%", "35kr", "Opptil 290kr", "up to 5%", "3-5%".
 * With `pointValueNok` (point-based services such as SAS EuroBonus and Spenn), also
 * "25 poeng / 100 kr", "1,4 Spenn / 10 kr" and "480 Spenn", valued at that rate.
 */
export function parseCashbackRate(
  description: string | undefined,
  pointValueNok?: number
): ParsedCashbackRate {
  if (!description) return { value: 0, type: "percent", isVariable: false };

  const normalized = description.toLowerCase().trim();
  // Variable rate detection: "opptil", "opp til", "up to", or numeric range (e.g., "3-5%")
  const isVariable =
    normalized.startsWith("opptil") ||
    normalized.startsWith("opp til") ||
    normalized.startsWith("up to") ||
    RANGE_NUMBER_RE.test(normalized); // Match numeric ranges like "3-5" or "3 - 5"
  const cleanDesc = description.replace(VARIABLE_PREFIX_RE, "").trim();

  // Check for percentage (e.g., "5,4%")
  // For ranges like "3-5%", use the maximum value for ranking
  const rangePercentMatch = cleanDesc.match(RANGE_PERCENT_RE);
  if (rangePercentMatch?.[2]) {
    const value = parseFloat(rangePercentMatch[2].replace(",", "."));
    return { value, type: "percent", isVariable };
  }
  const percentMatch = cleanDesc.match(PERCENT_RE);
  if (percentMatch?.[1]) {
    const value = parseFloat(percentMatch[1].replace(",", "."));
    return { value, type: "percent", isVariable };
  }

  if (pointValueNok) {
    // Points per spend (e.g., "25 poeng / 100 kr"): the kroner figure is the spend, not the reward
    const rateMatch = cleanDesc.match(POINTS_PER_SPEND_RE);
    if (rateMatch?.[1] && rateMatch[2]) {
      const points = parseNorwegianNumber(rateMatch[1]);
      const spend = parseNorwegianNumber(rateMatch[2]);
      return { value: ((points * pointValueNok) / spend) * 100, type: "percent", isVariable };
    }

    // Fixed points (e.g., "480 Spenn", "1 000 poeng som ny kunde")
    const pointsMatch = cleanDesc.match(FIXED_POINTS_RE);
    if (pointsMatch?.[1]) {
      return { value: parseNorwegianNumber(pointsMatch[1]) * pointValueNok, type: "fixed", isVariable };
    }
  }

  // Check for fixed amount (e.g., "35kr", "290 kr")
  const fixedMatch = cleanDesc.match(FIXED_KR_RE);
  if (fixedMatch?.[1]) {
    const value = parseFloat(fixedMatch[1].replace(",", "."));
    return { value, type: "fixed", isVariable };
  }

  return { value: 0, type: "percent", isVariable: false };
}

/**
 * Compare two cashback rates for sorting (higher = better)
 * Rules:
 * - When types differ, compare monetary equivalents using avgPurchaseAmount
 * - Higher value wins
 * - Non-variable ("5%") preferred over variable ("Opptil 5%") at same value
 */
export function compareCashbackRates(
  a: ParsedCashbackRate,
  b: ParsedCashbackRate,
  avgPurchaseAmount = 500
): number {
  // When types differ, compare monetary equivalents
  if (a.type !== b.type) {
    const monetaryA = a.type === "percent" ? (a.value / 100) * avgPurchaseAmount : a.value;
    const monetaryB = b.type === "percent" ? (b.value / 100) * avgPurchaseAmount : b.value;

    if (monetaryA > monetaryB) return -1;
    if (monetaryA < monetaryB) return 1;
    // If equal monetary value, prefer percentage (more flexible)
    if (a.type === "percent") return -1;
    return 1;
  }

  // Same type: higher value wins
  if (a.value > b.value) return -1;
  if (a.value < b.value) return 1;

  // At same value, non-variable preferred over variable
  if (!a.isVariable && b.isVariable) return -1;
  if (a.isVariable && !b.isVariable) return 1;

  return 0;
}

/**
 * Try to find a merchant by host with www variations
 */
function tryHost(merchants: Record<string, Merchant>, host: string): Merchant | null {
  // Exact match
  if (merchants[host]) {
    return merchants[host];
  }

  // Try without www.
  if (host.startsWith("www.")) {
    const noWww = host.slice(4);
    if (merchants[noWww]) {
      return merchants[noWww];
    }
  } else {
    // Try with www. prefix
    const withWww = "www." + host;
    if (merchants[withWww]) {
      return merchants[withWww];
    }
  }

  return null;
}

function normalizePathPrefix(pathname: string, caseSensitive = false): string {
  const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
  const withoutTrailingSlash = normalized.replace(TRAILING_SLASHES_RE, "") || "/";
  return caseSensitive ? withoutTrailingSlash : withoutTrailingSlash.toLowerCase();
}

function offerMatchesNormalizedPath(
  offerPath: string,
  currentPath: string
): boolean {
  if (offerPath === "/") {
    return currentPath === "/";
  }

  return currentPath === offerPath || currentPath.startsWith(`${offerPath}/`);
}

/**
 * Find merchant by host and return the best offer from enabled services
 */
export function findBestOffer(
  feed: FeedData,
  currentHost: string,
  enabledServices: string[],
  services: ServiceRegistry = SERVICES_FALLBACK,
  currentPathname = "/"
): MatchResult | null {
  if (!feed?.merchants || enabledServices.length === 0) {
    return null;
  }

  const { merchants } = feed;
  const isUnified = isUnifiedFeedFormat(feed);

  // Try current host first
  let merchant = tryHost(merchants, currentHost);

  // Try domain alias if exists
  if (!merchant) {
    const aliasedHost = DOMAIN_ALIASES[currentHost];
    if (aliasedHost) {
      merchant = tryHost(merchants, aliasedHost);
    }
  }

  // Also try alias without www.
  if (!merchant && currentHost.startsWith("www.")) {
    const aliasedNoWww = DOMAIN_ALIASES[currentHost.slice(4)];
    if (aliasedNoWww) {
      merchant = tryHost(merchants, aliasedNoWww);
    }
  }

  if (!merchant) {
    return null;
  }

  // Handle unified feed format (with offers array)
  if (isUnified && merchant.offers) {
    const offers = merchant.offers;
    if (offers.length === 0) {
      return null;
    }

    const enabledSet = offers.length > 1 ? new Set(enabledServices) : null;
    let normalizedCurrentLower: string | null = null;
    let normalizedCurrentSensitive: string | null = null;

    // Single-pass O(k) best-offer selection:
    // specificity desc -> compareCashbackRates desc -> original array order on tie.
    // Skips parseCashbackRate completely when only one eligible offer matches or specificity decides.
    let bestOffer: MerchantOffer | null = null;
    let bestSpecificity = -1;
    let bestRate: ParsedCashbackRate | null = null;

    for (let i = 0; i < offers.length; i++) {
      const offer = offers[i]!;
      const isEnabled = enabledSet
        ? enabledSet.has(offer.serviceId)
        : enabledServices.includes(offer.serviceId);
      if (!isEnabled) {
        continue;
      }

      let specificity = -1;
      if (offer.matchPathPrefix) {
        const caseSensitive = Boolean(offer.matchPathCaseSensitive);
        let currentPath: string;
        if (caseSensitive) {
          normalizedCurrentSensitive ??= normalizePathPrefix(currentPathname, true);
          currentPath = normalizedCurrentSensitive;
        } else {
          normalizedCurrentLower ??= normalizePathPrefix(currentPathname, false);
          currentPath = normalizedCurrentLower;
        }
        const offerPath = normalizePathPrefix(offer.matchPathPrefix, caseSensitive);
        if (!offerMatchesNormalizedPath(offerPath, currentPath)) {
          continue;
        }
        specificity = offerPath.length;
      }

      if (!bestOffer) {
        bestOffer = offer;
        bestSpecificity = specificity;
        continue;
      }

      if (specificity !== bestSpecificity) {
        if (specificity > bestSpecificity) {
          bestOffer = offer;
          bestSpecificity = specificity;
          bestRate = null;
        }
        continue;
      }

      if (!bestRate) {
        bestRate = parseCashbackRate(
          bestOffer.cashbackDescription,
          services[bestOffer.serviceId]?.pointValueNok
        );
      }
      const candidateRate = parseCashbackRate(
        offer.cashbackDescription,
        services[offer.serviceId]?.pointValueNok
      );

      if (compareCashbackRates(candidateRate, bestRate) < 0) {
        bestOffer = offer;
        bestRate = candidateRate;
      }
    }

    if (!bestOffer) {
      return null;
    }
    const service = services[bestOffer.serviceId] || services.trumf;
    if (!service) {
      return null;
    }

    return {
      merchant: {
        hostName: merchant.hostName,
        name: merchant.name,
      },
      offer: bestOffer,
      service,
      // Convenience accessors
      name: merchant.name,
      urlName: bestOffer.urlName,
      cashbackDescription: bestOffer.cashbackDescription,
      cashbackDetails: bestOffer.cashbackDetails || null,
    };
  }

  // Handle old feed format (no offers array, Trumf-only)
  const service = services.trumf;
  if (!service || !enabledServices.includes("trumf")) {
    return null;
  }

  return {
    merchant: {
      hostName: merchant.hostName,
      name: merchant.name,
    },
    offer: {
      serviceId: "trumf",
      urlName: merchant.urlName || "",
      cashbackDescription: merchant.cashbackDescription || "",
    },
    service,
    // Convenience accessors
    name: merchant.name,
    urlName: merchant.urlName || "",
    cashbackDescription: merchant.cashbackDescription || "",
    cashbackDetails: null,
  };
}
