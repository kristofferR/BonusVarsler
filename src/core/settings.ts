/**
 * Settings management
 * Handles theme, position, hidden sites, and enabled services
 */

import type { StorageAdapter } from "../storage/types.js";
import { storageGetMany } from "../storage/types.js";
import type { Position, Theme } from "../config/constants.js";
import {
  SETTINGS_STORAGE_KEYS,
  STORAGE_KEYS,
  LEGACY_KEYS,
  CURRENT_VERSION,
  DEFAULT_POSITION,
  DEFAULT_THEME,
} from "../config/constants.js";
export { SETTINGS_STORAGE_KEYS };
import { getDefaultEnabledServices } from "../config/services.js";
import { DEFAULT_BLOCKY_DURATION } from "./blocky.js";

// Maximum number of site-specific positions to store (to prevent unbounded growth)
const MAX_SITE_POSITIONS = 100;

export interface SettingsCache {
  hiddenSites: Set<string>;
  blacklistedSites: Set<string>;
  theme: Theme;
  startMinimized: boolean;
  adblockDetection: boolean;
  position: Position;
  sitePositions: Record<string, Position>;
  enabledServices: string[] | null;
  setupComplete: boolean;
  setupShowCount: number;
  spennId: string | null;
  language: string;
  blockyUrl: string | null;
  blockyDuration: string;
  blockyGroups: string;
}

export function createDefaultSettings(): SettingsCache {
  return {
    hiddenSites: new Set(),
    blacklistedSites: new Set(),
    theme: DEFAULT_THEME,
    startMinimized: true,
    adblockDetection: true,
    position: DEFAULT_POSITION,
    sitePositions: {},
    enabledServices: null,
    setupComplete: false,
    setupShowCount: 0,
    spennId: null,
    language: "no",
    blockyUrl: null,
    blockyDuration: DEFAULT_BLOCKY_DURATION,
    blockyGroups: "",
  };
}

/**
 * Settings manager class
 */
export class Settings {
  private cache: SettingsCache;
  private storage: StorageAdapter;
  private currentHost: string;

  constructor(storage: StorageAdapter, currentHost: string) {
    this.cache = createDefaultSettings();
    this.storage = storage;
    this.currentHost = currentHost;
  }

  /**
   * Run version-based migrations.
   * Skips storage read entirely when preloadedVersion already matches CURRENT_VERSION.
   * Returns true if a migration was executed.
   */
  async runMigrations(preloadedVersion?: string | null): Promise<boolean> {
    if (preloadedVersion === CURRENT_VERSION) {
      return false;
    }

    try {
      // Always re-read version before clearing cache when the snapshot looked old/missing,
      // so a tab that passed Stage 1 before another tab migrated does not clear the new feed.
      const storedVersion = await this.storage.get<string | null>(STORAGE_KEYS.version, null);

      if (storedVersion !== CURRENT_VERSION) {
        // Check if this is a legacy user upgrading (single batched read)
        const legacyData = await storageGetMany(this.storage, [
          STORAGE_KEYS.enabledServices,
          LEGACY_KEYS.feedData_v3,
          LEGACY_KEYS.feedTime_v3,
          LEGACY_KEYS.feedData_v4,
          LEGACY_KEYS.feedTime_v4,
        ]);
        const existingEnabledServices =
          (legacyData[STORAGE_KEYS.enabledServices] as string[] | null | undefined) ?? null;
        const legacyFeedData = legacyData[LEGACY_KEYS.feedData_v3] ?? null;
        const legacyFeedTime = legacyData[LEGACY_KEYS.feedTime_v3] ?? null;
        const legacyFeedDataV4 = legacyData[LEGACY_KEYS.feedData_v4] ?? null;
        const legacyFeedTimeV4 = legacyData[LEGACY_KEYS.feedTime_v4] ?? null;
        const isLegacyUser =
          existingEnabledServices === null &&
          (legacyFeedData !== null ||
            legacyFeedTime !== null ||
            legacyFeedDataV4 !== null ||
            legacyFeedTimeV4 !== null);

        // Check if this is an existing user
        const isExistingUser =
          storedVersion !== null || existingEnabledServices !== null || isLegacyUser;

        // Remove all cache-related keys (in the extension, through the worker's serialized
        // writer so a concurrent refresh can't revive them), then legacy keys (v3 and v4)
        await this.storage.clearFeedCache();
        await this.storage.remove([
          LEGACY_KEYS.feedData_v3,
          LEGACY_KEYS.feedTime_v3,
          LEGACY_KEYS.hostIndex_v3,
          LEGACY_KEYS.feedData_v4,
          LEGACY_KEYS.feedTime_v4,
          LEGACY_KEYS.hostIndex_v4,
          STORAGE_KEYS.reminderShown,
        ]);

        if (this.storage.setMany) {
          const updates: Record<string, unknown> = {
            [STORAGE_KEYS.version]: CURRENT_VERSION,
          };
          if (isLegacyUser) {
            updates[STORAGE_KEYS.enabledServices] = ["trumf"];
          }
          if (isExistingUser) {
            updates[STORAGE_KEYS.setupComplete] = true;
          }
          await this.storage.setMany(updates);
        } else {
          // Non-atomic adapters (e.g. GMStorage): persist settings before publishing version
          if (isLegacyUser) {
            await this.storage.set(STORAGE_KEYS.enabledServices, ["trumf"]);
          }
          if (isExistingUser) {
            await this.storage.set(STORAGE_KEYS.setupComplete, true);
          }
          await this.storage.set(STORAGE_KEYS.version, CURRENT_VERSION);
        }

        console.log("[BonusVarsler] Migrated to version", CURRENT_VERSION);
        return true;
      }
    } catch (err) {
      // Migration failed - log error but continue anyway to not block the user
      console.error("[BonusVarsler] Settings migration failed:", err);
    }

    return false;
  }

  /**
   * Load all settings from storage in a single batched read (reusing preloaded keys when provided)
   */
  async load(preloaded?: Record<string, unknown>): Promise<void> {
    let source: Record<string, unknown> | undefined = preloaded;

    if (source === undefined) {
      // Standalone call: fetch version and all settings keys in ONE batched IPC
      const initial = await storageGetMany(this.storage, [
        STORAGE_KEYS.version,
        ...SETTINGS_STORAGE_KEYS,
      ]);
      const preloadedVersion =
        (initial[STORAGE_KEYS.version] as string | null | undefined) ?? null;
      const migrated = await this.runMigrations(preloadedVersion);
      if (!migrated && preloadedVersion === CURRENT_VERSION) {
        source = {};
        for (const key of SETTINGS_STORAGE_KEYS) {
          source[key] = initial[key];
        }
      }
    } else {
      const hasPreloadedVersion = STORAGE_KEYS.version in source;
      const preloadedVersion = hasPreloadedVersion
        ? ((source[STORAGE_KEYS.version] as string | null | undefined) ?? null)
        : undefined;
      const migrated = await this.runMigrations(preloadedVersion);
      if (migrated || preloadedVersion !== CURRENT_VERSION) {
        // Re-read fresh post-migration settings instead of stale preloaded values
        source = undefined;
      }
    }

    const missingKeys: string[] = [];
    for (const key of SETTINGS_STORAGE_KEYS) {
      if (!source || !(key in source)) {
        missingKeys.push(key);
      }
    }

    const fetched = missingKeys.length > 0 ? await storageGetMany(this.storage, missingKeys) : {};
    const read = <T>(key: string, defaultValue: T): T => {
      if (source && key in source) {
        return source[key] !== undefined ? (source[key] as T) : defaultValue;
      }
      return fetched[key] !== undefined ? (fetched[key] as T) : defaultValue;
    };

    const hiddenSitesArray = read<unknown>(STORAGE_KEYS.hiddenSites, []);
    this.cache.hiddenSites = new Set(
      Array.isArray(hiddenSitesArray) ? (hiddenSitesArray as string[]) : []
    );

    const blacklistedSitesArray = read<unknown>(STORAGE_KEYS.blacklistedSites, []);
    this.cache.blacklistedSites = new Set(
      Array.isArray(blacklistedSitesArray) ? (blacklistedSitesArray as string[]) : []
    );

    this.cache.theme = read<Theme | null>(STORAGE_KEYS.theme, DEFAULT_THEME) ?? DEFAULT_THEME;

    const rawStartMinimized = read<unknown>(STORAGE_KEYS.startMinimized, true);
    this.cache.startMinimized = typeof rawStartMinimized === "boolean" ? rawStartMinimized : true;

    // Only an explicit false turns the check off
    this.cache.adblockDetection = read<unknown>(STORAGE_KEYS.adblockDetection, true) !== false;

    this.cache.position =
      read<Position | null>(STORAGE_KEYS.position, DEFAULT_POSITION) ?? DEFAULT_POSITION;

    const rawSitePositions = read<unknown>(STORAGE_KEYS.sitePositions, {});
    this.cache.sitePositions =
      rawSitePositions !== null &&
      typeof rawSitePositions === "object" &&
      !Array.isArray(rawSitePositions)
        ? (rawSitePositions as Record<string, Position>)
        : {};

    const storedServices = read<unknown>(STORAGE_KEYS.enabledServices, null);
    this.cache.enabledServices = Array.isArray(storedServices)
      ? (storedServices as string[])
      : null;

    this.cache.setupComplete = read<unknown>(STORAGE_KEYS.setupComplete, false) === true;

    const rawSetupShowCount = read<unknown>(STORAGE_KEYS.setupShowCount, 0);
    this.cache.setupShowCount = typeof rawSetupShowCount === "number" ? rawSetupShowCount : 0;

    const rawSpennId = read<unknown>(STORAGE_KEYS.spennId, null);
    this.cache.spennId = typeof rawSpennId === "string" ? rawSpennId : null;

    const rawLanguage = read<unknown>(STORAGE_KEYS.language, "no");
    this.cache.language =
      typeof rawLanguage === "string" && rawLanguage.length > 0 ? rawLanguage : "no";

    const rawBlockyUrl = read<unknown>(STORAGE_KEYS.blockyUrl, null);
    this.cache.blockyUrl = typeof rawBlockyUrl === "string" ? rawBlockyUrl : null;

    const rawBlockyDuration = read<unknown>(STORAGE_KEYS.blockyDuration, DEFAULT_BLOCKY_DURATION);
    this.cache.blockyDuration =
      typeof rawBlockyDuration === "string" ? rawBlockyDuration : DEFAULT_BLOCKY_DURATION;

    const rawBlockyGroups = read<unknown>(STORAGE_KEYS.blockyGroups, "");
    this.cache.blockyGroups = typeof rawBlockyGroups === "string" ? rawBlockyGroups : "";
  }

  // ==================
  // Hidden Sites
  // ==================

  getHiddenSites(): Set<string> {
    return this.cache.hiddenSites;
  }

  isSiteHidden(host: string): boolean {
    const normalized = this.normalizeHost(host);
    return this.cache.hiddenSites.has(normalized);
  }

  async hideSite(host: string): Promise<void> {
    const normalized = this.normalizeHost(host);
    if (!this.cache.hiddenSites.has(normalized)) {
      this.cache.hiddenSites.add(normalized);
      await this.storage.set(STORAGE_KEYS.hiddenSites, [...this.cache.hiddenSites]);
    }
  }

  async resetHiddenSites(): Promise<void> {
    this.cache.hiddenSites = new Set();
    await this.storage.set(STORAGE_KEYS.hiddenSites, []);
  }

  // ==================
  // Blacklisted Sites
  // ==================

  private normalizeHost(host: string): string {
    let h = host.trim().toLowerCase();
    if (h.startsWith("www.")) {
      h = h.slice(4);
    }
    // Strip leading/trailing dots
    h = h.replace(/^\.+|\.+$/g, "");
    return h;
  }

  getBlacklistedSites(): Set<string> {
    return this.cache.blacklistedSites;
  }

  isSiteBlacklisted(host: string): boolean {
    return this.cache.blacklistedSites.has(this.normalizeHost(host));
  }

  async blacklistSite(host: string): Promise<void> {
    const normalized = this.normalizeHost(host);
    if (!this.cache.blacklistedSites.has(normalized)) {
      this.cache.blacklistedSites.add(normalized);
      await this.storage.set(STORAGE_KEYS.blacklistedSites, [...this.cache.blacklistedSites]);
    }
  }

  async unblacklistSite(host: string): Promise<void> {
    const normalized = this.normalizeHost(host);
    if (this.cache.blacklistedSites.has(normalized)) {
      this.cache.blacklistedSites.delete(normalized);
      await this.storage.set(STORAGE_KEYS.blacklistedSites, [...this.cache.blacklistedSites]);
    }
  }

  async resetBlacklistedSites(): Promise<void> {
    this.cache.blacklistedSites = new Set();
    await this.storage.set(STORAGE_KEYS.blacklistedSites, []);
  }

  // ==================
  // Theme
  // ==================

  getTheme(): Theme {
    return this.cache.theme;
  }

  async setTheme(theme: Theme): Promise<void> {
    this.cache.theme = theme;
    await this.storage.set(STORAGE_KEYS.theme, theme);
  }

  // ==================
  // Start Minimized
  // ==================

  getStartMinimized(): boolean {
    return this.cache.startMinimized;
  }

  async setStartMinimized(value: boolean): Promise<void> {
    this.cache.startMinimized = value;
    await this.storage.set(STORAGE_KEYS.startMinimized, value);
  }

  // ==================
  // Adblock Detection
  // ==================

  getAdblockDetection(): boolean {
    return this.cache.adblockDetection;
  }

  async setAdblockDetection(value: boolean): Promise<void> {
    this.cache.adblockDetection = value;
    await this.storage.set(STORAGE_KEYS.adblockDetection, value);
  }

  // ==================
  // Position
  // ==================

  getPosition(): Position {
    // Check for site-specific override first
    return this.cache.sitePositions[this.currentHost] || this.cache.position;
  }

  getDefaultPosition(): Position {
    return this.cache.position;
  }

  async setDefaultPosition(position: Position): Promise<void> {
    this.cache.position = position;
    await this.storage.set(STORAGE_KEYS.position, position);
  }

  async setPositionForSite(position: Position): Promise<void> {
    this.cache.sitePositions[this.currentHost] = position;

    // Evict oldest entries if over limit
    const hosts = Object.keys(this.cache.sitePositions);
    if (hosts.length > MAX_SITE_POSITIONS) {
      // Remove oldest entries (first in object order) to get back under limit
      const toRemove = hosts.slice(0, hosts.length - MAX_SITE_POSITIONS);
      for (const host of toRemove) {
        delete this.cache.sitePositions[host];
      }
    }

    await this.storage.set(STORAGE_KEYS.sitePositions, this.cache.sitePositions);
  }

  // ==================
  // Enabled Services
  // ==================

  getEnabledServices(): string[] {
    return this.cache.enabledServices || getDefaultEnabledServices();
  }

  isServiceEnabled(serviceId: string): boolean {
    return this.getEnabledServices().includes(serviceId);
  }

  async setServiceEnabled(serviceId: string, enabled: boolean): Promise<void> {
    const current = this.getEnabledServices();
    let updated: string[];

    if (enabled && !current.includes(serviceId)) {
      updated = [...current, serviceId];
    } else if (!enabled && current.includes(serviceId)) {
      updated = current.filter((s) => s !== serviceId);
    } else {
      return; // No change
    }

    this.cache.enabledServices = updated;
    await this.storage.set(STORAGE_KEYS.enabledServices, updated);
  }

  /**
   * Update the in-memory selection without writing storage (e.g. to adopt a selection another
   * tab persisted, or roll back after a failed write without clobbering that tab's save).
   */
  cacheEnabledServices(services: string[] | null): void {
    this.cache.enabledServices = services;
  }

  async setEnabledServices(services: string[]): Promise<void> {
    this.cache.enabledServices = services;
    await this.storage.set(STORAGE_KEYS.enabledServices, services);
  }

  // ==================
  // Setup Complete
  // ==================

  isSetupComplete(): boolean {
    return this.cache.setupComplete;
  }

  getSetupShowCount(): number {
    return this.cache.setupShowCount;
  }

  async setSetupComplete(complete: boolean): Promise<void> {
    this.cache.setupComplete = complete;
    await this.storage.set(STORAGE_KEYS.setupComplete, complete);
  }

  /**
   * Verify that first-run setup state was actually persisted to storage.
   * Used to detect silent GM storage failures in userscript environments.
   */
  async verifySetupSelection(expectedServices: string[]): Promise<boolean> {
    try {
      const data = await storageGetMany(this.storage, [
        STORAGE_KEYS.setupComplete,
        STORAGE_KEYS.enabledServices,
      ]);
      const persistedSetupComplete = data[STORAGE_KEYS.setupComplete] === true;
      const persistedServices = Array.isArray(data[STORAGE_KEYS.enabledServices])
        ? (data[STORAGE_KEYS.enabledServices] as string[])
        : null;

      if (!persistedSetupComplete || !persistedServices) {
        return false;
      }

      const normalizeServices = (services: string[]): string[] =>
        [...new Set(services)].sort((a, b) => a.localeCompare(b));

      const actual = normalizeServices(persistedServices);
      const expected = normalizeServices(expectedServices);

      return (
        actual.length === expected.length &&
        actual.every((serviceId, index) => serviceId === expected[index])
      );
    } catch {
      return false;
    }
  }

  async incrementSetupShowCount(): Promise<void> {
    this.cache.setupShowCount++;
    await this.storage.set(STORAGE_KEYS.setupShowCount, this.cache.setupShowCount);
  }

  // ==================
  // Language
  // ==================

  getLanguage(): string {
    return this.cache.language;
  }

  // ==================
  // SpennID
  // ==================

  getSpennId(): string | null {
    return this.cache.spennId;
  }

  /** Store a validated SpennID, or null to forget it. */
  async setSpennId(spennId: string | null): Promise<void> {
    this.cache.spennId = spennId;
    if (spennId) {
      await this.storage.set(STORAGE_KEYS.spennId, spennId);
    } else {
      await this.storage.remove([STORAGE_KEYS.spennId]);
    }
  }

  // ==================
  // Blocky DNS
  // ==================

  getBlockyUrl(): string | null {
    return this.cache.blockyUrl;
  }

  /** Store a normalized Blocky base URL, or null to forget it. */
  async setBlockyUrl(url: string | null): Promise<void> {
    if (url) {
      await this.storage.set(STORAGE_KEYS.blockyUrl, url);
    } else {
      await this.storage.remove([STORAGE_KEYS.blockyUrl]);
    }
    this.cache.blockyUrl = url;
  }

  getBlockyDuration(): string {
    return this.cache.blockyDuration;
  }

  async setBlockyDuration(duration: string): Promise<void> {
    await this.storage.set(STORAGE_KEYS.blockyDuration, duration);
    this.cache.blockyDuration = duration;
  }

  getBlockyGroups(): string {
    return this.cache.blockyGroups;
  }

  async setBlockyGroups(groups: string): Promise<void> {
    if (groups) {
      await this.storage.set(STORAGE_KEYS.blockyGroups, groups);
    } else {
      await this.storage.remove([STORAGE_KEYS.blockyGroups]);
    }
    this.cache.blockyGroups = groups;
  }
}
