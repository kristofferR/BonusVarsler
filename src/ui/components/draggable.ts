/**
 * Draggable corner snap functionality
 */

import type { Position } from "../../config/constants.js";

export type PositionSaveCallback = (position: Position) => Promise<void>;
export type CleanupFunction = () => void;

const DRAG_THRESHOLD = 5; // Minimum pixels to move before considered a drag
// Keep in sync with CSS transition duration
const SNAPPING_DURATION_MS = 350;

/**
 * Make a container draggable to corners
 * Returns a cleanup function to remove event listeners
 */
export function makeCornerDraggable(
  container: HTMLElement,
  onPositionChange: PositionSaveCallback
): CleanupFunction {
  let isDragging = false;
  let hasMoved = false;
  let wasMidSnap = false;
  let pendingSnapPosition: Position | null = null;
  let docListenersAttached = false;
  let snapTimer: ReturnType<typeof setTimeout> | null = null;
  let startX = 0;
  let startY = 0;
  let startLeft = 0;
  let startTop = 0;
  let touchId: number | null = null;
  let activeIsTouch = false;

  function getContainerRect(): DOMRect {
    return container.getBoundingClientRect();
  }

  function clearSnapTimer(): void {
    if (snapTimer !== null) {
      clearTimeout(snapTimer);
      snapTimer = null;
    }
  }

  function attachDocumentListeners(isTouch: boolean): void {
    if (docListenersAttached) return;
    docListenersAttached = true;
    if (isTouch) {
      document.addEventListener("touchmove", onDragMove, { passive: false });
      document.addEventListener("touchend", onDragEnd, true);
      document.addEventListener("touchcancel", onDragEnd, true);
    } else {
      document.addEventListener("mousemove", onDragMove);
      document.addEventListener("mouseup", onDragEnd, true);
    }
  }

  function detachDocumentListeners(): void {
    if (!docListenersAttached) return;
    docListenersAttached = false;
    document.removeEventListener("mousemove", onDragMove);
    document.removeEventListener("mouseup", onDragEnd, true);
    document.removeEventListener("touchmove", onDragMove);
    document.removeEventListener("touchend", onDragEnd, true);
    document.removeEventListener("touchcancel", onDragEnd, true);
  }

  function onDragStart(e: MouseEvent | TouchEvent): void {
    const isTouch = e.type === "touchstart";
    if (isDragging) {
      // A second button or finger must not reset or restart the drag in progress. But a new
      // left press during a mouse drag, or a lone finger during a touch drag, means the
      // earlier release was missed: finish that drag first.
      const releaseWasMissed = isTouch
        ? activeIsTouch && (e as TouchEvent).touches.length === 1
        : !activeIsTouch && (e as MouseEvent).button === 0;
      if (!releaseWasMissed) return;
      finishDrag();
    }

    // Clear any stale drag-click suppression from a previous drag whose mouseup landed outside container
    hasMoved = false;

    if (!isTouch && (e as MouseEvent).button !== 0) {
      return;
    }

    // Don't drag if clicking on buttons
    const target = e.target as HTMLElement;
    if (target.closest("button, a, .settings-btn, .minimize-btn, .close-btn")) {
      return;
    }

    // When minimized, allow dragging from anywhere on container
    // When expanded, only allow dragging from header
    const isMinimized = container.classList.contains("minimized");
    if (!isMinimized && !target.closest(".header")) {
      return;
    }

    if (isTouch) {
      // The contact that just landed, not touches[0] (another finger may already be down)
      const touch = (e as TouchEvent).changedTouches[0];
      if (!touch) {
        return;
      }
      touchId = touch.identifier;
      startX = touch.clientX;
      startY = touch.clientY;
    } else {
      startX = (e as MouseEvent).clientX;
      startY = (e as MouseEvent).clientY;
    }

    // End any entrance animation (e.g. reminder slideIn) before measuring so it cannot
    // override inline drag transform or skew the anchor rect.
    container.classList.remove("animate-in");

    const rect = getContainerRect();
    startLeft = rect.left;
    startTop = rect.top;

    // If grabbed mid-snap, cancel the pending settle timer and freeze at the current visual rect
    if (snapTimer !== null) {
      clearSnapTimer();
      wasMidSnap = true;
      container.classList.remove("snapping");
      container.style.left = startLeft + "px";
      container.style.top = startTop + "px";
      container.style.right = "auto";
      container.style.bottom = "auto";
      container.style.transform = "";
    } else {
      wasMidSnap = false;
    }

    isDragging = true;
    activeIsTouch = isTouch;
    attachDocumentListeners(isTouch);
  }

  function onDragMove(e: MouseEvent | TouchEvent): void {
    if (!isDragging) return;

    // The initiating left-button release never reached the page (e.g. it landed on an open
    // context menu): finish the drag instead of following a released pointer.
    if (e.type === "mousemove" && ((e as MouseEvent).buttons & 1) === 0) {
      finishDrag();
      return;
    }

    let clientX: number;
    let clientY: number;

    if (e.type === "touchmove") {
      const touch = Array.from((e as TouchEvent).touches).find((t) => t.identifier === touchId);
      if (touch) {
        clientX = touch.clientX;
        clientY = touch.clientY;
      } else {
        return;
      }
    } else {
      clientX = (e as MouseEvent).clientX;
      clientY = (e as MouseEvent).clientY;
    }

    const deltaX = clientX - startX;
    const deltaY = clientY - startY;

    // Only start visual drag after threshold
    if (!hasMoved) {
      if (Math.abs(deltaX) < DRAG_THRESHOLD && Math.abs(deltaY) < DRAG_THRESHOLD) {
        return;
      }
      hasMoved = true;
      container.classList.add("dragging");
      // Remove position classes and anchor once with inline left/top; move via GPU transform
      container.classList.remove("bottom-right", "bottom-left", "top-right", "top-left");
      container.style.left = startLeft + "px";
      container.style.top = startTop + "px";
      container.style.right = "auto";
      container.style.bottom = "auto";
    }

    e.preventDefault();
    container.style.transform = `translate3d(${deltaX}px, ${deltaY}px, 0)`;
  }

  function onDragEnd(e: MouseEvent | TouchEvent): void {
    if (!isDragging) return;
    // Only the release (or cancellation) of the initiating input ends the drag
    if (e.type === "mouseup") {
      if ((e as MouseEvent).button !== 0) return;
    } else if (
      touchId !== null &&
      !Array.from((e as TouchEvent).changedTouches).some((t) => t.identifier === touchId)
    ) {
      return;
    }
    finishDrag();
  }

  function finishDrag(): void {
    isDragging = false;
    touchId = null;
    detachDocumentListeners();

    const shouldSnap = hasMoved || wasMidSnap;
    const didMove = hasMoved;
    const wasInterruptedSnap = wasMidSnap;
    const previousSnapPosition = pendingSnapPosition;
    wasMidSnap = false;

    // If we didn't actually move (and weren't mid-snap), let click events handle it
    if (!shouldSnap) {
      return;
    }

    container.classList.remove("dragging");

    // Calculate center of container (getBoundingClientRect includes current translate3d)
    const rect = getContainerRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    // Determine nearest corner
    const isRight = centerX > viewportWidth / 2;
    const isBottom = centerY > viewportHeight / 2;

    let position: Position;
    if (isBottom && isRight) position = "bottom-right";
    else if (isBottom && !isRight) position = "bottom-left";
    else if (!isBottom && isRight) position = "top-right";
    else position = "top-left";

    // Calculate target corner offset relative to the anchored (startLeft, startTop)
    const margin = 20;
    const targetLeft = isRight ? viewportWidth - rect.width - margin : margin;
    const targetTop = isBottom ? viewportHeight - rect.height - margin : margin;
    const snapDeltaX = targetLeft - startLeft;
    const snapDeltaY = targetTop - startTop;

    // GPU-composited snap animation via transform
    container.classList.add("snapping");
    container.style.transform = `translate3d(${snapDeltaX}px, ${snapDeltaY}px, 0)`;

    // After animation, clear transform & inline offsets and restore class-based corner positioning
    // (Never leave a persistent transform on .container at rest: fixed tooltips depend on it)
    clearSnapTimer();
    pendingSnapPosition = position;
    snapTimer = setTimeout(() => {
      snapTimer = null;
      pendingSnapPosition = null;
      container.classList.remove("snapping");
      container.style.left = "";
      container.style.top = "";
      container.style.right = "";
      container.style.bottom = "";
      container.style.transform = "";
      container.classList.add(position);
    }, SNAPPING_DURATION_MS);

    // Save position whenever moved, or when an interrupted snap resolves to a different corner
    if (didMove || (wasInterruptedSnap && position !== previousSnapPosition)) {
      void onPositionChange(position);
    }
  }

  // Prevent click events after drag
  function onClickCapture(e: MouseEvent): void {
    if (hasMoved) {
      e.stopPropagation();
      hasMoved = false;
    }
  }

  // Listen only on container while idle (0 document listeners until drag starts)
  container.addEventListener("mousedown", onDragStart);
  container.addEventListener("click", onClickCapture, true);
  container.addEventListener("touchstart", onDragStart, { passive: true });

  // Return cleanup function
  return function cleanup(): void {
    isDragging = false;
    touchId = null;
    wasMidSnap = false;
    pendingSnapPosition = null;
    clearSnapTimer();
    detachDocumentListeners();
    container.removeEventListener("mousedown", onDragStart);
    container.removeEventListener("click", onClickCapture, true);
    container.removeEventListener("touchstart", onDragStart);
  };
}
