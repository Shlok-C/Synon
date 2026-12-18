const MARGIN = 8;
const POPUP_WIDTH_EST = 360;

// `width` is the card's real width once it has one (a user-resized card can be
// much wider than the estimate); `offsetX` is the user's horizontal shift from
// the selection's left edge (set by a left-edge resize drag).
function computePosition(
  rect: DOMRect,
  width: number = POPUP_WIDTH_EST,
  offsetX = 0
): { left: number; top: number } {
  const GAP = 6;
  const POPUP_HEIGHT_EST = 160;

  let top = rect.bottom + GAP;
  let left = rect.left + offsetX;

  if (top + POPUP_HEIGHT_EST > window.innerHeight - MARGIN) {
    top = rect.top - GAP - POPUP_HEIGHT_EST;
  }

  if (top < MARGIN) {
    top = MARGIN;
  }

  if (left + width > window.innerWidth - MARGIN) {
    left = window.innerWidth - MARGIN - width;
  }
  if (left < MARGIN) {
    left = MARGIN;
  }

  return { left, top };
}

function isRectInViewport(rect: DOMRect): boolean {
  return (
    rect.bottom > 0 &&
    rect.top < window.innerHeight &&
    rect.right > 0 &&
    rect.left < window.innerWidth &&
    rect.width > 0 &&
    rect.height > 0
  );
}

export interface PositionTracker {
  attach(card: HTMLDivElement, range: Range): void;
  detach(): void;
  computeInitialPosition(rect: DOMRect, width?: number): { left: number; top: number };
  /** The selection's current rect, or null when not attached. */
  anchorRect(): DOMRect | null;
  /** Keep the card shifted horizontally by `dx` from the selection's left edge. */
  setOffsetX(dx: number): void;
  /** Stop repositioning while the user is dragging a resize handle. */
  suspend(on: boolean): void;
}

export function createPositionTracker(): PositionTracker {
  let currentCard: HTMLDivElement | null = null;
  let currentRange: Range | null = null;
  let trackingRafId: number | null = null;
  let offsetX = 0;
  let suspended = false;

  function updatePopupPosition(): void {
    if (!currentCard || !currentRange || suspended) return;

    const rect = currentRange.getBoundingClientRect();

    if (!isRectInViewport(rect)) {
      currentCard.style.visibility = "hidden";
      return;
    }

    currentCard.style.visibility = "visible";
    const { left, top } = computePosition(rect, currentCard.offsetWidth || POPUP_WIDTH_EST, offsetX);
    currentCard.style.left = `${left}px`;
    currentCard.style.top = `${top}px`;
  }

  function onScrollOrResize(): void {
    if (trackingRafId !== null) return;
    trackingRafId = requestAnimationFrame(() => {
      trackingRafId = null;
      updatePopupPosition();
    });
  }

  return {
    attach(card: HTMLDivElement, range: Range): void {
      currentCard = card;
      currentRange = range;
      document.addEventListener("scroll", onScrollOrResize, true);
      window.addEventListener("resize", onScrollOrResize);
    },

    detach(): void {
      if (trackingRafId !== null) {
        cancelAnimationFrame(trackingRafId);
        trackingRafId = null;
      }
      document.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
      currentCard = null;
      currentRange = null;
      offsetX = 0;
      suspended = false;
    },

    computeInitialPosition: (rect: DOMRect, width?: number) => computePosition(rect, width),

    anchorRect(): DOMRect | null {
      return currentRange ? currentRange.getBoundingClientRect() : null;
    },

    setOffsetX(dx: number): void {
      offsetX = dx;
    },

    suspend(on: boolean): void {
      suspended = on;
      if (!on) onScrollOrResize();
    },
  };
}
