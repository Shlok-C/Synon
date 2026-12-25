// --- Library (IndexedDB) — minimal inline reader/writer for the "Add to
// Library" toolbar button and locally-uploaded PDFs. Mirrors
// src/shared/library-db.ts's schema; kept as a small standalone copy since
// this file is plain JS copied verbatim by build.mjs, not bundled through
// the TS entry points.
// Wraps an IDBRequest's onsuccess/onerror callbacks in a Promise.
function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openLibraryDb() {
  // Version must stay in lockstep with src/shared/library-db.ts's DB_VERSION —
  // IndexedDB versioning is global per database name, not per caller, so a
  // mismatch throws a VersionError in whichever context opens second.
  const req = indexedDB.open("synon-library", 3);
  req.onupgradeneeded = () => {
    const db = req.result;
    if (!db.objectStoreNames.contains("items")) {
      const items = db.createObjectStore("items", { keyPath: "id" });
      items.createIndex("folderId", "folderId");
    }
    if (!db.objectStoreNames.contains("folders")) {
      db.createObjectStore("folders", { keyPath: "id" });
    }
    if (!db.objectStoreNames.contains("outlineCache")) {
      db.createObjectStore("outlineCache", { keyPath: "pdfKey" });
    }
    if (!db.objectStoreNames.contains("tombstones")) {
      db.createObjectStore("tombstones", { keyPath: "id" });
    }
  };
  return idbRequest(req);
}

async function loadLibraryItem(id) {
  try {
    const db = await openLibraryDb();
    if (!db.objectStoreNames.contains("items")) return null;
    const item = await idbRequest(db.transaction("items", "readonly").objectStore("items").get(id));
    return item || null;
  } catch {
    return null;
  }
}

async function findLibraryItemByUrl(url) {
  try {
    const db = await openLibraryDb();
    if (!db.objectStoreNames.contains("items")) return null;
    const all = await idbRequest(db.transaction("items", "readonly").objectStore("items").getAll());
    return (all || []).find((i) => i.type === "pdf" && i.sourceKind === "public" && i.url === url) || null;
  } catch {
    return null;
  }
}

async function addLibraryItem(item) {
  try {
    const db = await openLibraryDb();
    const full = Object.assign({}, item, { id: crypto.randomUUID(), dateAdded: Date.now() });
    await idbRequest(db.transaction("items", "readwrite").objectStore("items").add(full));
    return true;
  } catch {
    return false;
  }
}

async function renameLibraryItem(id, title) {
  try {
    const db = await openLibraryDb();
    const store = db.transaction("items", "readwrite").objectStore("items");
    const item = await idbRequest(store.get(id));
    if (!item) return false;
    item.title = title;
    await idbRequest(store.put(item));
    return true;
  } catch {
    return false;
  }
}

// --- Persistent LLM-outline cache — keyed the same way as the session-scoped
// heuristic schema cache (libraryId||pdfUrl), but lives in IndexedDB so a
// previously-opened PDF never re-triggers the LLM, even in a new session.
async function getCachedOutline(pdfKey) {
  try {
    const db = await openLibraryDb();
    if (!db.objectStoreNames.contains("outlineCache")) return undefined;
    return await idbRequest(db.transaction("outlineCache", "readonly").objectStore("outlineCache").get(pdfKey));
  } catch {
    return undefined;
  }
}

async function setCachedOutline(pdfKey, nodes) {
  try {
    const db = await openLibraryDb();
    const record = { pdfKey, nodes, cachedAt: Date.now() };
    await idbRequest(db.transaction("outlineCache", "readwrite").objectStore("outlineCache").put(record));
  } catch {
    // Cache failures (quota, private mode) shouldn't block showing the result.
  }
}

// Shared with inferOutlineFromSchema below — a run this excludes is never a heading candidate.
function isNoiseRun(r) {
  return r.isMargin || r.isTocPage || r.isRunningHeader;
}

// buildOutlineCandidates applies the same noise filter as inferOutlineFromSchema,
// plus a short-line cap (headings are short; this excludes body paragraphs) and a
// total-character budget to bound the LLM prompt's size/cost.
const OUTLINE_CANDIDATE_MAX_LINE_LEN = 120;
const OUTLINE_CANDIDATE_MAX_CHARS = 6000;

function buildOutlineCandidates(schema) {
  const candidates = [];
  let totalChars = 0;
  for (const r of schema.runs) {
    if (isNoiseRun(r)) continue;
    const text = r.text.trim();
    if (!text || text.length > OUTLINE_CANDIDATE_MAX_LINE_LEN) continue;
    if (totalChars + text.length > OUTLINE_CANDIDATE_MAX_CHARS) break;
    totalChars += text.length;
    candidates.push({
      text,
      pageIndex: r.pageIndex,
      isBold: !!r.isBold,
      isLarge: !!r.isLarge,
      isNumbered: !!r.isNumbered,
    });
  }
  return candidates;
}

function requestLlmOutline(candidates, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    // Payload shape must match GeneratePdfOutlineMessage in src/shared/messages.ts —
    // this file is plain JS outside the TS bundle and can't import that type directly.
    chrome.runtime.sendMessage({ type: "GENERATE_PDF_OUTLINE", candidates }, (response) => {
      clearTimeout(timer);
      if (chrome.runtime.lastError || !response) {
        resolve(null);
      } else {
        resolve(response.nodes);
      }
    });
  });
}

// --- arXiv ID detection ("Copy link to arXiv" in the ⋮ menu) ---
// New-style ids (2301.12345) and old-style ones (hep-th/9901001, math.GT/0309136).
// The version suffix is dropped so the link opens the paper's latest version.
const ARXIV_ID = "(\\d{4}\\.\\d{4,5}|[a-z-]+(?:\\.[A-Z]{2})?\\/\\d{7})(?:v\\d+)?";
const ARXIV_URL_RE = new RegExp("arxiv\\.org\\/(?:abs|pdf)\\/" + ARXIV_ID, "i");
// Text scan requires the "arXiv:" prefix (the margin stamp arXiv adds to page 1)
// so ordinary decimals like 1234.5678 never match.
const ARXIV_TEXT_RE = new RegExp("arXiv:\\s*" + ARXIV_ID, "i");

function arxivIdFromUrl(url) {
  const m = url && url.match(ARXIV_URL_RE);
  return m ? m[1] : null;
}

function arxivIdFromText(text) {
  const m = text.match(ARXIV_TEXT_RE);
  return m ? m[1] : null;
}

// --- Paper title detection (tab title + Library item names) ---
// Metadata titles are often empty or tool junk, so they're filtered first.
function isUsablePdfTitle(title, filename) {
  if (!title) return false;
  const t = title.trim();
  if (t.length < 4 || !/\p{L}/u.test(t)) return false;
  if (filename && t.toLowerCase() === filename.toLowerCase()) return false;
  if (/^(untitled|document\d*|title|slide \d+)$/i.test(t)) return false;
  if (/^microsoft (word|powerpoint|excel)\b/i.test(t)) return false;
  if (/\.(pdf|docx?|pptx?|tex|dvi|ps|indd)$/i.test(t)) return false;
  return true;
}

// The biggest-font text in the top 60% of page 1, in reading order. Rotated
// text (arXiv's margin stamp) is skipped, and the run must be clearly larger
// than the page's typical text, otherwise there's no visible title.
async function titleFromFirstPage(pdf) {
  const page = await pdf.getPage(1);
  const [, y0, , y1] = page.view;
  const content = await page.getTextContent();
  const items = content.items
    .filter((it) => it.str && it.str.trim() && Math.abs(it.transform[1]) < 0.01 && Math.abs(it.transform[2]) < 0.01)
    .map((it) => ({
      str: it.str,
      size: Math.abs(it.transform[3]),
      x: it.transform[4],
      y: it.transform[5],
      width: it.width,
    }));
  if (items.length === 0) return null;
  const sizes = items.map((it) => it.size).sort((a, b) => a - b);
  const median = sizes[Math.floor(sizes.length / 2)];
  const top = items.filter((it) => (it.y - y0) / (y1 - y0) > 0.4);
  if (top.length === 0) return null;
  const max = Math.max(...top.map((it) => it.size));
  if (max < median * 1.2) return null;
  const run = top
    .filter((it) => it.size >= max * 0.95)
    .sort((a, b) => (Math.abs(a.y - b.y) > max * 0.5 ? b.y - a.y : a.x - b.x));
  let text = "";
  let prev = null;
  for (const it of run) {
    // Same line and touching → no space (some PDFs split words into pieces).
    const touching = prev && Math.abs(prev.y - it.y) <= max * 0.5 && it.x - (prev.x + prev.width) < max * 0.15;
    text += (prev && !touching ? " " : "") + it.str;
    prev = it;
  }
  text = text.replace(/\s+/g, " ").trim().slice(0, 200);
  return /\p{L}/u.test(text) && text.length >= 4 ? text : null;
}

// Metadata title if usable, else the page-1 heuristic, else the filename.
async function detectPdfTitle(pdf, filename) {
  try {
    const { info, metadata } = await pdf.getMetadata();
    const candidate = (metadata && metadata.get("dc:title")) || (info && info.Title);
    if (isUsablePdfTitle(candidate, filename)) return candidate.trim().replace(/\s+/g, " ");
  } catch {}
  try {
    const fromPage = await titleFromFirstPage(pdf);
    if (fromPage) return fromPage;
  } catch {}
  return filename;
}

// Copies text; falls back to execCommand when the Clipboard API is blocked
// (an embedded viewer inside a host page's iframe, under its permissions policy).
async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

(async function () {
  const params = new URLSearchParams(location.search);
  let pdfUrl = params.get("file");
  const libraryId = params.get("libraryId");
  let libraryFilename = null;
  // True when the content script swapped an <embed>/<object>/<iframe> PDF on a
  // normal page for this viewer. Such an instance doesn't own the tab.
  const embedded = window.top !== window;

  if (!pdfUrl && libraryId) {
    const item = await loadLibraryItem(libraryId);
    if (item && item.pdfBytes) {
      pdfUrl = URL.createObjectURL(item.pdfBytes);
      libraryFilename = item.title;
    }
  }

  // --- DOM references ---
  const loadingEl = document.getElementById("loading");
  const errorEl = document.getElementById("error");
  const viewerEl = document.getElementById("viewer");
  const viewerScrollEl = document.getElementById("viewer-scroll");
  const toolbarEl = document.getElementById("toolbar");
  const zoomLevelEl = document.getElementById("zoom-level");
  const pageInputEl = document.getElementById("page-input");
  const totalPagesEl = document.getElementById("total-pages");
  const filenameEl = document.getElementById("filename");
  const sidebarEl = document.getElementById("sidebar");
  const sidebarToggleEl = document.getElementById("sidebar-toggle");
  const thumbPaneEl = document.getElementById("thumb-pane");
  const outlinePaneEl = document.getElementById("outline-pane");
  const moreBtnEl = document.getElementById("more-btn");
  const moreMenuEl = document.getElementById("more-menu");
  const copyArxivBtn = document.getElementById("copy-arxiv");
  const copyArxivDivider = document.getElementById("copy-arxiv-divider");
  const fitWidthBtn = document.getElementById("fit-width");
  const prevPageBtn = document.getElementById("prev-page");
  const nextPageBtn = document.getElementById("next-page");
  const zoomInBtn = document.getElementById("zoom-in");
  const zoomOutBtn = document.getElementById("zoom-out");
  const rotateBtn = document.getElementById("rotate-btn");
  const downloadBtn = document.getElementById("download-btn");
  const printBtn = document.getElementById("print-btn");
  const addLibraryBtn = document.getElementById("add-library-btn");
  // Resolves to the detected paper title once the PDF has loaded (see loadPdf).
  let titlePromise = null;

  if (!pdfUrl) {
    loadingEl.hidden = true;
    errorEl.hidden = false;
    errorEl.textContent = "No PDF URL provided.";
    return;
  }

  // Self-report on every load — not just fresh redirects — so tabs restored
  // directly to this viewer.html URL (Chrome's "Reopen closed tab", session
  // restore) are tracked for reload-recovery just like freshly-redirected ones.
  // Skipped for local library items: their pdfUrl is a blob: URL scoped to this
  // viewer instance, which would be dead by the time a restore tried to reuse it.
  // Also skipped when embedded in a page: the tab belongs to the host page, and
  // registering it would reopen the bare PDF in a new tab on extension reload.
  if (!libraryId && !embedded) {
    // Payload shape must match PDFViewerOpenedMessage in src/shared/messages.ts —
    // this file is plain JS outside the TS bundle and can't import that type directly.
    chrome.runtime.sendMessage({ type: "PDF_VIEWER_OPENED", url: pdfUrl });
  }

  // --- Add to Library button ---
  function setLibraryButtonSaved(saved) {
    addLibraryBtn.classList.toggle("active", saved);
    addLibraryBtn.title = saved ? "Already in Library" : "Add to Library";
    addLibraryBtn.disabled = saved;
  }

  if (libraryId) {
    setLibraryButtonSaved(true);
  } else {
    const existing = await findLibraryItemByUrl(pdfUrl);
    if (existing) {
      setLibraryButtonSaved(true);
    } else {
      addLibraryBtn.addEventListener("click", async () => {
        addLibraryBtn.disabled = true;
        const ok = await addLibraryItem({
          type: "pdf",
          sourceKind: "public",
          url: pdfUrl,
          title: titlePromise ? await titlePromise : document.title,
          faviconUrl: null,
          snapshotText: null,
          pdfBytes: null,
          folderId: null,
        });
        if (ok) setLibraryButtonSaved(true);
        else addLibraryBtn.disabled = false;
      });
    }
  }

  // --- PDF.js ---
  const pdfjsLib = await import("../build/pdf.mjs");
  pdfjsLib.GlobalWorkerOptions.workerSrc = "../build/pdf.worker.mjs";

  // --- State ---
  let pdf;
  let rotation = 0;
  let totalPages = 0;
  let currentPage = 1;
  let viewMode = "single"; // "single" | "two-up" | "grid"
  let sidebarOpen = true;
  let sidebarTab = "thumb"; // "thumb" | "outline"

  const DEFAULT_SCALE = 1.5; // 100% zoom
  let scale = DEFAULT_SCALE;
  const SCALE_STEP = 0.25;
  const SCALE_MIN = 0.5;
  const SCALE_MAX = 5.0;
  const GRID_SCALE_FACTOR = 0.4;

  const pageContainers = [];
  const renderedPages = new Set();
  const visiblePages = new Set();
  // PDFPageProxy of every page rendered at least once (pdf.js caches these
  // anyway), so its placeholder keeps the page's own size after eviction or a
  // zoom instead of page 1's — mixed portrait/landscape PDFs otherwise change
  // height above the reader and break rerender()'s scroll anchor.
  const pageProxies = new Map();
  let observer = null;

  // --- Performance settings (overridable from the extension popup) ---
  let renderWindow = 6;      // pages kept rendered on each side of the current page
  let outlineScanCap = 250;  // above this page count, the outline scan runs on demand
  let streamingEnabled = true; // fetch only viewed pages first (disableAutoFetch)
  let placeholderW = "";     // current placeholder CSS width, for canvas eviction
  let placeholderH = "";     // current placeholder CSS height, for canvas eviction

  const thumbContainers = [];
  const renderedThumbs = new Set();
  let thumbObserver = null;

  let outlineEntries = []; // flat list of { row, pageIndex } — the only fields updateActiveOutlineEntry reads

  function effectiveScale() {
    return viewMode === "grid" ? scale * GRID_SCALE_FACTOR : scale;
  }

  // --- Settings persistence ---
  function loadSettings() {
    return new Promise((resolve) => {
      chrome.storage.sync.get(
        ["pdfSidebarOpen", "pdfSidebarTab", "pdfStreaming", "pdfRenderWindow", "pdfOutlineScanCap"],
        (r) => {
          // viewMode intentionally NOT restored from storage — every PDF should
          // always open single-page by default, regardless of what mode was last
          // used elsewhere. See setViewMode(): the choice only applies in-session.
          // An embedded viewer is usually a narrow box in someone's page — give
          // the page itself the room; the sidebar is one click away.
          if (embedded) sidebarOpen = false;
          else if (typeof r.pdfSidebarOpen === "boolean") sidebarOpen = r.pdfSidebarOpen;
          if (r.pdfSidebarTab === "outline" || r.pdfSidebarTab === "thumb") {
            sidebarTab = r.pdfSidebarTab;
          }
          if (typeof r.pdfStreaming === "boolean") streamingEnabled = r.pdfStreaming;
          if (Number.isFinite(r.pdfRenderWindow) && r.pdfRenderWindow >= 2) {
            renderWindow = r.pdfRenderWindow;
          }
          if (Number.isFinite(r.pdfOutlineScanCap) && r.pdfOutlineScanCap >= 50) {
            outlineScanCap = r.pdfOutlineScanCap;
          }
          resolve();
        }
      );
    });
  }

  function saveSetting(key, value) {
    chrome.storage.sync.set({ [key]: value });
  }

  function getFilename() {
    return libraryFilename || decodeURIComponent(pdfUrl.split("/").pop() || "Document");
  }

  // Opens pdfUrl outside Synon. The background is told to let this URL through
  // first (PDF_BYPASS, shape must match PDFBypassMessage in
  // src/shared/messages.ts), otherwise its PDF detection would redirect the
  // navigation straight back here. Embedded viewers open a new tab instead of
  // navigating their own frame: the content script would re-wrap a PDF frame,
  // and it can't see the bypass list.
  function openOriginal() {
    chrome.runtime.sendMessage({ type: "PDF_BYPASS", url: pdfUrl }, () => {
      void chrome.runtime.lastError;
      if (embedded) window.open(pdfUrl, "_blank", "noopener");
      else location.href = pdfUrl;
    });
  }

  // --- Main load ---
  async function loadPdf() {
    loadingEl.hidden = false;
    errorEl.hidden = true;
    viewerEl.innerHTML = "";
    toolbarEl.style.display = "none";
    scale = DEFAULT_SCALE;

    try {
      const loadingTask = pdfjsLib.getDocument({
        url: pdfUrl,
        // Send the site's cookies, so PDFs behind a login (course portals,
        // webmail attachments) load like they did in the original tab. The
        // extension's <all_urls> host permission exempts this from CORS.
        withCredentials: !libraryId,
        rangeChunkSize: 65536,
        disableAutoFetch: streamingEnabled,
        disableStream: false,
      });
      loadingTask.onProgress = ({ loaded, total }) => {
        loadingEl.textContent = total
          ? "Loading PDF… " + Math.round((loaded / total) * 100) + "%"
          : "Loading PDF…";
      };
      pdf = await loadingTask.promise;
    } catch (err) {
      loadingEl.hidden = true;
      errorEl.hidden = false;
      errorEl.innerHTML = "";
      errorEl.appendChild(document.createTextNode("Failed to load PDF: " + err.message));
      const retryBtn = document.createElement("button");
      retryBtn.textContent = "Retry";
      retryBtn.addEventListener("click", loadPdf);
      errorEl.appendChild(document.createElement("br"));
      errorEl.appendChild(retryBtn);
      if (!libraryId) {
        // Hand the URL back to Chrome: it shows the PDF natively, or downloads
        // it if that's what the server intends.
        const originalBtn = document.createElement("button");
        originalBtn.textContent = "Open original";
        originalBtn.addEventListener("click", openOriginal);
        errorEl.appendChild(document.createTextNode(" "));
        errorEl.appendChild(originalBtn);
      }
      return;
    }

    loadingEl.hidden = true;

    const filename = getFilename();
    document.title = filename;
    filenameEl.textContent = filename;
    filenameEl.title = filename;

    toolbarEl.style.display = "flex";

    applyViewMode();
    applySidebarState();
    await initViewer();

    // Build sidebar content in parallel; they don't block viewer interaction
    buildThumbnailPane();
    initOutline();
    detectArxivLink();
    titlePromise = detectPdfTitle(pdf, filename);
    applyPdfTitle(filename);
  }

  // Tab and toolbar show the paper's title (the filename stays as the
  // toolbar tooltip and the download name). Saving to the Library uses
  // document.title / tab.title, so every save path gets the real title.
  async function applyPdfTitle(filename) {
    const title = await titlePromise;
    document.title = title;
    filenameEl.textContent = title;
    filenameEl.title = filename;
    // An upload still named after its file (the popup can't read PDFs) takes
    // the detected title once; a name the user chose never ends in .pdf here.
    if (libraryId && title !== filename && /\.pdf$/i.test(libraryFilename || "")) {
      if (await renameLibraryItem(libraryId, title)) libraryFilename = title;
    }
  }

  // --- arXiv link: the URL first (free), else the page 1–2 text (the stamp) ---
  let arxivUrl = null;
  async function detectArxivLink() {
    arxivUrl = null;
    copyArxivBtn.hidden = copyArxivDivider.hidden = true;
    let id = libraryId ? null : arxivIdFromUrl(pdfUrl);
    try {
      for (let i = 1; !id && i <= Math.min(2, pdf.numPages); i++) {
        const content = await (await pdf.getPage(i)).getTextContent();
        id = arxivIdFromText(content.items.map((it) => it.str).join(" "));
      }
    } catch {
      // Text extraction failing just means no arXiv button.
    }
    if (!id) return;
    arxivUrl = "https://arxiv.org/abs/" + id;
    copyArxivBtn.title = arxivUrl;
    copyArxivBtn.hidden = copyArxivDivider.hidden = false;
  }

  // --- Page tracking ---
  function updatePageInfo() {
    if (document.activeElement !== pageInputEl) {
      pageInputEl.value = String(currentPage);
    }
    totalPagesEl.textContent = String(totalPages);
  }

  function onPageChange() {
    updatePageInfo();
    updateActiveThumb();
    updateActiveOutlineEntry();
    evictDistantPages();
  }

  // Cancels a page's in-flight render task, if any, and clears the marker field.
  function cancelRenderTask(container) {
    if (container._renderTask) {
      try { container._renderTask.cancel(); } catch {}
      container._renderTask = null;
    }
  }

  // Resets a page container to its placeholder appearance (used both when
  // freshly creating containers and when evicting a previously-rendered page).
  function applyPlaceholderStyle(container, index) {
    container.innerHTML = "";
    container._textLayer = container._findLayer = null;
    container.className = "page-container page page-placeholder";
    const known = pageProxies.get(index);
    if (known) {
      const size = snappedSize(known.getViewport({ scale: effectiveScale(), rotation }));
      container.style.width = size.w;
      container.style.height = size.h;
    } else {
      if (placeholderW) container.style.width = placeholderW;
      if (placeholderH) container.style.height = placeholderH;
    }
    container.textContent = "Page " + (index + 1);
  }

  // Computes the placeholder canvas size from page 1's viewport at the
  // current scale/rotation, snapped to whole device pixels.
  async function computePlaceholderSize() {
    const firstPage = await pdf.getPage(1);
    return snappedSize(firstPage.getViewport({ scale: effectiveScale(), rotation }));
  }

  // A viewport's CSS size snapped to whole device pixels (as renderPage sizes canvases).
  function snappedSize(viewport) {
    const dpr = window.devicePixelRatio || 1;
    return {
      w: (Math.ceil(viewport.width * dpr) / dpr) + "px",
      h: (Math.ceil(viewport.height * dpr) / dpr) + "px",
    };
  }

  // Restore a rendered page back to a lightweight placeholder, freeing its canvas.
  function resetToPlaceholder(index) {
    const container = pageContainers[index];
    if (!container) return;
    cancelRenderTask(container);
    applyPlaceholderStyle(container, index);
    renderedPages.delete(index);
  }

  // Evict rendered pages farther than renderWindow from the current page.
  // A visible page is never evicted: after an instant jump (find, outline)
  // currentPage can lag the pages that just came into view, and an evicted
  // page that stays in view gets no new intersection event to re-render it.
  function evictDistantPages() {
    const cur = currentPage - 1;
    for (const idx of [...renderedPages]) {
      if (Math.abs(idx - cur) > renderWindow && !visiblePages.has(idx)) resetToPlaceholder(idx);
    }
  }

  function updateCurrentPage() {
    if (visiblePages.size === 0) return;
    const scrollMid = viewerScrollEl.scrollTop + viewerScrollEl.clientHeight / 2;
    // Only the handful of currently-visible pages are inspected (not all N).
    let topmostRowY = Infinity;
    let newIdx = -1;
    let maxVisible = -1;
    for (const i of visiblePages) {
      const c = pageContainers[i];
      if (!c) continue;
      if (i > maxVisible) maxVisible = i;
      const cTop = c.offsetTop - viewerEl.offsetTop;
      const cBottom = cTop + c.offsetHeight;
      if (cBottom > scrollMid && (cTop < topmostRowY || (cTop === topmostRowY && i < newIdx))) {
        topmostRowY = cTop;
        newIdx = i;
      }
    }
    // Near the end of the document nothing sits below the midpoint — use the last visible page.
    if (newIdx === -1) newIdx = maxVisible;
    if (newIdx === -1) return;
    const newPage = newIdx + 1;
    if (newPage !== currentPage) {
      currentPage = newPage;
      onPageChange();
    }
  }

  let scrollRaf = null;
  viewerScrollEl.addEventListener("scroll", () => {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = null;
      updateCurrentPage();
    });
  });

  function updateZoomLabel() {
    zoomLevelEl.textContent = Math.round((scale / DEFAULT_SCALE) * 100) + "%";
  }

  // --- Page rendering ---
  async function renderPage(index) {
    if (renderedPages.has(index)) return;
    renderedPages.add(index);

    const container = pageContainers[index];
    const pageNum = index + 1;
    const page = await pdf.getPage(pageNum);
    pageProxies.set(index, page);
    const vpScale = effectiveScale();
    const viewport = page.getViewport({ scale: vpScale, rotation });

    container.innerHTML = "";
    container._textLayer = container._findLayer = null;
    container.className = "page-container page";

    const dpr = window.devicePixelRatio || 1;
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width * dpr);
    canvas.height = Math.ceil(viewport.height * dpr);
    const cssW = (canvas.width / dpr) + "px";
    const cssH = (canvas.height / dpr) + "px";
    container.style.width = cssW;
    container.style.height = cssH;
    canvas.style.width = cssW;
    canvas.style.height = cssH;
    container.appendChild(canvas);

    const ctx = canvas.getContext("2d");
    const renderTask = page.render({
      canvasContext: ctx,
      viewport,
      transform: [dpr, 0, 0, dpr, 0, 0],
    });
    container._renderTask = renderTask;
    try {
      await renderTask.promise;
    } catch (err) {
      if (err && err.name === "RenderingCancelledException") {
        renderedPages.delete(index);
        return;
      }
      throw err;
    } finally {
      if (container._renderTask === renderTask) container._renderTask = null;
    }

    const textContent = await page.getTextContent();
    if (!pageTextIndex.has(index)) indexPageText(index, textContent.items);
    // Evicted (or rerendered) while the text was being fetched: the canvas is
    // gone, and a text layer appended now would land on the placeholder.
    if (!canvas.isConnected) return;
    const textLayerDiv = document.createElement("div");
    textLayerDiv.className = "textLayer";
    container.appendChild(textLayerDiv);

    const textLayer = new pdfjsLib.TextLayer({
      textContentSource: textContent,
      container: textLayerDiv,
      viewport,
    });
    await textLayer.render();
    if (canvas.isConnected) {
      container._textLayer = { layer: textLayer, div: textLayerDiv, marked: [] };
      container._viewport = viewport;
      onTextLayerReady(index);
    }

    // Free canvases for pages now far from the viewport.
    evictDistantPages();
  }

  function createObserver() {
    return new IntersectionObserver(
      (entries) => {
        // Track visibility first, so currentPage is current before any render
        // (and its eviction pass) starts.
        for (const entry of entries) {
          const idx = parseInt(entry.target.getAttribute("data-page-number"), 10) - 1;
          if (entry.isIntersecting) visiblePages.add(idx);
          else visiblePages.delete(idx);
        }
        updateCurrentPage();
        for (const entry of entries) {
          const idx = parseInt(entry.target.getAttribute("data-page-number"), 10) - 1;
          if (entry.isIntersecting) {
            renderPage(idx);
          } else {
            // Cancel a still-pending render for a page that scrolled away mid-render
            // (_renderTask is non-null only while a render is in flight).
            const c = pageContainers[idx];
            if (c) cancelRenderTask(c);
          }
        }
      },
      { root: viewerScrollEl, rootMargin: "200px" }
    );
  }

  // --- Free-canvas side margins ---
  const EDGE_VISIBLE = 50; // px of the page edge that stays visible at a pan extreme

  let padWidth = 0; // the scroller width the current --side-pad was computed for

  function applyCanvasPadding() {
    padWidth = viewerScrollEl.clientWidth;
    if (viewMode === "grid") {
      viewerEl.style.removeProperty("--side-pad");
      return;
    }
    const pad = Math.max(0, viewerScrollEl.clientWidth - EDGE_VISIBLE);
    viewerEl.style.setProperty("--side-pad", pad + "px");
  }

  function centerHorizontally() {
    viewerScrollEl.scrollLeft = (viewerScrollEl.scrollWidth - viewerScrollEl.clientWidth) / 2;
  }

  async function initViewer() {
    viewerEl.innerHTML = "";
    pageContainers.length = 0;
    pageProxies.clear();
    renderedPages.clear();
    visiblePages.clear();
    pageTextIndex.clear();
    pageGlyphs.clear();
    if (observer) observer.disconnect();

    viewerEl.style.setProperty("--scale-factor", String(effectiveScale()));
    updateZoomLabel();

    const ph = await computePlaceholderSize();
    placeholderW = ph.w;
    placeholderH = ph.h;
    for (let i = 0; i < pdf.numPages; i++) {
      const container = document.createElement("div");
      container.setAttribute("data-page-number", String(i + 1));
      applyPlaceholderStyle(container, i);
      viewerEl.appendChild(container);
      pageContainers.push(container);
    }

    totalPages = pdf.numPages;
    currentPage = 1;
    pageInputEl.max = String(totalPages);
    updatePageInfo();

    observer = createObserver();
    for (const container of pageContainers) observer.observe(container);

    applyCanvasPadding();
    centerHorizontally();
  }

  // --- Scroll anchor: keeps the reader's spot across a zoom/rotate/relayout ---
  // A point in the viewport (default: its centre) is pinned to the same spot
  // on the same page: the page nearest it, the point's fraction across that
  // page (unclamped, so a gutter/margin point works too) and its offset in
  // the viewport. Fractions don't depend on scale, so the anchor survives any
  // resize of the pages. Never recentre here: in two-page view the centre is
  // the gutter, which threw a zoomed-in reader off their page.
  function captureAnchor(focus) {
    const sr = viewerScrollEl.getBoundingClientRect();
    const x = focus ? focus.x : sr.left + viewerScrollEl.clientWidth / 2;
    const y = focus ? focus.y : sr.top + viewerScrollEl.clientHeight / 2;
    const candidates = visiblePages.size ? [...visiblePages] : pageContainers.map((_, i) => i);
    let best = null;
    let bestD = Infinity;
    for (const i of candidates) {
      const c = pageContainers[i];
      if (!c) continue;
      const r = c.getBoundingClientRect();
      const dx = Math.max(r.left - x, 0, x - r.right);
      const dy = Math.max(r.top - y, 0, y - r.bottom);
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        best = { index: i, fx: (x - r.left) / (r.width || 1), fy: (y - r.top) / (r.height || 1), vx: x - sr.left, vy: y - sr.top };
      }
    }
    return best;
  }

  function restoreAnchor(anchor) {
    const c = anchor && pageContainers[anchor.index];
    if (!c) return;
    const sr = viewerScrollEl.getBoundingClientRect();
    const r = c.getBoundingClientRect();
    const x = r.left - sr.left + viewerScrollEl.scrollLeft + anchor.fx * r.width;
    const y = r.top - sr.top + viewerScrollEl.scrollTop + anchor.fy * r.height;
    viewerScrollEl.scrollTo(x - anchor.vx, y - anchor.vy);
  }

  // Overlapping rerenders (a Ctrl+wheel burst) share the first one's anchor,
  // and only the latest one restores it: an anchor captured after an earlier
  // rerender resized the pages but before its rAF scrolled would be wrong.
  let pendingAnchor = null;
  let rerenderGen = 0;

  // focus: viewport point to keep fixed (the cursor for Ctrl+wheel); default
  // the viewport centre. center: recentre horizontally (view-mode switches).
  async function rerender({ focus = null, center = false, anchor: given = null } = {}) {
    const anchor = given || pendingAnchor || captureAnchor(focus);
    pendingAnchor = anchor;
    const gen = ++rerenderGen;

    renderedPages.clear();
    visiblePages.clear();
    if (observer) observer.disconnect();
    // Cancel any in-flight renders before tearing down their canvases.
    for (const container of pageContainers) cancelRenderTask(container);

    viewerEl.style.setProperty("--scale-factor", String(effectiveScale()));
    updateZoomLabel();

    const ph = await computePlaceholderSize();
    placeholderW = ph.w;
    placeholderH = ph.h;

    for (let i = 0; i < pageContainers.length; i++) {
      applyPlaceholderStyle(pageContainers[i], i);
    }

    requestAnimationFrame(() => {
      if (gen !== rerenderGen) return;
      pendingAnchor = null;
      applyCanvasPadding();
      restoreAnchor(anchor);
      if (center) centerHorizontally();
    });

    observer = createObserver();
    for (const container of pageContainers) observer.observe(container);
  }

  // --- Zoom controls ---
  function zoomIn(focus = null) {
    if (scale >= SCALE_MAX) return;
    scale = Math.min(scale + SCALE_STEP, SCALE_MAX);
    rerender({ focus });
  }

  function zoomOut(focus = null) {
    if (scale <= SCALE_MIN) return;
    scale = Math.max(scale - SCALE_STEP, SCALE_MIN);
    rerender({ focus });
  }

  function resetZoom() {
    scale = DEFAULT_SCALE;
    rerender();
  }

  function fitWidth() {
    if (viewMode === "grid") return;
    const availableWidth = viewerScrollEl.clientWidth - 16;
    pdf.getPage(1).then((page) => {
      const unscaledVp = page.getViewport({ scale: 1, rotation });
      scale = Math.min(Math.max(availableWidth / unscaledVp.width, SCALE_MIN), SCALE_MAX);
      rerender();
    });
  }

  zoomInBtn.addEventListener("click", () => zoomIn());
  zoomOutBtn.addEventListener("click", () => zoomOut());
  fitWidthBtn.addEventListener("click", fitWidth);

  // --- Page navigation ---
  function goToPage(pageNum) {
    const clamped = Math.max(1, Math.min(pageNum, totalPages));
    const el = pageContainers[clamped - 1];
    if (el) el.scrollIntoView({ behavior: "smooth" });
  }

  prevPageBtn.addEventListener("click", () => {
    if (currentPage > 1) goToPage(currentPage - 1);
  });
  nextPageBtn.addEventListener("click", () => {
    if (currentPage < totalPages) goToPage(currentPage + 1);
  });

  pageInputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const val = parseInt(pageInputEl.value, 10);
      if (!isNaN(val)) goToPage(val);
      pageInputEl.blur();
    } else if (e.key === "Escape") {
      pageInputEl.value = String(currentPage);
      pageInputEl.blur();
    }
  });
  pageInputEl.addEventListener("blur", () => {
    const val = parseInt(pageInputEl.value, 10);
    if (!isNaN(val) && val !== currentPage) goToPage(val);
    else pageInputEl.value = String(currentPage);
  });

  // --- Download ---
  // Saves the bytes pdf.js already holds via a same-origin blob: URL. A plain
  // <a download href=pdfUrl> doesn't work here: Chrome ignores `download` on
  // cross-origin links and navigates instead, which just reopened the viewer.
  downloadBtn.addEventListener("click", async () => {
    if (!pdf) return;
    const filename = getFilename();
    downloadBtn.disabled = true;
    try {
      const data = await pdf.getData();
      const blobUrl = URL.createObjectURL(new Blob([data], { type: "application/pdf" }));
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = filename.toLowerCase().endsWith(".pdf") ? filename : filename + ".pdf";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    } finally {
      downloadBtn.disabled = false;
    }
  });

  // --- Print ---
  printBtn.addEventListener("click", () => window.print());

  // --- Rotate ---
  rotateBtn.addEventListener("click", () => {
    rotation = (rotation + 90) % 360;
    rerender();
    // Thumbnails need to re-render too since rotation changes their aspect ratio
    rebuildThumbnails();
  });

  // --- Find in document ---
  // Chrome's own Ctrl+F only searches text that's in the DOM, and only the
  // pages near the viewport have a text layer (renderPage builds it,
  // evictDistantPages and rerender take it away). So the viewer searches its
  // own per-page text index instead. The index is filled lazily: a page's
  // text is extracted the first time a search reaches it (or when it renders,
  // or the outline scan reads it), never at load, so streaming stays fast.
  // Highlights are painted from the index whenever a page's text layer is
  // built, so they survive eviction, zoom and rotate.
  const findBarEl = document.getElementById("find-bar");
  const findInputEl = document.getElementById("find-input");
  const findCountEl = document.getElementById("find-count");
  const findPrevBtn = document.getElementById("find-prev");
  const findNextBtn = document.getElementById("find-next");
  const findCloseBtn = document.getElementById("find-close");
  const findBtn = document.getElementById("find-btn");

  const FIND_CONCURRENCY = 6; // pages whose text is fetched at once during a search

  // pageIndex -> { raw, norm, normToRaw, itemStarts }. `raw` is every
  // text item's str in order, plus a space after an end-of-line item;
  // itemStarts[k] is where text item k (the k-th item with a str, i.e.
  // TextLayer's textDivs[k]) begins in it. `norm` is raw NFKC-normalized,
  // lowercased, with whitespace runs collapsed to one space; normToRaw maps
  // each norm char back to its raw position.
  const pageTextIndex = new Map();
  const pageTextPending = new Map();

  function normalizeChars(raw, onChar) {
    let prevSpace = true;
    for (let i = 0; i < raw.length; i++) {
      for (const c of raw[i].normalize("NFKC").toLowerCase()) {
        if (c.trim() === "") {
          if (!prevSpace) { onChar(" ", i); prevSpace = true; }
        } else {
          onChar(c, i);
          prevSpace = false;
        }
      }
    }
  }

  function indexPageText(index, items) {
    const itemStarts = [];
    let raw = "";
    for (const it of items) {
      if (it.str === undefined) continue;
      itemStarts.push(raw.length);
      raw += it.str;
      if (it.hasEOL) raw += " ";
    }
    const chars = [];
    const map = [];
    normalizeChars(raw, (c, i) => { chars.push(c); map.push(i); });
    const entry = { raw, norm: chars.join(""), normToRaw: Int32Array.from(map), itemStarts };
    pageTextIndex.set(index, entry);
    return entry;
  }

  function getPageText(index) {
    const known = pageTextIndex.get(index);
    if (known) return Promise.resolve(known);
    let pending = pageTextPending.get(index);
    if (!pending) {
      pending = (async () => {
        const content = await (await pdf.getPage(index + 1)).getTextContent();
        return pageTextIndex.get(index) || indexPageText(index, content.items);
      })();
      pageTextPending.set(index, pending);
      pending.catch(() => {}).then(() => pageTextPending.delete(index));
    }
    return pending;
  }

  function normalizeQuery(text) {
    let q = "";
    normalizeChars(text, (c) => { q += c; });
    return q.trim();
  }

  // Non-overlapping matches of q on one page, as [rawStart, rawEnd) ranges.
  function matchPage(entry, q) {
    const out = [];
    const { norm, normToRaw } = entry;
    let at = norm.indexOf(q);
    while (at !== -1) {
      out.push([normToRaw[at], normToRaw[at + q.length - 1] + 1]);
      at = norm.indexOf(q, at + q.length);
    }
    return out;
  }

  // --- Exact highlight geometry ---
  // A highlight wrapped inside a text-layer span lands where pdf.js's
  // fallback font puts those characters: the span is drawn in sans-serif/serif
  // and stretched by one scaleX to the PDF's total width, so a match far into
  // a long span drifts off its word (and the box is the fallback's line box).
  // Instead, each page's real glyph boxes are computed the way pdf.js's canvas
  // renderer lays them out (its operator list: glyph widths + text state), in
  // PDF space, so they hold at every zoom and rotation. Built once per page,
  // lazily, only for pages with matches. null = couldn't align (vertical text,
  // reordered RTL text...): that page falls back to span highlights.
  const pageGlyphs = new Map();        // pageIndex -> { rawToBox, quads, cont } | null
  const pageGlyphsPending = new Map(); // pageIndex -> Promise
  const WS_RE = /\s/u;

  function matMul(m1, m2) {
    return [
      m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1],
      m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3],
      m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
    ];
  }
  function matApply(m, x, y) {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  }

  // Walks an operator list like CanvasGraphics does (save/restore/transform,
  // form XObjects, groups, the text state and showText; the worker has already
  // turned TJ/'/" into showText) and returns one entry per non-whitespace
  // glyph character: { ch, box } with box an index into quads (4 page-space
  // corners each). cont[box] = 1 when that glyph continues the previous one's
  // line, so a match's boxes merge into one rectangle per line.
  function layoutGlyphs(opList, commonObjs) {
    const OPS = pdfjsLib.OPS;
    const chars = [];
    const quads = [];
    const cont = [];
    let st = {
      ctm: [1, 0, 0, 1, 0, 0], tm: null, x: 0, y: 0, lineX: 0, lineY: 0, leading: 0,
      cs: 0, ws: 0, hs: 1, rise: 0, font: null, size: 0, dir: 1, fm: [0.001, 0, 0, 0.001, 0, 0],
    };
    const stack = [];
    let prev = null; // { ex, ey, ux, uy, em } of the last glyph: baseline end + direction
    let inAnnotation = 0;

    const setFont = (name, size) => {
      const font = commonObjs.has(name) ? commonObjs.get(name) : null;
      st.font = font;
      st.fm = (font && font.fontMatrix) || [0.001, 0, 0, 0.001, 0, 0];
      st.dir = size < 0 ? -1 : 1;
      st.size = Math.abs(size);
    };
    const moveText = (x, y) => {
      st.x = st.lineX += x;
      st.y = st.lineY += y;
    };

    for (let i = 0; i < opList.fnArray.length; i++) {
      const fn = opList.fnArray[i];
      const args = opList.argsArray[i];
      if (fn === OPS.beginAnnotation) { inAnnotation++; continue; }
      if (fn === OPS.endAnnotation) { inAnnotation = Math.max(0, inAnnotation - 1); continue; }
      if (inAnnotation) continue; // annotation text isn't in the page's text content
      switch (fn) {
        case OPS.save:
          stack.push({ ...st });
          break;
        case OPS.restore:
          if (stack.length) st = stack.pop();
          break;
        case OPS.transform:
          st.ctm = matMul(st.ctm, args);
          break;
        case OPS.paintFormXObjectBegin:
          stack.push({ ...st });
          if (args[0]) st.ctm = matMul(st.ctm, args[0]);
          break;
        case OPS.paintFormXObjectEnd:
          if (stack.length) st = stack.pop();
          break;
        case OPS.beginGroup:
          stack.push({ ...st });
          if (args[0] && args[0].matrix) st.ctm = matMul(st.ctm, args[0].matrix);
          break;
        case OPS.endGroup:
          if (stack.length) st = stack.pop();
          break;
        case OPS.beginText:
          st.tm = null;
          st.x = st.lineX = st.y = st.lineY = 0;
          break;
        case OPS.setCharSpacing: st.cs = args[0]; break;
        case OPS.setWordSpacing: st.ws = args[0]; break;
        case OPS.setHScale: st.hs = args[0] / 100; break;
        case OPS.setLeading: st.leading = -args[0]; break;
        case OPS.setTextRise: st.rise = args[0]; break;
        case OPS.setFont: setFont(args[0], args[1]); break;
        case OPS.setGState:
          for (const [key, value] of args[0] || []) if (key === "Font") setFont(value[0], value[1]);
          break;
        case OPS.moveText: moveText(args[0], args[1]); break;
        case OPS.setLeadingMoveText: st.leading = args[1]; moveText(args[0], args[1]); break;
        case OPS.nextLine: moveText(0, st.leading); break;
        case OPS.setTextMatrix:
          st.tm = args[0];
          st.x = st.lineX = st.y = st.lineY = 0;
          break;
        case OPS.showText: {
          const font = st.font;
          if (!font || !st.size) break;
          if (font.vertical) return null; // top-to-bottom text: not handled
          const fs = st.size;
          const hs = st.hs * st.dir;
          const adv = fs * st.fm[0];
          let asc = Number(font.ascent), desc = Number(font.descent);
          if (!(asc >= 0.5 && asc <= 1.3)) asc = 0.8;
          if (!(desc <= 0 && desc >= -0.6)) desc = -0.2;
          const m = st.tm ? matMul(st.ctm, st.tm) : st.ctm;
          const yb = st.y + st.rise + desc * fs;
          const yt = st.y + st.rise + asc * fs;
          const em = Math.hypot(m[2], m[3]) * fs || 1;
          let x = 0;
          for (const g of args[0]) {
            if (typeof g === "number") {
              x -= (g * fs) / 1000;
              continue;
            }
            const spacing = ((g.isSpace ? st.ws : 0) + st.cs) * (font.isType3Font ? 1 : st.dir);
            const w = g.width * adv;
            const norm = (g.unicode || "").normalize("NFKC");
            if (norm && !WS_RE.test(norm)) {
              const x0 = st.x + x * hs;
              const x1 = st.x + (x + w) * hs;
              const p0 = matApply(m, x0, yb), p1 = matApply(m, x1, yb);
              const p2 = matApply(m, x1, yt), p3 = matApply(m, x0, yt);
              const s = matApply(m, x0, st.y + st.rise), e = matApply(m, x1, st.y + st.rise);
              let c = 0;
              if (prev) {
                const dx = s[0] - prev.ex, dy = s[1] - prev.ey;
                const along = dx * prev.ux + dy * prev.uy;
                const perp = Math.abs(dy * prev.ux - dx * prev.uy);
                c = perp < 0.3 * em && along > -0.3 * em && along < 1.5 * em ? 1 : 0;
              }
              const len = Math.hypot(e[0] - s[0], e[1] - s[1]);
              const ux = len ? (e[0] - s[0]) / len : (prev ? prev.ux : 1);
              const uy = len ? (e[1] - s[1]) / len : (prev ? prev.uy : 0);
              prev = { ex: e[0], ey: e[1], ux, uy, em };
              const box = quads.length;
              quads.push([p0[0], p0[1], p1[0], p1[1], p2[0], p2[1], p3[0], p3[1]]);
              cont.push(c);
              for (const ch of norm) chars.push({ ch, box });
            }
            x += w + spacing;
          }
          st.x += x * hs;
          break;
        }
      }
    }
    return { chars, quads, cont };
  }

  // Maps each non-whitespace character of the page's raw text to its glyph
  // box. Both sides are in content-stream order and NFKC; glyphs pdf.js left
  // out of the text (fake-bold duplicates, invisible marks) are skipped, and a
  // base glyph + combining diacritic may make up one character. Too many
  // misses means the two don't correspond: return null (span fallback).
  function alignGlyphs(raw, layout) {
    const { chars } = layout;
    const rawToBox = new Int32Array(raw.length).fill(-1);
    let gp = 0, total = 0, misses = 0;
    for (let i = 0; i < raw.length;) {
      const cp = raw.codePointAt(i);
      const ch = String.fromCodePoint(cp);
      const n = ch.length;
      if (!WS_RE.test(ch)) {
        total++;
        let found = -1, step = 1;
        for (let j = gp; j < chars.length && j < gp + 64; j++) {
          if (chars[j].ch === ch) { found = j; break; }
          if (j + 1 < chars.length && (chars[j].ch + chars[j + 1].ch).normalize("NFKC") === ch) { found = j; step = 2; break; }
        }
        if (found >= 0) {
          for (let k = 0; k < n; k++) rawToBox[i + k] = chars[found].box;
          gp = found + step;
        } else {
          misses++;
        }
      }
      i += n;
    }
    if (!total || misses > Math.max(3, total * 0.02)) return null;
    return { rawToBox, quads: layout.quads, cont: layout.cont };
  }

  async function buildPageGlyphs(index) {
    const page = pageProxies.get(index) || (await pdf.getPage(index + 1));
    const entry = await getPageText(index);
    const opList = await page.getOperatorList();
    const layout = layoutGlyphs(opList, page.commonObjs);
    return layout ? alignGlyphs(entry.raw, layout) : null;
  }

  function ensurePageGlyphs(index) {
    if (pageGlyphs.has(index) || pageGlyphsPending.has(index)) return;
    // Repaints for whatever search is on screen when the boxes arrive (not
    // the one that asked: a newer search's request returned early above).
    const p = buildPageGlyphs(index).catch(() => null).then((g) => {
      pageGlyphsPending.delete(index);
      pageGlyphs.set(index, g);
      if (!findQuery || !findMatches.has(index)) return;
      highlightPage(index);
      if (findScrollPending && findCurrent && findCurrent.page === index) goToCurrentMatch();
    });
    pageGlyphsPending.set(index, p);
  }

  // Draws a page's matches as boxes over the canvas: one per line of each
  // match, from the union of its glyphs' corners in viewport coordinates.
  function drawGlyphHighlights(index, ranges, g) {
    const container = pageContainers[index];
    const vp = container._viewport;
    if (!vp) return;
    let layer = container._findLayer;
    if (!layer || !layer.isConnected) {
      layer = document.createElement("div");
      layer.className = "find-layer";
      const tlDiv = container._textLayer && container._textLayer.div;
      container.insertBefore(layer, tlDiv && tlDiv.parentNode === container ? tlDiv : null);
      container._findLayer = layer;
    }
    layer.textContent = "";
    const frag = document.createDocumentFragment();
    ranges.forEach(([s, e], mi) => {
      const selected = !!findCurrent && findCurrent.page === index && findCurrent.idx === mi;
      let run = null;
      let prevBox = -1;
      const flush = () => {
        if (!run) return;
        const div = document.createElement("div");
        div.className = selected ? "find-hl selected" : "find-hl";
        div.style.left = run.l - 1 + "px";
        div.style.top = run.t + "px";
        div.style.width = run.r - run.l + 2 + "px";
        div.style.height = run.b - run.t + "px";
        frag.appendChild(div);
        run = null;
      };
      for (let i = s; i < e; i++) {
        const b = g.rawToBox[i];
        if (b < 0 || b === prevBox) continue;
        if (run && (b !== prevBox + 1 || !g.cont[b])) flush();
        prevBox = b;
        const q = g.quads[b];
        for (let k = 0; k < 8; k += 2) {
          const [vx, vy] = vp.convertToViewportPoint(q[k], q[k + 1]);
          if (!run) run = { l: vx, r: vx, t: vy, b: vy };
          else {
            if (vx < run.l) run.l = vx;
            if (vx > run.r) run.r = vx;
            if (vy < run.t) run.t = vy;
            if (vy > run.b) run.b = vy;
          }
        }
      }
      flush();
    });
    layer.appendChild(frag);
  }

  let findQuery = "";          // normalized query of the search on screen ("" = none)
  let findGen = 0;             // bumps on every new search/close, cancelling the old scan
  let findDone = false;        // every page has been searched
  const findMatches = new Map(); // pageIndex -> [[rawStart, rawEnd], ...]
  let findCurrent = null;      // { page, idx } of the selected match
  let findScrollPending = false; // scroll to the selected match once its page renders

  // Removes a page's highlights: the overlay boxes, and the text of every div
  // the span fallback split up.
  function clearPageHighlights(container) {
    if (!container) return;
    if (container._findLayer) container._findLayer.textContent = "";
    const tl = container._textLayer;
    if (!tl || !tl.marked.length) return;
    const divs = tl.layer.textDivs;
    const strs = tl.layer.textContentItemsStr;
    for (const k of tl.marked) if (divs[k]) divs[k].textContent = strs[k];
    tl.marked = [];
  }

  function clearAllHighlights() {
    for (const c of pageContainers) clearPageHighlights(c);
  }

  // (Re)paints a rendered page's matches: exact glyph boxes once they're
  // known (built on first need, then repainted), else the span fallback.
  function highlightPage(index) {
    const container = pageContainers[index];
    const tl = container && container._textLayer;
    if (!tl) return;
    clearPageHighlights(container);
    const ranges = findQuery && findMatches.get(index);
    if (!ranges || !pageTextIndex.has(index)) return;
    if (!pageGlyphs.has(index)) {
      ensurePageGlyphs(index);
      return;
    }
    const g = pageGlyphs.get(index);
    if (g) drawGlyphHighlights(index, ranges, g);
    else highlightSpans(index, ranges);
  }

  // Fallback for pages whose glyphs couldn't be aligned: each matched stretch
  // of a text div becomes a <span class="highlight appended"> (pdf_viewer.css's
  // find classes). Positions follow pdf.js's fallback font, so they can drift.
  function highlightSpans(index, ranges) {
    const container = pageContainers[index];
    const tl = container._textLayer;
    const entry = pageTextIndex.get(index);
    const divs = tl.layer.textDivs;
    const strs = tl.layer.textContentItemsStr;
    const starts = entry.itemStarts;
    if (strs.length !== starts.length) return; // text layer and index disagree; don't guess

    const perDiv = new Map(); // div index -> [[from, to, selected], ...]
    ranges.forEach(([s, e], mi) => {
      const selected = !!findCurrent && findCurrent.page === index && findCurrent.idx === mi;
      // Last item starting at or before s.
      let lo = 0, hi = starts.length - 1, k = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (starts[mid] <= s) { k = mid; lo = mid + 1; } else hi = mid - 1;
      }
      for (; k < starts.length && starts[k] < e; k++) {
        const a = Math.max(s - starts[k], 0);
        const b = Math.min(e - starts[k], strs[k].length);
        if (b <= a) continue;
        if (!perDiv.has(k)) perDiv.set(k, []);
        perDiv.get(k).push([a, b, selected]);
      }
    });

    for (const [k, parts] of perDiv) {
      const div = divs[k];
      if (!div) continue;
      const str = strs[k];
      div.textContent = "";
      let pos = 0;
      for (const [a, b, selected] of parts) {
        if (a > pos) div.append(str.slice(pos, a));
        const span = document.createElement("span");
        span.className = selected ? "highlight appended selected" : "highlight appended";
        span.textContent = str.slice(a, b);
        div.append(span);
        pos = b;
      }
      if (pos < str.length) div.append(str.slice(pos));
      tl.marked.push(k);
    }
  }

  // Called by renderPage once a page's text layer exists.
  function onTextLayerReady(index) {
    if (!findQuery || !findMatches.has(index)) return;
    highlightPage(index);
    if (findScrollPending && findCurrent && findCurrent.page === index) goToCurrentMatch();
  }

  function scrollMatchIntoView(el) {
    const r = el.getBoundingClientRect();
    const sr = viewerScrollEl.getBoundingClientRect();
    if (r.top >= sr.top && r.bottom <= sr.bottom && r.left >= sr.left && r.right <= sr.right) return;
    el.scrollIntoView({ block: "center", inline: "nearest" });
  }

  // Shows the selected match. If its page isn't rendered, scrolls the page in
  // (which renders it); onTextLayerReady then finishes the job.
  function goToCurrentMatch() {
    if (!findCurrent) return;
    const container = pageContainers[findCurrent.page];
    if (!container) return;
    const el = container.querySelector(".find-hl.selected, .highlight.selected");
    if (el) {
      findScrollPending = false;
      scrollMatchIntoView(el);
      return;
    }
    findScrollPending = true;
    // Rendered, glyph boxes still being built: ensurePageGlyphs scrolls when done.
    if (container._textLayer && pageGlyphsPending.has(findCurrent.page)) return;
    container.scrollIntoView({ block: "center", inline: "nearest" });
  }

  function updateFindCount() {
    let total = 0;
    let ordinal = 0;
    for (const [page, m] of findMatches) {
      total += m.length;
      if (findCurrent && page < findCurrent.page) ordinal += m.length;
    }
    if (findCurrent) ordinal += findCurrent.idx + 1;
    let text = "";
    if (findQuery) {
      if (total) text = ordinal + " of " + total + (findDone ? "" : "+");
      else text = findDone ? "No results" : "Searching…";
    }
    findCountEl.textContent = text;
    findInputEl.classList.toggle("no-match", !!findQuery && findDone && total === 0);
    findPrevBtn.disabled = findNextBtn.disabled = total === 0;
  }

  function resetFind() {
    findGen++;
    clearAllHighlights();
    findMatches.clear();
    findCurrent = null;
    findScrollPending = false;
    findDone = false;
    findQuery = "";
  }

  // Searches every page, starting from the current one and wrapping, so the
  // first match selected is the next one after where the reader is. Page text
  // is fetched FIND_CONCURRENCY pages at a time; results stream into the count.
  async function runFind(text) {
    resetFind();
    const gen = findGen;
    findQuery = normalizeQuery(text);
    updateFindCount();
    if (!findQuery || !pdf) return;
    const n = totalPages;
    const start = Math.max(0, currentPage - 1);
    const queue = [];
    let next = 0;
    for (let k = 0; k < n; k++) {
      while (queue.length < FIND_CONCURRENCY && next < n) {
        const i = (start + next++) % n;
        queue.push(getPageText(i).then((entry) => ({ i, entry }), () => ({ i, entry: null })));
      }
      const { i, entry } = await queue.shift();
      if (gen !== findGen) return;
      const m = entry ? matchPage(entry, findQuery) : [];
      if (m.length) {
        findMatches.set(i, m);
        if (!findCurrent) {
          findCurrent = { page: i, idx: 0 };
          highlightPage(i);
          goToCurrentMatch();
        } else {
          highlightPage(i);
        }
      }
      if (k % 8 === 7) {
        updateFindCount();
        await new Promise((r) => setTimeout(r));
        if (gen !== findGen) return;
      }
    }
    findDone = true;
    updateFindCount();
  }

  function stepFind(dir) {
    if (!findCurrent) return;
    const prev = findCurrent;
    let { page, idx } = prev;
    idx += dir;
    if (idx < 0 || idx >= findMatches.get(page).length) {
      const pages = [...findMatches.keys()].sort((a, b) => a - b);
      const pi = pages.indexOf(page);
      page = pages[(pi + dir + pages.length) % pages.length];
      idx = dir > 0 ? 0 : findMatches.get(page).length - 1;
    }
    findCurrent = { page, idx };
    if (prev.page !== page) highlightPage(prev.page);
    highlightPage(page);
    goToCurrentMatch();
    updateFindCount();
  }

  let findDebounce = null;
  function flushFindInput() {
    if (!findDebounce) return false;
    clearTimeout(findDebounce);
    findDebounce = null;
    runFind(findInputEl.value);
    return true;
  }

  function openFind() {
    findBarEl.hidden = false;
    findInputEl.focus();
    findInputEl.select();
    if (findInputEl.value && !findQuery) runFind(findInputEl.value);
  }

  function closeFind() {
    if (findDebounce) { clearTimeout(findDebounce); findDebounce = null; }
    resetFind();
    updateFindCount();
    findBarEl.hidden = true;
    if (document.activeElement === findInputEl) findInputEl.blur();
  }

  findInputEl.addEventListener("input", () => {
    if (findDebounce) clearTimeout(findDebounce);
    findDebounce = setTimeout(() => {
      findDebounce = null;
      runFind(findInputEl.value);
    }, 150);
  });
  findInputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      // Enter right after typing runs the search instead of skipping a match.
      if (!flushFindInput()) stepFind(e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeFind();
    }
  });
  findPrevBtn.addEventListener("click", () => { flushFindInput() || stepFind(-1); });
  findNextBtn.addEventListener("click", () => { flushFindInput() || stepFind(1); });
  findCloseBtn.addEventListener("click", closeFind);
  findBtn.addEventListener("click", () => (findBarEl.hidden ? openFind() : closeFind()));

  // --- Keyboard / wheel zoom ---
  document.addEventListener("keydown", (e) => {
    const target = e.target;
    // Find: Ctrl/Cmd+F opens Synon's find bar instead of Chrome's, which can
    // only see the few pages that are rendered. F3 / Ctrl+G step through matches.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      openFind();
      return;
    }
    if (e.key === "F3" || ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "g")) {
      e.preventDefault();
      if (findQuery) stepFind(e.shiftKey ? -1 : 1);
      else openFind();
      return;
    }
    if (e.key === "Escape" && !findBarEl.hidden && !e.defaultPrevented) {
      closeFind();
      return;
    }
    if (target === pageInputEl) return;
    // Ctrl+Left/Right switches tabs — mirrors content/index.ts, since content
    // scripts don't run on this extension page. Text fields keep word-jumping.
    if (
      e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey &&
      (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
      !(target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
    ) {
      e.preventDefault();
      chrome.runtime.sendMessage({ type: "SWITCH_TAB", direction: e.key === "ArrowRight" ? "next" : "prev" });
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === "=" || e.key === "+")) {
      e.preventDefault();
      zoomIn();
    } else if ((e.ctrlKey || e.metaKey) && e.key === "-") {
      e.preventDefault();
      zoomOut();
    } else if ((e.ctrlKey || e.metaKey) && e.key === "0") {
      e.preventDefault();
      resetZoom();
    }
  });

  document.addEventListener("wheel", (e) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      // Zoom about the cursor when it's over the pages.
      const focus = viewerScrollEl.contains(e.target) ? { x: e.clientX, y: e.clientY } : null;
      if (e.deltaY < 0) zoomIn(focus);
      else zoomOut(focus);
    }
  }, { passive: false });

  // --- Middle-mouse grab/pan ---
  let isPanning = false;
  let panLastX = 0, panLastY = 0;

  function endPan() {
    if (!isPanning) return;
    isPanning = false;
    document.body.classList.remove("panning");
  }

  viewerScrollEl.addEventListener("mousedown", (e) => {
    if (e.button !== 1) return;
    e.preventDefault(); // suppress Chrome's native middle-click autoscroll
    isPanning = true;
    panLastX = e.clientX;
    panLastY = e.clientY;
    document.body.classList.add("panning");
  });

  document.addEventListener("mousemove", (e) => {
    if (!isPanning) return;
    // Middle button no longer held: its mouseup was lost (released over
    // browser UI, swallowed by autoscroll). Without this the pan stayed
    // stuck and every plain mouse move dragged the view around.
    if ((e.buttons & 4) === 0) {
      endPan();
      return;
    }
    e.preventDefault();
    // Relative to the previous move, not the drag's start, so a wheel
    // scroll made mid-drag isn't undone by the next move.
    viewerScrollEl.scrollBy(panLastX - e.clientX, panLastY - e.clientY);
    panLastX = e.clientX;
    panLastY = e.clientY;
  });

  document.addEventListener("mouseup", endPan);
  document.addEventListener("mouseleave", endPan);
  window.addEventListener("blur", endPan);

  // The scroller's width changes (window resize, sidebar toggle) resize the
  // free-canvas side padding. Shift scrollLeft by the padding change, minus
  // half the width change, so the content at the viewport centre stays put.
  // (This used to recentre, throwing a two-page reader onto the gutter.)
  new ResizeObserver(() => {
    const w = viewerScrollEl.clientWidth;
    if (!padWidth || w === padWidth) return;
    const oldW = padWidth;
    const oldPad = parseFloat(viewerEl.style.getPropertyValue("--side-pad")) || 0;
    const left = viewerScrollEl.scrollLeft;
    applyCanvasPadding();
    if (viewMode !== "grid") {
      const newPad = parseFloat(viewerEl.style.getPropertyValue("--side-pad")) || 0;
      viewerScrollEl.scrollLeft = left + (newPad - oldPad) - (w - oldW) / 2;
    }
  }).observe(viewerScrollEl);

  // --- Sidebar tabs + toggle ---
  const sidebarTabEls = document.querySelectorAll("#sidebar-tabs .tab");

  function applySidebarState() {
    sidebarEl.classList.toggle("open", sidebarOpen);
    sidebarToggleEl.classList.toggle("active", sidebarOpen);
    sidebarTabEls.forEach((t) => {
      t.classList.toggle("active", t.dataset.tab === sidebarTab);
    });
    thumbPaneEl.hidden = sidebarTab !== "thumb";
    outlinePaneEl.hidden = sidebarTab !== "outline";
  }

  sidebarToggleEl.addEventListener("click", () => {
    sidebarOpen = !sidebarOpen;
    if (!embedded) saveSetting("pdfSidebarOpen", sidebarOpen);
    applySidebarState();
  });

  sidebarTabEls.forEach((tab) => {
    tab.addEventListener("click", () => {
      sidebarTab = tab.dataset.tab;
      saveSetting("pdfSidebarTab", sidebarTab);
      applySidebarState();
      if (sidebarTab === "thumb") updateActiveThumb();
      if (sidebarTab === "outline") updateActiveOutlineEntry();
    });
  });

  // --- Thumbnails ---
  async function buildThumbnailPane() {
    thumbPaneEl.innerHTML = "";
    thumbContainers.length = 0;
    renderedThumbs.clear();
    if (thumbObserver) thumbObserver.disconnect();

    if (!pdf) return;

    const firstPage = await pdf.getPage(1);
    const baseVp = firstPage.getViewport({ scale: 1, rotation });
    const THUMB_W = 140;
    const thumbScale = THUMB_W / baseVp.width;
    const thumbH = baseVp.height * thumbScale;

    for (let i = 0; i < pdf.numPages; i++) {
      const wrap = document.createElement("div");
      wrap.className = "thumb";
      wrap.setAttribute("data-page-number", String(i + 1));

      const canvas = document.createElement("canvas");
      canvas.width = THUMB_W;
      canvas.height = Math.round(thumbH);
      canvas.style.width = THUMB_W + "px";
      canvas.style.height = Math.round(thumbH) + "px";
      wrap.appendChild(canvas);

      const label = document.createElement("div");
      label.className = "thumb-label";
      label.textContent = String(i + 1);
      wrap.appendChild(label);

      const pageIdx = i;
      wrap.addEventListener("click", () => goToPage(pageIdx + 1));

      thumbPaneEl.appendChild(wrap);
      thumbContainers.push(wrap);
    }

    thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            const idx = parseInt(e.target.getAttribute("data-page-number"), 10) - 1;
            renderThumbnail(idx);
          }
        }
      },
      { root: thumbPaneEl, rootMargin: "400px" }
    );
    for (const c of thumbContainers) thumbObserver.observe(c);

    updateActiveThumb();
  }

  async function renderThumbnail(index) {
    if (renderedThumbs.has(index)) return;
    renderedThumbs.add(index);
    const wrap = thumbContainers[index];
    if (!wrap) return;
    const canvas = wrap.querySelector("canvas");
    try {
      const page = await pdf.getPage(index + 1);
      const baseVp = page.getViewport({ scale: 1, rotation });
      const thumbScale = canvas.width / baseVp.width;
      const vp = page.getViewport({ scale: thumbScale, rotation });
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      canvas.style.width = vp.width + "px";
      canvas.style.height = vp.height + "px";
      const ctx = canvas.getContext("2d");
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
    } catch {
      renderedThumbs.delete(index);
    }
  }

  function updateActiveThumb() {
    for (const c of thumbContainers) c.classList.remove("thumb-active");
    const active = thumbContainers[currentPage - 1];
    if (!active) return;
    active.classList.add("thumb-active");
    if (sidebarOpen && sidebarTab === "thumb") {
      active.scrollIntoView({ block: "nearest" });
    }
  }

  function rebuildThumbnails() {
    // Only rebuild if pane has been populated (user opened thumbnails at least once)
    if (thumbContainers.length === 0) return;
    buildThumbnailPane();
  }

  // --- Outline ---
  async function resolveDestToPageIndex(dest) {
    if (dest == null) return null;
    try {
      let d = dest;
      if (typeof d === "string") d = await pdf.getDestination(d);
      if (d && d[0]) return await pdf.getPageIndex(d[0]);
    } catch {
      // unresolved — fine
    }
    return null;
  }

  async function resolveOutlineTree(items, level) {
    const out = [];
    for (const item of items) {
      const pageIndex = await resolveDestToPageIndex(item.dest);
      const children = item.items && item.items.length > 0
        ? await resolveOutlineTree(item.items, level + 1)
        : [];
      out.push({ title: item.title, pageIndex, level, children });
    }
    return out;
  }

  async function getOutlineEntries(pdfDoc) {
    const outline = await pdfDoc.getOutline();
    if (!outline || outline.length === 0) return null;
    return await resolveOutlineTree(outline, 0);
  }

  const BOLD_FONT_PATTERN = /bold|heavy|black|demi|semibold/i;
  const NUMBERED_PATTERNS = [
    { re: /^\s*\d+\.\d+\.\d+[\s.]/, depth: 2 },
    { re: /^\s*\d+\.\d+[\s.]/, depth: 1 },
    { re: /^\s*\d+\.\s/, depth: 0 },
    { re: /^\s*(chapter|section|part)\s+\d+/i, depth: 0 },
    { re: /^\s*[A-Z]\.\s/, depth: 0 },
    { re: /^\s*(?:I{1,3}|IV|VI{0,3}|IX|XI{0,3}|XIV|XV|XVI{0,3}|XIX|XX)\.\s/, depth: 0 },
  ];

  // Collapse adjacent text fragments on the same line into single runs.
  function mergeLineFragments(items, pageIndex) {
    const runs = [];
    let current = null;
    for (const item of items) {
      if (!item.str || !item.str.trim()) continue;
      const fontSize = Math.abs(item.transform[3]);
      const x = item.transform[4];
      const y = item.transform[5];
      const fontName = item.fontName || "";
      const width = item.width || 0;
      if (current && Math.abs(current.y - y) < 2 && x <= current.x + current.width + fontSize) {
        current.text += item.str;
        current.width = Math.max(current.width, (x + width) - current.x);
        if (fontSize > current.fontSize) { current.fontSize = fontSize; current.fontName = fontName; }
      } else {
        if (current) runs.push(current);
        current = { text: item.str, fontSize, fontName, pageIndex, y, x, width };
      }
    }
    if (current) runs.push(current);
    return runs;
  }

  // Returns the most frequent font size (modal) across all runs — the true body text size.
  function computeBodyFontSize(runs) {
    const freq = {};
    for (const r of runs) {
      const key = Math.round(r.fontSize * 2) / 2; // 0.5pt buckets
      freq[key] = (freq[key] || 0) + 1;
    }
    let modeSize = 12, maxFreq = 0;
    for (const [size, count] of Object.entries(freq)) {
      if (count > maxFreq) { maxFreq = count; modeSize = parseFloat(size); }
    }
    return modeSize;
  }

  // True if ≥30% of the page's runs look like TOC entries (text + dot-leaders + page number).
  const TOC_ENTRY_RE = /[.\s]{3,}\d+\s*$/;
  function detectTocPage(runs) {
    if (runs.length === 0) return false;
    return runs.filter((r) => TOC_ENTRY_RE.test(r.text)).length / runs.length >= 0.3;
  }

  // Mutates runs: marks any text appearing on ≥3 pages and ≥20% of all pages as a running header.
  function markRunningHeaders(allRuns, numPages) {
    const byText = {};
    for (const r of allRuns) {
      const k = r.text.trim().toLowerCase();
      (byText[k] = byText[k] || []).push(r);
    }
    for (const group of Object.values(byText)) {
      const pages = new Set(group.map((r) => r.pageIndex)).size;
      if (pages >= 3 && pages / numPages >= 0.2) {
        for (const r of group) r.isRunningHeader = true;
      }
    }
  }

  // Tag a merged run with bold, large, and numbered signals.
  function classifyRun(run, bodySize) {
    const isBold = BOLD_FONT_PATTERN.test(run.fontName);
    const isLarge = run.fontSize >= bodySize * 1.25;
    let isNumbered = false;
    let numberDepth = -1;
    for (const { re, depth } of NUMBERED_PATTERNS) {
      if (re.test(run.text)) { isNumbered = true; numberDepth = depth; break; }
    }
    return { isBold, isLarge, isNumbered, numberDepth };
  }

  // Scan every page of the PDF and return a classified schema.
  async function parseFullPdf(pdfDoc) {
    const pageRuns = [];
    for (let i = 0; i < pdfDoc.numPages; i++) {
      const page = await pdfDoc.getPage(i + 1);
      const viewport = page.getViewport({ scale: 1 });
      const pageHeight = viewport.height;
      const content = await page.getTextContent();
      if (pdfDoc === pdf && !pageTextIndex.has(i)) indexPageText(i, content.items); // shared with find
      const raw = mergeLineFragments(content.items, i);
      const toc = detectTocPage(raw);
      pageRuns.push(raw.map((r) => ({
        ...r,
        isMargin: r.y < pageHeight * 0.06 || r.y > pageHeight * 0.94,
        isTocPage: toc,
        isRunningHeader: false,
      })));
      // Yield to the event loop so scroll/zoom stay responsive during the scan.
      if (i % 8 === 7) await new Promise((r) => setTimeout(r));
    }

    const allRuns = pageRuns.flat();
    if (allRuns.length === 0) return { numPages: pdfDoc.numPages, bodyFontSize: 12, runs: [] };

    markRunningHeaders(allRuns, pdfDoc.numPages);

    const bodyFontSize = computeBodyFontSize(allRuns);
    const runs = allRuns.map((run) => ({ ...run, ...classifyRun(run, bodyFontSize) }));
    return { numPages: pdfDoc.numPages, bodyFontSize, runs };
  }

  // Convert a classified schema to an outline node list using confidence-ranked signals.
  function inferOutlineFromSchema(schema) {
    const { runs } = schema;
    // Strip noise before any signal-priority logic.
    const candidates = runs.filter((r) => !isNoiseRun(r));
    function dedupe(subset) {
      const seen = new Set();
      return subset.filter((r) => {
        const key = r.text.trim().toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
    function toNodes(subset, levelFn) {
      return subset.map((r) => ({ title: r.text.trim(), pageIndex: r.pageIndex, level: levelFn(r), children: [] }));
    }
    function sizeLevel(subset) {
      const uniq = [...new Set(subset.map((r) => r.fontSize))].sort((a, b) => b - a);
      const map = {};
      uniq.forEach((s, i) => { map[s] = Math.min(i, 3); });
      return (r) => map[r.fontSize];
    }

    // Numbered headings self-encode their hierarchy — most reliable signal.
    const numbered = dedupe(candidates.filter((r) => r.isNumbered));
    if (numbered.length >= 3) return toNodes(numbered, (r) => r.numberDepth);

    // Bold + large is the next best signal.
    const boldLarge = dedupe(candidates.filter((r) => r.isBold && r.isLarge));
    if (boldLarge.length >= 3) return toNodes(boldLarge, sizeLevel(boldLarge));

    // Large font alone as last resort.
    const large = dedupe(candidates.filter((r) => r.isLarge));
    if (large.length >= 3) return toNodes(large, sizeLevel(large));

    return [];
  }

  const outlineCacheKey = () => "synon-pdf-schema:" + (libraryId || pdfUrl);

  // Decide how the outline is produced: embedded TOC, cached scan, auto-scan, or on-demand.
  async function initOutline() {
    const tree = await getOutlineEntries(pdf);
    if (tree && tree.length > 0) { renderOutline(tree); return; }

    // Reuse a cached scan for this URL if present.
    let schema = null;
    try {
      const cached = sessionStorage.getItem(outlineCacheKey());
      if (cached) schema = JSON.parse(cached);
    } catch {}
    if (schema) { await finishOutline(schema); return; }

    // Large documents defer the scan so opening stays fast and streaming isn't defeated.
    if (pdf.numPages > outlineScanCap) {
      renderOutlineActionMessage("Large document (" + pdf.numPages + " pages).", "Generate outline", runOutlineScan);
      return;
    }

    await runOutlineScan();
  }

  async function runOutlineScan() {
    outlinePaneEl.innerHTML = '<div class="toc-empty">Building outline…</div>';
    const schema = await parseFullPdf(pdf);
    try { sessionStorage.setItem(outlineCacheKey(), JSON.stringify(schema)); } catch {}
    await finishOutline(schema);
  }

  // --- LLM outline fallback, tried only once heuristics find nothing ---
  function pdfCacheKey() {
    return libraryId || pdfUrl;
  }

  function renderOutlineActionMessage(text, buttonText, onClick) {
    outlinePaneEl.innerHTML = "";
    const wrap = document.createElement("div");
    wrap.className = "toc-empty";
    const msg = document.createElement("div");
    msg.textContent = text;
    const btn = document.createElement("button");
    btn.className = "toc-generate-btn";
    btn.textContent = buttonText;
    btn.addEventListener("click", () => { btn.disabled = true; onClick(); });
    wrap.appendChild(msg);
    wrap.appendChild(btn);
    outlinePaneEl.appendChild(wrap);
  }

  async function finishOutline(schema) {
    const nodes = inferOutlineFromSchema(schema);
    if (nodes.length > 0) { renderOutline(nodes); return; }
    await handleNoHeuristicOutline(schema);
  }

  async function handleNoHeuristicOutline(schema) {
    // Once a PDF has been checked before (found something or genuinely
    // nothing), never call the LLM again for it automatically.
    const cached = await getCachedOutline(pdfCacheKey());
    if (cached !== undefined) {
      renderOutline(cached.nodes || []);
      return;
    }
    renderOutlineActionMessage("No outline detected.", "Generate outline with AI", () => runLlmOutlineGeneration(schema));
  }

  async function runLlmOutlineGeneration(schema) {
    outlinePaneEl.innerHTML = '<div class="toc-empty">Asking AI for an outline…</div>';
    const candidates = buildOutlineCandidates(schema);
    const nodes = await requestLlmOutline(candidates);
    if (nodes === null) {
      // Call itself failed (no key, timeout, network, bad reply) — stays
      // retryable, not cached, so a transient failure isn't permanent.
      renderOutlineActionMessage("Couldn't generate an outline right now.", "Retry", () => runLlmOutlineGeneration(schema));
      return;
    }
    await setCachedOutline(pdfCacheKey(), nodes);
    renderOutline(nodes);
  }

  function renderOutline(tree) {
    outlinePaneEl.innerHTML = "";
    outlineEntries = [];

    if (!tree || tree.length === 0) {
      const empty = document.createElement("div");
      empty.className = "toc-empty";
      empty.textContent = "No outline available.";
      outlinePaneEl.appendChild(empty);
      return;
    }

    function renderNode(node, parent, depth) {
      const displayLevel = typeof node.level === "number" ? node.level : depth;
      const row = document.createElement("div");
      row.className = "toc-entry toc-level-" + Math.min(displayLevel, 3);

      const chevron = document.createElement("span");
      chevron.className = "toc-chevron";
      const hasChildren = node.children && node.children.length > 0;
      chevron.textContent = hasChildren ? (depth === 0 ? "▾" : "▸") : "";
      row.appendChild(chevron);

      const title = document.createElement("span");
      title.className = "toc-title";
      title.textContent = node.title;
      title.title = node.title;
      row.appendChild(title);

      const childrenContainer = document.createElement("div");
      childrenContainer.className = "toc-children";
      if (depth !== 0 && hasChildren) childrenContainer.hidden = true;

      if (hasChildren) {
        chevron.style.cursor = "pointer";
        chevron.addEventListener("click", (e) => {
          e.stopPropagation();
          const isHidden = childrenContainer.hidden;
          childrenContainer.hidden = !isHidden;
          chevron.textContent = isHidden ? "▾" : "▸";
        });
      }

      row.addEventListener("click", () => {
        if (node.pageIndex != null) goToPage(node.pageIndex + 1);
      });

      parent.appendChild(row);
      outlineEntries.push({ row, pageIndex: node.pageIndex });

      if (hasChildren) {
        for (const child of node.children) renderNode(child, childrenContainer, depth + 1);
        parent.appendChild(childrenContainer);
      }
    }

    for (const node of tree) renderNode(node, outlinePaneEl, 0);

    updateActiveOutlineEntry();
  }

  function updateActiveOutlineEntry() {
    if (outlineEntries.length === 0) return;
    const curIdx = currentPage - 1;
    let active = null;
    for (const entry of outlineEntries) {
      if (entry.pageIndex == null) continue;
      if (entry.pageIndex <= curIdx) active = entry;
      else break;
    }

    for (const e of outlineEntries) e.row.classList.remove("toc-active");
    if (!active) return;

    active.row.classList.add("toc-active");

    // Expand ancestor containers so the active row is visible
    let el = active.row.parentElement;
    while (el && el !== outlinePaneEl) {
      if (el.classList.contains("toc-children") && el.hidden) {
        el.hidden = false;
        const prevRow = el.previousElementSibling;
        if (prevRow) {
          const chev = prevRow.querySelector(".toc-chevron");
          if (chev) chev.textContent = "▾";
        }
      }
      el = el.parentElement;
    }

    if (sidebarOpen && sidebarTab === "outline") {
      active.row.scrollIntoView({ block: "nearest" });
    }
  }

  // --- More menu / view mode ---
  moreBtnEl.addEventListener("click", (e) => {
    e.stopPropagation();
    moreMenuEl.hidden = !moreMenuEl.hidden;
  });
  document.addEventListener("click", (e) => {
    if (moreMenuEl.hidden) return;
    if (!moreMenuEl.contains(e.target) && e.target !== moreBtnEl) {
      moreMenuEl.hidden = true;
    }
  });
  moreMenuEl.addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    if (btn.dataset.mode) {
      setViewMode(btn.dataset.mode);
      moreMenuEl.hidden = true;
    } else if (btn.id === "reset-zoom") {
      resetZoom();
      moreMenuEl.hidden = true;
    } else if (btn.id === "copy-arxiv" && arxivUrl) {
      copyToClipboard(arxivUrl).then((ok) => {
        btn.textContent = ok ? "Copied!" : "Couldn't copy";
        setTimeout(() => {
          btn.textContent = "Copy link to arXiv";
          moreMenuEl.hidden = true;
        }, 1500);
      });
    }
  });

  const viewModeButtonEls = moreMenuEl.querySelectorAll("button[data-mode]");

  function applyViewMode() {
    viewerEl.classList.remove("two-up-mode", "grid-mode");
    if (viewMode === "two-up") viewerEl.classList.add("two-up-mode");
    else if (viewMode === "grid") viewerEl.classList.add("grid-mode");

    fitWidthBtn.disabled = viewMode === "grid";

    viewModeButtonEls.forEach((b) => {
      b.setAttribute("aria-checked", b.dataset.mode === viewMode ? "true" : "false");
    });
  }

  function setViewMode(mode) {
    if (mode === viewMode) return;
    viewMode = mode;
    // Not persisted — view mode is per-session only; new/reopened PDFs always
    // start single-page (see loadSettings()).
    // Anchor on the old layout, then recentre: the old horizontal position
    // means nothing in the new layout.
    const anchor = captureAnchor(null);
    applyViewMode();
    rerender({ anchor, center: true });
  }

  // Click-to-zoom in grid mode
  viewerEl.addEventListener("click", (e) => {
    if (viewMode !== "grid") return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
    const container = e.target.closest(".page-container");
    if (!container) return;
    const pageNum = parseInt(container.getAttribute("data-page-number"), 10);
    if (!pageNum) return;
    setViewMode("single");
    setTimeout(() => goToPage(pageNum), 150);
  });

  // --- Startup ---
  await loadSettings();
  await loadPdf();
})();
