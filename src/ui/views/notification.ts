/**
 * Main notification view
 * Shows cashback offer with settings panel
 */

import type { I18nAdapter } from "../../i18n/types.js";
import type { MatchResult } from "../../core/merchant-matching.js";
import type { Settings } from "../../core/settings.js";
import type { FetchAdapter } from "../../network/types.js";
import type { SessionStorageAdapter } from "../../storage/types.js";
import type { Position } from "../../config/constants.js";
import type { Service, ServiceRegistry } from "../../config/services.js";
import { getMessageShownKey } from "../../config/constants.js";
import { getNotificationStyles } from "../styles/index.js";
import {
  createShadowHost,
  appendToBody,
  applyThemeClass,
  applyServiceColor,
  injectStyles,
} from "../components/shadow-host.js";
import { getLogoIconForService, SETTINGS_ICON_URI } from "../components/icons.js";
import { makeCornerDraggable, type CleanupFunction } from "../components/draggable.js";
import { checkBannerIds, detectAdblock } from "../../core/adblock-detection.js";
import { resolveClickthroughUrl, restoreActionButtonHref } from "../utils/clickthrough.js";
import { fillSpennId, needsSpennId, normalizeSpennId } from "../../core/spenn-id.js";
import {
  DEFAULT_BLOCKY_DURATION,
  isBlockyBlockingActive,
  normalizeBlockyDuration,
  normalizeBlockyUrl,
} from "../../core/blocky.js";

export interface NotificationOptions {
  match: MatchResult;
  settings: Settings;
  services: ServiceRegistry;
  i18n: I18nAdapter;
  fetcher: FetchAdapter;
  sessionStorage: SessionStorageAdapter;
  currentHost: string;
  currentPathname: string;
  onClose?: () => void;
}

/**
 * Create and show the main notification
 */
export function createNotification(options: NotificationOptions): HTMLElement {
  const { match, settings, services, i18n, fetcher, sessionStorage, currentHost, currentPathname, onClose } = options;
  const service = match.service;

  // Create shadow host (append to body after the full shadow tree is assembled)
  const shadowHost = createShadowHost();
  // Closed so page scripts (and session-replay tools) can't read the saved SpennID
  const shadowRoot = shadowHost.attachShadow({ mode: "closed" });

  // Inject styles
  injectStyles(shadowRoot, getNotificationStyles());

  // Create container
  const container = document.createElement("div");
  container.className = `container ${settings.getPosition()}`;
  container.setAttribute("role", "dialog");
  container.setAttribute("aria-label", i18n.getMessage("ariaNotificationLabel"));

  // Apply theme and service color
  applyThemeClass(shadowHost, settings.getTheme());
  if (service.color) {
    applyServiceColor(shadowHost, service.color);
  }

  // Header
  const header = createHeader(service, i18n);
  const cashbackText = formatCashbackDescription(match);
  const { settingsBtn, minimizeBtn, closeBtn, headerRight } = createHeaderControls(
    cashbackText,
    i18n
  );
  header.appendChild(headerRight);

  // Body
  const body = document.createElement("div");
  body.className = "body";

  // Content section
  const content = document.createElement("div");
  content.className = "content";

  // Cashback display
  const cashback = createCashbackDisplay(match, container, cashbackText);

  // Subtitle
  const subtitle = document.createElement("span");
  subtitle.className = "subtitle";
  const subtitleKey = service.type === "info" ? "serviceDiscountAt" : "serviceBonusAt";
  subtitle.textContent = i18n.getMessage(subtitleKey, [
    service.name,
    match.name || i18n.getMessage("thisStore"),
  ]);

  // Reminder checklist
  const reminder = document.createElement("p");
  reminder.className = "reminder";
  reminder.textContent = i18n.getMessage("rememberTo");

  const checklist = createChecklist(service, i18n);

  // Action button
  const { actionBtn, recheckIcon, spennIdField } = createActionButton(
    match,
    service,
    settings,
    i18n,
    sessionStorage,
    currentHost,
    currentPathname,
    content
  );

  // Disable Blocky pill inside the "Adblocker funnet!" button (shown when adblock is detected and Blocky URL is configured)
  const blockyAction = document.createElement("span");
  blockyAction.className = "blocky-action";
  blockyAction.setAttribute("role", "button");
  blockyAction.setAttribute("tabindex", "0");
  blockyAction.hidden = true;
  actionBtn.appendChild(blockyAction);

  const blockyStatus = document.createElement("span");
  blockyStatus.className = "blocky-status";
  blockyStatus.setAttribute("aria-live", "polite");
  blockyStatus.hidden = true;

  let isDisablingBlocky = false;
  let blockyActive: boolean | null = null;
  let blockyConfigGen = 0;

  const getBlockyUrl = (): string | null => settings.getBlockyUrl?.() ?? null;
  const getBlockyDuration = (): string => settings.getBlockyDuration?.() ?? DEFAULT_BLOCKY_DURATION;
  const getBlockyGroups = (): string => settings.getBlockyGroups?.() ?? "";

  const getBlockyButtonLabel = (): string => {
    const duration = getBlockyDuration();
    return duration
      ? i18n.getMessage("disableBlockyFor", duration)
      : i18n.getMessage("disableBlocky");
  };

  const updateBlockyButton = () => {
    const hasBlocky = Boolean(getBlockyUrl());
    const isAdblocked = actionBtn.classList.contains("adblock");
    if (hasBlocky && isAdblocked && blockyActive !== false) {
      actionBtn.classList.add("has-blocky");
      if (!isDisablingBlocky) {
        blockyAction.textContent = getBlockyButtonLabel();
      }
      blockyAction.hidden = false;
    } else {
      actionBtn.classList.remove("has-blocky", "blocky-busy");
      blockyAction.hidden = true;
      if (!isAdblocked) {
        blockyStatus.hidden = true;
        blockyStatus.classList.remove("error");
      }
    }
  };

  // Hide site link
  const hideSiteLink = document.createElement("span");
  hideSiteLink.className = "hide-site";
  hideSiteLink.textContent = i18n.getMessage("dontShowOnThisSite");
  hideSiteLink.setAttribute("role", "button");
  hideSiteLink.setAttribute("tabindex", "0");
  hideSiteLink.setAttribute("aria-label", i18n.getMessage("dontShowOnThisSite"));

  // Assemble content
  content.appendChild(cashback);
  content.appendChild(subtitle);
  content.appendChild(reminder);
  content.appendChild(checklist);
  if (spennIdField) {
    content.appendChild(spennIdField.element);
  }
  content.appendChild(actionBtn);
  content.appendChild(blockyStatus);
  content.appendChild(hideSiteLink);
  body.appendChild(content);

  // Settings panel is built lazily on first open to avoid ~80 idle DOM nodes
  let settingsPanel: HTMLDivElement | null = null;
  let lastBlockyUrl = getBlockyUrl();

  // Info link
  const infoLink = document.createElement("a");
  infoLink.className = "info-link";
  infoLink.href = "https://github.com/kristofferR/BonusVarsler";
  infoLink.target = "_blank";
  infoLink.rel = "noopener noreferrer";
  infoLink.textContent = "i";
  infoLink.title = i18n.getMessage("aboutExtension");

  // Assemble container
  container.appendChild(header);
  container.appendChild(body);
  container.appendChild(infoLink);
  shadowRoot.appendChild(container);

  // Apply initial minimized state before mounting so there is no initial collapse flash
  if (settings.getStartMinimized()) {
    container.classList.add("minimized");
  }

  // Mount fully assembled shadow tree in a single style/layout pass
  const cancelMount = appendToBody(shadowHost);

  // Event handlers
  let draggableCleanup: CleanupFunction | null = null;
  let adblockController: AbortController | null = null;
  let onAdblockDetectionChange: ((enabled: boolean) => void) | null = null;
  let isClosed = false;

  function closeNotification() {
    if (isClosed) return;
    isClosed = true;
    cancelMount();
    adblockController?.abort();
    adblockController = null;
    draggableCleanup?.();
    shadowHost.remove();
    document.removeEventListener("keydown", handleKeydown);
    onClose?.();
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      closeNotification();
    }
  }

  closeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    closeNotification();
  });
  document.addEventListener("keydown", handleKeydown);

  let triggerBlockyUrlRecheck: (() => void) | null = null;

  // Settings toggle
  const openSettings = (e: Event) => {
    e.stopPropagation();
    if (!settingsPanel) {
      settingsPanel = createSettingsPanel(
        settings,
        services,
        i18n,
        shadowHost,
        container,
        (enabled) => onAdblockDetectionChange?.(enabled),
        () => {
          const currentBlockyUrl = getBlockyUrl();
          if (currentBlockyUrl !== lastBlockyUrl) {
            lastBlockyUrl = currentBlockyUrl;
            blockyConfigGen++;
            isDisablingBlocky = false;
            actionBtn.classList.remove("blocky-busy");
            blockyActive = null;
            if (triggerBlockyUrlRecheck && settings.getAdblockDetection()) {
              triggerBlockyUrlRecheck();
              return;
            }
          }
          updateBlockyButton();
        }
      );
      body.appendChild(settingsPanel);
    }
    content.classList.add("hidden");
    settingsPanel.classList.add("active");
    // The inline field may have saved an ID since the panel was built
    const spennIdInput = settingsPanel.querySelector<HTMLInputElement>(".spenn-id-input");
    if (spennIdInput) {
      spennIdInput.value = settings.getSpennId() ?? "";
      // Run the field's input handler to clear any stale invalid state
      spennIdInput.dispatchEvent(new Event("input"));
    }
  };
  settingsBtn.addEventListener("click", openSettings);
  settingsBtn.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openSettings(e);
    }
  });

  // Minimize/expand toggle
  minimizeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    container.classList.add("minimized");
  });

  container.addEventListener("click", (e) => {
    const clickedHeader = (e.target as HTMLElement).closest(".header");
    if (container.classList.contains("minimized")) {
      container.classList.remove("minimized");
    } else if (clickedHeader) {
      container.classList.add("minimized");
    }
  });

  // Hide site
  const handleHideSite = async () => {
    await settings.hideSite(currentHost);
    closeNotification();
  };
  hideSiteLink.addEventListener("click", handleHideSite);
  hideSiteLink.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      handleHideSite();
    }
  });

  // Adblock detection (skip for code-based, info-type, and disabled tracking services)
  if (
    service.type !== "code" &&
    service.type !== "info" &&
    actionBtn.getAttribute("aria-disabled") !== "true"
  ) {
    const originalHref = actionBtn.getAttribute("href") || "";
    const originalText = actionBtn.childNodes[0]?.textContent || "";
    let isChecking = false;

    const startAdblockController = (): AbortController => {
      adblockController?.abort();
      const controller = new AbortController();
      adblockController = controller;
      return controller;
    };

    const showAdblockWarning = () => {
      actionBtn.classList.add("adblock");
      if (actionBtn.childNodes[0]) {
        actionBtn.childNodes[0].textContent = i18n.getMessage("adblockerDetected");
      }
      restoreActionButtonHref(actionBtn, "");
      updateBlockyButton();
    };

    const clearAdblockWarning = () => {
      actionBtn.classList.remove("adblock");
      actionBtn.style.animation = "";
      if (actionBtn.childNodes[0]) {
        actionBtn.childNodes[0].textContent = originalText;
      }
      restoreActionButtonHref(actionBtn, originalHref);
      updateBlockyButton();
    };

    const checkBlockingState = async (
      signal: AbortSignal,
      skipUrlProbesOnNullStatus = false
    ): Promise<{ blocked: boolean; blockyActive: boolean | null }> => {
      const blockyUrl = getBlockyUrl();
      if (blockyUrl && typeof fetcher.getBlockyStatus === "function") {
        const status = await fetcher.getBlockyStatus(blockyUrl);
        if (isClosed || signal.aborted) {
          return { blocked: false, blockyActive: null };
        }
        if (status !== null) {
          const active = isBlockyBlockingActive(status, getBlockyGroups());
          if (active) {
            // Skip AD_TEST_URLS probes while Blocky is active so the browser/OS
            // doesn't cache Blocky's 0.0.0.0 response (default 6h blockTTL).
            return { blocked: true, blockyActive: true };
          }
          // Blocky confirmed blocking is off; only check DOM baits for browser adblockers
          // so any stale DNS cache entries for AD_TEST_URLS don't cause false positives.
          const bannerBlocked = await checkBannerIds(signal);
          return { blocked: bannerBlocked, blockyActive: false };
        }
        if (skipUrlProbesOnNullStatus) {
          // Disable already succeeded with a verified HTTP 2xx; keep Blocky state unknown
          // and check only DOM baits so cached DNS answers don't trigger a false positive.
          const bannerBlocked = await checkBannerIds(signal);
          return { blocked: bannerBlocked, blockyActive: null };
        }
      }
      const blocked = await detectAdblock(fetcher, signal);
      return { blocked, blockyActive: null };
    };

    const runAdblockRecheck = async (
      force = false,
      skipUrlProbesOnNullStatus = false
    ): Promise<boolean> => {
      if (isClosed || (!force && isChecking)) return false;
      isChecking = true;

      if (actionBtn.childNodes[0]) {
        actionBtn.childNodes[0].textContent = i18n.getMessage("checkingAdblock");
      }
      recheckIcon.classList.add("spinning");

      const controller = startAdblockController();
      try {
        const state = await checkBlockingState(controller.signal, skipUrlProbesOnNullStatus);
        if (isClosed || controller.signal.aborted) return false;
        blockyActive = state.blockyActive;

        if (state.blocked) {
          showAdblockWarning();
        } else {
          clearAdblockWarning();
        }
        return state.blocked;
      } catch {
        if (isClosed || controller.signal.aborted) return false;
        // On error, restore original state
        blockyActive = null;
        clearAdblockWarning();
        return false;
      } finally {
        if (adblockController === controller) {
          isChecking = false;
          if (!isClosed) {
            recheckIcon.classList.remove("spinning");
          }
        }
      }
    };

    triggerBlockyUrlRecheck = () => {
      blockyStatus.hidden = true;
      blockyStatus.classList.remove("error");
      void runAdblockRecheck(true);
    };

    const handleRecheck = async (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      blockyStatus.hidden = true;
      blockyStatus.classList.remove("error");
      await runAdblockRecheck();
    };

    recheckIcon.addEventListener("click", handleRecheck);
    recheckIcon.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        handleRecheck(e);
      }
    });

    const handleDisableBlocky = async () => {
      const blockyUrl = getBlockyUrl();
      if (!blockyUrl || isDisablingBlocky || isClosed || typeof fetcher.disableBlocky !== "function") return;

      const opGen = blockyConfigGen;
      isDisablingBlocky = true;
      actionBtn.classList.add("blocky-busy");
      blockyAction.textContent = i18n.getMessage("disablingBlocky");
      blockyStatus.hidden = true;
      blockyStatus.classList.remove("error");

      const result = await fetcher.disableBlocky(
        blockyUrl,
        getBlockyDuration(),
        getBlockyGroups()
      );
      if (isClosed || opGen !== blockyConfigGen) return;

      if (result.ok) {
        // Brief pause before checking status so Blocky finishes applying the change
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (isClosed || opGen !== blockyConfigGen) return;
        const stillBlocked = await runAdblockRecheck(true, true);
        if (isClosed || opGen !== blockyConfigGen) return;
        isDisablingBlocky = false;
        actionBtn.classList.remove("blocky-busy");
        blockyAction.textContent = getBlockyButtonLabel();
        if (stillBlocked) {
          blockyStatus.textContent = i18n.getMessage("blockyDisabledRecheck");
          blockyStatus.classList.remove("error");
          blockyStatus.hidden = false;
        }
      } else {
        isDisablingBlocky = false;
        actionBtn.classList.remove("blocky-busy");
        blockyAction.textContent = getBlockyButtonLabel();
        blockyStatus.textContent = i18n.getMessage("blockyDisableFailed");
        blockyStatus.classList.add("error");
        blockyStatus.hidden = false;
      }
    };

    actionBtn.addEventListener("click", (e) => {
      if (!actionBtn.classList.contains("adblock") || !actionBtn.classList.contains("has-blocky")) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      void handleDisableBlocky();
    });

    blockyAction.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        void handleDisableBlocky();
      }
    });

    // Initial adblock check (aborted automatically if closed or recheck starts)
    const runInitialCheck = () => {
      const controller = startAdblockController();
      checkBlockingState(controller.signal).then((state) => {
        if (isClosed || controller.signal.aborted) return;
        blockyActive = state.blockyActive;
        if (state.blocked) {
          showAdblockWarning();
        }
      }).catch(() => {
        // Silently ignore detection failures
      });
    };

    // The settings panel toggle applies to the open notification right away
    onAdblockDetectionChange = (enabled) => {
      if (enabled) {
        runInitialCheck();
      } else {
        blockyConfigGen++;
        isDisablingBlocky = false;
        isChecking = false;
        blockyActive = null;
        adblockController?.abort();
        adblockController = null;
        recheckIcon.classList.remove("spinning");
        clearAdblockWarning();
      }
    };

    if (settings.getAdblockDetection()) {
      runInitialCheck();
    }
  }

  // Make draggable
  draggableCleanup = makeCornerDraggable(container, async (position: Position) => {
    await settings.setPositionForSite(position);
  });

  return shadowHost;
}

function createHeader(service: Service, _i18n: I18nAdapter): HTMLDivElement {
  const header = document.createElement("div");
  header.className = "header";

  const logo = document.createElement("div");
  logo.className = "logo";

  const logoIcon = document.createElement("img");
  logoIcon.className = "logo-icon";
  logoIcon.src = getLogoIconForService(service.id);
  logoIcon.alt = "";

  const logoText = document.createElement("span");
  logoText.textContent = "BonusVarsler";

  logo.appendChild(logoIcon);
  logo.appendChild(logoText);
  header.appendChild(logo);

  return header;
}

function createHeaderControls(cashbackText: string, i18n: I18nAdapter) {
  const headerRight = document.createElement("div");
  headerRight.className = "header-right";

  const cashbackMini = document.createElement("span");
  cashbackMini.className = "cashback-mini";
  cashbackMini.textContent = cashbackText;

  const settingsBtn = document.createElement("img");
  settingsBtn.className = "settings-btn";
  settingsBtn.src = SETTINGS_ICON_URI;
  settingsBtn.alt = i18n.getMessage("settings");
  settingsBtn.setAttribute("role", "button");
  settingsBtn.setAttribute("tabindex", "0");
  settingsBtn.setAttribute("aria-label", i18n.getMessage("settings"));

  const minimizeBtn = document.createElement("button");
  minimizeBtn.className = "minimize-btn";
  minimizeBtn.setAttribute("aria-label", i18n.getMessage("ariaMinimize"));

  const closeBtn = document.createElement("button");
  closeBtn.className = "close-btn";
  closeBtn.setAttribute("aria-label", i18n.getMessage("ariaClose"));

  headerRight.appendChild(cashbackMini);
  headerRight.appendChild(settingsBtn);
  headerRight.appendChild(minimizeBtn);
  headerRight.appendChild(closeBtn);

  return { cashbackMini, settingsBtn, minimizeBtn, closeBtn, headerRight };
}

function formatCashbackDescription(match: MatchResult): string {
  const description = match.cashbackDescription || "";
  if (match.offer.serviceId !== "sas") {
    return description;
  }

  return description
    .replace(/\s+nivåpoeng\s*\/\s*/gi, " nivåp/")
    .replace(/\s+nivåpoeng\b/gi, " nivåp")
    .replace(/\s+poeng\s*\/\s*/gi, " p/")
    .replace(/\s+poeng\b/gi, " p");
}

function createCashbackDisplay(
  match: MatchResult,
  container: HTMLElement,
  cashbackText: string
): HTMLSpanElement {
  const cashback = document.createElement("span");
  cashback.className = "cashback";
  cashback.textContent = cashbackText;

  // Build tooltip lazily on first hover/click for detailed cashback rates
  const details = match.cashbackDetails;
  if (details && details.length > 1) {
    cashback.classList.add("has-details");

    let tooltip: HTMLDivElement | null = null;
    const ensureTooltip = (): HTMLDivElement => {
      if (tooltip) return tooltip;

      tooltip = document.createElement("div");
      tooltip.className = "cashback-tooltip";

      for (const detail of details) {
        const item = document.createElement("div");
        item.className = "cashback-tooltip-item";

        const value = document.createElement("span");
        value.className = "cashback-tooltip-value";
        value.textContent = detail.type === "PERCENTAGE" ? `${detail.value}%` : `${detail.value} kr`;

        const desc = document.createElement("span");
        desc.className = "cashback-tooltip-desc";
        desc.textContent = detail.description || "";

        item.appendChild(value);
        item.appendChild(desc);
        tooltip.appendChild(item);
      }

      cashback.appendChild(tooltip);
      return tooltip;
    };

    // Position tooltip on hover/click
    const positionTooltip = () => {
      const tooltipEl = ensureTooltip();
      const containerRect = container.getBoundingClientRect();
      const isRightSide =
        container.classList.contains("bottom-right") || container.classList.contains("top-right");

      const bottom = window.innerHeight - containerRect.bottom;
      tooltipEl.style.bottom = `${bottom}px`;
      tooltipEl.style.top = "auto";

      if (isRightSide) {
        tooltipEl.style.right = `${window.innerWidth - containerRect.left + 12}px`;
        tooltipEl.style.left = "auto";
      } else {
        tooltipEl.style.left = `${containerRect.right + 12}px`;
        tooltipEl.style.right = "auto";
      }

      const maxHeight = containerRect.bottom - 20;
      tooltipEl.style.maxHeight = `${Math.min(maxHeight, window.innerHeight * 0.7)}px`;
    };

    cashback.addEventListener("mouseenter", positionTooltip);
    cashback.addEventListener("click", (e) => {
      e.stopPropagation();
      cashback.classList.toggle("tooltip-visible");
      if (cashback.classList.contains("tooltip-visible")) {
        positionTooltip();
      }
    });
  }

  return cashback;
}

function createChecklist(service: Service, i18n: I18nAdapter): HTMLOListElement {
  const checklist = document.createElement("ol");
  checklist.className = "checklist";

  let items: string[];
  if (service.type === "info") {
    items = [
      i18n.getMessage("infoInstruction2"),
    ];
  } else if (service.id === "dnb") {
    items = [
      i18n.getMessage("dnbInstruction1"),
      i18n.getMessage("dnbInstruction2"),
      i18n.getMessage("dnbInstruction3"),
    ];
  } else {
    items = [
      i18n.getMessage("disableAdblockers"),
      i18n.getMessage("acceptAllCookies"),
      i18n.getMessage("emptyCart"),
    ];
  }

  items.forEach((text) => {
    const li = document.createElement("li");
    li.textContent = text;
    checklist.appendChild(li);
  });

  return checklist;
}

interface SpennIdField {
  element: HTMLDivElement;
  input: HTMLInputElement;
  showInvalid: (focus?: boolean) => void;
}

// Unique hint ids within the shadow root (inline field and settings field)
let spennIdFieldCount = 0;

function createSpennIdField(
  i18n: I18nAdapter,
  initialValue: string,
  onEnter?: () => void
): SpennIdField {
  const element = document.createElement("div");
  element.className = "spenn-id";

  const label = document.createElement("label");
  label.className = "setting-label";
  label.textContent = i18n.getMessage("spennIdLabel");

  const input = document.createElement("input");
  input.className = "spenn-id-input";
  input.type = "text";
  input.inputMode = "numeric";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.placeholder = i18n.getMessage("spennIdPlaceholder");
  input.value = initialValue;
  label.appendChild(input);

  const hintText = i18n.getMessage("spennIdHint");
  const hint = document.createElement("span");
  hint.className = "spenn-id-hint";
  hint.id = `spenn-id-hint-${++spennIdFieldCount}`;
  hint.setAttribute("aria-live", "polite");
  hint.textContent = hintText;
  input.setAttribute("aria-describedby", hint.id);

  input.addEventListener("input", () => {
    input.removeAttribute("aria-invalid");
    hint.classList.remove("invalid");
    hint.textContent = hintText;
  });
  if (onEnter) {
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        onEnter();
      }
    });
  }

  element.append(label, hint);
  return {
    element,
    input,
    showInvalid: (focus = true) => {
      input.setAttribute("aria-invalid", "true");
      hint.classList.add("invalid");
      hint.textContent = i18n.getMessage("spennIdInvalid");
      if (focus) {
        input.focus();
      }
    },
  };
}

function createActionButton(
  match: MatchResult,
  service: Service,
  settings: Settings,
  i18n: I18nAdapter,
  sessionStorage: SessionStorageAdapter,
  currentHost: string,
  currentPathname: string,
  content: HTMLDivElement
): { actionBtn: HTMLAnchorElement; recheckIcon: HTMLSpanElement; spennIdField: SpennIdField | null } {
  const actionBtn = document.createElement("a");
  actionBtn.className = "action-btn";

  // Build clickthrough URL
  const resolvedUrl = resolveClickthroughUrl(
    match.offer.clickthroughUrl,
    service,
    match.urlName || ""
  );
  // Spenn links credit the SpennID in the URL; ask for it inline until one is saved.
  const spennTemplate = needsSpennId(resolvedUrl) ? resolvedUrl : null;
  const savedSpennId = settings.getSpennId();
  const clickthroughUrl =
    spennTemplate && savedSpennId ? fillSpennId(spennTemplate, savedSpennId) : resolvedUrl;
  restoreActionButtonHref(actionBtn, clickthroughUrl);
  let spennIdField =
    spennTemplate && !savedSpennId ? createSpennIdField(i18n, "", () => actionBtn.click()) : null;

  // Fill the current SpennID into the link before any navigation, saving a valid
  // inline entry. Without a valid ID, block the navigation and ask for one.
  const prepareSpennLink = (e: Event): boolean => {
    if (!spennTemplate) return true;
    const spennId = settings.getSpennId() ?? normalizeSpennId(spennIdField?.input.value ?? "");
    if (!spennId) {
      e.preventDefault();
      if (spennIdField) {
        spennIdField.showInvalid();
      } else {
        // The saved ID was cleared in the settings panel after this notification rendered
        spennIdField = createSpennIdField(i18n, "", () => actionBtn.click());
        actionBtn.before(spennIdField.element);
        spennIdField.input.focus();
      }
      return false;
    }
    actionBtn.href = fillSpennId(spennTemplate, spennId);
    if (spennIdField) {
      void settings.setSpennId(spennId);
      spennIdField.element.remove();
      spennIdField = null;
    }
    return true;
  };
  if (spennTemplate) {
    // Middle-click and the context menu skip the click handler
    const onOtherNavigation = (e: MouseEvent) => {
      if (e.type === "auxclick" && e.button !== 1) return;
      if (!actionBtn.hasAttribute("href")) return; // disabled, e.g. adblock detected
      prepareSpennLink(e);
    };
    actionBtn.addEventListener("auxclick", onOtherNavigation);
    actionBtn.addEventListener("contextmenu", onOtherNavigation);
  }

  // For code-based services, show the rebate code
  if (service.type === "code" && match.offer?.code) {
    actionBtn.classList.add("has-code");
    actionBtn.dataset.copied = "false";

    const codeText = document.createTextNode(match.offer.code);
    actionBtn.appendChild(codeText);

    const copyIcon = document.createElement("span");
    copyIcon.className = "copy-icon";
    copyIcon.textContent = "📋";
    copyIcon.title = i18n.getMessage("copyCode") || "Kopier kode";
    actionBtn.appendChild(copyIcon);
  } else if (!clickthroughUrl) {
    const trackingUnavailable = i18n.getMessage("trackingUnavailable");
    actionBtn.textContent = trackingUnavailable;
    actionBtn.title = trackingUnavailable;
    actionBtn.setAttribute("aria-label", trackingUnavailable);
  } else if (service.type === "info") {
    actionBtn.textContent = i18n.getMessage("readMoreAboutDiscount");
  } else {
    actionBtn.textContent = i18n.getMessage("getServiceBonus", service.name);
  }

  // Create recheck icon (hidden for info-type services)
  const recheckIcon = document.createElement("span");
  recheckIcon.className = "recheck-icon";
  recheckIcon.textContent = "↻";
  recheckIcon.title = i18n.getMessage("checkAdblockAgain");
  recheckIcon.setAttribute("role", "button");
  recheckIcon.setAttribute("tabindex", "0");
  recheckIcon.setAttribute("aria-label", i18n.getMessage("checkAdblockAgain"));
  if (service.type === "info") {
    recheckIcon.style.display = "none";
  }
  actionBtn.appendChild(recheckIcon);

  const replayAdblockFeedback = () => {
    // Restart finite shake without re-triggering any continuous pulse animation
    actionBtn.style.animation = "none";
    void actionBtn.offsetWidth;
    actionBtn.style.animation = "shake 0.3s ease-in-out";
  };

  // Click handler
  actionBtn.addEventListener("click", (e) => {
    // Don't proceed if adblock is detected - shake to indicate disabled (unless Blocky action handles click)
    if (actionBtn.classList.contains("adblock")) {
      e.preventDefault();
      if (!actionBtn.classList.contains("has-blocky")) {
        replayAdblockFeedback();
      }
      return;
    }

    const isDisabled = actionBtn.getAttribute("aria-disabled") === "true";
    if (isDisabled && service.type !== "code") {
      e.preventDefault();
      return;
    }
    if (isDisabled) {
      e.preventDefault();
    }

    if (!prepareSpennLink(e)) {
      return;
    }

    sessionStorage.set(getMessageShownKey(currentHost, currentPathname), Date.now().toString());

    // Info-type services: just let the link open naturally
    if (service.type === "info") {
      return;
    }

    // Code-based service handling
    if (service.type === "code" && match.offer?.code) {
      const copyIcon = actionBtn.querySelector(".copy-icon");
      if (actionBtn.dataset.copied !== "true") {
        e.preventDefault();

        // Guard against missing Clipboard API
        if (!navigator.clipboard || !navigator.clipboard.writeText) {
          if (copyIcon) {
            (copyIcon as HTMLElement).textContent = "⚠";
            (copyIcon as HTMLElement).title = i18n.getMessage("copyFailed") || "Kopiering feilet";
          }
          actionBtn.dataset.copied = "true";
          return;
        }

        navigator.clipboard
          .writeText(match.offer.code)
          .then(() => {
            if (copyIcon) {
              (copyIcon as HTMLElement).textContent = "✓";
            }
            actionBtn.dataset.copied = "true";
            window.getSelection()?.removeAllRanges();
          })
          .catch(() => {
            if (copyIcon) {
              (copyIcon as HTMLElement).textContent = "⚠";
              (copyIcon as HTMLElement).title = i18n.getMessage("copyFailed") || "Kopiering feilet";
            }
            actionBtn.dataset.copied = "true";
          });
        return;
      }
      return;
    }

    // Show confirmation for tracking-based services
    content.replaceChildren();
    const confirmation = document.createElement("div");
    confirmation.className = "confirmation";
    confirmation.textContent = i18n.getMessage("purchaseRegistered");
    content.appendChild(confirmation);
  });

  return { actionBtn, recheckIcon, spennIdField };
}

function createSettingsPanel(
  settings: Settings,
  services: ServiceRegistry,
  i18n: I18nAdapter,
  shadowHost: HTMLElement,
  container: HTMLElement,
  onAdblockDetectionChange: (enabled: boolean) => void,
  onSettingsChanged?: () => void
): HTMLDivElement {
  const panel = document.createElement("div");
  panel.className = "settings";

  // Services section
  const servicesRow = document.createElement("div");
  servicesRow.className = "setting-row";

  const servicesContainer = document.createElement("div");

  // Shown only while Spenn is enabled; the Spenn toggle below updates it
  const spennIdField = services.spenn ? createSpennIdSettingsField(settings, i18n) : null;
  if (spennIdField) {
    spennIdField.hidden = !settings.isServiceEnabled("spenn");
  }

  for (const svc of Object.values(services)) {
    const row = document.createElement("div");
    row.className = "service-toggle-row";

    const info = document.createElement("div");
    info.className = "service-info";

    const dot = document.createElement("span");
    dot.className = "service-dot";
    dot.style.background = svc.color;

    const name = document.createElement("span");
    name.className = "service-name";
    name.textContent = svc.name;

    info.appendChild(dot);
    info.appendChild(name);

    if (svc.comingSoon) {
      const comingSoon = document.createElement("span");
      comingSoon.className = "coming-soon";
      comingSoon.textContent = i18n.getMessage("comingSoon");
      info.appendChild(comingSoon);
    }

    const toggle = document.createElement("span");
    toggle.className = "toggle-switch" + (settings.isServiceEnabled(svc.id) ? " active" : "");
    toggle.dataset.serviceId = svc.id;

    toggle.addEventListener("click", async () => {
      const isActive = toggle.classList.toggle("active");
      if (svc.id === "spenn" && spennIdField) {
        spennIdField.hidden = !isActive;
      }
      await settings.setServiceEnabled(svc.id, isActive);
    });

    row.appendChild(info);
    row.appendChild(toggle);
    servicesContainer.appendChild(row);
  }

  servicesRow.appendChild(servicesContainer);

  if (spennIdField) {
    servicesRow.appendChild(spennIdField);
  }

  // Settings grid
  const settingsGrid = document.createElement("div");
  settingsGrid.className = "settings-grid";

  // Theme row
  const themeRow = createThemeRow(settings, i18n, shadowHost);
  settingsGrid.appendChild(themeRow);

  // Position row
  const positionRow = createPositionRow(settings, i18n, container);
  settingsGrid.appendChild(positionRow);

  panel.appendChild(servicesRow);
  panel.appendChild(settingsGrid);
  panel.appendChild(createAdblockDetectionRow(settings, i18n, onAdblockDetectionChange));
  panel.appendChild(createBlockySettingsRow(settings, i18n, onSettingsChanged));

  // Hidden sites row
  const hiddenSites = settings.getHiddenSites();
  if (hiddenSites.size > 0) {
    panel.appendChild(createHiddenSitesRow(settings, i18n, hiddenSites.size));
  }

  // Back link
  const backLink = document.createElement("span");
  backLink.className = "settings-back";
  backLink.textContent = i18n.getMessage("back");
  backLink.addEventListener("click", () => {
    panel.classList.remove("active");
    const content = panel.parentElement?.querySelector(".content");
    content?.classList.remove("hidden");
    onSettingsChanged?.();
  });
  panel.appendChild(backLink);

  return panel;
}

function createBlockySettingsRow(
  settings: Settings,
  i18n: I18nAdapter,
  onSettingsChanged?: () => void
): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "setting-row blocky-settings";

  const label = document.createElement("label");
  label.className = "setting-label";
  label.textContent = i18n.getMessage("blockyLabel");

  const inputs = document.createElement("div");
  inputs.className = "blocky-inputs";

  const urlInput = document.createElement("input");
  urlInput.className = "spenn-id-input blocky-url-input";
  urlInput.type = "url";
  urlInput.autocomplete = "off";
  urlInput.spellcheck = false;
  urlInput.placeholder = i18n.getMessage("blockyUrlPlaceholder");
  urlInput.value = settings.getBlockyUrl?.() ?? "";
  urlInput.setAttribute("aria-label", i18n.getMessage("blockyUrlLabel"));

  const durationInput = document.createElement("input");
  durationInput.className = "spenn-id-input blocky-duration-input";
  durationInput.type = "text";
  durationInput.autocomplete = "off";
  durationInput.spellcheck = false;
  durationInput.placeholder = DEFAULT_BLOCKY_DURATION;
  durationInput.value = settings.getBlockyDuration?.() ?? DEFAULT_BLOCKY_DURATION;
  durationInput.setAttribute("aria-label", i18n.getMessage("blockyDurationLabel"));

  const hint = document.createElement("span");
  hint.className = "spenn-id-hint";
  hint.setAttribute("aria-live", "polite");
  const defaultHint = i18n.getMessage("blockyHint");
  hint.textContent = defaultHint;

  const clearError = () => {
    urlInput.removeAttribute("aria-invalid");
    durationInput.removeAttribute("aria-invalid");
    hint.classList.remove("invalid");
    hint.textContent = defaultHint;
  };

  urlInput.addEventListener("input", clearError);
  durationInput.addEventListener("input", clearError);

  urlInput.addEventListener("change", async () => {
    const raw = urlInput.value.trim();
    if (!raw) {
      await settings.setBlockyUrl(null);
      onSettingsChanged?.();
      return;
    }
    const normalized = normalizeBlockyUrl(raw);
    if (!normalized) {
      urlInput.setAttribute("aria-invalid", "true");
      hint.classList.add("invalid");
      hint.textContent = i18n.getMessage("blockyUrlInvalid");
      return;
    }
    urlInput.value = normalized;
    await settings.setBlockyUrl(normalized);
    onSettingsChanged?.();
  });

  durationInput.addEventListener("change", async () => {
    const normalized = normalizeBlockyDuration(durationInput.value);
    if (normalized === null) {
      durationInput.setAttribute("aria-invalid", "true");
      hint.classList.add("invalid");
      hint.textContent = i18n.getMessage("blockyDurationInvalid");
      return;
    }
    durationInput.value = normalized;
    await settings.setBlockyDuration(normalized);
    onSettingsChanged?.();
  });

  inputs.append(urlInput, durationInput);
  row.append(label, inputs, hint);
  return row;
}

function createSpennIdSettingsField(settings: Settings, i18n: I18nAdapter): HTMLDivElement {
  const field = createSpennIdField(i18n, settings.getSpennId() ?? "");
  field.input.addEventListener("change", async () => {
    if (!field.input.value.trim()) {
      await settings.setSpennId(null);
      return;
    }
    const spennId = normalizeSpennId(field.input.value);
    if (!spennId) {
      // Runs on blur, so don't pull focus back into the field.
      field.showInvalid(false);
      return;
    }
    field.input.value = spennId;
    await settings.setSpennId(spennId);
  });
  return field.element;
}

function createThemeRow(
  settings: Settings,
  i18n: I18nAdapter,
  shadowHost: HTMLElement
): HTMLDivElement {
  const themeRow = document.createElement("div");
  themeRow.className = "setting-row";

  const themeLabel = document.createElement("span");
  themeLabel.className = "setting-label";
  themeLabel.textContent = i18n.getMessage("appearance");

  const themeButtons = document.createElement("div");
  themeButtons.className = "theme-buttons";

  const themes = [
    { id: "light", label: i18n.getMessage("themeLight") },
    { id: "dark", label: i18n.getMessage("themeDark") },
    { id: "system", label: i18n.getMessage("themeSystem") },
  ];

  const currentTheme = settings.getTheme();
  themes.forEach((theme) => {
    const btn = document.createElement("span");
    btn.className = "theme-btn" + (currentTheme === theme.id ? " active" : "");
    btn.textContent = theme.label;
    btn.dataset.theme = theme.id;
    themeButtons.appendChild(btn);
  });

  themeButtons.addEventListener("click", async (e) => {
    const btn = (e.target as HTMLElement).closest(".theme-btn") as HTMLElement | null;
    if (!btn?.dataset.theme) return;

    const newTheme = btn.dataset.theme as "light" | "dark" | "system";
    await settings.setTheme(newTheme);
    applyThemeClass(shadowHost, newTheme);

    themeButtons.querySelectorAll(".theme-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
  });

  // Start minimized toggle
  const minimizeRow = document.createElement("div");
  minimizeRow.className = "toggle-row";
  minimizeRow.style.marginTop = "12px";

  const minimizeLabel = document.createElement("span");
  minimizeLabel.className = "setting-label";
  minimizeLabel.style.marginBottom = "0";
  minimizeLabel.textContent = i18n.getMessage("startMinimized");

  const minimizeToggle = document.createElement("span");
  minimizeToggle.className = "toggle-switch" + (settings.getStartMinimized() ? " active" : "");

  minimizeToggle.addEventListener("click", async () => {
    const isActive = minimizeToggle.classList.toggle("active");
    await settings.setStartMinimized(isActive);
  });

  minimizeRow.appendChild(minimizeLabel);
  minimizeRow.appendChild(minimizeToggle);

  themeRow.appendChild(themeLabel);
  themeRow.appendChild(themeButtons);
  themeRow.appendChild(minimizeRow);

  return themeRow;
}

function createPositionRow(
  settings: Settings,
  i18n: I18nAdapter,
  container: HTMLElement
): HTMLDivElement {
  const positionRow = document.createElement("div");
  positionRow.className = "setting-row";

  const positionLabel = document.createElement("span");
  positionLabel.className = "setting-label";
  positionLabel.textContent = i18n.getMessage("defaultPosition");

  const positionButtons = document.createElement("div");
  positionButtons.className = "theme-buttons position-buttons";

  const defaultPosition = settings.getDefaultPosition();
  const positions = [
    { id: "top-left", label: "↖" },
    { id: "top-right", label: "↗" },
    { id: "bottom-left", label: "↙" },
    { id: "bottom-right", label: "↘" },
  ];

  positions.forEach((pos) => {
    const btn = document.createElement("span");
    btn.className = "theme-btn" + (defaultPosition === pos.id ? " active" : "");
    btn.textContent = pos.label;
    btn.dataset.position = pos.id;
    positionButtons.appendChild(btn);
  });

  positionButtons.addEventListener("click", async (e) => {
    const btn = (e.target as HTMLElement).closest(".theme-btn") as HTMLElement | null;
    if (!btn?.dataset.position) return;

    const newPosition = btn.dataset.position as Position;
    await settings.setDefaultPosition(newPosition);

    positionButtons.querySelectorAll(".theme-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");

    container.classList.remove("bottom-right", "bottom-left", "top-right", "top-left");
    container.classList.add(newPosition);
  });

  positionRow.appendChild(positionLabel);
  positionRow.appendChild(positionButtons);

  return positionRow;
}

function createAdblockDetectionRow(
  settings: Settings,
  i18n: I18nAdapter,
  onChange: (enabled: boolean) => void
): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "setting-row";

  const toggleRow = document.createElement("div");
  toggleRow.className = "toggle-row";

  const label = document.createElement("span");
  label.className = "setting-label";
  label.style.marginBottom = "0";
  label.textContent = i18n.getMessage("adblockDetection");

  // Always visible so it is read before switching off; turns solid red once off
  const enabled = settings.getAdblockDetection();
  const warning = document.createElement("p");
  warning.id = "adblock-detection-warning";
  warning.className = "adblock-detection-warning" + (enabled ? "" : " off");
  warning.textContent = i18n.getMessage("adblockDetectionWarning");

  const toggle = document.createElement("span");
  toggle.className = "toggle-switch" + (enabled ? " active" : "");
  toggle.setAttribute("role", "switch");
  toggle.setAttribute("tabindex", "0");
  toggle.setAttribute("aria-checked", String(enabled));
  toggle.setAttribute("aria-label", label.textContent);
  toggle.setAttribute("aria-describedby", warning.id);

  const handleToggle = async () => {
    const isActive = toggle.classList.toggle("active");
    toggle.setAttribute("aria-checked", String(isActive));
    warning.classList.toggle("off", !isActive);
    onChange(isActive);
    await settings.setAdblockDetection(isActive);
  };
  toggle.addEventListener("click", handleToggle);
  toggle.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (!e.repeat) handleToggle();
    }
  });

  toggleRow.appendChild(label);
  toggleRow.appendChild(toggle);
  row.appendChild(toggleRow);
  row.appendChild(warning);

  return row;
}

function createHiddenSitesRow(
  settings: Settings,
  i18n: I18nAdapter,
  hiddenCount: number
): HTMLDivElement {
  const hiddenRow = document.createElement("div");
  hiddenRow.className = "setting-row";

  const hiddenLabel = document.createElement("span");
  hiddenLabel.className = "setting-label";
  hiddenLabel.textContent = i18n.getMessage("hiddenSites");

  const hiddenInfo = document.createElement("div");
  hiddenInfo.className = "hidden-sites-info";
  hiddenInfo.textContent =
    hiddenCount > 1
      ? i18n.getMessage("hiddenSitesCountPlural", hiddenCount.toString())
      : i18n.getMessage("hiddenSitesCount", hiddenCount.toString());

  const resetHidden = document.createElement("span");
  resetHidden.className = "reset-hidden";
  resetHidden.textContent = i18n.getMessage("reset");

  resetHidden.addEventListener("click", async () => {
    await settings.resetHiddenSites();
    hiddenRow.remove();
  });

  hiddenInfo.appendChild(document.createTextNode(" - "));
  hiddenInfo.appendChild(resetHidden);

  hiddenRow.appendChild(hiddenLabel);
  hiddenRow.appendChild(hiddenInfo);

  return hiddenRow;
}
