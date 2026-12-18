// Drag-to-resize for the toolbar popup. Chrome sizes an extension popup window
// to its document (up to 800x600), so setting <html>'s width/height resizes the
// window live. Handles live in popup.html (`.popup-resize[data-edge]`); the top
// edge is anchored to the toolbar and isn't draggable.
//
// The size is kept in localStorage (synchronous on the extension origin), so
// the popup opens at the saved size with no flash at the default size. It's
// per device on purpose: the right size depends on the screen.

const SIZE_KEY = "synonToolbarPopupSize";
const MIN_W = 300;
const MAX_W = 800; // Chrome's popup limit
const MIN_H = 200;
const MAX_H = 600; // Chrome's popup limit

interface PopupSize {
  width?: number;
  height?: number;
}

const root = document.documentElement;

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

function readSaved(): PopupSize {
  try {
    const parsed = JSON.parse(localStorage.getItem(SIZE_KEY) || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function applyWidth(w: number): void {
  root.style.width = `${clamp(w, MIN_W, MAX_W)}px`;
  root.classList.add("sized-w");
}

function applyHeight(h: number): void {
  root.style.height = `${clamp(h, MIN_H, MAX_H)}px`;
  root.classList.add("sized-h");
}

function resetSize(): void {
  root.style.width = "";
  root.style.height = "";
  root.classList.remove("sized-w", "sized-h");
  localStorage.removeItem(SIZE_KEY);
}

// Apply the saved size before first paint (this script loads at the end of <body>).
const saved = readSaved();
if (typeof saved.width === "number") applyWidth(saved.width);
if (typeof saved.height === "number") applyHeight(saved.height);

for (const handle of Array.from(document.querySelectorAll<HTMLElement>(".popup-resize"))) {
  const edge = handle.dataset.edge || "";
  const movesLeft = edge === "left" || edge === "bottom-left";
  const movesRight = edge === "right" || edge === "bottom-right";
  const movesBottom = edge.startsWith("bottom");

  // Screen coordinates, not client: Chrome repositions the popup window as it
  // grows, which would shift clientX under a still pointer.
  let drag: { id: number; x0: number; y0: number; w0: number; h0: number; moved: boolean } | null = null;

  handle.addEventListener("pointerdown", (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault(); // no text selection while dragging
    // Start from the size already applied, if any; otherwise the window's own
    // size (content-sized, and capped at 600px tall by Chrome).
    const w0 = root.classList.contains("sized-w") ? parseFloat(root.style.width) : window.innerWidth;
    const h0 = root.classList.contains("sized-h") ? parseFloat(root.style.height) : window.innerHeight;
    drag = { id: e.pointerId, x0: e.screenX, y0: e.screenY, w0, h0, moved: false };
    handle.setPointerCapture(e.pointerId);
  });

  handle.addEventListener("pointermove", (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.screenX - drag.x0;
    const dy = e.screenY - drag.y0;
    if (dx === 0 && dy === 0) return;
    drag.moved = true;
    if (movesRight) applyWidth(drag.w0 + dx);
    else if (movesLeft) applyWidth(drag.w0 - dx);
    if (movesBottom) applyHeight(drag.h0 + dy);
  });

  const end = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { moved } = drag;
    drag = null;
    if (!moved) return;
    const next = readSaved();
    if (movesLeft || movesRight) next.width = parseFloat(root.style.width);
    if (movesBottom) next.height = parseFloat(root.style.height);
    localStorage.setItem(SIZE_KEY, JSON.stringify(next));
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
  handle.addEventListener("lostpointercapture", end);

  handle.addEventListener("dblclick", (e: MouseEvent) => {
    e.preventDefault();
    resetSize();
  });
}
