// BonusVarsler - Options Page

const browser = globalThis.browser || globalThis.chrome;

// Fallback service definitions - canonical source is loaded from feed cache
// These are used when feed is not yet cached.
const SERVICES_FALLBACK = {
  trumf: {
    id: "trumf",
    name: "Trumf",
    color: "#4D4DFF",
    defaultEnabled: true,
  },
  sas: {
    id: "sas",
    name: "SAS EuroBonus",
    color: "#0F1E82",
    defaultEnabled: false,
  },
  remember: {
    id: "remember",
    name: "re:member",
    color: "#f28d00",
    defaultEnabled: false,
  },
  dnb: {
    id: "dnb",
    name: "DNB",
    color: "#007272",
    defaultEnabled: false,
  },
  obos: {
    id: "obos",
    name: "OBOS",
    color: "#0047ba",
    type: "info",
  },
  naf: {
    id: "naf",
    name: "NAF",
    color: "#c9a000",
    type: "info",
  },
  lofavor: {
    id: "lofavor",
    name: "LOfavør",
    color: "#66083c",
    type: "info",
  },
  logbuy: {
    id: "logbuy",
    name: "Visma LogBuy",
    color: "#ee2e24",
  },
  spareborsen: {
    id: "spareborsen",
    name: "Sparebørsen",
    color: "#B8903A",
    defaultEnabled: false,
  },
  opra: {
    id: "opra",
    name: "OPRA",
    color: "#a07a00",
    type: "info",
  },
  spenn: {
    id: "spenn",
    name: "Spenn",
    color: "#E51E4F",
  },
};

// Mutate this registry in place so Object.keys(SERVICES) keeps fallback order.
let SERVICES = { ...SERVICES_FALLBACK };

// Storage keys (keep in sync with src/config/constants.ts)
const KEYS = {
  hiddenSites: "BonusVarsler_HiddenSites",
  blacklistedSites: "BonusVarsler_BlacklistedSites",
  theme: "BonusVarsler_Theme",
  startMinimized: "BonusVarsler_StartMinimized",
  adblockDetection: "BonusVarsler_AdblockDetection",
  position: "BonusVarsler_Position",
  sitePositions: "BonusVarsler_SitePositions",
  feedData: "BonusVarsler_FeedData_v1",
  feedServices: "BonusVarsler_Services_v1",
  language: "BonusVarsler_Language",
  enabledServices: "BonusVarsler_EnabledServices",
  spennId: "BonusVarsler_SpennId",
  blockyUrl: "BonusVarsler_BlockyUrl",
  blockyDuration: "BonusVarsler_BlockyDuration",
  blockyGroups: "BonusVarsler_BlockyGroups",
};

// Messages cache & state
let messages = {};
const messagesByLang = new Map();
let currentLang = "no";
let statusTimeoutId = null;
let languageSwitchSeq = 0;
let servicesRenderSeq = 0;
let servicesEditSeq = 0;
let latestEditedServices = null;

// Load messages for a specific language (memoized per language)
async function loadMessages(lang) {
  if (messagesByLang.has(lang)) {
    return messagesByLang.get(lang);
  }
  try {
    const url = browser.runtime.getURL(`_locales/${lang}/messages.json`);
    const response = await fetch(url);
    if (!response.ok) {
      return {};
    }
    const loaded = await response.json();
    messagesByLang.set(lang, loaded);
    return loaded;
  } catch {
    return {};
  }
}

// i18n helper with placeholder support
function i18n(messageName, substitutions) {
  const entry = messages[messageName];
  if (!entry || !entry.message) {
    return messageName;
  }

  let msg = entry.message;

  // Handle substitutions without per-call RegExp compilation
  if (substitutions !== undefined) {
    const subs = Array.isArray(substitutions) ? substitutions : [substitutions];
    subs.forEach((sub, index) => {
      const replacement = String(sub);
      const placeholder = `$${index + 1}`;
      msg = msg.replace(placeholder, () => replacement);
      // Also handle named placeholders
      if (entry.placeholders) {
        for (const [name, config] of Object.entries(entry.placeholders)) {
          if (config.content === placeholder) {
            msg = msg.replaceAll(`$${name.toUpperCase()}$`, () => replacement);
          }
        }
      }
    });
  }

  return msg;
}

// Translate all elements with data-i18n* attributes in a single DOM pass
function translatePage() {
  const elements = document.querySelectorAll(
    "[data-i18n], [data-i18n-title], [data-i18n-aria], [data-i18n-placeholder]"
  );

  elements.forEach((el) => {
    const textKey = el.getAttribute("data-i18n");
    if (textKey) {
      const message = i18n(textKey);
      if (message && message !== textKey) {
        el.textContent = message;
      }
    }

    const titleKey = el.getAttribute("data-i18n-title");
    if (titleKey) {
      const message = i18n(titleKey);
      if (message && message !== titleKey) {
        el.title = message;
      }
    }

    const ariaKey = el.getAttribute("data-i18n-aria");
    if (ariaKey) {
      const message = i18n(ariaKey);
      if (message && message !== ariaKey) {
        el.setAttribute("aria-label", message);
      }
    }

    const placeholderKey = el.getAttribute("data-i18n-placeholder");
    if (placeholderKey) {
      const message = i18n(placeholderKey);
      if (message && message !== placeholderKey) {
        el.placeholder = message;
      }
    }
  });

  // Update page title
  document.title = i18n("optionsTitle");
}

// Get multiple values from storage in a single IPC
async function getValues(keys) {
  try {
    return (await browser.storage.local.get(keys)) || {};
  } catch {
    return {};
  }
}

// Get value from storage
async function getValue(key, defaultValue) {
  try {
    const result = await browser.storage.local.get(key);
    return result[key] !== undefined ? result[key] : defaultValue;
  } catch {
    return defaultValue;
  }
}

// Set value in storage
async function setValue(key, value) {
  try {
    await browser.storage.local.set({ [key]: value });
  } catch {
    console.error("Failed to save setting:", key);
  }
}

// Show status message
function showStatus(message) {
  let statusEl = document.querySelector(".status-message");
  if (!statusEl) {
    statusEl = document.createElement("div");
    statusEl.className = "status-message";
    document.body.appendChild(statusEl);
  }
  statusEl.textContent = message;
  statusEl.classList.add("visible");
  if (statusTimeoutId !== null) {
    clearTimeout(statusTimeoutId);
  }
  statusTimeoutId = setTimeout(() => {
    statusEl.classList.remove("visible");
    statusTimeoutId = null;
  }, 2000);
}

/**
 * Wire up language selection buttons and apply the selected language to the UI.
 *
 * Attaches click handlers to buttons under `#language-buttons .theme-btn`. When a different
 * language is chosen, the selection is persisted to storage, `currentLang` and `messages`
 * are updated, the page is retranslated, the services UI is reinitialized, and a save status
 * message is shown. Clicks that select the already-active language are ignored.
 */
function initLanguage() {
  const buttons = document.querySelectorAll("#language-buttons .theme-btn");

  buttons.forEach((btn) => {
    if (btn.dataset.lang === currentLang) {
      btn.classList.add("active");
    }

    btn.addEventListener("click", async () => {
      const newLang = btn.dataset.lang;
      if (newLang === currentLang) return;

      const switchSeq = ++languageSwitchSeq;
      buttons.forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      currentLang = newLang;

      await setValue(KEYS.language, newLang);
      const nextMessages = await loadMessages(newLang);
      if (switchSeq !== languageSwitchSeq) return;

      messages = nextMessages;
      translatePage();
      await initServices();
      if (switchSeq !== languageSwitchSeq) return;

      showStatus(i18n("languageSaved"));
    });
  });
}

// Initialize theme buttons
function initTheme(initialTheme) {
  const currentTheme = initialTheme !== undefined ? initialTheme : "light";
  const buttons = document.querySelectorAll("#theme-buttons .theme-btn");

  buttons.forEach((btn) => {
    if (btn.dataset.theme === currentTheme) {
      btn.classList.add("active");
    }

    btn.addEventListener("click", async () => {
      buttons.forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      await setValue(KEYS.theme, btn.dataset.theme);
      showStatus(i18n("themeSaved"));
    });
  });
}

// Initialize start minimized toggle
function initStartMinimized(initialStartMinimized) {
  const startMinimized =
    initialStartMinimized !== undefined ? Boolean(initialStartMinimized) : true;
  const toggle = document.getElementById("start-minimized");

  if (startMinimized) {
    toggle.classList.add("active");
  }

  toggle.addEventListener("click", async () => {
    const isActive = toggle.classList.toggle("active");
    await setValue(KEYS.startMinimized, isActive);
    showStatus(isActive ? i18n("startMinimizedEnabled") : i18n("startMinimizedDisabled"));
  });
}

// Initialize adblock detection toggle (on unless explicitly switched off)
function initAdblockDetection(initialAdblockDetection) {
  const toggle = document.getElementById("adblock-detection");
  const warning = document.getElementById("adblock-detection-warning");
  const enabled = initialAdblockDetection !== false;

  toggle.classList.toggle("active", enabled);
  toggle.setAttribute("aria-checked", String(enabled));
  warning.classList.toggle("off", !enabled);

  toggle.addEventListener("click", async () => {
    const isActive = toggle.classList.toggle("active");
    toggle.setAttribute("aria-checked", String(isActive));
    warning.classList.toggle("off", !isActive);
    await setValue(KEYS.adblockDetection, isActive);
    showStatus(isActive ? i18n("adblockDetectionEnabled") : i18n("adblockDetectionDisabled"));
  });
}

// Initialize position buttons
function initPosition(initialPosition) {
  const currentPosition = initialPosition !== undefined ? initialPosition : "bottom-right";
  const buttons = document.querySelectorAll("#position-buttons .position-btn");

  buttons.forEach((btn) => {
    if (btn.dataset.position === currentPosition) {
      btn.classList.add("active");
    }

    btn.addEventListener("click", async () => {
      buttons.forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      await setValue(KEYS.position, btn.dataset.position);
      showStatus(i18n("positionSaved"));
    });
  });
}

// Initialize hidden sites
function initHiddenSites(initialHiddenSites) {
  const hiddenSites = Array.isArray(initialHiddenSites) ? [...initialHiddenSites] : [];
  const container = document.getElementById("hidden-sites-container");
  const list = document.getElementById("hidden-sites-list");
  const actions = document.getElementById("hidden-sites-actions");

  function render() {
    list.textContent = "";

    if (hiddenSites.length === 0) {
      container.style.display = "block";
      actions.style.display = "none";
      return;
    }

    container.style.display = "none";
    actions.style.display = "block";

    const fragment = document.createDocumentFragment();
    hiddenSites.forEach((site, index) => {
      const item = document.createElement("div");
      item.className = "hidden-site-item";

      const name = document.createElement("span");
      name.className = "hidden-site-name";
      name.textContent = site;

      const removeBtn = document.createElement("button");
      removeBtn.className = "remove-site-btn";
      removeBtn.textContent = "×";
      removeBtn.title = i18n("remove");
      removeBtn.addEventListener("click", async () => {
        hiddenSites.splice(index, 1);
        await setValue(KEYS.hiddenSites, hiddenSites);
        render();
        showStatus(i18n("siteRemoved", site));
      });

      item.appendChild(name);
      item.appendChild(removeBtn);
      fragment.appendChild(item);
    });
    list.appendChild(fragment);
  }

  render();

  // Reset all hidden sites
  document.getElementById("reset-hidden-sites").addEventListener("click", async () => {
    if (confirm(i18n("confirmResetHiddenSites"))) {
      hiddenSites.length = 0;
      await setValue(KEYS.hiddenSites, []);
      render();
      showStatus(i18n("allHiddenSitesRemoved"));
    }
  });
}

// Initialize blacklisted sites
async function initBlacklistedSites(initialBlacklistedSites) {
  const blacklistedSites = Array.isArray(initialBlacklistedSites)
    ? [...initialBlacklistedSites]
    : [];
  const container = document.getElementById("blacklist-container");
  const list = document.getElementById("blacklist-list");
  const actions = document.getElementById("blacklist-actions");
  const input = document.getElementById("blacklist-input");
  const addBtn = document.getElementById("blacklist-add-btn");

  function normalizeHost(host) {
    let normalized = String(host).trim().toLowerCase();
    normalized = normalized.replace(/^https?:\/\//, "");
    normalized = normalized.split("/")[0].split("?")[0].split("#")[0];
    normalized = normalized.split(":")[0];
    if (normalized.startsWith("www.")) {
      normalized = normalized.slice(4);
    }
    normalized = normalized.replace(/^\.+|\.+$/g, "");
    return normalized;
  }

  // Normalize and deduplicate stored values to keep matching consistent
  const normalizedStored = Array.from(
    new Set(
      blacklistedSites
        .map((site) => normalizeHost(site))
        .filter(Boolean)
    )
  );
  if (
    normalizedStored.length !== blacklistedSites.length ||
    normalizedStored.some((site, index) => site !== blacklistedSites[index])
  ) {
    blacklistedSites.length = 0;
    blacklistedSites.push(...normalizedStored);
    await setValue(KEYS.blacklistedSites, blacklistedSites);
  }

  function render() {
    list.textContent = "";

    if (blacklistedSites.length === 0) {
      container.style.display = "block";
      actions.style.display = "none";
      return;
    }

    container.style.display = "none";
    actions.style.display = "block";

    const fragment = document.createDocumentFragment();
    blacklistedSites.forEach((site, index) => {
      const item = document.createElement("div");
      item.className = "blacklist-item";

      const name = document.createElement("span");
      name.className = "blacklist-name";
      name.textContent = site;

      const removeBtn = document.createElement("button");
      removeBtn.className = "remove-site-btn";
      removeBtn.textContent = "×";
      removeBtn.title = i18n("remove");
      removeBtn.addEventListener("click", async () => {
        blacklistedSites.splice(index, 1);
        await setValue(KEYS.blacklistedSites, blacklistedSites);
        render();
        showStatus(i18n("siteUnblacklisted", site));
      });

      item.appendChild(name);
      item.appendChild(removeBtn);
      fragment.appendChild(item);
    });
    list.appendChild(fragment);
  }

  render();

  // Add site to blacklist
  async function addSite() {
    const normalized = normalizeHost(input.value);

    // Basic validation - must look like a domain
    if (!normalized || normalized.includes(" ")) {
      showStatus(i18n("invalidDomain"));
      return;
    }

    if (blacklistedSites.includes(normalized)) {
      showStatus(i18n("siteAlreadyBlacklisted"));
      return;
    }

    blacklistedSites.push(normalized);
    await setValue(KEYS.blacklistedSites, blacklistedSites);
    input.value = "";
    render();
    showStatus(i18n("siteBlacklisted", normalized));
  }

  addBtn.addEventListener("click", addSite);
  input.addEventListener("keypress", (e) => {
    if (e.key === "Enter") {
      addSite();
    }
  });

  // Reset all blacklisted sites
  document.getElementById("reset-blacklist").addEventListener("click", async () => {
    if (confirm(i18n("confirmResetBlacklist"))) {
      blacklistedSites.length = 0;
      await setValue(KEYS.blacklistedSites, []);
      render();
      showStatus(i18n("allBlacklistedSitesRemoved"));
    }
  });
}

/**
 * Render and manage service enable checkboxes in the options UI.
 *
 * Renders services in the merged SERVICES insertion order, preferring a per-service i18n name with a fallback to the service's `name`. Persists the list of enabled services to storage when changed and prevents disabling all non-"coming soon" services by reverting the last uncheck and showing a status message.
 */
async function initServices(initialEnabledServices) {
  const container = document.getElementById("services-list");
  if (!container) return;

  const renderSeq = ++servicesRenderSeq;
  const editSeqBeforeRead = servicesEditSeq;

  // Get default enabled services
  const defaultEnabled = Object.values(SERVICES)
    .filter((s) => s.defaultEnabled)
    .map((s) => s.id);

  // Use the batched startup value when supplied; otherwise reload fresh from storage
  let storedEnabled =
    initialEnabledServices !== undefined
      ? initialEnabledServices
      : await getValue(KEYS.enabledServices, null);
  if (renderSeq !== servicesRenderSeq) return;
  if (servicesEditSeq !== editSeqBeforeRead && Array.isArray(latestEditedServices)) {
    storedEnabled = latestEditedServices;
  }

  const enabledServices = Array.isArray(storedEnabled) ? storedEnabled : defaultEnabled;

  // Service order follows the merged service registry insertion order.
  const serviceOrder = Object.keys(SERVICES);
  const fragment = document.createDocumentFragment();

  // Create checkbox for each service
  serviceOrder.forEach((serviceId) => {
    const service = SERVICES[serviceId];
    if (!service) return;

    const row = document.createElement("div");
    row.className = "service-row";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id = `service-${service.id}`;
    checkbox.checked = enabledServices.includes(service.id);

    const label = document.createElement("label");
    label.htmlFor = `service-${service.id}`;
    label.className = "service-label";

    const colorDot = document.createElement("span");
    colorDot.className = "service-color";
    colorDot.style.backgroundColor = service.color;

    const nameSpan = document.createElement("span");
    nameSpan.className = "service-name";
    const i18nKey = `${service.id}Name`;
    const localizedServiceName = i18n(i18nKey);
    nameSpan.textContent = localizedServiceName && localizedServiceName !== i18nKey
      ? localizedServiceName
      : service.name;

    label.appendChild(colorDot);
    label.appendChild(nameSpan);

    // Add "coming soon" text for placeholder services
    if (service.comingSoon) {
      const comingSoon = document.createElement("span");
      comingSoon.className = "coming-soon";
      comingSoon.textContent = i18n("comingSoon");
      label.appendChild(comingSoon);
    }

    row.appendChild(checkbox);
    row.appendChild(label);
    fragment.appendChild(row);

    // Handle checkbox change
    checkbox.addEventListener("change", async () => {
      const checkboxes = container.querySelectorAll('input[type="checkbox"]');
      // Count only active (non-coming-soon) services
      const checkedActiveCount = Array.from(checkboxes).filter((cb) => {
        const serviceId = cb.id.replace("service-", "");
        const service = SERVICES[serviceId];
        return cb.checked && service && !service.comingSoon;
      }).length;

      // Prevent disabling all active services
      if (checkedActiveCount === 0) {
        checkbox.checked = true;
        showStatus(i18n("cannotDisableAllServices"));
        return;
      }

      // Update enabled services
      const newEnabled = Array.from(checkboxes)
        .filter((cb) => cb.checked)
        .map((cb) => cb.id.replace("service-", ""));

      servicesEditSeq++;
      latestEditedServices = newEnabled;
      await setValue(KEYS.enabledServices, newEnabled);
      showStatus(i18n("servicesSaved"));
    });
  });

  container.replaceChildren(fragment);
}

// Initialize SpennID (fills Spenn click links so purchases are credited to the user)
function initSpennId(initialSpennId) {
  const input = document.getElementById("spenn-id-input");
  const saveBtn = document.getElementById("spenn-id-save-btn");
  input.value = initialSpennId || "";

  async function save() {
    const spennId = input.value.replace(/\s/g, "");
    if (!spennId) {
      await browser.storage.local.remove(KEYS.spennId);
      showStatus(i18n("spennIdRemoved"));
      return;
    }
    // Same rule as normalizeSpennId in src/core/spenn-id.ts
    if (!/^\d{9}$/.test(spennId) || /^0+$/.test(spennId)) {
      showStatus(i18n("spennIdInvalid"));
      return;
    }
    input.value = spennId;
    await setValue(KEYS.spennId, spennId);
    showStatus(i18n("spennIdSaved"));
  }

  saveBtn.addEventListener("click", save);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") save();
  });
}

// Initialize Blocky DNS settings
function initBlocky(initialData) {
  const urlInput = document.getElementById("blocky-url-input");
  const durationInput = document.getElementById("blocky-duration-input");
  const groupsInput = document.getElementById("blocky-groups-input");
  const saveBtn = document.getElementById("blocky-save-btn");
  if (!urlInput || !durationInput || !groupsInput || !saveBtn) return;

  urlInput.value = (typeof initialData?.[KEYS.blockyUrl] === "string" && initialData[KEYS.blockyUrl]) || "";
  const storedDuration = initialData?.[KEYS.blockyDuration];
  durationInput.value = typeof storedDuration === "string" ? storedDuration : "5m";
  groupsInput.value = (typeof initialData?.[KEYS.blockyGroups] === "string" && initialData[KEYS.blockyGroups]) || "";

  // Same rules as normalizeBlockyUrl / normalizeBlockyDuration in src/core/blocky.ts
  function normalizeBlockyUrl(raw) {
    const trimmed = String(raw).trim();
    if (!trimmed) return "";
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    let pathname = parsed.pathname.replace(/\/+$/, "");
    pathname = pathname.replace(/\/api\/blocking(?:\/(?:disable|enable|status))?$/i, "");
    pathname = pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname}`;
  }

  function normalizeBlockyDuration(raw) {
    const trimmed = String(raw).trim().toLowerCase();
    if (!trimmed) return "";
    if (!/^(?:\d+(?:ms|s|m|h))+$/.test(trimmed) || !/[1-9]/.test(trimmed)) {
      return null;
    }
    return trimmed;
  }

  async function save() {
    const normalizedUrl = normalizeBlockyUrl(urlInput.value);
    if (normalizedUrl === null) {
      showStatus(i18n("blockyUrlInvalid"));
      return;
    }

    const normalizedDuration = normalizeBlockyDuration(durationInput.value);
    if (normalizedDuration === null) {
      showStatus(i18n("blockyDurationInvalid"));
      return;
    }

    const normalizedGroups = groupsInput.value
      .split(",")
      .map((g) => g.trim())
      .filter(Boolean)
      .join(",");

    urlInput.value = normalizedUrl;
    durationInput.value = normalizedDuration;
    groupsInput.value = normalizedGroups;

    if (!normalizedUrl) {
      try {
        await browser.storage.local.remove(KEYS.blockyUrl);
        await browser.storage.local.remove(KEYS.blockyGroups);
        await browser.storage.local.set({ [KEYS.blockyDuration]: normalizedDuration });
        showStatus(i18n("blockyRemoved"));
      } catch {
        console.error("Failed to remove Blocky settings");
      }
      return;
    }

    // Request host permission BEFORE any storage await so Firefox preserves the
    // user-gesture context, and omit port because Firefox match patterns ignore ports.
    let permissionPromise = null;
    try {
      if (browser.permissions?.request) {
        const { protocol, hostname } = new URL(normalizedUrl);
        permissionPromise = browser.permissions.request({
          origins: [`${protocol}//${hostname}/*`],
        });
      }
    } catch {
      permissionPromise = null;
    }

    if (permissionPromise) {
      try {
        await permissionPromise;
      } catch {
        // Best-effort: Blocky servers with CORS headers still work without host permission
      }
    }

    try {
      const payload = {
        [KEYS.blockyUrl]: normalizedUrl,
        [KEYS.blockyDuration]: normalizedDuration,
      };
      if (normalizedGroups) {
        payload[KEYS.blockyGroups] = normalizedGroups;
      }
      await browser.storage.local.set(payload);
      if (!normalizedGroups) {
        await browser.storage.local.remove(KEYS.blockyGroups);
      }
      showStatus(i18n("blockySaved"));
    } catch {
      console.error("Failed to save Blocky settings");
    }
  }

  saveBtn.addEventListener("click", save);
  [urlInput, durationInput, groupsInput].forEach((input) => {
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") save();
    });
  });
}

// Initialize clear cache
function initClearCache() {
  document.getElementById("clear-cache").addEventListener("click", async () => {
    try {
      // Route through the background single writer so cache invalidation and generation
      // advancement stay serialized with in-flight feed refreshes; propagate failure instead
      // of falling back to an unqueued removal.
      const response = await browser.runtime.sendMessage({ type: "clearFeedCache" });
      if (!response || !response.cleared) {
        throw new Error(response?.error || "Failed to clear cache");
      }
      showStatus(i18n("cacheCleared"));
    } catch {
      console.error("Failed to clear cache");
    }
  });
}

// Initialize version display
function initVersion() {
  const manifest = browser.runtime.getManifest();
  document.querySelector(".version").textContent = `v${manifest.version}`;
}

// Load services from compact feedServices cache, falling back to legacy feedData only if absent
async function loadServicesFromFeed(initialData) {
  try {
    let feedServices = initialData?.[KEYS.feedServices];
    if (!feedServices || typeof feedServices !== "object" || Array.isArray(feedServices)) {
      const feedData = await getValue(KEYS.feedData, null);
      feedServices = feedData?.services;
    }
    if (feedServices && typeof feedServices === "object" && !Array.isArray(feedServices)) {
      // Merge feed services with fallback (feed overrides, but missing fields preserved)
      for (const [id, service] of Object.entries(feedServices)) {
        const fallback = SERVICES[id] || {};
        SERVICES[id] = { ...fallback, ...service, id };
      }
    }
  } catch {
    // Use fallback services
  }
}

// Initialize everything
document.addEventListener("DOMContentLoaded", async () => {
  // Fetch all initial preferences and compact service registry in ONE storage IPC
  const initialData = await getValues([
    KEYS.language,
    KEYS.theme,
    KEYS.startMinimized,
    KEYS.adblockDetection,
    KEYS.position,
    KEYS.enabledServices,
    KEYS.spennId,
    KEYS.blockyUrl,
    KEYS.blockyDuration,
    KEYS.blockyGroups,
    KEYS.hiddenSites,
    KEYS.blacklistedSites,
    KEYS.feedServices,
  ]);

  // Load language preference and messages first
  currentLang =
    typeof initialData[KEYS.language] === "string" && initialData[KEYS.language]
      ? initialData[KEYS.language]
      : "no";
  const [loadedMessages] = await Promise.all([
    loadMessages(currentLang),
    loadServicesFromFeed(initialData),
  ]);
  messages = loadedMessages;

  translatePage();
  initVersion();
  initLanguage();
  initTheme(initialData[KEYS.theme]);
  initStartMinimized(initialData[KEYS.startMinimized]);
  initAdblockDetection(initialData[KEYS.adblockDetection]);
  initPosition(initialData[KEYS.position]);
  await initServices(initialData[KEYS.enabledServices] ?? null);
  initSpennId(initialData[KEYS.spennId]);
  initBlocky(initialData);
  initHiddenSites(initialData[KEYS.hiddenSites]);
  await initBlacklistedSites(initialData[KEYS.blacklistedSites]);
  initClearCache();
});
