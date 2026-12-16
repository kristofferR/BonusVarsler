import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { MatchResult } from "../src/core/merchant-matching.ts";
import type { Settings } from "../src/core/settings.ts";
import { AD_TEST_URLS } from "../src/config/constants.ts";
import { SERVICES_FALLBACK } from "../src/config/services.ts";
import { StaticI18n } from "../src/i18n/static-i18n.ts";
import { makeCornerDraggable } from "../src/ui/components/draggable.ts";
import { createNotification } from "../src/ui/views/notification.ts";
import { createReminderNotification } from "../src/ui/views/reminder.ts";

/**
 * Minimal in-memory DOM shim for testing BonusVarsler UI views and draggable behavior
 * in Bun without launching a browser.
 */
class MockClassList {
  private readonly classes = new Set<string>();

  add(...tokens: string[]): void {
    for (const token of tokens) {
      if (token) this.classes.add(token);
    }
  }

  remove(...tokens: string[]): void {
    for (const token of tokens) {
      this.classes.delete(token);
    }
  }

  contains(token: string): boolean {
    return this.classes.has(token);
  }

  toggle(token: string, force?: boolean): boolean {
    if (force !== undefined) {
      if (force) this.classes.add(token);
      else this.classes.delete(token);
      return force;
    }
    if (this.classes.has(token)) {
      this.classes.delete(token);
      return false;
    }
    this.classes.add(token);
    return true;
  }

  setFromString(value: string): void {
    this.classes.clear();
    for (const token of value.split(/\s+/)) {
      if (token) this.classes.add(token);
    }
  }

  toString(): string {
    return [...this.classes].join(" ");
  }
}

class MockNode extends EventTarget {
  parentElement: MockElement | null = null;
  childNodes: MockNode[] = [];
  private _textContent = "";

  get textContent(): string {
    return this._textContent;
  }

  set textContent(value: string) {
    this._textContent = value;
  }

  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.childNodes.indexOf(this);
    if (idx >= 0) this.parentElement.childNodes.splice(idx, 1);
    this.parentElement = null;
  }
}

class MockTextNode extends MockNode {
  constructor(text: string) {
    super();
    this.textContent = text;
  }
}

function matchesSimpleSelector(el: MockElement, selector: string): boolean {
  const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
  return parts.some((part) => {
    // Support simple tag, .class, compound .a.b, and [attr] checks
    let remaining = part;
    const attrMatches = [...remaining.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
    remaining = remaining.replace(/\[[^\]]+\]/g, "");
    for (const m of attrMatches) {
      const attrName = m[1]!;
      const expected = m[2];
      if (!el.hasAttribute(attrName)) return false;
      if (expected !== undefined && el.getAttribute(attrName) !== expected) return false;
    }
    const segments = remaining.split(".");
    const tag = segments[0]?.trim().toLowerCase();
    if (tag && tag !== "*" && el.tagName.toLowerCase() !== tag) {
      return false;
    }
    for (let i = 1; i < segments.length; i++) {
      const cls = segments[i]!;
      if (cls && !el.classList.contains(cls)) return false;
    }
    return true;
  });
}

class MockElement extends MockNode {
  readonly tagName: string;
  readonly classList = new MockClassList();
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> & {
    setProperty: (k: string, v: string) => void;
    cssText: string;
  };
  shadowRootRef: MockShadowRoot | null = null;
  value = "";
  hidden = false;
  title = "";
  src = "";
  alt = "";
  id = "";
  target = "";
  rel = "";
  type = "";
  inputMode = "";
  autocomplete = "";
  spellcheck = false;
  placeholder = "";
  innerHTML = "";
  offsetWidth = 100;
  offsetHeight = 16;
  offsetParent: unknown = {};
  focusedCount = 0;
  mockRect = { left: 520, top: 420, width: 360, height: 300, right: 880, bottom: 720 };

  get isConnected(): boolean {
    let cur: MockElement | null = this;
    while (cur) {
      if (cur.tagName === "BODY") return true;
      cur = cur.parentElement;
    }
    return false;
  }

  constructor(tagName: string) {
    super();
    this.tagName = tagName.toUpperCase();
    const styleObj: Record<string, string> & {
      setProperty: (k: string, v: string) => void;
      cssText: string;
    } = {
      cssText: "",
      setProperty(k: string, v: string) {
        styleObj[k] = v;
      },
    };
    this.style = styleObj;
  }

  get className(): string {
    return this.classList.toString();
  }

  set className(value: string) {
    this.classList.setFromString(value);
  }

  override get textContent(): string {
    if (this.childNodes.length === 1 && this.childNodes[0] instanceof MockTextNode) {
      return this.childNodes[0].textContent;
    }
    if (this.childNodes.length === 0) return super.textContent;
    return this.childNodes.map((c) => c.textContent).join("");
  }

  override set textContent(value: string) {
    this.childNodes = [];
    super.textContent = value;
    if (value) {
      const tn = new MockTextNode(value);
      tn.parentElement = this;
      this.childNodes.push(tn);
    }
  }

  appendChild<T extends MockNode>(child: T): T {
    child.remove();
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }

  append(...nodes: MockNode[]): void {
    for (const node of nodes) {
      this.appendChild(node);
    }
  }

  before(node: MockNode): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.childNodes.indexOf(this);
    if (idx >= 0) {
      node.parentElement = this.parentElement;
      this.parentElement.childNodes.splice(idx, 0, node);
    }
  }

  replaceChildren(...nodes: MockNode[]): void {
    for (const child of this.childNodes) {
      child.parentElement = null;
    }
    this.childNodes = [];
    for (const node of nodes) {
      this.appendChild(node);
    }
  }

  // Reflected like a real anchor, so code reading the attribute sees property writes
  get href(): string {
    return this.attributes.get("href") ?? "";
  }

  set href(value: string) {
    this.attributes.set("href", value);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  attachShadow(_init: { mode: "open" | "closed" }): MockShadowRoot {
    const sr = new MockShadowRoot(this);
    this.shadowRootRef = sr;
    return sr;
  }

  closest(selector: string): MockElement | null {
    let cur: MockElement | null = this;
    while (cur) {
      if (matchesSimpleSelector(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const results: MockElement[] = [];
    const walk = (node: MockElement) => {
      for (const child of node.childNodes) {
        if (child instanceof MockElement) {
          if (matchesSimpleSelector(child, selector)) {
            results.push(child);
          }
          walk(child);
        }
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getBoundingClientRect(): DOMRect {
    const dxMatch = this.style.transform?.match(/translate3d\(([-\d.]+)px,\s*([-\d.]+)px/);
    const dx = dxMatch ? parseFloat(dxMatch[1]!) : 0;
    const dy = dxMatch ? parseFloat(dxMatch[2]!) : 0;
    const baseLeft = this.style.left ? parseFloat(this.style.left) : this.mockRect.left;
    const baseTop = this.style.top ? parseFloat(this.style.top) : this.mockRect.top;
    const left = baseLeft + dx;
    const top = baseTop + dy;
    return {
      left,
      top,
      width: this.mockRect.width,
      height: this.mockRect.height,
      right: left + this.mockRect.width,
      bottom: top + this.mockRect.height,
      x: left,
      y: top,
      toJSON: () => ({}),
    };
  }

  focus(): void {
    this.focusedCount++;
  }

  click(): void {
    this.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
  }

  override dispatchEvent(event: Event): boolean {
    Object.defineProperty(event, "target", { value: this, configurable: true });
    return super.dispatchEvent(event);
  }
}

class MockShadowRoot extends MockElement {
  readonly host: MockElement;
  activeElement: MockElement | null = null;
  constructor(host: MockElement) {
    super("#shadow-root");
    this.host = host;
  }
}

interface ListenerRecord {
  type: string;
  listener: EventListenerOrEventListenerObject;
  options?: boolean | AddEventListenerOptions;
}

class MockDocument extends EventTarget {
  readonly body = new MockElement("body");
  readonly documentElement = new MockElement("html");
  activeElement: MockElement | null = null;
  readonly activeListeners: ListenerRecord[] = [];
  onBodyAppend?: (el: MockElement) => void;

  constructor() {
    super();
    const origAppend = this.body.appendChild.bind(this.body);
    this.body.appendChild = (<T extends MockNode>(child: T): T => {
      if (child instanceof MockElement) {
        this.onBodyAppend?.(child);
      }
      return origAppend(child);
    }) as typeof this.body.appendChild;
  }

  createElement(tag: string): MockElement {
    return new MockElement(tag);
  }

  createTextNode(text: string): MockTextNode {
    return new MockTextNode(text);
  }

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ): void {
    if (!listener) return;
    this.activeListeners.push({ type, listener, options });
    super.addEventListener(type, listener, options);
  }

  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ): void {
    if (!listener) return;
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const idx = this.activeListeners.findIndex((r) => {
      const rCapture = typeof r.options === "boolean" ? r.options : Boolean(r.options?.capture);
      return r.type === type && r.listener === listener && rCapture === capture;
    });
    if (idx >= 0) this.activeListeners.splice(idx, 1);
    super.removeEventListener(type, listener, options);
  }

  listenerTypes(): string[] {
    return this.activeListeners.map((r) => r.type);
  }
}

function makeMockSettings(overrides: Partial<Settings> = {}): Settings {
  let theme: "light" | "dark" | "system" = "light";
  let position: "bottom-right" | "bottom-left" | "top-right" | "top-left" = "bottom-right";
  let startMinimized = false;
  let adblockDetection = true;
  let spennId: string | null = null;
  const enabled = new Set(["trumf", "remember", "spenn"]);
  const hidden = new Set<string>();

  return {
    getPosition: () => position,
    getDefaultPosition: () => position,
    getTheme: () => theme,
    setTheme: async (t) => { theme = t; },
    getStartMinimized: () => startMinimized,
    setStartMinimized: async (v) => { startMinimized = v; },
    getAdblockDetection: () => adblockDetection,
    setAdblockDetection: async (v) => { adblockDetection = v; },
    setPositionForSite: async (p) => { position = p; },
    setDefaultPosition: async (p) => { position = p; },
    hideSite: async (h) => { hidden.add(h); },
    getHiddenSites: () => hidden,
    resetHiddenSites: async () => { hidden.clear(); },
    isServiceEnabled: (id) => enabled.has(id),
    setServiceEnabled: async (id, val) => { if (val) enabled.add(id); else enabled.delete(id); },
    getSpennId: () => spennId,
    setSpennId: async (id) => { spennId = id; },
    ...overrides,
  } as unknown as Settings;
}

function makeMatch(withDetails = true): MatchResult {
  const service = SERVICES_FALLBACK.remember!;
  return {
    merchant: { hostName: "komplett.no", name: "Komplett" },
    offer: {
      serviceId: "remember",
      urlName: "komplett",
      cashbackDescription: "Opptil 4,5%",
    },
    service,
    name: "Komplett",
    urlName: "komplett",
    cashbackDescription: "Opptil 4,5%",
    cashbackDetails: withDetails
      ? [
          { value: 4.5, type: "PERCENTAGE", description: "Tilbehør" },
          { value: 2.0, type: "PERCENTAGE", description: "PC og komponenter" },
          { value: 100, type: "FIXED", description: "Mobilabonnement" },
        ]
      : null,
  };
}

let mockDoc: MockDocument;
let origDocument: unknown;
let origWindow: unknown;
let origGetComputedStyle: unknown;

beforeEach(() => {
  mockDoc = new MockDocument();
  origDocument = (globalThis as Record<string, unknown>).document;
  origWindow = (globalThis as Record<string, unknown>).window;
  origGetComputedStyle = (globalThis as Record<string, unknown>).getComputedStyle;
  (globalThis as Record<string, unknown>).document = mockDoc;
  (globalThis as Record<string, unknown>).window = {
    innerWidth: 1000,
    innerHeight: 800,
    getSelection: () => null,
  };
  (globalThis as Record<string, unknown>).getComputedStyle = () => ({
    display: "block",
    visibility: "visible",
    opacity: "1",
  });
});

afterEach(() => {
  (globalThis as Record<string, unknown>).document = origDocument;
  (globalThis as Record<string, unknown>).window = origWindow;
  (globalThis as Record<string, unknown>).getComputedStyle = origGetComputedStyle;
});

describe("makeCornerDraggable optimizations", () => {
  test("registers 0 document listeners while idle and detaches on drag end", async () => {
    const container = new MockElement("div");
    container.className = "container bottom-right";
    const header = new MockElement("div");
    header.className = "header";
    container.appendChild(header);

    const savedPositions: string[] = [];
    const cleanup = makeCornerDraggable(container as unknown as HTMLElement, async (pos) => {
      savedPositions.push(pos);
    });

    // Zero document drag listeners at rest
    expect(mockDoc.listenerTypes()).toEqual([]);

    // Start mouse drag on header
    const down = Object.assign(new Event("mousedown", { bubbles: true }), {
      button: 0,
      clientX: 600,
      clientY: 500,
    });
    Object.defineProperty(down, "target", { value: header });
    EventTarget.prototype.dispatchEvent.call(container, down);

    expect(mockDoc.listenerTypes()).toEqual(["mousemove", "mouseup"]);

    // Move past threshold toward top-left
    const move1 = Object.assign(new Event("mousemove", { cancelable: true }), {
      buttons: 1,
      clientX: 100,
      clientY: 100,
    });
    mockDoc.dispatchEvent(move1);
    expect(container.classList.contains("dragging")).toBe(true);
    expect(container.style.left).toBe("520px");
    expect(container.style.top).toBe("420px");
    expect(container.style.transform).toBe("translate3d(-500px, -400px, 0)");

    // Second move updates transform only — anchored left/top do NOT mutate
    const move2 = Object.assign(new Event("mousemove", { cancelable: true }), {
      buttons: 1,
      clientX: 80,
      clientY: 90,
    });
    mockDoc.dispatchEvent(move2);
    expect(container.style.left).toBe("520px");
    expect(container.style.top).toBe("420px");
    expect(container.style.transform).toBe("translate3d(-520px, -410px, 0)");

    // Release -> detaches document listeners immediately and snaps via transform
    mockDoc.dispatchEvent(Object.assign(new Event("mouseup"), { button: 0 }));
    expect(mockDoc.listenerTypes()).toEqual([]);
    expect(container.classList.contains("snapping")).toBe(true);
    expect(container.style.transform).toBe("translate3d(-500px, -400px, 0)");
    expect(savedPositions).toEqual(["top-left"]);

    // Wait for snap completion: transform must be cleared so fixed tooltips aren't broken
    await new Promise((r) => setTimeout(r, 380));
    expect(container.classList.contains("snapping")).toBe(false);
    expect(container.classList.contains("top-left")).toBe(true);
    expect(container.style.transform).toBe("");
    expect(container.style.left).toBe("");
    expect(container.style.top).toBe("");

    cleanup();
  });

  test("attaches non-passive touchmove only during touch drag and cleans up on touchcancel", () => {
    const container = new MockElement("div");
    container.className = "container minimized bottom-right";
    const cleanup = makeCornerDraggable(container as unknown as HTMLElement, async () => {});

    expect(mockDoc.listenerTypes()).toEqual([]);

    const touchStart = Object.assign(new Event("touchstart", { bubbles: true }), {
      touches: [{ identifier: 1, clientX: 600, clientY: 500 }],
      changedTouches: [{ identifier: 1, clientX: 600, clientY: 500 }],
    });
    container.dispatchEvent(touchStart);

    expect(mockDoc.listenerTypes()).toEqual(["touchmove", "touchend", "touchcancel"]);
    const touchMoveRec = mockDoc.activeListeners.find((r) => r.type === "touchmove");
    expect(touchMoveRec?.options).toEqual({ passive: false });

    // touchcancel must cleanly detach all document listeners
    mockDoc.dispatchEvent(Object.assign(new Event("touchcancel"), { changedTouches: [{ identifier: 1 }] }));
    expect(mockDoc.listenerTypes()).toEqual([]);

    cleanup();
  });

  test("cleanup mid-drag and mid-snap detaches listeners and cancels pending snap timer", async () => {
    const container = new MockElement("div");
    container.className = "container bottom-right";
    const header = new MockElement("div");
    header.className = "header";
    container.appendChild(header);

    const cleanup = makeCornerDraggable(container as unknown as HTMLElement, async () => {});

    const down = Object.assign(new Event("mousedown"), { button: 0, clientX: 600, clientY: 500 });
    Object.defineProperty(down, "target", { value: header });
    EventTarget.prototype.dispatchEvent.call(container, down);

    mockDoc.dispatchEvent(Object.assign(new Event("mousemove", { cancelable: true }), { buttons: 1, clientX: 100, clientY: 100 }));
    mockDoc.dispatchEvent(Object.assign(new Event("mouseup"), { button: 0 }));
    expect(container.classList.contains("snapping")).toBe(true);

    // Close / cleanup before the 350ms snap timer fires
    cleanup();
    expect(mockDoc.listenerTypes()).toEqual([]);

    await new Promise((r) => setTimeout(r, 380));
    // Stale snap callback must NOT have run after cleanup
    expect(container.classList.contains("top-left")).toBe(false);
    expect(container.classList.contains("snapping")).toBe(true);
  });

  test("a second button press/release mid-drag does not reset or end the drag", () => {
    const container = new MockElement("div");
    container.className = "container bottom-right";
    const header = new MockElement("div");
    header.className = "header";
    container.appendChild(header);
    const button = new MockElement("button");
    container.appendChild(button);

    const saved: string[] = [];
    const cleanup = makeCornerDraggable(container as unknown as HTMLElement, async (pos) => {
      saved.push(pos);
    });

    const down = Object.assign(new Event("mousedown"), { button: 0, clientX: 600, clientY: 500 });
    Object.defineProperty(down, "target", { value: header });
    EventTarget.prototype.dispatchEvent.call(container, down);
    mockDoc.dispatchEvent(Object.assign(new Event("mousemove", { cancelable: true }), { buttons: 1, clientX: 100, clientY: 100 }));
    expect(container.classList.contains("dragging")).toBe(true);

    // Right-click over a control mid-drag: ignored, drag stays active
    const rightDown = Object.assign(new Event("mousedown"), { button: 2, clientX: 100, clientY: 100 });
    Object.defineProperty(rightDown, "target", { value: button });
    EventTarget.prototype.dispatchEvent.call(container, rightDown);
    mockDoc.dispatchEvent(Object.assign(new Event("mouseup"), { button: 2 }));
    expect(container.classList.contains("dragging")).toBe(true);
    expect(mockDoc.listenerTypes()).toEqual(["mousemove", "mouseup"]);

    // Releasing the initiating button still snaps and saves
    mockDoc.dispatchEvent(Object.assign(new Event("mouseup"), { button: 0 }));
    expect(container.classList.contains("dragging")).toBe(false);
    expect(container.classList.contains("snapping")).toBe(true);
    expect(saved).toEqual(["top-left"]);

    cleanup();
  });

  test("a new left press after a missed release re-anchors instead of jumping", () => {
    const container = new MockElement("div");
    container.className = "container bottom-right";
    const header = new MockElement("div");
    header.className = "header";
    container.appendChild(header);
    const cleanup = makeCornerDraggable(container as unknown as HTMLElement, async () => {});

    const press = (x: number, y: number) => {
      const down = Object.assign(new Event("mousedown"), { button: 0, clientX: x, clientY: y });
      Object.defineProperty(down, "target", { value: header });
      EventTarget.prototype.dispatchEvent.call(container, down);
    };
    press(600, 500);
    mockDoc.dispatchEvent(Object.assign(new Event("mousemove", { cancelable: true }), { buttons: 1, clientX: 100, clientY: 100 }));

    // mouseup was missed; a fresh press starts a new drag anchored at the new point
    press(300, 300);
    mockDoc.dispatchEvent(Object.assign(new Event("mousemove", { cancelable: true }), { buttons: 1, clientX: 320, clientY: 310 }));
    expect(container.style.transform).toBe("translate3d(20px, 10px, 0)");

    cleanup();
  });

  test("touch drag follows the contact that started it, not touches[0]", () => {
    const container = new MockElement("div");
    container.className = "container minimized bottom-right";
    const cleanup = makeCornerDraggable(container as unknown as HTMLElement, async () => {});

    // Finger A (id 1) already rests elsewhere; finger B (id 2) starts the drag
    const fingerA = { identifier: 1, clientX: 10, clientY: 10 };
    const start = Object.assign(new Event("touchstart", { bubbles: true }), {
      touches: [fingerA, { identifier: 2, clientX: 600, clientY: 500 }],
      changedTouches: [{ identifier: 2, clientX: 600, clientY: 500 }],
    });
    container.dispatchEvent(start);

    mockDoc.dispatchEvent(
      Object.assign(new Event("touchmove", { cancelable: true }), {
        touches: [fingerA, { identifier: 2, clientX: 620, clientY: 510 }],
      })
    );
    expect(container.style.transform).toBe("translate3d(20px, 10px, 0)");

    // Lifting B ends the drag even though A is still down
    mockDoc.dispatchEvent(
      Object.assign(new Event("touchend"), { changedTouches: [{ identifier: 2 }] })
    );
    expect(mockDoc.listenerTypes()).toEqual([]);

    // A missed touchend: a later lone finger replaces the stale drag instead of being ignored
    const lone = (id: number, x: number, y: number) =>
      container.dispatchEvent(
        Object.assign(new Event("touchstart", { bubbles: true }), {
          touches: [{ identifier: id, clientX: x, clientY: y }],
          changedTouches: [{ identifier: id, clientX: x, clientY: y }],
        })
      );
    lone(3, 600, 500);
    lone(4, 300, 300);
    mockDoc.dispatchEvent(
      Object.assign(new Event("touchmove", { cancelable: true }), {
        touches: [{ identifier: 4, clientX: 330, clientY: 300 }],
      })
    );
    expect(container.style.transform).toBe("translate3d(30px, 0px, 0)");

    cleanup();
  });

  test("a lost left-button release ends the drag on the next move instead of following the pointer", () => {
    const container = new MockElement("div");
    container.className = "container bottom-right";
    const header = new MockElement("div");
    header.className = "header";
    container.appendChild(header);
    const cleanup = makeCornerDraggable(container as unknown as HTMLElement, async () => {});

    const down = Object.assign(new Event("mousedown"), { button: 0, clientX: 600, clientY: 500 });
    Object.defineProperty(down, "target", { value: header });
    EventTarget.prototype.dispatchEvent.call(container, down);
    mockDoc.dispatchEvent(Object.assign(new Event("mousemove", { cancelable: true }), { buttons: 1, clientX: 100, clientY: 100 }));

    // mouseup never arrives; the next move reports no buttons held
    mockDoc.dispatchEvent(Object.assign(new Event("mousemove", { cancelable: true }), { buttons: 0, clientX: 300, clientY: 300 }));
    expect(container.classList.contains("dragging")).toBe(false);
    expect(container.classList.contains("snapping")).toBe(true);
    expect(mockDoc.listenerTypes()).toEqual([]);

    cleanup();
  });
});

describe("notification lazy DOM, single-pass mount, and lifecycle guards", () => {
  test("assembles shadow DOM + minimized class before mounting and defers settings & tooltip", () => {
    let mountedSnapshot: { hasStyle: boolean; hasContainer: boolean; isMinimized: boolean; hasTheme: boolean } | null = null;
    mockDoc.onBodyAppend = (el) => {
      if (!mountedSnapshot && el.shadowRootRef) {
        const sr = el.shadowRootRef;
        const container = sr.querySelector(".container");
        mountedSnapshot = {
          hasStyle: Boolean(sr.querySelector("style")),
          hasContainer: Boolean(container),
          isMinimized: Boolean(container?.classList.contains("minimized")),
          hasTheme: el.className === "tbvl-light",
        };
      }
    };

    let currentSpennId: string | null = null;
    const settings = makeMockSettings({
      getStartMinimized: () => true,
      getSpennId: () => currentSpennId,
    });

    const host = createNotification({
      match: makeMatch(true),
      settings,
      services: SERVICES_FALLBACK,
      i18n: new StaticI18n(),
      fetcher: {
        fetchFeed: async () => ({}),
        checkUrlBlocked: async () => false,
      },
      sessionStorage: { get: () => null, set: () => {} },
      currentHost: "komplett.no",
      currentPathname: "/",
    }) as unknown as MockElement;

    // Single-pass mount verification
    expect(mountedSnapshot).toEqual({
      hasStyle: true,
      hasContainer: true,
      isMinimized: true,
      hasTheme: true,
    });

    // Zero idle drag listeners on document (only Escape keydown; transient CSP listener allowed during probe)
    const dragListeners = mockDoc
      .listenerTypes()
      .filter((t) => ["mousemove", "mouseup", "touchmove", "touchend", "touchcancel"].includes(t));
    expect(dragListeners).toEqual([]);
    expect(mockDoc.listenerTypes()).toContain("keydown");

    const sr = host.shadowRootRef!;
    // Neither settings panel nor tooltip exists eagerly
    expect(sr.querySelector(".settings")).toBeNull();
    expect(sr.querySelector(".cashback-tooltip")).toBeNull();

    // First click on cashback lazily creates tooltip with all 3 detail items
    const cashback = sr.querySelector(".cashback")!;
    cashback.click();
    const tooltip = sr.querySelector(".cashback-tooltip");
    expect(tooltip).not.toBeNull();
    expect(sr.querySelectorAll(".cashback-tooltip-item").length).toBe(3);

    // Subsequent mouseenter reuses the exact same tooltip node
    cashback.dispatchEvent(new Event("mouseenter"));
    expect(sr.querySelectorAll(".cashback-tooltip").length).toBe(1);
    expect(sr.querySelector(".cashback-tooltip")).toBe(tooltip);

    // First click on settings lazily creates settings panel
    const settingsBtn = sr.querySelector(".settings-btn")!;
    settingsBtn.click();
    const panel = sr.querySelector(".settings");
    expect(panel).not.toBeNull();
    expect(panel!.classList.contains("active")).toBe(true);

    // Update SpennID and mark input invalid, then re-open settings -> reuses panel and syncs value
    const spennInput = panel!.querySelector(".spenn-id-input")!;
    spennInput.setAttribute("aria-invalid", "true");
    currentSpennId = "123456789";
    sr.querySelector(".settings-back")!.click();
    settingsBtn.click();

    expect(sr.querySelectorAll(".settings").length).toBe(1);
    expect(sr.querySelector(".settings")).toBe(panel);
    expect(spennInput.value).toBe("123456789");
    expect(spennInput.hasAttribute("aria-invalid")).toBe(false);

    // Closing removes keydown listener too
    sr.querySelector(".close-btn")!.click();
    expect(mockDoc.listenerTypes()).not.toContain("keydown");
  });

  test("guards recheck re-entrancy, post-close adblock mutations, and finite shake feedback", async () => {
    const initialResolvers: Array<(blocked: boolean) => void> = [];
    const fetcher = {
      fetchFeed: async () => ({}),
      checkUrlBlocked: () =>
        new Promise<boolean>((resolve) => {
          initialResolvers.push(resolve);
        }),
    };

    const host = createNotification({
      match: makeMatch(false),
      settings: makeMockSettings(),
      services: SERVICES_FALLBACK,
      i18n: new StaticI18n(),
      fetcher,
      sessionStorage: { get: () => null, set: () => {} },
      currentHost: "komplett.no",
      currentPathname: "/",
    }) as unknown as MockElement;

    const sr = host.shadowRootRef!;
    const actionBtn = sr.querySelector(".action-btn")!;

    // Close BEFORE initial detectAdblock resolves -> must not mutate actionBtn afterwards
    sr.querySelector(".close-btn")!.click();
    for (const resolve of initialResolvers) resolve(true);
    await new Promise((r) => setTimeout(r, 140));
    expect(actionBtn.classList.contains("adblock")).toBe(false);

    // Now test active notification with adblock detected, finite shake, and recheck re-entrancy
    const probeCount = AD_TEST_URLS.length;
    let recheckCallCount = 0;
    const pendingResolvers: Array<(v: boolean) => void> = [];
    const fetcher2 = {
      fetchFeed: async () => ({}),
      checkUrlBlocked: () => {
        recheckCallCount++;
        if (recheckCallCount <= probeCount) return Promise.resolve(true); // initial detectAdblock
        return new Promise<boolean>((resolve) => {
          pendingResolvers.push(resolve);
        });
      },
    };

    const host2 = createNotification({
      match: makeMatch(false),
      settings: makeMockSettings(),
      services: SERVICES_FALLBACK,
      i18n: new StaticI18n(),
      fetcher: fetcher2,
      sessionStorage: { get: () => null, set: () => {} },
      currentHost: "komplett.no",
      currentPathname: "/",
    }) as unknown as MockElement;

    await new Promise((r) => setTimeout(r, 150));
    const sr2 = host2.shadowRootRef!;
    const actionBtn2 = sr2.querySelector(".action-btn")!;
    const recheckIcon2 = sr2.querySelector(".recheck-icon")!;
    expect(actionBtn2.classList.contains("adblock")).toBe(true);

    // Clicking adblock button triggers finite shake and NEVER starts an infinite pulse
    actionBtn2.click();
    expect(actionBtn2.style.animation).toBe("shake 0.3s ease-in-out");
    actionBtn2.dispatchEvent(new Event("animationend"));
    expect(actionBtn2.style.animation).not.toContain("infinite");

    // Re-entrant recheck clicks while already checking must be ignored
    const callsBeforeRecheck = recheckCallCount;
    recheckIcon2.click();
    recheckIcon2.click();
    expect(recheckIcon2.classList.contains("spinning")).toBe(true);
    // Only one detectAdblock round should be triggered, not two
    expect(recheckCallCount - callsBeforeRecheck).toBe(probeCount);

    // Close mid-recheck and settle -> must not throw or mutate after close
    sr2.querySelector(".close-btn")!.click();
    for (const resolve of pendingResolvers) resolve(false);
    await new Promise((r) => setTimeout(r, 140));
    expect(actionBtn2.classList.contains("adblock")).toBe(true);
  });

  test("adblock detection setting skips the check, and its toggle applies to the open notification", async () => {
    let probes = 0;
    const settings = makeMockSettings();
    await settings.setAdblockDetection(false);

    const host = createNotification({
      match: makeMatch(false),
      settings,
      services: SERVICES_FALLBACK,
      i18n: new StaticI18n(),
      fetcher: {
        fetchFeed: async () => ({}),
        checkUrlBlocked: async () => {
          probes++;
          return true;
        },
      },
      sessionStorage: { get: () => null, set: () => {} },
      currentHost: "komplett.no",
      currentPathname: "/",
    }) as unknown as MockElement;

    const sr = host.shadowRootRef!;
    const actionBtn = sr.querySelector(".action-btn")!;
    const href = actionBtn.getAttribute("href");
    expect(href).toBeTruthy();

    // Switched off: nothing is probed (probes start synchronously) and the button stays usable
    expect(probes).toBe(0);
    expect(actionBtn.classList.contains("adblock")).toBe(false);

    sr.querySelector(".settings-btn")!.click();
    const warning = sr.querySelector(".adblock-detection-warning")!;
    const toggle = warning.parentElement!.querySelector(".toggle-switch")!;
    expect(toggle.classList.contains("active")).toBe(false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(warning.classList.contains("off")).toBe(true);

    // Switching on checks right away
    toggle.click();
    await new Promise((r) => setTimeout(r, 150));
    expect(settings.getAdblockDetection()).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(warning.classList.contains("off")).toBe(false);
    expect(probes).toBe(AD_TEST_URLS.length);
    expect(actionBtn.classList.contains("adblock")).toBe(true);
    expect(actionBtn.hasAttribute("href")).toBe(false);
    expect(actionBtn.getAttribute("aria-disabled")).toBe("true");

    // Switching off again restores the button
    toggle.click();
    expect(settings.getAdblockDetection()).toBe(false);
    expect(warning.classList.contains("off")).toBe(true);
    expect(actionBtn.classList.contains("adblock")).toBe(false);
    expect(actionBtn.getAttribute("href")).toBe(href);
    expect(actionBtn.hasAttribute("aria-disabled")).toBe(false);
  });
});

describe("reminder single-pass mount and focus cleanup", () => {
  test("mounts assembled tree in one pass and clears previousActiveElement on close", () => {
    const prevEl = new MockElement("button");
    mockDoc.activeElement = prevEl;

    let mountedSnapshot: { hasStyle: boolean; hasContainer: boolean; hasTheme: boolean } | null = null;
    mockDoc.onBodyAppend = (el) => {
      const sr = el.shadowRootRef;
      mountedSnapshot = {
        hasStyle: Boolean(sr?.querySelector("style")),
        hasContainer: Boolean(sr?.querySelector(".container")),
        hasTheme: el.className === "tbvl-light",
      };
    };

    const host = createReminderNotification({
      service: SERVICES_FALLBACK.trumf!,
      settings: makeMockSettings(),
      i18n: new StaticI18n(),
    }) as unknown as MockElement;

    expect(mountedSnapshot).toEqual({
      hasStyle: true,
      hasContainer: true,
      hasTheme: true,
    });
    // Only keydown on document, 0 drag listeners
    expect(mockDoc.listenerTypes()).toEqual(["keydown"]);

    const sr = host.shadowRootRef!;
    const closeBtn = sr.querySelector(".close-btn")!;
    expect(closeBtn.focusedCount).toBe(1);

    closeBtn.click();
    expect(prevEl.focusedCount).toBe(1);
    expect(mockDoc.listenerTypes()).toEqual([]);

    // Repeated close calls do not re-focus or retain previousActiveElement
    closeBtn.click();
    expect(prevEl.focusedCount).toBe(1);
  });
});

describe("CSS and interaction behavior invariants", () => {
  const baseCss = readFileSync(new URL("../src/ui/styles/base.css", import.meta.url), "utf8");
  const notifCss = readFileSync(new URL("../src/ui/styles/notification.css", import.meta.url), "utf8");
  const reminderCss = readFileSync(new URL("../src/ui/styles/reminder.css", import.meta.url), "utf8");
  const optionsCss = readFileSync(new URL("../options.css", import.meta.url), "utf8");

  test("removes heavy universal all:revert reset, avoids layout containment, and keeps reduced-motion scoped to adblock", () => {
    expect(baseCss).not.toContain("all: revert");
    expect(baseCss).not.toContain("contain: layout");
    expect(baseCss).not.toContain("prefers-reduced-motion");
    expect(notifCss).toContain("prefers-reduced-motion");
    expect(notifCss).not.toContain("transition: all");
    expect(optionsCss).not.toContain("transition: all");
    expect(notifCss).toContain("visibility: hidden");
    expect(reminderCss).toContain("visibility: hidden");
  });

  test("adblock pulse is finite and gated on expanded state so minimized warnings animate when revealed", () => {
    expect(notifCss).toMatch(/\.container:not\(\.minimized\)\s+\.action-btn\.adblock\s*\{[^}]*animation:\s*pulse\b/);
    expect(notifCss).not.toMatch(/^\.action-btn\.adblock\s*\{[^}]*animation:/m);
    expect(notifCss).not.toMatch(/animation:\s*pulse[^;]*infinite/);
  });

  test("starting a drag during reminder slideIn ends animate-in before anchoring and cleans up in capture phase", () => {
    const container = new MockElement("div");
    container.className = "container animate-in bottom-right";
    const header = new MockElement("div");
    header.className = "header";
    container.appendChild(header);

    let animateInRemovedBeforeMeasure = false;
    container.getBoundingClientRect = () => {
      animateInRemovedBeforeMeasure = !container.classList.contains("animate-in");
      return { left: 900, top: 600, right: 1260, bottom: 780, width: 360, height: 180 };
    };

    const cleanup = makeCornerDraggable(
      container as unknown as HTMLElement,
      async () => {}
    );

    const down = Object.assign(new Event("mousedown", { bubbles: true }), {
      button: 0,
      clientX: 950,
      clientY: 620,
    });
    Object.defineProperty(down, "target", { value: header });
    EventTarget.prototype.dispatchEvent.call(container, down);

    expect(animateInRemovedBeforeMeasure).toBe(true);
    expect(container.classList.contains("animate-in")).toBe(false);

    // Drag-end listeners must be registered in capture phase so page stopPropagation cannot leak them
    const mouseupRecord = mockDoc.activeListeners.find((l) => l.type === "mouseup");
    expect(mouseupRecord).toBeDefined();
    expect(mouseupRecord?.options).toBe(true);

    mockDoc.dispatchEvent(Object.assign(new Event("mouseup"), { button: 0 }));
    expect(mockDoc.listenerTypes()).toEqual([]);

    // Touch drag-end listeners also use capture phase
    const touchStart = Object.assign(new Event("touchstart", { bubbles: true }), {
      touches: [{ identifier: 1, clientX: 950, clientY: 620 }],
      changedTouches: [{ identifier: 1, clientX: 950, clientY: 620 }],
    });
    Object.defineProperty(touchStart, "target", { value: header });
    EventTarget.prototype.dispatchEvent.call(container, touchStart);

    expect(mockDoc.activeListeners.find((l) => l.type === "touchend")?.options).toBe(true);
    expect(mockDoc.activeListeners.find((l) => l.type === "touchcancel")?.options).toBe(true);
    mockDoc.dispatchEvent(Object.assign(new Event("touchcancel"), { changedTouches: [{ identifier: 1 }] }));
    expect(mockDoc.listenerTypes()).toEqual([]);

    cleanup();
  });

  test("interrupted snap that resolves to a new corner without movement still persists the new corner", () => {
    const container = new MockElement("div");
    container.className = "container bottom-right";
    const header = new MockElement("div");
    header.className = "header";
    container.appendChild(header);

    let currentRect = { left: 900, top: 600, right: 1260, bottom: 780, width: 360, height: 180 };
    container.getBoundingClientRect = () => currentRect;

    const savedPositions: string[] = [];
    const cleanup = makeCornerDraggable(container as unknown as HTMLElement, async (pos) => {
      savedPositions.push(pos);
    });

    // Drag slightly toward bottom-right so a bottom-right snap starts
    const down1 = Object.assign(new Event("mousedown", { bubbles: true }), {
      button: 0,
      clientX: 950,
      clientY: 620,
    });
    Object.defineProperty(down1, "target", { value: header });
    EventTarget.prototype.dispatchEvent.call(container, down1);
    mockDoc.dispatchEvent(Object.assign(new Event("mousemove"), { buttons: 1, clientX: 970, clientY: 630 }));
    mockDoc.dispatchEvent(Object.assign(new Event("mouseup"), { button: 0 }));
    expect(savedPositions).toEqual(["bottom-right"]);

    // Mid-snap, panel's center is now above viewport midpoint (e.g. tall panel), grab & release without moving
    currentRect = { left: 900, top: 20, right: 1260, bottom: 300, width: 360, height: 280 };
    const down2 = Object.assign(new Event("mousedown", { bubbles: true }), {
      button: 0,
      clientX: 950,
      clientY: 40,
    });
    Object.defineProperty(down2, "target", { value: header });
    EventTarget.prototype.dispatchEvent.call(container, down2);
    mockDoc.dispatchEvent(Object.assign(new Event("mouseup"), { button: 0 }));

    expect(savedPositions).toEqual(["bottom-right", "top-right"]);
    cleanup();
  });

  test("closing notification or reminder before DOMContentLoaded cancels deferred mount at document-start", () => {
    const savedBody = mockDoc.body;
    (mockDoc as unknown as { body: MockElement | null }).body = null;
    try {
      const notifHost = createNotification({
        match: makeMatch(false),
        settings: makeMockSettings(),
        services: SERVICES_FALLBACK,
        i18n: new StaticI18n(),
        fetcher: {
          fetchJSON: async () => null,
          fetchFeed: async () => null,
          checkUrlBlocked: async () => false,
        },
        sessionStorage: { get: () => null, set: () => {} },
        currentHost: "komplett.no",
        currentPathname: "/",
      });

      const reminderHost = createReminderNotification({
        service: SERVICES_FALLBACK.trumf!,
        settings: makeMockSettings(),
        i18n: new StaticI18n(),
      });

      // Press Escape before DOMContentLoaded fires (closes both views)
      mockDoc.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));

      // Restore body and fire DOMContentLoaded: closed views must NOT mount afterward
      (mockDoc as unknown as { body: MockElement | null }).body = savedBody;
      mockDoc.dispatchEvent(new Event("DOMContentLoaded"));
      expect(savedBody.childNodes).not.toContain(notifHost as unknown as MockElement);
      expect(savedBody.childNodes).not.toContain(reminderHost as unknown as MockElement);
    } finally {
      (mockDoc as unknown as { body: MockElement | null }).body = savedBody;
    }
  });
});
