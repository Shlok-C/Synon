import type { PositionTracker } from "./positioning";
import type { ResizeEdge } from "./popup-ui";

/** A user-chosen popup size; an axis the user never dragged stays auto-fit. */
export interface PopupSize {
  width?: number;
  height?: number;
}

export const MIN_WIDTH = 220;
export const MIN_HEIGHT = 100;
const MARGIN = 8;

export interface ResizeOptions {
  tracker: PositionTracker;
  /** Called on every press/release, to stamp the button-action guard. */
  onActivity: () => void;
  /** A drag finished: the axes it changed, in px. */
  onEnd: (changed: PopupSize) => void;
  /** Double-click on a handle: back to the auto-fit size. */
  onReset: () => void;
}

// Wires the card's resize handles. A press on a handle behaves like a button
// press (mousedown preventDefault + stopPropagation): the page selection stays,
// no text selection starts, and the click-outside handler never sees it.
// Pointer capture keeps the drag alive when the cursor leaves the card or
// crosses an iframe.
export function attachResize(
  card: HTMLDivElement,
  handles: HTMLDivElement[],
  opts: ResizeOptions
): void {
  for (const handle of handles) {
    const edge = handle.dataset.edge as ResizeEdge;
    const movesLeft = edge === "left" || edge === "bottom-left";
    const movesRight = edge === "right" || edge === "bottom-right";
    const movesBottom = edge.startsWith("bottom");

    let drag: { pointerId: number; x0: number; y0: number; l0: number; t0: number; w0: number; h0: number; moved: boolean } | null = null;

    handle.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      const r = card.getBoundingClientRect();
      drag = { pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, l0: r.left, t0: r.top, w0: r.width, h0: r.height, moved: false };
      handle.setPointerCapture(e.pointerId);
      opts.tracker.suspend(true);
      opts.onActivity();
    });

    handle.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      const dx = e.clientX - drag.x0;
      const dy = e.clientY - drag.y0;
      if (dx === 0 && dy === 0) return;
      drag.moved = true;

      if (movesRight) {
        const maxW = Math.max(MIN_WIDTH, window.innerWidth - MARGIN - drag.l0);
        card.style.width = `${clamp(drag.w0 + dx, MIN_WIDTH, maxW)}px`;
        card.style.maxWidth = "none";
      } else if (movesLeft) {
        // The right edge stays put; the left edge stops at the minimum width.
        const right = drag.l0 + drag.w0;
        const left = clamp(drag.l0 + dx, MARGIN, right - MIN_WIDTH);
        card.style.left = `${left}px`;
        card.style.width = `${right - left}px`;
        card.style.maxWidth = "none";
      }
      if (movesBottom) {
        const maxH = Math.max(MIN_HEIGHT, window.innerHeight - MARGIN - drag.t0);
        card.style.height = `${clamp(drag.h0 + dy, MIN_HEIGHT, maxH)}px`;
      }
    });

    const end = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      const { moved } = drag;
      drag = null;
      // Before the compat mouseup: the mouseup handlers skip a just-ended drag.
      opts.onActivity();
      if (moved) {
        const r = card.getBoundingClientRect();
        if (movesLeft) {
          const anchor = opts.tracker.anchorRect();
          if (anchor) opts.tracker.setOffsetX(r.left - anchor.left);
        }
        const changed: PopupSize = {};
        if (movesLeft || movesRight) changed.width = Math.round(r.width);
        if (movesBottom) changed.height = Math.round(r.height);
        opts.onEnd(changed);
      }
      opts.tracker.suspend(false);
    };
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
    handle.addEventListener("lostpointercapture", end);

    handle.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      opts.onActivity();
      card.style.width = "";
      card.style.height = "";
      card.style.maxWidth = "";
      opts.tracker.setOffsetX(0);
      opts.tracker.suspend(false); // re-anchor to the selection at the auto-fit size
      opts.onReset();
    });
  }
}

/**
 * Applies a saved size to a card about to open at `top`, clamped to the
 * current viewport. Returns the width to position with (undefined = auto).
 */
export function applySavedSize(card: HTMLDivElement, size: PopupSize): number | undefined {
  let width: number | undefined;
  if (size.width) {
    width = clamp(size.width, MIN_WIDTH, Math.max(MIN_WIDTH, window.innerWidth - 2 * MARGIN));
    card.style.width = `${width}px`;
    card.style.maxWidth = "none";
  }
  return width;
}

/** Caps a saved height so the card, opened at `top`, stays on screen. */
export function applySavedHeight(card: HTMLDivElement, size: PopupSize, top: number): void {
  if (!size.height) return;
  const maxH = Math.max(MIN_HEIGHT, window.innerHeight - MARGIN - top);
  card.style.height = `${clamp(size.height, MIN_HEIGHT, maxH)}px`;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}
