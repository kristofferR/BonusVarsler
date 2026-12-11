import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { compactCSS } from "../scripts/bundle.ts";
import {
  normalizeCashbackDescription,
  resolveSpennOfferClickthroughUrl,
} from "../scripts/scrape-feeds.ts";
import { SERVICES_FALLBACK } from "../src/config/services.ts";
import { SETTINGS_ICON_URI } from "../src/ui/components/icons.ts";
import { resolveClickthroughUrl } from "../src/ui/utils/clickthrough.ts";

const ROOT = path.resolve(import.meta.dir, "..");

const SERVICE_ICON_FILES = [
  "icons/icon-64.png",
  "icons/icon-64-dnb.png",
  "icons/icon-64-lofavor.png",
  "icons/icon-64-logbuy.png",
  "icons/icon-64-naf.png",
  "icons/icon-64-obos.png",
  "icons/icon-64-opra.png",
  "icons/icon-64-remember.png",
  "icons/icon-64-sas.png",
  "icons/icon-64-spareborsen.png",
  "icons/icon-64-spenn.png",
];

const ORIGINAL_SETTINGS_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';

function listZipEntries(zipPath: string): string[] {
  const out = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" });
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function readZipEntry(zipPath: string, entry: string): string {
  return execFileSync("unzip", ["-p", zipPath, entry], { encoding: "utf8" });
}

function parsePngChunks(buffer: Buffer): Array<{ type: string; data: Buffer }> {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(buffer.subarray(0, 8).equals(signature)).toBe(true);

  const chunks: Array<{ type: string; data: Buffer }> = [];
  let offset = 8;
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    chunks.push({ type, data });
    offset += 12 + length;
  }
  return chunks;
}

describe("compactCSS", () => {
  test("strips comments and excess whitespace while preserving strings, calc(), @media, and data URLs", () => {
    const input = `
      /* Header comment */
      .action-btn.adblock::before {
        content: "⚠ "; /* trailing comment */
      }
      .note::after {
        content: "keep /* not a comment */ and \\"quotes\\"";
      }
      .container {
        max-width: calc(100vw - 40px);
        flex: 0 0 calc(50% - 4px);
        border: 1px/*separator*/solid #ccc;
        background: url(data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E/*keep*/%3C%2Fsvg%3E);
        mask-image: url("data:image/png;base64,abc /* keep */ def");
      }
      @media screen and (min-width: 500px) and (max-width: 700px) {
        :host(.tbvl-dark) .settings-btn {
          transform: translateY(-50%) rotate(0deg);
        }
        .parent :hover {
          opacity: 1;
        }
      }
    `;

    const compacted = compactCSS(input);
    expect(compacted).not.toContain("Header comment");
    expect(compacted).not.toContain("trailing comment");
    expect(compacted).toContain('content:"⚠ "');
    expect(compacted).toContain('content:"keep /* not a comment */ and \\"quotes\\""');
    expect(compacted).toContain("max-width:calc(100vw - 40px)");
    expect(compacted).toContain("flex:0 0 calc(50% - 4px)");
    expect(compacted).toContain("border:1px solid #ccc");
    expect(compacted).toContain(
      "background:url(data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E/*keep*/%3C%2Fsvg%3E)"
    );
    expect(compacted).toContain('mask-image:url("data:image/png;base64,abc /* keep */ def")');
    expect(compacted).toContain("@media screen and (min-width:500px) and (max-width:700px){");
    expect(compacted).toContain(":host(.tbvl-dark) .settings-btn{");
    expect(compacted).toContain("transform:translateY(-50%) rotate(0deg)");
    expect(compacted).toContain(".parent :hover{opacity:1}");
    // Block comments must not introduce descendant spaces before pseudo-classes,
    // while still preventing adjacent ident tokens from fusing.
    expect(compactCSS(".foo/**/:hover { border: 1px solid/**/red; }")).toBe(
      ".foo:hover{border:1px solid red}"
    );
  });

  test("compacts all project stylesheets cleanly without losing critical syntax", () => {
    const cssFiles = ["base.css", "notification.css", "reminder.css", "service-selector.css"];
    let rawTotal = 0;
    let compactTotal = 0;
    const outputs: Record<string, string> = {};

    for (const file of cssFiles) {
      const raw = fs.readFileSync(path.join(ROOT, "src", "ui", "styles", file), "utf8");
      const out = compactCSS(raw);
      rawTotal += Buffer.byteLength(raw);
      compactTotal += Buffer.byteLength(out);
      outputs[file] = out;

      // Balanced braces and no stray comment markers
      const opens = (out.match(/\{/g) ?? []).length;
      const closes = (out.match(/\}/g) ?? []).length;
      expect(opens).toBe(closes);
      expect(out).not.toContain("/*");
    }

    expect(compactTotal).toBeLessThan(rawTotal);
    expect(outputs["base.css"]).toContain("max-width:calc(100vw - 40px)");
    expect(outputs["base.css"]).toContain("@media (prefers-color-scheme:dark){");
    expect(outputs["notification.css"]).toContain('content:"⚠ "');
    expect(outputs["notification.css"]).toContain("flex:0 0 calc(50% - 4px)");
    expect(outputs["notification.css"]).toContain("@media (max-width:700px){");
  });
});

describe("SETTINGS_ICON_URI and optimized service icons", () => {
  test("SETTINGS_ICON_URI is pre-encoded and byte-identical to runtime encodeURIComponent", () => {
    const expected = "data:image/svg+xml," + encodeURIComponent(ORIGINAL_SETTINGS_SVG);
    expect(SETTINGS_ICON_URI).toBe(expected);

    const iconsSource = fs.readFileSync(
      path.join(ROOT, "src", "ui", "components", "icons.ts"),
      "utf8"
    );
    expect(iconsSource).not.toContain("encodeURIComponent");
  });

  test("all 11 64px service icons are valid indexed PNGs with smooth multi-level tRNS alpha and no metadata bloat", () => {
    const junkChunks = new Set(["tEXt", "iTXt", "zTXt", "tIME", "pHYs", "bKGD", "cHRM"]);

    for (const relPath of SERVICE_ICON_FILES) {
      const buf = fs.readFileSync(path.join(ROOT, relPath));
      const chunks = parsePngChunks(buf);
      const types = chunks.map((c) => c.type);

      const ihdr = chunks.find((c) => c.type === "IHDR");
      expect(ihdr).toBeDefined();
      const width = ihdr!.data.readUInt32BE(0);
      const height = ihdr!.data.readUInt32BE(4);
      const colorType = ihdr!.data.readUInt8(9);
      expect(width).toBe(64);
      expect(height).toBe(64);
      expect(colorType).toBe(3); // Indexed-color palette PNG

      const trns = chunks.find((c) => c.type === "tRNS");
      expect(trns).toBeDefined();
      // Multi-level 8-bit alpha entries (not 1-bit transparency!)
      const uniqueAlphas = new Set(trns!.data);
      expect(uniqueAlphas.size).toBeGreaterThanOrEqual(20);

      for (const t of types) {
        expect(junkChunks.has(t)).toBe(false);
      }
    }
  });
});

describe("scraper feed hygiene", () => {
  test("normalizes excess Trumf cashbackDescription whitespace", () => {
    expect(normalizeCashbackDescription("Opptil            \n\t            4,6 %")).toBe(
      "Opptil 4,6 %"
    );
    expect(normalizeCashbackDescription("  5,5 %  ")).toBe("5,5 %");
  });

  test("omits redundant Spenn clickthroughUrl matching service template while keeping overrides", () => {
    const spenn = SERVICES_FALLBACK.spenn!;
    const storeId = "39d24592-869a-4c88-918e-167d67f26215";
    const templateUrl = spenn.clickthroughUrl;
    const redundantUrl = templateUrl.replace("{urlName}", storeId);
    const customUrl = `https://spenn.refunder.com/click?site=custom&store=${storeId}&spennId={spennId}`;

    expect(resolveSpennOfferClickthroughUrl(redundantUrl, storeId, templateUrl)).toBeUndefined();
    expect(resolveSpennOfferClickthroughUrl(customUrl, storeId, templateUrl)).toBe(customUrl);
    expect(resolveSpennOfferClickthroughUrl(undefined, storeId, templateUrl)).toBeUndefined();

    // Verify runtime fallback still resolves identically when offer clickthroughUrl is omitted
    expect(resolveClickthroughUrl(undefined, spenn, storeId)).toBe(
      resolveClickthroughUrl(redundantUrl, spenn, storeId)
    );
  });
});

describe("manifest, AMO notes, and extension packaging", () => {
  test("manifest.json exposes content-ui.js without Firefox-incompatible use_dynamic_url", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
    const war = manifest.web_accessible_resources?.[0];
    expect(war?.resources).toContain("_locales/*/*.json");
    expect(war?.resources).toContain("content-ui.js");
    expect(war?.use_dynamic_url).toBeUndefined();
    expect(manifest.browser_specific_settings?.gecko?.strict_min_version).toBe("146.0");
  });

  test("publish-amo.ts APPROVAL_NOTES documents both content.js and content-ui.js", () => {
    const publishAmo = fs.readFileSync(path.join(ROOT, "scripts", "publish-amo.ts"), "utf8");
    expect(publishAmo).toContain("content.js and content-ui.js are bundled (not minified)");
    expect(publishAmo).toContain("bun install && bun run build:src");
  });

  test("build.js --skip-scrape creates clean compact XPI and Chrome ZIP and bundles content-ui.js when present", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bonusvarsler-pkg-test-"));
    try {
      // Copy minimal build workspace so running build.js never dirties the repo
      const copyItems = [
        "build.js",
        "manifest.json",
        "package.json",
        "tsconfig.json",
        "background.js",
        "options.html",
        "options.js",
        "options.css",
        "icon.png",
        "sitelist.json",
        "scripts",
        "src",
        "icons",
        "_locales",
        "data",
      ];
      for (const item of copyItems) {
        fs.cpSync(path.join(ROOT, item), path.join(tmpDir, item), { recursive: true });
      }
      fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(tmpDir, "node_modules"), "dir");

      execFileSync("bun", ["run", "build.js", "--skip-scrape"], {
        cwd: tmpDir,
        stdio: "pipe",
      });

      const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, "manifest.json"), "utf8"));
      const xpiPath = path.join(tmpDir, "dist", `bonusvarsler-${manifest.version}.xpi`);
      const zipPath = path.join(tmpDir, "dist", `bonusvarsler-${manifest.version}-chrome.zip`);

      expect(fs.existsSync(xpiPath)).toBe(true);
      expect(fs.existsSync(zipPath)).toBe(true);

      // Verify content-ui.js is a single self-contained unminified ESM bundle exporting runExtensionUI
      const contentUi = fs.readFileSync(path.join(tmpDir, "content-ui.js"), "utf8");
      expect(contentUi).not.toMatch(/^\s*import\s+/m);
      expect(contentUi).toMatch(/export\s*\{[^}]*\brunExtensionUI\b[^}]*\}/);
      expect(contentUi.split("\n").length).toBeGreaterThan(5);

      for (const [label, archivePath] of [
        ["firefox", xpiPath],
        ["chrome", zipPath],
      ] as const) {
        const entries = listZipEntries(archivePath);

        expect(entries).toContain("content.js");
        expect(entries).toContain("content-ui.js");
        expect(entries).toContain("data/sitelist.json");
        expect(entries).not.toContain("icon.png");
        expect(entries).not.toContain("data/services.json");
        expect(entries.some((e) => e.startsWith("data/") && e.endsWith("-domains.json"))).toBe(
          false
        );

        // data/sitelist.json must be compact valid JSON
        const packagedSitelist = readZipEntry(archivePath, "data/sitelist.json");
        const parsedSitelist = JSON.parse(packagedSitelist);
        expect(Object.keys(parsedSitelist.merchants).length).toBeGreaterThan(100);
        expect(packagedSitelist).toBe(JSON.stringify(parsedSitelist));
        expect(packagedSitelist).not.toContain("\n");

        // _locales/*/*.json must be compact valid JSON
        const localeEntries = entries.filter(
          (e) => e.startsWith("_locales/") && e.endsWith("/messages.json")
        );
        expect(localeEntries.length).toBe(6);
        for (const loc of localeEntries) {
          const content = readZipEntry(archivePath, loc);
          const parsed = JSON.parse(content);
          expect(content).toBe(JSON.stringify(parsed));
          expect(content).not.toContain("\n");
        }

        const pkgManifest = JSON.parse(readZipEntry(archivePath, "manifest.json"));
        expect(pkgManifest.web_accessible_resources[0].resources).toContain("content-ui.js");
        expect(pkgManifest.web_accessible_resources[0].use_dynamic_url).toBeUndefined();
        if (label === "firefox") {
          expect(pkgManifest.background.scripts).toEqual(["background.js"]);
          expect(pkgManifest.browser_specific_settings?.gecko?.id).toBeDefined();
        } else {
          expect(pkgManifest.background.service_worker).toBe("background.js");
          expect(pkgManifest.browser_specific_settings).toBeUndefined();
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
