import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  buildBlockyDisableUrl,
  buildBlockyStatusUrl,
  isBlockyBlockingActive,
  normalizeBlockyDuration,
  normalizeBlockyGroups,
  normalizeBlockyUrl,
} from "../src/core/blocky.ts";
import { STORAGE_KEYS } from "../src/config/constants.ts";

describe("normalizeBlockyUrl", () => {
  test("accepts http and https base URLs and strips trailing slashes", () => {
    expect(normalizeBlockyUrl("http://192.168.1.2:4000/")).toBe("http://192.168.1.2:4000");
    expect(normalizeBlockyUrl(" https://blocky.home.arpa ")).toBe("https://blocky.home.arpa");
  });

  test("strips pasted Blocky API suffixes while preserving reverse-proxy subpaths", () => {
    expect(normalizeBlockyUrl("http://192.168.1.2:4000/api/blocking/disable")).toBe(
      "http://192.168.1.2:4000"
    );
    expect(normalizeBlockyUrl("https://dns.example.com/blocky/api/blocking/status/")).toBe(
      "https://dns.example.com/blocky"
    );
    expect(normalizeBlockyUrl("https://dns.example.com/blocky/")).toBe(
      "https://dns.example.com/blocky"
    );
    expect(normalizeBlockyUrl("https://dns.example.com/api")).toBe(
      "https://dns.example.com/api"
    );
    expect(normalizeBlockyUrl("https://dns.example.com/api/api/blocking/status")).toBe(
      "https://dns.example.com/api"
    );
  });

  test("rejects non-http(s), credentials, and invalid URLs", () => {
    expect(normalizeBlockyUrl("")).toBeNull();
    expect(normalizeBlockyUrl("not-a-url")).toBeNull();
    expect(normalizeBlockyUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeBlockyUrl("file:///etc/passwd")).toBeNull();
    expect(normalizeBlockyUrl("http://user:pass@192.168.1.2:4000")).toBeNull();
  });
});

describe("normalizeBlockyDuration", () => {
  test("accepts valid Go durations and empty string for indefinite disable", () => {
    expect(normalizeBlockyDuration("")).toBe("");
    expect(normalizeBlockyDuration("  ")).toBe("");
    expect(normalizeBlockyDuration("5m")).toBe("5m");
    expect(normalizeBlockyDuration("30S")).toBe("30s");
    expect(normalizeBlockyDuration("10m30s")).toBe("10m30s");
    expect(normalizeBlockyDuration("1h")).toBe("1h");
  });

  test("rejects invalid or zero-only durations", () => {
    expect(normalizeBlockyDuration("0s")).toBeNull();
    expect(normalizeBlockyDuration("0m0s")).toBeNull();
    expect(normalizeBlockyDuration("5")).toBeNull();
    expect(normalizeBlockyDuration("-5m")).toBeNull();
    expect(normalizeBlockyDuration("5 minutes")).toBeNull();
  });
});

describe("normalizeBlockyGroups", () => {
  test("trims group names and removes empty entries", () => {
    expect(normalizeBlockyGroups(" ads , tracking , , malware ")).toBe("ads,tracking,malware");
    expect(normalizeBlockyGroups(" , ")).toBe("");
  });
});

describe("buildBlockyDisableUrl", () => {
  test("builds GET /api/blocking/disable with optional duration and groups", () => {
    expect(buildBlockyDisableUrl("http://192.168.1.2:4000", "5m")).toBe(
      "http://192.168.1.2:4000/api/blocking/disable?duration=5m"
    );
    expect(buildBlockyDisableUrl("http://192.168.1.2:4000", "")).toBe(
      "http://192.168.1.2:4000/api/blocking/disable"
    );
    expect(
      buildBlockyDisableUrl("https://dns.example.com/blocky/", "10m", "ads, tracking")
    ).toBe("https://dns.example.com/blocky/api/blocking/disable?duration=10m&groups=ads%2Ctracking");
  });

  test("returns null for invalid base URL or duration", () => {
    expect(buildBlockyDisableUrl("ftp://blocky.local", "5m")).toBeNull();
    expect(buildBlockyDisableUrl("http://192.168.1.2:4000", "invalid")).toBeNull();
  });
});

describe("buildBlockyStatusUrl", () => {
  test("builds GET /api/blocking/status from canonical base URL without stripping /api reverse-proxy prefix", () => {
    expect(buildBlockyStatusUrl("http://192.168.1.2:4000/")).toBe(
      "http://192.168.1.2:4000/api/blocking/status"
    );
    expect(buildBlockyStatusUrl("https://dns.example.com/blocky/")).toBe(
      "https://dns.example.com/blocky/api/blocking/status"
    );
    expect(buildBlockyStatusUrl("https://dns.example.com/api")).toBe(
      "https://dns.example.com/api/api/blocking/status"
    );
    expect(buildBlockyDisableUrl("https://dns.example.com/api", "5m")).toBe(
      "https://dns.example.com/api/api/blocking/disable?duration=5m"
    );
    expect(buildBlockyStatusUrl("not-a-url")).toBeNull();
  });
});

describe("isBlockyBlockingActive", () => {
  test("reports active when Blocky blocking is enabled", () => {
    expect(isBlockyBlockingActive({ enabled: true })).toBe(true);
    expect(isBlockyBlockingActive({ enabled: true }, "ads")).toBe(true);
  });

  test("reports inactive when Blocky blocking is disabled globally", () => {
    expect(isBlockyBlockingActive({ enabled: false, autoEnableInSec: 299 })).toBe(false);
    expect(
      isBlockyBlockingActive({ enabled: false, autoEnableInSec: 299, disabledGroups: ["ads"] })
    ).toBe(false);
  });

  test("checks configured groups against disabledGroups when partially disabled", () => {
    expect(
      isBlockyBlockingActive({ enabled: false, disabledGroups: ["ads", "tracking"] }, "ads")
    ).toBe(false);
    expect(
      isBlockyBlockingActive({ enabled: false, disabledGroups: ["kids"] }, "ads")
    ).toBe(true);
  });
});

test("background.js reads Blocky settings from storage instead of trusting message.url", () => {
  const source = readFileSync(new URL("../background.js", import.meta.url), "utf8");
  expect(source).toContain(`url: "${STORAGE_KEYS.blockyUrl}"`);
  expect(source).toContain(`duration: "${STORAGE_KEYS.blockyDuration}"`);
  expect(source).toContain(`groups: "${STORAGE_KEYS.blockyGroups}"`);
  expect(source).toContain('message.type === "disableBlocky"');
  expect(source).toContain('message.type === "getBlockyStatus"');
});
