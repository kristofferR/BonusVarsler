/**
 * Compact Bloom filter and host-bucket sharding helpers
 *
 * Uses a 16,384-bit (2,048-byte, ~2,732-char base64) Bloom filter with k = 7
 * via FNV-1a + DJB2 double hashing (<0.1% false positives for ~1,000 merchants,
 * 0% false negatives) and 32 FNV-1a merchant buckets keyed by www-stripped host.
 */

import { FEED_BUCKET_COUNT, getFeedBucketKey } from "../config/constants.js";

export const BLOOM_BITS = 16384; // 2^14 bits
export const BLOOM_BYTES = BLOOM_BITS / 8; // 2,048 bytes
export const BLOOM_HASHES = 7;

const BLOOM_MASK = BLOOM_BITS - 1;
// 2,048 bytes encoded as standard base64 = ceil(2048 / 3) * 4 = 2,732 chars
const BLOOM_BASE64_LENGTH = Math.ceil(BLOOM_BYTES / 3) * 4;

/**
 * Normalize a hostname by lowercasing and stripping a leading "www." prefix.
 */
export function stripWww(host: string): string {
  const lower = host.toLowerCase();
  return lower.startsWith("www.") ? lower.slice(4) : lower;
}

/**
 * 32-bit FNV-1a hash (unsigned)
 */
function fnv1a32(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * 32-bit DJB2 hash (unsigned)
 */
function djb2Hash32(str: string): number {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}

/**
 * Build a base64-encoded 2,048-byte Bloom filter for all merchant hosts.
 * Each host is normalized with stripWww so "hotels.com" and "www.hotels.com"
 * share the same bit positions.
 */
export function buildHostBloom(hosts: Iterable<string>): string {
  const bytes = new Uint8Array(BLOOM_BYTES);

  for (const host of hosts) {
    const normalized = stripWww(host);
    const h1 = fnv1a32(normalized);
    // Odd step ensures gcd(h2, 2^14) = 1 so all k probes hit distinct positions
    const h2 = djb2Hash32(normalized) | 1;
    for (let i = 0; i < BLOOM_HASHES; i++) {
      const bit = (h1 + Math.imul(i, h2)) & BLOOM_MASK;
      bytes[bit >>> 3] = (bytes[bit >>> 3] ?? 0) | (1 << (bit & 7));
    }
  }

  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function testNormalizedHostInBloom(rawBytes: string, normalizedHost: string): boolean {
  const h1 = fnv1a32(normalizedHost);
  const h2 = djb2Hash32(normalizedHost) | 1;
  for (let i = 0; i < BLOOM_HASHES; i++) {
    const bit = (h1 + Math.imul(i, h2)) & BLOOM_MASK;
    if ((rawBytes.charCodeAt(bit >>> 3) & (1 << (bit & 7))) === 0) {
      return false;
    }
  }
  return true;
}

/**
 * Safely read an own string-valued domain alias (avoids inherited Object.prototype keys like "constructor").
 */
export function getOwnAlias(
  domainAliases: Record<string, string>,
  host: string
): string | undefined {
  if (!Object.hasOwn(domainAliases, host)) {
    return undefined;
  }
  const value = domainAliases[host];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Check whether a host (or its domain alias) might be in the Bloom filter.
 * Returns null if bloomBase64 is missing, invalid base64, or wrong byte length.
 */
export function mightContainHost(
  bloomBase64: unknown,
  host: string,
  domainAliases: Record<string, string>
): boolean | null {
  if (typeof bloomBase64 !== "string" || bloomBase64.length !== BLOOM_BASE64_LENGTH) {
    return null;
  }

  let rawBytes: string;
  try {
    rawBytes = atob(bloomBase64);
  } catch {
    return null;
  }

  if (rawBytes.length !== BLOOM_BYTES) {
    return null;
  }

  const lower = host.toLowerCase();
  const noWww = stripWww(lower);

  if (testNormalizedHostInBloom(rawBytes, noWww)) {
    return true;
  }

  const aliasedHost =
    getOwnAlias(domainAliases, host) ?? (lower !== host ? getOwnAlias(domainAliases, lower) : undefined);
  if (aliasedHost) {
    const aliasNormalized = stripWww(aliasedHost);
    if (
      aliasNormalized &&
      aliasNormalized !== noWww &&
      testNormalizedHostInBloom(rawBytes, aliasNormalized)
    ) {
      return true;
    }
  }

  const aliasedNoWww = noWww !== lower ? getOwnAlias(domainAliases, noWww) : undefined;
  if (aliasedNoWww && aliasedNoWww !== aliasedHost) {
    const aliasNormalized = stripWww(aliasedNoWww);
    if (
      aliasNormalized &&
      aliasNormalized !== noWww &&
      testNormalizedHostInBloom(rawBytes, aliasNormalized)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Deterministic bucket index (0..FEED_BUCKET_COUNT-1) for a host.
 * Strips leading "www." so "hotels.com" and "www.hotels.com" always share a bucket.
 */
export function bucketIndexForHost(host: string): number {
  return fnv1a32(stripWww(host)) % FEED_BUCKET_COUNT;
}

/**
 * Return the deduplicated bucket indices that could contain a merchant for currentHost.
 */
export function getCandidateBucketIndices(
  currentHost: string,
  domainAliases: Record<string, string>
): number[] {
  const lower = currentHost.toLowerCase();
  const noWww = stripWww(lower);
  const indices = [fnv1a32(noWww) % FEED_BUCKET_COUNT];

  const aliasedHost =
    getOwnAlias(domainAliases, currentHost) ??
    (lower !== currentHost ? getOwnAlias(domainAliases, lower) : undefined);
  if (aliasedHost) {
    const aliasIdx = bucketIndexForHost(aliasedHost);
    if (!indices.includes(aliasIdx)) {
      indices.push(aliasIdx);
    }
  }

  const aliasedNoWww = noWww !== lower ? getOwnAlias(domainAliases, noWww) : undefined;
  if (aliasedNoWww && aliasedNoWww !== aliasedHost) {
    const aliasIdx = bucketIndexForHost(aliasedNoWww);
    if (!indices.includes(aliasIdx)) {
      indices.push(aliasIdx);
    }
  }

  return indices;
}

/**
 * Return the deduplicated storage bucket key(s) that could contain a merchant for currentHost.
 */
export function getCandidateBucketKeys(
  currentHost: string,
  domainAliases: Record<string, string>
): string[] {
  return getCandidateBucketIndices(currentHost, domainAliases).map(getFeedBucketKey);
}
