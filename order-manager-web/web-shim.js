// web-shim.js — backed by your Cloudflare Worker proxy (NO admin key in client)
const API_BASE = "https://order-manager-proxy.printmobusiness.workers.dev";

let shopifyIdTokenCache = null;
let currentShopifyActor = '';
let shopifyIdTokenLoad = null;
const SHOPIFY_CONTEXT_WAIT_MS = 3000;
const SHOPIFY_CONTEXT_POLL_MS = 50;
const SHOPIFY_ID_TOKEN_TIMEOUT_MS = 5000;

function shopifyContextError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function shopifyIdTokenApiAvailable() {
  return Boolean(window.shopify && typeof window.shopify.idToken === "function");
}

async function waitForShopifyIdTokenApi() {
  if (shopifyIdTokenApiAvailable()) return;
  const hasShopContext = new URLSearchParams(window.location?.search || "").has("shop");
  if (!hasShopContext) {
    throw shopifyContextError(
      "SHOPIFY_CONTEXT_MISSING",
      "Shopify sign-in context is missing. Open PrintMO from Shopify Admin."
    );
  }

  const deadline = Date.now() + SHOPIFY_CONTEXT_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, SHOPIFY_CONTEXT_POLL_MS));
    if (shopifyIdTokenApiAvailable()) return;
  }
  throw shopifyContextError(
    "SHOPIFY_AUTH_TIMEOUT",
    "Shopify authentication is still starting. Try again."
  );
}

function shopifyIdTokenExpiry(token) {
  try {
    const payload = String(token || "").split(".")[1] || "";
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const claims = JSON.parse(atob(padded));
    // Attribution only. The Worker authenticates the editor and stamps the saved note.
    currentShopifyActor = claims.sub ? 'shopify:' + claims.sub : '';
    const expiresAt = Number(claims?.exp) * 1000;
    return Number.isFinite(expiresAt) ? expiresAt : 0;
  } catch (_) {
    return 0;
  }
}

async function getShopifyIdToken({ force = false } = {}) {
  const now = Date.now();
  if (!force && shopifyIdTokenCache?.value && shopifyIdTokenCache.expiresAt > now) {
    return shopifyIdTokenCache.value;
  }
  if (shopifyIdTokenLoad) return shopifyIdTokenLoad;
  shopifyIdTokenLoad = (async () => {
    await waitForShopifyIdTokenApi();
    let timeout;
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(shopifyContextError('SHOPIFY_AUTH_TIMEOUT',
        'Shopify sign-in is taking too long. Try again.')), SHOPIFY_ID_TOKEN_TIMEOUT_MS);
    });
    const token = await Promise.race([Promise.resolve().then(() => window.shopify.idToken()), deadline])
      .finally(() => clearTimeout(timeout));
    if (!token) throw new Error("Shopify authentication did not return an ID token.");
    const declaredExpiry = shopifyIdTokenExpiry(token);
    const safeDeclaredExpiry = declaredExpiry > now ? declaredExpiry - 10000 : now + 15000;
    shopifyIdTokenCache = {
      value: token,
      // Reuse the queue token only for its immediate follow-up ticket calls.
      // This removes a second App Bridge readiness round-trip without keeping
      // a bearer token near its one-minute expiry.
      expiresAt: Math.min(safeDeclaredExpiry, now + 30000),
    };
    return token;
  })();
  try {
    return await shopifyIdTokenLoad;
  } finally {
    shopifyIdTokenLoad = null;
  }
}

async function getRequestIdToken(force, signal) {
  const load = () => getShopifyIdToken({ force }).catch(error => {
    if (error?.code) throw error;
    throw shopifyContextError('SHOPIFY_AUTH_FAILED', 'Shopify sign-in could not be confirmed. Try again.');
  });
  if (!signal) return load();
  const authTimeout = () => shopifyContextError('SHOPIFY_AUTH_TIMEOUT', 'Shopify sign-in is taking too long. Try again.');
  if (signal.aborted) throw authTimeout();
  let abort;
  const deadline = new Promise((_, reject) => {
    abort = () => reject(authTimeout());
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([load(), deadline]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function apiErrorMessage(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value !== "object") return String(value);
  const code = value.code ? String(value.code) : "";
  const message = value.message ? String(value.message) : "";
  const requestId = value.requestId ? `Request ${value.requestId}` : "";
  if (code && message) return `${code}: ${message}${requestId ? ` (${requestId})` : ""}`;
  if (message) return `${message}${requestId ? ` (${requestId})` : ""}`;
  if (code) return `${code}${requestId ? ` (${requestId})` : ""}`;
  return requestId || "The server returned an unexpected error.";
}

async function apiFetch(path, opts = {}) {
  const { rawResponse, expect, ...rest } = opts;
  const headers = new Headers(rest.headers || {});
  const isFormData = typeof FormData !== "undefined" && rest.body instanceof FormData;
  if (!isFormData && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const request = async (forceToken = false) => {
    const token = await getRequestIdToken(forceToken, rest.signal);
    headers.set("Authorization", `Bearer ${token}`);
    return fetch(`${API_BASE}${path}`, {
      ...rest,
      headers,
    });
  };
  let res = await request();
  if (res.status === 401) {
    shopifyIdTokenCache = null;
    res = await request(true);
  }

  const parseErrorBody = async () => {
    try {
      const text = await res.text();
      if (!text) return { message: "", payload: null };
      try {
        const data = JSON.parse(text);
        const msg = data?.error || data?.message || data?.msg;
        if (msg) return { message: apiErrorMessage(msg), payload: data };
      } catch (_) {
        // not JSON, fall through
      }
      return { message: text, payload: null };
    } catch (_) {
      return { message: "", payload: null };
    }
  };

  if (!res.ok) {
    const parsed = await parseErrorBody();
    const base = `${res.status} ${res.statusText}`.trim();
    const error = new Error([base, parsed.message].filter(Boolean).join(" - "));
    error.status = res.status;
    error.payload = parsed.payload;
    error.code = parsed.payload?.error?.code || null;
    error.details = parsed.payload?.error?.details || null;
    throw error;
  }

  if (rawResponse) return res;

  const ct = res.headers.get("content-type") || "";
  if (expect === "blob") return res.blob();
  if (expect === "text") return res.text();
  return ct.includes("application/json") ? res.json() : null;
}

function buildQuery(params = {}) {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') return;
    search.set(key, String(value));
  });
  const query = search.toString();
  return query ? `?${query}` : '';
}

function newIdempotencyKey(prefix = "web") {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  const random = new Uint8Array(12);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(random);
  } else {
    for (let index = 0; index < random.length; index += 1) random[index] = Math.floor(Math.random() * 256);
  }
  const entropy = Array.from(random, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${prefix}:${Date.now().toString(36)}:${entropy}`;
}

window.api = window.api || {};
window.api.transport = "http";

const candidateOrdersByName = new Map();
const candidateOrdersByIdentity = new Map();
const candidateIdentity = order => JSON.stringify([order._provider, String(order._orderKey || order._gid)]);
function registerCandidate(order) {
  candidateOrdersByName.set(order.name, order);
  candidateOrdersByIdentity.set(candidateIdentity(order), order);
  window.ProductionArtworkWorkspace?.syncNote?.(order);
}
const candidateAssetObjectUrls = new Map();
const candidateAssetObjectUrlLoads = new Map();
const candidateCatalogPreviewLoads = new Map();
const candidateMutationChains = new Map();
const detachedPrintReceipts = new Map();
// Visible mockups receive their signed URLs immediately; the browser owns
// HTTP scheduling and decoding instead of a detached-image timeout queue.
const ASSET_HYDRATION_CONCURRENCY = 6;
const CANDIDATE_TICKET_BATCH_TIMEOUT_MS = 1500;
const CANDIDATE_ASSET_OBJECT_URL_LIMIT = 100;
const CANDIDATE_PERF_DEBUG_KEY = "printmo:order-manager:performance-debug";
let candidateForceRefreshOnce = false;
let candidateAssetHydrationRun = 0;
let candidateQueueLoadGeneration = 0;
let candidateBoardHydrationRecords = [];
let candidateBoardMockupRepaint = null;
let candidatePerfImageObserverInstalled = false;

function candidatePerfNow() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function candidatePerfDebugEnabled() {
  try {
    return window.localStorage?.getItem(CANDIDATE_PERF_DEBUG_KEY) === "1";
  } catch (_) {
    return false;
  }
}

function candidatePerfLog(event, detail = {}) {
  if (!candidatePerfDebugEnabled()) return;
  console.info(`[OrderManagerPerf] ${event}`, {
    atMs: Math.round(candidatePerfNow()),
    ...detail,
  });
}

function installCandidatePerfImageObserver() {
  if (candidatePerfImageObserverInstalled || typeof document?.addEventListener !== "function") return;
  candidatePerfImageObserverInstalled = true;
  document.addEventListener("load", (event) => {
    const image = event.target;
    if (!candidatePerfDebugEnabled() || image?.tagName !== "IMG" || !image.closest?.(".card .mockup-slot")) return;
    const rect = image.getBoundingClientRect();
    candidatePerfLog("tile-image-loaded", {
      visible: rect.bottom >= 0
        && rect.right >= 0
        && rect.top <= (window.innerHeight || document.documentElement.clientHeight)
        && rect.left <= (window.innerWidth || document.documentElement.clientWidth),
      naturalWidth: Number(image.naturalWidth || 0),
      naturalHeight: Number(image.naturalHeight || 0),
    });
  }, true);
}

window.orderManagerPerformanceDebug = Object.freeze({
  enable() {
    try { window.localStorage?.setItem(CANDIDATE_PERF_DEBUG_KEY, "1"); } catch (_) {}
    installCandidatePerfImageObserver();
    candidatePerfLog("debug-enabled");
    return true;
  },
  disable() {
    try { window.localStorage?.removeItem(CANDIDATE_PERF_DEBUG_KEY); } catch (_) {}
    return false;
  },
  enabled: candidatePerfDebugEnabled,
  log: candidatePerfLog,
});

if (candidatePerfDebugEnabled()) installCandidatePerfImageObserver();

async function runWithConcurrency(items, limit, worker) {
  const queue = Array.isArray(items) ? items : [];
  let nextIndex = 0;
  const runners = Array.from(
    { length: Math.min(Math.max(Number(limit) || 1, 1), queue.length) },
    async () => {
      while (nextIndex < queue.length) {
        const index = nextIndex;
        nextIndex += 1;
        await worker(queue[index], index);
      }
    }
  );
  await Promise.all(runners);
}

async function withCandidateTicketBatchTimeout(promise) {
  let timeoutId = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeoutId = window.setTimeout(
          () => reject(new Error("Private preview ticket batch timed out")),
          CANDIDATE_TICKET_BATCH_TIMEOUT_MS
        );
      }),
    ]);
  } finally {
    if (timeoutId !== null) window.clearTimeout(timeoutId);
  }
}

function isShopifyCandidateView() {
  return document.body?.dataset.orderSource === "shopify";
}

function candidateCachedAssetUrl(assetId) {
  const entry = assetId ? candidateAssetObjectUrls.get(assetId) : null;
  if (!entry) return "";
  if (entry.expiresAt <= Date.now() + 5000) {
    candidateAssetObjectUrls.delete(assetId);
    if (String(entry.url || "").startsWith("blob:")) URL.revokeObjectURL(entry.url);
    return "";
  }
  candidateAssetObjectUrls.delete(assetId);
  candidateAssetObjectUrls.set(assetId, entry);
  return entry.url;
}

function rememberCandidateAssetUrl(assetId, url, expiresIn = 60) {
  if (!assetId || !url) return "";
  candidateAssetObjectUrls.set(assetId, {
    url: new URL(url, API_BASE).toString(),
    expiresAt: Date.now() + Math.max(Number(expiresIn) || 60, 1) * 1000,
  });
  while (candidateAssetObjectUrls.size > CANDIDATE_ASSET_OBJECT_URL_LIMIT) {
    const oldest = candidateAssetObjectUrls.entries().next().value;
    if (!oldest) break;
    candidateAssetObjectUrls.delete(oldest[0]);
    if (String(oldest[1]?.url || "").startsWith("blob:")) URL.revokeObjectURL(oldest[1].url);
  }
  return candidateAssetObjectUrls.get(assetId)?.url || "";
}

function candidateStageToBoard(stage) {
  if (stage === "to_order") return "toOrder";
  if (stage === "blanks_cart" || stage === "blanks_ordered") return "blanks";
  if (stage === "print" || stage === "completed") return "print";
  return "received";
}

function boardStageToCandidate(status, current = {}) {
  if (status === "toOrder") return "to_order";
  if (status === "blanks") return Number(current.blanksOrdered) ? "blanks_ordered" : "blanks_cart";
  if (status === "print") return "print";
  return "received";
}

function selectOperationalCustomerName(order = {}) {
  const shipping = String(order.shippingAddress?.name || "").trim();
  if (shipping) return shipping;
  const billing = String(order.billingAddress?.name || "").trim();
  if (billing) return billing;
  const first = String(order.customer?.firstName || "").trim();
  const last = String(order.customer?.lastName || "").trim();
  if (first && last) return `${first} ${last}`;
  if (first) return first;
  if (last) return last;
  const display = String(order.customer?.displayName || "").trim();
  if (display && order.customer && !("firstName" in order.customer) && !("lastName" in order.customer)) {
    return display;
  }
  return null;
}

function candidateLineItem(item = {}, assets = []) {
  const variationAttributes = (item.variations || [])
    .filter(variation => variation?.name && variation?.value)
    .map(variation => ({ key: variation.name, value: variation.value }));
  const customAttributes = Array.isArray(item.customAttributes) && item.customAttributes.length
    ? item.customAttributes
    : variationAttributes;
  const properties = customAttributes.reduce((result, attribute) => {
    if (attribute?.key) result[attribute.key] = attribute.value;
    return result;
  }, {});
  const variantTitle = item.variantTitle || (item.variations || [])
    .filter(variation => !variation?.questionId && !/personal/i.test(String(variation?.name || "")))
    .map(variation => variation?.value)
    .filter(Boolean)
    .join(" / ");
  return {
    id: item.id,
    title: item.title || "",
    productId: item.productId || "",
    variantTitle,
    sku: item.supplierSku || item.sku || "",
    sourceSku: item.sourceSku || item.sku || "",
    supplierSku: item.supplierSku || "",
    qty: Number(item.currentQuantity ?? item.quantity ?? 0),
    price: Number(item.unitPrice || 0),
    unitPrice: Number(item.unitPrice || 0),
    properties,
    customAttributes,
    assets,
    catalogPreview: item.catalogPreview?.previewId ? item.catalogPreview : null,
  };
}

function candidateOrderToBoard(order = {}, { register = true } = {}) {
  const production = order.production || {};
  const customer = selectOperationalCustomerName(order) || "Name unavailable";
  const provider = String(order.source?.provider || "shopify").toLowerCase();
  const displayName = order.displayName || order.source?.displayNumber || order.id || (provider === "shopify" ? "Shopify order" : "Order");
  const name = `${displayName} \u2013 ${customer}`;
  const orderAssets = Array.isArray(production.assets) ? production.assets : [];
  const assetsByLine = new Map();
  const unassignedAssets = [];
  orderAssets.forEach((asset) => {
    if (asset?.lineItemId) {
      const current = assetsByLine.get(asset.lineItemId) || [];
      current.push(asset);
      assetsByLine.set(asset.lineItemId, current);
    } else {
      unassignedAssets.push(asset);
    }
  });
  const lineItems = (order.commerce?.lineItems || []).map((item) =>
    candidateLineItem(item, assetsByLine.get(item.id) || [])
  );
  if (lineItems.length && unassignedAssets.length) lineItems[0].assets.push(...unassignedAssets);
  const mapped = {
    _candidate: true,
    _gid: order.orderKey || order.id,
    _orderKey: order.orderKey || order.id,
    _provider: provider,
    _source: order.source || { provider: "shopify", label: "Shopify", synthetic: false },
    _synthetic: Boolean(order.source?.synthetic || order.commerce?.synthetic),
    _capabilities: order.capabilities || {},
    _version: Number(production.version || 0),
    productionStage: production.stage || "received",
    blanksPo: Array.isArray(production.blanksPo) ? production.blanksPo : [],
    name,
    orderNumber: String(displayName).replace(/^#/, ""),
    receivedAt: order.createdAt,
    status: candidateStageToBoard(production.stage),
    items: lineItems,
    subtotal: Number(order.commerce?.subtotal || 0),
    discount: Number(order.commerce?.discount || 0),
    total: Number(order.commerce?.total || 0),
    notes: production.internalNotes || "",
    bundle: production.bundleId || "",
    progress: Number(production.printedCount || 0),
    printEligibility: production.printEligibility || {},
    printPlacements: production.printPlacements || {},
    targetDate: production.targetDate || null,
    blanksStatus: Number(production.blanksStatus || 0),
    printsStatus: Number(production.printsStatus || 0),
    blanksOrdered: Number(production.blanksOrdered ?? (production.stage === "blanks_ordered" ? 1 : 0)),
    printsOrdered: Number(production.printsOrdered || 0),
    printsOnSavedSheet: Boolean(production.printsOnSavedSheet),
    artworkReferences: { ...production.artworkReferences },
    artworkNote: production.artworkNote || null,
    displayFinancialStatus: order.commerce?.financialStatus || "",
    displayFulfillmentStatus: order.commerce?.fulfillmentStatus || "",
    source: order.source || null,
    canonical: order,
    assets: production.assets || [],
    // Kept out of items/assets so shared desktop and detail selection cannot use it.
    mobilePreview: production.mobilePreview || null,
  };
  if (register) registerCandidate(mapped);
  return mapped;
}

window.mapCandidateOrderForDetail = (order) => candidateOrderToBoard(order, { register: false });

async function candidateAssetObjectUrl(asset) {
  if (!asset?.assetId) return "";
  const cached = candidateCachedAssetUrl(asset.assetId);
  if (cached) return cached;
  if (candidateAssetObjectUrlLoads.has(asset.assetId)) return candidateAssetObjectUrlLoads.get(asset.assetId);
  const load = (async () => {
    const ticket = await apiFetch(
      `/order-manager/v1/assets/${encodeURIComponent(asset.assetId)}/read-ticket`,
      { method: "POST", body: "{}" }
    );
    if (!ticket?.url) throw new Error(`Private asset ticket was not returned for ${asset.name || asset.assetId}.`);
    return rememberCandidateAssetUrl(asset.assetId, ticket.url, ticket.expiresIn);
  })().finally(() => {
    candidateAssetObjectUrlLoads.delete(asset.assetId);
  });
  candidateAssetObjectUrlLoads.set(asset.assetId, load);
  return load;
}

function catalogPreviewCacheKey(previewId) {
  return previewId ? `catalog:${previewId}` : "";
}

async function candidateCatalogPreviewUrl(preview) {
  const previewId = String(preview?.previewId || "");
  const cacheKey = catalogPreviewCacheKey(previewId);
  if (!cacheKey) return "";
  const cached = candidateCachedAssetUrl(cacheKey);
  if (cached) return cached;
  if (candidateCatalogPreviewLoads.has(cacheKey)) return candidateCatalogPreviewLoads.get(cacheKey);
  const load = (async () => {
    const ticket = await apiFetch(
      `/order-manager/v1/catalog-previews/${encodeURIComponent(previewId)}/read-ticket`,
      { method: "POST", body: "{}" }
    );
    if (!ticket?.url) throw new Error(`Catalog preview ticket was not returned for ${previewId}.`);
    return rememberCandidateAssetUrl(cacheKey, ticket.url, ticket.expiresIn);
  })().finally(() => {
    candidateCatalogPreviewLoads.delete(cacheKey);
  });
  candidateCatalogPreviewLoads.set(cacheKey, load);
  return load;
}

function candidateCatalogPreviewEntries(records) {
  const entries = [];
  const seen = new Set();
  (records || []).forEach(record => {
    (record?.commerce?.lineItems || []).forEach(item => {
      const preview = item?.catalogPreview;
      const previewId = String(preview?.previewId || "");
      if (!previewId || seen.has(`${record.id}:${previewId}`)) return;
      seen.add(`${record.id}:${previewId}`);
      entries.push({ record, item, preview });
    });
  });
  return entries;
}

async function prefetchCandidateAssetTickets(assets) {
  const assetIds = [...new Set((assets || [])
    .map(asset => asset?.assetId)
    .filter(assetId => assetId && !candidateCachedAssetUrl(assetId)))];
  if (!assetIds.length) return;
  const result = await apiFetch("/order-manager/v1/assets/read-tickets", {
    method: "POST",
    body: JSON.stringify({ assetIds }),
  });
  (result?.tickets || []).forEach(ticket => {
    rememberCandidateAssetUrl(ticket.assetId, ticket.url, ticket.expiresIn);
  });
}

function candidateAssetIsMockup(asset) {
  if (asset?.role === "mockup") return true;
  return /(?:^|[/_-])side\.(?:png|jpe?g|webp)(?:$|\?)/i.test(String(asset?.name || asset?.filename || ""));
}

function candidateAssetOrderPriority(record) {
  const stage = record?.production?.stage;
  const defaultPriority = stage === "print" || stage === "completed"
    ? 0
    : stage === "received"
      ? 1
      : stage === "blanks_cart" || stage === "blanks_ordered"
        ? 2
        : stage === "to_order" ? 3 : 4;
  const mobile = window.matchMedia?.("(max-width: 900px)")?.matches;
  const activeTab = document.body?.dataset.activeTab || "pipeline";
  if (mobile) {
    const belongsToActiveTab = (activeTab === "pipeline" && stage === "received")
      || ((activeTab === "blanksCart" || activeTab === "blanksOrdered")
        && (stage === "to_order" || stage === "blanks_cart" || stage === "blanks_ordered"))
      || (activeTab === "readyToPrint" && (stage === "print" || stage === "completed"));
    return belongsToActiveTab ? 0 : defaultPriority + 1;
  }
  return defaultPriority;
}

function candidateRecordBelongsToActiveMobileTab(record) {
  if (document.body?.dataset.mobileWorkspace === "true") {
    const key = JSON.stringify([String(record?.source?.provider || "shopify").toLowerCase(), String(record?.orderKey || record?.id)]);
    return Array.from(document.querySelectorAll(".mw-row[data-order-key]")).some(node => node.dataset.orderKey === key);
  }
  const stage = record?.production?.stage;
  const activeTab = document.body?.dataset.activeTab || "pipeline";
  if (activeTab === "pipeline") return stage === "received";
  if (activeTab === "blanksCart" || activeTab === "blanksOrdered") {
    return stage === "to_order" || stage === "blanks_cart" || stage === "blanks_ordered";
  }
  if (activeTab === "readyToPrint") return stage === "print" || stage === "completed";
  return false;
}

function waitForCandidateBoardPaint() {
  if (typeof requestAnimationFrame !== "function") return Promise.resolve();
  return new Promise(resolve => requestAnimationFrame(() => resolve()));
}

function candidateRecordIsVisibleInBoard(record) {
  if (typeof document === "undefined") return false;
  const displayName = record?.displayName || record?.id || "Shopify order";
  const customer = selectOperationalCustomerName(record) || "Name unavailable";
  const orderName = `${displayName} – ${customer}`;
  const mobileKey = JSON.stringify([String(record?.source?.provider || "shopify").toLowerCase(), String(record?.orderKey || record?.id)]);
  const card = document.body?.dataset.mobileWorkspace === "true"
    ? Array.from(document.querySelectorAll(".mw-row[data-order-key]")).find(node => node.dataset.orderKey === mobileKey)
    : Array.from(document.querySelectorAll(".card[data-order-id]")).find(node => node.dataset.orderId === orderName);
  if (!card) return false;
  const rect = card.getBoundingClientRect();
  const mobileRoot = document.body?.dataset.mobileWorkspace === 'true'
    ? document.querySelector('.mw-scroll')?.getBoundingClientRect() : null;
  return rect.width > 0 && rect.height > 0
    && rect.bottom >= (mobileRoot ? mobileRoot.top - 160 : 0)
    && rect.right >= 0
    && rect.top <= (mobileRoot ? mobileRoot.bottom + 160 : (window.innerHeight || document.documentElement.clientHeight))
    && rect.left <= (window.innerWidth || document.documentElement.clientWidth);
}

function candidateAssetHydrationQueue(records, { boardVisibleOnly = false } = {}) {
  const firstMockups = [];
  const remainingMockups = [];
  const remainingAssets = [];
  const mobile = window.matchMedia?.("(max-width: 900px)")?.matches;
  const scopedRecords = boardVisibleOnly && mobile
    ? [...records].filter(candidateRecordBelongsToActiveMobileTab)
      .filter(record => document.body?.dataset.mobileWorkspace !== 'true' || candidateRecordIsVisibleInBoard(record))
    : [...records];
  scopedRecords
    .sort((left, right) => candidateAssetOrderPriority(left) - candidateAssetOrderPriority(right))
    .forEach((record) => {
      const assets = Array.isArray(record?.production?.assets) ? record.production.assets : [];
      const mobilePreview = document.body?.dataset.mobileWorkspace === "true" ? record?.production?.mobilePreview : null;
      if (mobilePreview?.role === "mobile-preview" && mobilePreview.side === "front") {
        firstMockups.push({ asset: mobilePreview, record, isMockup: true });
      }
      const mockups = assets.filter(candidateAssetIsMockup);
      if (mockups[0]) firstMockups.push({ asset: mockups[0], record, isMockup: true });
      mockups.slice(1).forEach((asset) => remainingMockups.push({ asset, record, isMockup: true }));
      assets
        .filter((asset) => !candidateAssetIsMockup(asset))
        .forEach((asset) => remainingAssets.push({ asset, record, isMockup: false }));
    });
  return [...firstMockups, ...remainingMockups, ...remainingAssets];
}

async function hydrateCandidateAssets(records, { onMockupChange, boardVisibleOnly = false } = {}) {
  // Yield after the page snapshot is applied so layout can identify visible
  // cards before preview sources are prioritized.
  if (boardVisibleOnly) await waitForCandidateBoardPaint();
  const assets = candidateAssetHydrationQueue(records, { boardVisibleOnly });
  assets.sort((left, right) => {
    const leftVisible = candidateRecordIsVisibleInBoard(left.record) ? 0 : 1;
    const rightVisible = candidateRecordIsVisibleInBoard(right.record) ? 0 : 1;
    return leftVisible - rightVisible;
  });
  const changedOrderIds = new Set();
  try {
    await withCandidateTicketBatchTimeout(
      prefetchCandidateAssetTickets(assets.map(entry => entry.asset))
    );
  } catch (error) {
    console.warn("Unable to batch private asset tickets; using per-asset fallback", error);
  }
  await runWithConcurrency(assets, ASSET_HYDRATION_CONCURRENCY, async ({ asset, record, isMockup }) => {
    let repainted = false;
    try {
      const previousUrl = asset.url || "";
      const nextUrl = await candidateAssetObjectUrl(asset);
      asset.url = nextUrl;
      asset._previewState = "ready";
      if (nextUrl && nextUrl !== previousUrl) changedOrderIds.add(record.id);
      if (isMockup && typeof onMockupChange === "function") {
        onMockupChange(record);
        repainted = true;
      }
    } catch (error) {
      asset._previewState = "failed";
      console.warn("Unable to hydrate private Designer Studio asset", asset?.assetId, error);
    } finally {
      if (!repainted && isMockup && typeof onMockupChange === "function") onMockupChange(record);
      if (document.body?.dataset.mobileWorkspace === 'true') {
        document.dispatchEvent(new CustomEvent('printmo:mobile-recognition-updated'));
      }
    }
  });
  const catalogPreviews = candidateCatalogPreviewEntries(records);
  await runWithConcurrency(catalogPreviews, ASSET_HYDRATION_CONCURRENCY, async ({ preview, record }) => {
    try {
      const previousUrl = preview.url || "";
      const nextUrl = await candidateCatalogPreviewUrl(preview);
      preview.url = nextUrl;
      preview._previewState = "ready";
      if (nextUrl && nextUrl !== previousUrl) changedOrderIds.add(record.id);
    } catch (error) {
      preview._previewState = "failed";
      console.warn("Unable to hydrate Etsy catalog preview", preview?.previewId, error);
    } finally {
      if (typeof onMockupChange === "function") onMockupChange(record);
    }
  });
  return changedOrderIds;
}

function applyCandidateCachedAssetUrls(records) {
  records.forEach((order) => {
    const mobilePreview = order?.production?.mobilePreview;
    const mobileUrl = candidateCachedAssetUrl(mobilePreview?.assetId);
    if (mobilePreview && mobileUrl) mobilePreview.url = mobileUrl;
    (order?.production?.assets || []).forEach((asset) => {
      const cached = candidateCachedAssetUrl(asset?.assetId);
      if (cached) asset.url = cached;
    });
    (order?.commerce?.lineItems || []).forEach(item => {
      const preview = item?.catalogPreview;
      const cached = candidateCachedAssetUrl(catalogPreviewCacheKey(preview?.previewId));
      if (cached && preview) preview.url = cached;
    });
  });
}

async function loadCandidateQueue({ refresh = false, onPage } = {}) {
  const loadGeneration = ++candidateQueueLoadGeneration;
  const loadStartedAt = candidatePerfNow();
  const records = [];
  let mapped = [];
  const mapRecords = () => records.map(record => {
    const next = candidateOrderToBoard(record, { register: false });
    const key = candidateIdentity(next);
    const indexed = candidateOrdersByIdentity.get(key)?.canonical.production;
    const receipt = detachedPrintReceipts.get(key);
    if (receipt && next._version >= productionVersion(receipt)) detachedPrintReceipts.delete(key);
    const saved = receipt && (!indexed || productionVersion(receipt) > productionVersion(indexed)) ? receipt : indexed;
    if (saved && productionVersion(saved) > next._version) {
      applyCandidateProduction(next, saved, { publish: false });
    }
    return next;
  });
  const hydrationRun = ++candidateAssetHydrationRun;
  let hydrationChain = Promise.resolve();
  let pageIndex = 0;
  let cursor = "";

  const scheduleMockupRepaint = (record) => {
    if (hydrationRun !== candidateAssetHydrationRun || !isShopifyCandidateView()) return;
    const displayName = record.displayName || record.id || "Shopify order";
    const customer = selectOperationalCustomerName(record) || "Name unavailable";
    const key = `${displayName} \u2013 ${customer}`;
    const current = candidateOrdersByName.get(key);
    if (!current) return;
    document.dispatchEvent(new CustomEvent('printmo:mobile-recognition-updated'));
    const updated = typeof window.updateBoardMockupPreview === 'function'
      ? window.updateBoardMockupPreview(current, { resolvePlaceholder: true }) : false;
    if (updated) candidatePerfLog("tile-preview-source-attached");
  };

  candidateBoardHydrationRecords = records;
  candidateBoardMockupRepaint = scheduleMockupRepaint;
  candidatePerfLog("queue-load-start", { generation: loadGeneration, refresh: Boolean(refresh) });

  do {
    const pageStartedAt = candidatePerfNow();
    const query = buildQuery({ limit: 50, cursor, refresh: refresh ? 1 : undefined });
    const page = await apiFetch(`/order-manager/v1/orders${query}`, { method: "GET" });
    if (loadGeneration !== candidateQueueLoadGeneration) return [];
    if (!Array.isArray(page?.data)) throw new Error('The order board did not return a complete page.');
    const pageRecords = page.data;
    records.push(...pageRecords);
    cursor = page?.pageInfo?.nextCursor || "";
    pageIndex += 1;
    const pageNumber = pageIndex;

    applyCandidateCachedAssetUrls(pageRecords);
    const hasMore = Boolean(cursor && records.length < 500);
    candidatePerfLog("queue-page-ready", {
      generation: loadGeneration,
      page: pageNumber,
      pageRecords: pageRecords.length,
      accumulatedRecords: records.length,
      requestMs: Math.round(candidatePerfNow() - pageStartedAt),
      hasMore,
    });

    if (typeof onPage === "function") {
      mapped = mapRecords();
      mapped.forEach(registerCandidate);
      await onPage(mapped, {
        generation: loadGeneration,
        page: pageNumber,
        hasMore,
        accumulatedRecords: records.length,
        totalRecords: Number(page?.pageInfo?.total || records.length),
      });
      if (loadGeneration !== candidateQueueLoadGeneration) return [];
    }

    // Page hydration is deliberately detached from queue enumeration and card
    // rendering. Serialize pages so the first visible cards receive image
    // sources before later pages compete for browser/network attention.
    hydrationChain = hydrationChain.catch(() => {}).then(async () => {
      if (hydrationRun !== candidateAssetHydrationRun) return;
      candidatePerfLog("preview-page-hydration-start", { page: pageNumber, records: pageRecords.length });
      await hydrateCandidateAssets(pageRecords, {
        onMockupChange: scheduleMockupRepaint,
        boardVisibleOnly: true,
      });
      candidatePerfLog("preview-page-hydration-complete", { page: pageNumber, records: pageRecords.length });
    }).catch(error => console.warn("Unable to hydrate Shopify board previews", error));
  } while (cursor && records.length < 500);

  // Prune only after a complete read. A failed page must not evict cards
  // still visible from the previous snapshot.
  if (typeof onPage !== "function") mapped = mapRecords();
  candidateOrdersByName.clear();
  candidateOrdersByIdentity.clear();
  mapped.forEach(registerCandidate);
  candidatePerfLog("queue-load-complete", {
    generation: loadGeneration,
    pages: pageIndex,
    records: records.length,
    elapsedMs: Math.round(candidatePerfNow() - loadStartedAt),
  });
  return mapped;
}

document.addEventListener?.("click", (event) => {
  if (!event.target?.closest?.(".mobile-tab[data-tab]")) return;
  window.setTimeout(() => {
    if (!candidateBoardHydrationRecords.length || !isShopifyCandidateView()) return;
    void hydrateCandidateAssets(candidateBoardHydrationRecords, {
      onMockupChange: candidateBoardMockupRepaint,
      boardVisibleOnly: true,
    }).catch(error => console.warn("Unable to hydrate active mobile previews", error));
  }, 0);
});

// Newly visible rows reuse the same private-ticket batch, never full order detail.
// Skip settled assets so a repaint/visibility event cannot start a hydration loop.
let mobileRecognitionHydrationPending = false;
let mobileRecognitionHydrationKeys = new Set();
function hydrateVisibleMobileRecognition() {
  if (mobileRecognitionHydrationPending || document.body?.dataset.mobileWorkspace !== 'true') return;
  const keys = mobileRecognitionHydrationKeys;
  mobileRecognitionHydrationKeys = new Set();
  const records = candidateBoardHydrationRecords.filter(record => {
    const key = JSON.stringify([String(record?.source?.provider || 'shopify').toLowerCase(), String(record?.orderKey || record?.id)]);
    const candidates = [record.production?.mobilePreview, ...(record.production?.assets || [])].filter(Boolean);
    return keys.has(key) && candidates.some(asset => !asset.url && asset._previewState !== 'failed');
  });
  if (!records.length) return;
  mobileRecognitionHydrationPending = true;
  void hydrateCandidateAssets(records, { onMockupChange: candidateBoardMockupRepaint, boardVisibleOnly: true })
    .catch(error => console.warn('Unable to hydrate visible mobile previews', error))
    .finally(() => {
      mobileRecognitionHydrationPending = false;
      if (mobileRecognitionHydrationKeys.size) hydrateVisibleMobileRecognition();
    });
}
document.addEventListener?.('printmo:mobile-recognition-visible', event => {
  mobileRecognitionHydrationKeys = new Set(event.detail?.keys || []);
  hydrateVisibleMobileRecognition();
});

function candidateByName(name) {
  const descriptor = name && typeof name === 'object';
  const order = descriptor
    ? candidateOrdersByIdentity.get(JSON.stringify([name.provider, String(name.orderKey)]))
    : candidateOrdersByName.get(name);
  if (!order) throw new Error("The order is no longer in the current board view. Refresh and try again.");
  return order;
}

function applyCandidateProduction(order, production = {}, { publish = true } = {}) {
  const version = Number(production.version ?? production.revision ?? order._version + 1);
  if (version < order._version) return;
  const previousStatus = order.status;
  order._version = version;
  if (production.stage) {
    order.productionStage = production.stage;
    order.status = candidateStageToBoard(production.stage);
  }
  if ("bundleId" in production) order.bundle = production.bundleId || "";
  if ("internalNotes" in production) order.notes = production.internalNotes || "";
  if ("targetDate" in production) order.targetDate = production.targetDate || null;
  if ("printedCount" in production) order.progress = Number(production.printedCount || 0);
  if ("printEligibility" in production) order.printEligibility = { ...production.printEligibility };
  if ("printPlacements" in production) order.printPlacements = structuredClone(production.printPlacements || {});
  if ("blanksStatus" in production) order.blanksStatus = Number(production.blanksStatus || 0);
  if ("printsStatus" in production) order.printsStatus = Number(production.printsStatus || 0);
  if ("printsOrdered" in production) order.printsOrdered = Number(production.printsOrdered || 0);
  if ("printsOnSavedSheet" in production) order.printsOnSavedSheet = Boolean(production.printsOnSavedSheet);
  if ("artworkReferences" in production) order.artworkReferences = { ...production.artworkReferences };
  if ("artworkNote" in production) order.artworkNote = production.artworkNote;
  if ("blanksOrdered" in production || production.stage) order.blanksOrdered = Number(production.blanksOrdered ?? (production.stage === "blanks_ordered" ? 1 : 0));
  order.canonical.production = { ...order.canonical.production, ...production, version };
  if (publish) window.mergeOrderManagerProduction?.(order, previousStatus);
}

function candidateProductionMatchesPatch(production = {}, patch = {}) {
  const fields = {
    stage: "stage",
    bundle_id: "bundleId",
    internal_notes: "internalNotes",
    printed_count: "printedCount",
    print_eligibility: "printEligibility",
    print_placements: "printPlacements",
    target_date: "targetDate",
    blanks_status: "blanksStatus",
    blanks_ordered: "blanksOrdered",
    prints_status: "printsStatus",
    prints_ordered: "printsOrdered",
    prints_on_saved_sheet: "printsOnSavedSheet",
    artwork_references: "artworkReferences",
    artwork_note: "artworkNote",
  };
  return Object.entries(patch).every(([patchKey, expected]) => {
    const productionKey = fields[patchKey];
    if (!productionKey) return false;
    const actual = production[productionKey];
    if (patchKey === 'artwork_note') return (actual?.text || '') === expected;
    if (patchKey === 'print_placements') {
      return Object.entries(expected).every(([id, value]) => value === null
        ? !Object.hasOwn(actual || {}, id) : JSON.stringify(actual?.[id]) === JSON.stringify(value));
    }
    if (patchKey === 'print_eligibility' || patchKey === 'artwork_references') {
      return Object.entries(expected).every(([id, value]) => value === null
        ? !Object.hasOwn(actual || {}, id) : actual?.[id] === value);
    }
    if (typeof expected === "number") return Number(actual || 0) === Number(expected);
    return String(actual ?? "") === String(expected ?? "");
  });
}

async function performCandidateOrderUpdate(name, patch, options = {}) {
  let order = candidateByName(name);
  const identity = { provider: order._provider, orderKey: order._orderKey || order._gid };
  if (!patch || Object.keys(patch).length === 0) return true;
  const checkWorkflowBaseline = () => {
    if (options.shopifyOnly && (!isShopifyCandidateView() || order._provider !== 'shopify'
        || order._historyReadOnly || order._capabilities?.productionWrite === false)) {
      throw Object.assign(new Error('Return to the active Shopify board and review this order.'), { code: 'WORKFLOW_CHANGED' });
    }
    if (options.requireSavedSheet && (!order.printsOnSavedSheet || Number(order.printsOrdered)
        || Number(order.printsStatus) || ['completed'].includes(order.productionStage)
        || order.displayFulfillmentStatus === 'FULFILLED')) {
      throw Object.assign(new Error('Print status changed. Review this order before marking it ordered.'), { code: 'SAVED_SHEET_CHANGED' });
    }
    if (!options.workflowBaseline) return;
    const baseline = options.workflowBaseline;
    if ((baseline.stage !== undefined && order.productionStage !== baseline.stage)
        || (baseline.bundle !== undefined && (order.bundle || '') !== baseline.bundle)
        || order._historyReadOnly || order.displayFulfillmentStatus === 'FULFILLED'
        || order._capabilities?.productionWrite === false) {
      throw Object.assign(new Error('This order changed. Review its current stage and bundle before trying again.'), { code: 'WORKFLOW_CHANGED' });
    }
  };
  checkWorkflowBaseline();
  const checkFieldConflict = () => {
    if ('artwork_note' in patch && (order.artworkNote?.text || '') !== options.noteBaseline
        && (order.artworkNote?.text || '') !== patch.artwork_note) {
      throw Object.assign(new Error('The artwork note changed. Compare it with your draft before saving.'), {
        code: 'ARTWORK_NOTE_CONFLICT', currentNote: order.artworkNote, version: order._version
      });
    }
    if ('print_placements' in patch && options.printPlacementsBaseline) {
      for (const [id, intended] of Object.entries(patch.print_placements)) {
        const saved = order.printPlacements?.[id] || null;
        if (JSON.stringify(saved) !== JSON.stringify(options.printPlacementsBaseline[id] || null)
            && JSON.stringify(saved) !== JSON.stringify(intended)) {
          throw Object.assign(new Error('Print placements changed on another device. Reopen the editor to review them before saving.'), {
            code: 'PRINT_PLACEMENTS_CONFLICT'
          });
        }
      }
    }
    if ('target_date' in patch && Object.hasOwn(options, 'targetDateBaseline')
        && (order.targetDate || null) !== options.targetDateBaseline
        && (order.targetDate || null) !== patch.target_date) {
      throw Object.assign(new Error('The target date changed on another device. Review the saved date before saving again.'), {
        code: 'TARGET_DATE_CONFLICT', production: { targetDate: order.targetDate, version: order._version }
      });
    }
  };
  checkFieldConflict();
  const send = () => window.api.updateProductionMetadata(order._gid, {
    expectedVersion: order._version,
    patch,
    idempotencyKey: newIdempotencyKey("board"),
  });
  try {
    const result = await send();
    order = candidateByName(identity);
    applyCandidateProduction(order, result?.production || {});
    return result;
  } catch (error) {
    if (error?.status !== 409 || error?.code !== "VERSION_CONFLICT") throw error;
    order = candidateByName(identity);
    const conflictProduction = error.details?.current;
    const currentResult = conflictProduction
      ? { production: conflictProduction }
      : await window.api.getProductionMetadata(order._gid);
    const current = currentResult?.production || currentResult || {};
    order = candidateByName(identity);
    applyCandidateProduction(order, current);
    const reconciled = order.canonical.production;
    if (candidateProductionMatchesPatch(reconciled, patch)) return { ok: true, production: reconciled };
    checkFieldConflict();
    checkWorkflowBaseline();
    const retry = await send();
    order = candidateByName(identity);
    applyCandidateProduction(order, retry?.production || {});
    return retry;
  }
}

function updateCandidateOrder(name, patch, options = {}) {
  return queueCandidateMutation(candidateIdentity(candidateByName(name)), () => performCandidateOrderUpdate(name, patch, options),
    options.trackSave !== false && Boolean(patch && Object.keys(patch).length));
}

function queueCandidateMutation(chainKey, operation, trackSave) {
  const previous = candidateMutationChains.get(chainKey) || Promise.resolve();
  const task = () => previous.catch(() => {}).then(operation);
  const next = trackSave && window.dashboardMotion?.trackSave ? window.dashboardMotion.trackSave(task) : task();
  const settled = next.catch(() => {}).finally(() => {
    if (candidateMutationChains.get(chainKey) === settled) candidateMutationChains.delete(chainKey);
  });
  candidateMutationChains.set(chainKey, settled);
  return next;
}

// 1) Populate dashboard
window.api.getQueue = async ({ onPage } = {}) => {
  if (isShopifyCandidateView()) {
    const refresh = candidateForceRefreshOnce;
    candidateForceRefreshOnce = false;
    return loadCandidateQueue({ refresh, onPage });
  }
  const data = await apiFetch("/order-manager/v1/legacy/queue", { method: "GET" });
  return Array.isArray(data) ? data : (data?.orders || []);
};

// Reports use a dedicated query-only service, not operational queue/detail handlers.
window.api.getStorefrontReportOwners = ({ signal } = {}) => apiFetch('/order-manager/v1/storefront-reports/owners', { method: 'GET', signal });
window.api.generateStorefrontReport = (input, { signal } = {}) => apiFetch('/order-manager/v1/storefront-reports/generate', {
  method: 'POST', body: JSON.stringify(input.preset === 'all-time' ? { ownerId: input.ownerId, preset: 'all-time' } : { ownerId: input.ownerId, start: input.start, end: input.end }), signal
});

// Storefront planning is app-owned; normal Shopify commerce remains read-only.
function storefrontSetupFetch(path, options) {
  if (!isShopifyCandidateView()) return Promise.reject(Object.assign(new Error('Storefronts is available in the Shopify workspace.'), {code:'SETUP_SOURCE_UNAVAILABLE'}));
  return apiFetch('/order-manager/v1/storefront-setup'+path, options);
}
const storefrontManagementFetch = (path,options) => { if(!isShopifyCandidateView()) return Promise.reject(Object.assign(new Error('Storefronts is available in the Shopify workspace.'),{code:'STOREFRONT_SOURCE_UNAVAILABLE',status:403})); return apiFetch('/order-manager/v1/storefront-management'+path,options); };
window.api.listManagedStorefronts = ({after,signal}={}) => storefrontManagementFetch(buildQuery({after}),{method:'GET',signal});
window.api.registerManagedStorefront = (input,{signal}={}) => storefrontManagementFetch('/register',{method:'POST',body:JSON.stringify(input),signal});
window.api.createManagedStorefront = (input,{signal}={}) => storefrontManagementFetch('',{method:'POST',body:JSON.stringify(input),signal});
window.api.getManagedStorefront = (id,{signal}={}) => storefrontManagementFetch('/'+encodeURIComponent(id),{method:'GET',signal});
window.api.saveManagedStorefrontAppearance = (id,input,{signal}={}) => storefrontManagementFetch('/'+encodeURIComponent(id)+'/appearance',{method:'PUT',body:JSON.stringify(input),signal});
window.api.saveManagedStorefrontDetails = (id,input,{signal}={}) => storefrontManagementFetch('/'+encodeURIComponent(id)+'/details',{method:'PUT',body:JSON.stringify(input),signal});
window.api.getManagedStorefrontProducts = (id,{after,signal}={}) => storefrontManagementFetch('/'+encodeURIComponent(id)+'/products'+buildQuery({after}),{method:'GET',signal});
window.api.getManagedStorefrontProduct = (id,productId,{signal}={}) => storefrontManagementFetch('/'+encodeURIComponent(id)+'/products/'+encodeURIComponent(productId),{method:'GET',signal});
window.api.saveManagedStorefrontProduct = (id,productId,input,{signal}={}) => storefrontManagementFetch('/'+encodeURIComponent(id)+'/products/'+encodeURIComponent(productId),{method:'PUT',body:JSON.stringify(input),signal});
window.api.getManagedStorefrontLaunch = (id,{signal}={}) => storefrontManagementFetch('/'+encodeURIComponent(id)+'/launch',{method:'GET',signal});
window.api.saveManagedStorefrontLaunch = (id,input,{signal}={}) => storefrontManagementFetch('/'+encodeURIComponent(id)+'/launch',{method:'PUT',body:JSON.stringify(input),signal});
window.api.publishManagedStorefront = (id,input,{signal}={}) => storefrontManagementFetch('/'+encodeURIComponent(id)+'/launch/publish',{method:'POST',body:JSON.stringify(input),signal});
window.api.saveManagedStorefrontBuyerChecks = (id,input,{signal}={}) => storefrontManagementFetch('/'+encodeURIComponent(id)+'/launch/verification',{method:'PUT',body:JSON.stringify(input),signal});
window.api.getManagedStorefrontWork = (id,{signal}={}) => storefrontManagementFetch('/'+encodeURIComponent(id)+'/work',{method:'GET',signal});
window.api.newManagedStorefrontProduct = (id,input,{signal}={}) => storefrontManagementFetch('/'+encodeURIComponent(id)+'/products/new',{method:'POST',body:JSON.stringify(input),signal});
window.api.createManagedStorefrontProduct = (id,planId,input,{signal}={}) => storefrontManagementFetch('/'+encodeURIComponent(id)+'/products/'+encodeURIComponent(planId)+'/create',{method:'POST',body:JSON.stringify(input),signal});
const browseMenuPath = '/order-manager/v1/browse-menu';
function browseMenuFetch(path, options) {
  if (!isShopifyCandidateView()) return Promise.reject(Object.assign(new Error('Browse Templates is available in the Shopify workspace.'), { status: 403 }));
  return apiFetch(browseMenuPath + path, options);
}
window.api.getBrowseMenu = ({ signal } = {}) => browseMenuFetch('', { method: 'GET', signal });
window.api.saveBrowseMenu = (input, { signal } = {}) => browseMenuFetch('', { method: 'PUT', body: JSON.stringify(input), signal });
window.api.getBrowseMenuPreviewAsset = (path, { signal } = {}) => {
  if (!/^\/release\/[a-z0-9-]{1,100}\?[^#\s]{1,500}$/i.test(path)) return Promise.reject(Object.assign(new Error('Invalid preview request.'), { status: 400 }));
  return browseMenuFetch(path, { method: 'GET', rawResponse: true, signal });
};
window.api.getStorefrontSetupAccess = ({signal}={}) => storefrontSetupFetch('/access',{method:'GET',signal});
window.api.getStorefrontSetupBranding = (id,{signal}={}) => storefrontSetupFetch('/drafts/'+encodeURIComponent(id)+'/branding',{method:'GET',signal});
window.api.getStorefrontSetupExecution = (id,{signal}={}) => storefrontSetupFetch('/drafts/'+encodeURIComponent(id)+'/execution',{method:'GET',signal});
window.api.executeStorefrontSetup = (id,input,{signal}={}) => storefrontSetupFetch('/drafts/'+encodeURIComponent(id)+'/execution',{method:'POST',body:JSON.stringify(input),signal});
window.api.stageStorefrontSetupUpload = (id,input,{signal}={}) => storefrontSetupFetch('/drafts/'+encodeURIComponent(id)+'/uploads',{method:'POST',body:JSON.stringify(input),signal});
window.api.finishStorefrontSetupUpload = (id,uploadId,{signal}={}) => storefrontSetupFetch('/drafts/'+encodeURIComponent(id)+'/uploads/'+encodeURIComponent(uploadId),{method:'POST',body:'{}',signal});
window.api.getStorefrontSetupDrafts = ({signal}={}) => storefrontSetupFetch('/drafts',{method:'GET',signal});
window.api.getStorefrontSetupDraft = (id,{signal}={}) => storefrontSetupFetch('/drafts/'+encodeURIComponent(id),{method:'GET',signal});
window.api.saveStorefrontSetupDraft = (input,{signal}={}) => storefrontSetupFetch('/drafts/'+encodeURIComponent(input.id),{method:'PUT',body:JSON.stringify(input),signal});
window.api.getStorefrontSetupCollections = ({after,signal}={}) => storefrontSetupFetch('/collections'+buildQuery({after}),{method:'GET',signal});
window.api.getStorefrontSetupProducts = (id,{after,signal}={}) => storefrontSetupFetch('/collections/'+encodeURIComponent(id)+'/products'+buildQuery({after}),{method:'GET',signal});
window.api.searchStorefrontSetupCatalog = (query,{after,signal}={}) => storefrontSetupFetch('/catalog'+buildQuery({q:query,after}),{method:'GET',signal});
window.api.getStorefrontSetupCatalogProduct = (id,{after,signal}={}) => storefrontSetupFetch('/catalog/'+encodeURIComponent(id)+buildQuery({after}),{method:'GET',signal});

// Draft preparation uses the authenticated Worker and never enters the shared queue adapter.
window.api.getDraftOrders = ({ cursor, q, status } = {}) => apiFetch(`/order-manager/v1/drafts${buildQuery({ cursor, q, status })}`);
window.api.getDraftOrder = id => apiFetch(`/order-manager/v1/drafts/${encodeURIComponent(id)}`);
window.api.updateDraftTargetDate = (id, targetDate, expectedVersion) => apiFetch(
  `/order-manager/v1/drafts/${encodeURIComponent(id)}/target-date`,
  { method: 'PATCH', body: JSON.stringify({ targetDate, expectedVersion }) }
);
window.api.getProductionRun = () => apiFetch('/order-manager/v1/production-run');
window.api.updateProductionRun = body => apiFetch('/order-manager/v1/production-run', {
  method: 'PATCH', body: JSON.stringify(body)
});
window.api.getDraftArtworkUrl = assetId => candidateAssetObjectUrl({ assetId });
window.api.uploadDraftArtwork = (id, file, metadata) => {
  const form = new FormData();
  form.set('file', file, file.name);
  for (const [key, value] of Object.entries(metadata)) form.set(key, Array.isArray(value) ? JSON.stringify(value) : value);
  return apiFetch(`/order-manager/v1/drafts/${encodeURIComponent(id)}/assets`, { method: 'POST', body: form });
};
window.api.assignDraftArtwork = (id, assetId, metadata) => apiFetch(
  `/order-manager/v1/drafts/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}`,
  { method: 'PATCH', body: JSON.stringify(metadata) }
);
window.api.removeDraftArtwork = (id, assetId, revision) => apiFetch(
  `/order-manager/v1/drafts/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}`,
  { method: 'DELETE', body: JSON.stringify({ revision }) }
);

// Fulfilled history is intentionally enumerated separately from the active
// board. List responses contain no asset summaries; getOrderDetail hydrates
// complete artwork only after an operator opens one order.
window.api.getPreviousOrders = async ({ limit = 25, cursor = "", q = "", refresh = false } = {}) => {
  const query = buildQuery({
    view: "previous",
    limit: Math.min(Math.max(Number(limit) || 25, 1), 50),
    cursor: cursor || undefined,
    q: String(q || "").trim() || undefined,
    refresh: refresh ? 1 : undefined,
  });
  return apiFetch(`/order-manager/v1/orders${query}`, { method: "GET" });
};

window.api.invalidateQueueLoads = () => {
  candidateQueueLoadGeneration += 1;
  candidateAssetHydrationRun += 1;
};

window.refreshOrderManagerNow = async () => {
  if (isShopifyCandidateView()) candidateForceRefreshOnce = true;
  if (typeof window.renderBoard === "function") return window.renderBoard();
  return null;
};

// Private admin preparation, separate from Shopify draft commerce and production.
window.api.preparedDraftRequest = async (path = '', options = {}) => {
  if (document.body.dataset.orderSource !== 'shopify') throw new Error('Open the Shopify workspace to prepare an order.');
  if (!/^(?:[/?][a-zA-Z0-9%?=&_.:/-]*)?$/.test(path) || path.includes('..')) throw new Error('Invalid prepared order action.');
  return apiFetch(`/order-manager/v1/prepared-order-drafts${path}`, options);
};

// Read-only Shopify commerce preview. This endpoint never enumerates or mutates
// the legacy Redis queue; production workflow continues through getQueue().
window.api.getShopifyPreviewOrders = async ({ limit = 50, refresh = false } = {}) => {
  const query = buildQuery({
    limit: Math.min(Math.max(Number(limit) || 50, 1), 50),
    refresh: refresh ? 1 : undefined,
  });
  return apiFetch(`/order-manager/v1/shopify-preview/orders${query}`, { method: "GET" });
};

window.api.getShopifyPreviewOrderDetail = async (orderId, { refresh = false } = {}) => {
  if (!orderId) throw new Error("A Shopify order ID is required");
  const query = buildQuery({ refresh: refresh ? 1 : undefined });
  return apiFetch(
    `/order-manager/v1/shopify-preview/orders/${encodeURIComponent(orderId)}${query}`,
    { method: "GET" }
  );
};

// Canonical on-demand detail for the operational multi-source workbench. The
// bounded board payload remains responsible for first paint; this request
// hydrates commerce, delivery, attention, production, and private asset
// metadata only after an operator opens an order.
window.api.getOrderDetail = async (orderId, { signal } = {}) => {
  if (!orderId) throw new Error("An order ID is required");
  const result = await apiFetch(
    `/order-manager/v1/orders/${encodeURIComponent(orderId)}`,
    {
      method: "GET",
      ...(signal ? { signal } : {}),
    }
  );
  applyCandidateCachedAssetUrls([result]);
  await hydrateCandidateAssets([result]);
  return result;
};

window.api.getOrderArtworkUrl = assetId => candidateAssetObjectUrl({ assetId });

window.api.uploadOrderDesignAsset = async (orderId, file, side, { signal } = {}) => {
  if (!orderId) throw new Error("An order ID is required");
  if (!file) throw new Error("A design file is required");
  const form = new FormData();
  form.set("file", file, file.name || "design");
  form.set("side", side || "extra");
  return apiFetch(
    `/order-manager/v1/orders/${encodeURIComponent(orderId)}/assets`,
    { method: "POST", body: form, ...(signal ? { signal } : {}) }
  );
};

window.api.deleteOrderDesignAsset = async (assetId, side) => {
  if (!assetId) throw new Error("A design asset ID is required");
  const query = buildQuery({ side: side || "extra" });
  return apiFetch(
    `/order-manager/v1/assets/${encodeURIComponent(assetId)}${query}`,
    { method: "DELETE" }
  );
};

// Production metadata is separate from commerce. Shopify state remains in its
// canonical metafield; explicitly enrolled provider pilots use provider-owned
// D1 state. Candidate edits remain Redis-free in both cases.
window.api.getProductionMetadata = async (orderId, { signal } = {}) => {
  if (!orderId) throw new Error("An order ID is required");
  return apiFetch(
    `/order-manager/v1/orders/${encodeURIComponent(orderId)}/production`,
    { method: "GET", signal }
  );
};

window.api.updateProductionMetadata = async (orderId, payload = {}, { signal } = {}) => {
  if (!orderId) throw new Error("An order ID is required");
  return apiFetch(
    `/order-manager/v1/orders/${encodeURIComponent(orderId)}/production`,
    {
      method: "PATCH",
      body: JSON.stringify(payload),
      signal,
    }
  );
};

window.api.updatePrintPlacements = (orderId, changes, baseline) => {
  const order = candidateByName(orderId);
  if (!isShopifyCandidateView() || order._provider !== 'shopify' || order._historyReadOnly
      || order._capabilities?.productionWrite === false) throw new Error('Print placements can only be edited on active Shopify orders.');
  return updateCandidateOrder(orderId, { print_placements: changes }, { printPlacementsBaseline: baseline });
};

window.api.getShelfOrder = (orderId) => apiFetch(
  `/order-manager/v1/orders/${encodeURIComponent(orderId)}/shelf`, { method: "GET" }
);
window.api.getGarmentCosts = orderIds => apiFetch('/order-manager/v1/garment-costs', {
  method: 'POST', body: JSON.stringify({ orderIds })
});
window.api.getShelfInventory = () => apiFetch('/order-manager/v1/shelf-stock', { method: 'GET' });
window.api.setShelfClaim = (orderId, payload) => apiFetch(
  `/order-manager/v1/orders/${encodeURIComponent(orderId)}/shelf`,
  { method: "PUT", body: JSON.stringify(payload) }
);
window.api.setShelfCount = (variantId, payload) => apiFetch(
  `/order-manager/v1/shelf-stock/${encodeURIComponent(variantId)}`,
  { method: "PUT", body: JSON.stringify(payload) }
);
window.api.receiveShelfStock = (variantId, payload) => apiFetch(
  `/order-manager/v1/shelf-stock/${encodeURIComponent(variantId)}`,
  { method: 'POST', body: JSON.stringify(payload) }
);
window.api.setShelfPulled = (orderId, payload) => apiFetch(
  `/order-manager/v1/orders/${encodeURIComponent(orderId)}/shelf`,
  { method: 'PATCH', body: JSON.stringify(payload) }
);

// 2) Drag/drop persistence
window.api.updateStatus = async (name, status) => {
  if (isShopifyCandidateView()) {
    const order = candidateByName(name);
    if (status === "blanks" && order._batchConfirmedAt && Date.now() - order._batchConfirmedAt < 10000) {
      return true;
    }
    return updateCandidateOrder(name, { stage: boardStageToCandidate(status, order) });
  }
  await apiFetch("/order-manager/v1/legacy/queue/mutate", {
    method: "POST",
    body: JSON.stringify({ orderName: name, patch: { status } }),
  });
  return true;
};

window.api.updateNotes = async (a, b) => {
  const payload = (a && typeof a === "object") ? a : { name: a, notes: b };
  if (isShopifyCandidateView()) return updateCandidateOrder(payload.name, { internal_notes: payload.notes || "" });
  return apiFetch("/order-manager/v1/legacy/queue/mutate", {
    method: "POST",
    body: JSON.stringify({ orderName: payload.name, patch: { notes: payload.notes } }),
  });
};

window.api.setBundle = async (a, b, options = {}) => {
  const payload = Array.isArray(a)
    ? { names: a, bundle: b }
    : ((a && typeof a === "object") ? a : { name: a, bundle: b });
  if (!isShopifyCandidateView() && (payload.names || [payload.name]).some(value => value && typeof value === 'object'))
    throw new Error('The order source changed. Return to the Shopify board and review the selection.');
  if (isShopifyCandidateView()) {
    return Promise.all((payload.names || [payload.name]).map((name) =>
      updateCandidateOrder(name, { bundle_id: payload.bundle || null }, options)
    ));
  }
  return apiFetch("/order-manager/v1/legacy/queue/mutate", {
    method: "POST",
    body: JSON.stringify({ orderNames: payload.names || [payload.name], patch: { bundle: payload.bundle } }),
  });
};

window.api.updateReady = async (...args) => {
  let payload = null;
  // full object or partial object already
  if (args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) {
    payload = args[0].provider && args[0].orderKey && args[1] && typeof args[1] === 'object'
      ? { name: args[0], ...args[1] } : { ...args[0] };
  } else if (typeof args[0] === "string") {
    const [blanksStatus, printsStatus, blanksOrdered, printsOrdered] = args.slice(1);
    if (args[1] && typeof args[1] === "object" && !Array.isArray(args[1])) {
      payload = { name: args[0], ...args[1] };
    } else {
      payload = { name: args[0] };
      if (typeof blanksStatus === "number") payload.blanksStatus = blanksStatus;
      if (typeof printsStatus === "number") payload.printsStatus = printsStatus;
      if (typeof blanksOrdered === "number") payload.blanksOrdered = blanksOrdered;
      if (typeof printsOrdered === "number") payload.printsOrdered = printsOrdered;
    }
  }

  if (!payload || !payload.name) {
    throw new Error("updateReady requires an order name");
  }

  const { name, ...patch } = payload;
  if (isShopifyCandidateView()) {
    const candidate = candidateByName(name);
    const metadataPatch = {};
    if ("blanksStatus" in patch) metadataPatch.blanks_status = patch.blanksStatus;
    if ("blanksOrdered" in patch) metadataPatch.blanks_ordered = patch.blanksOrdered;
    if ("printsStatus" in patch) metadataPatch.prints_status = patch.printsStatus;
    if ("printsOrdered" in patch) metadataPatch.prints_ordered = patch.printsOrdered;
    if ("printsOnSavedSheet" in patch) metadataPatch.prints_on_saved_sheet = patch.printsOnSavedSheet;
    if ("stage" in patch) metadataPatch.stage = patch.stage;
    if (!("stage" in patch) && "blanksOrdered" in patch && candidate.status === "blanks") {
      const recentlyConfirmed = candidate._batchConfirmedAt && Date.now() - candidate._batchConfirmedAt < 10000;
      if (!recentlyConfirmed || Number(patch.blanksOrdered)) {
        metadataPatch.stage = Number(patch.blanksOrdered) ? "blanks_ordered" : "blanks_cart";
      }
    }
    return updateCandidateOrder(name, metadataPatch);
  }
  return apiFetch("/order-manager/v1/legacy/queue/mutate", {
    method: "POST",
    body: JSON.stringify({ orderName: name, patch }),
  });
};

// Per-order CAS and the existing mutation queue protect mixed and concurrently edited batches.
// This records an order placed elsewhere; it never calls a supplier endpoint.
window.api.markSavedSheetPrintsOrdered = async references => {
  if (!isShopifyCandidateView() || !Array.isArray(references)) throw new Error('Review saved-sheet orders on the Shopify board.');
  const unique = new Map(references.map(ref => [JSON.stringify([ref?.provider, ref?.orderKey]), ref]));
  const results = [];
  for (const reference of unique.values()) {
    try {
      await updateCandidateOrder(reference, { prints_ordered: 1, prints_on_saved_sheet: false },
        { shopifyOnly: true, requireSavedSheet: true });
      results.push({ reference, outcome: 'saved' });
    } catch (error) {
      results.push({ reference, outcome: error.code === 'SAVED_SHEET_CHANGED' ? 'changed' : 'failed', message: error.message });
    }
  }
  return { results };
};

window.api.artworkNoteAuthor = actor => {
  if (typeof actor !== 'string' || !currentShopifyActor || !actor.startsWith('shopify:')) return '';
  return actor === currentShopifyActor ? 'You' : 'Your partner';
};

window.api.saveArtworkNote = (orderId, text, noteBaseline) =>
  updateCandidateOrder({ provider: 'shopify', orderKey: orderId }, { artwork_note: text }, { shopifyOnly: true, noteBaseline });

window.api.setArtworkReference = async (orderId, assetId, side, referenceOnly) => {
  if (!assetId || typeof referenceOnly !== 'boolean') throw new Error('Choose a design file and its production use.');
  return updateCandidateOrder({ provider: 'shopify', orderKey: orderId }, { artwork_references: { [`${assetId}|${side || ''}`]: referenceOnly ? true : null } },
    { shopifyOnly: true });
};

function progressConflict(current) {
  return Object.assign(new Error('The saved quantity or printable total changed. Review the current count before saving again.'), {
    code: 'PRINT_PROGRESS_CONFLICT',
    status: 409,
    details: { current }
  });
}

const PRINT_PROGRESS_REQUEST_TIMEOUT_MS = 10000;

async function requestPrintProgress(operation) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PRINT_PROGRESS_REQUEST_TIMEOUT_MS);
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timeout);
  }
}

function progressAuthFailed(error) {
  return error?.status === 401 || /^SHOPIFY_(AUTH|CONTEXT)_/.test(error?.code || '');
}

function progressAuthError() {
  return Object.assign(new Error('Shopify sign-in needs attention. Open Order Manager from Shopify Admin and try again.'), {
    code: 'PRINT_PROGRESS_AUTH_REQUIRED',
    status: 401
  });
}

function progressUnconfirmed(request, error) {
  const authRequired = progressAuthFailed(error);
  const requiresReview = error?.code === 'VERSION_CONFLICT' && validPrintProgress(error.details?.current);
  const message = authRequired
    ? 'Restore your Shopify sign-in, then retry to confirm the same print save.'
    : 'Print progress could not be confirmed. Retry to check the same save.';
  return Object.assign(new Error(message), {
    code: requiresReview ? 'PRINT_PROGRESS_CONFLICT' : 'PRINT_PROGRESS_UNCONFIRMED',
    authRequired,
    requiresReview,
    details: error?.details,
    retryRequest: request
  });
}

function progressOutcomeUnknown(error) {
  return !progressAuthFailed(error) && (!error?.status || error.status === 408 || error.status >= 500);
}

function productionVersion(production) {
  return production?.version ?? production?.revision;
}

function validPrintProgress(production) {
  return Number.isInteger(productionVersion(production)) && Number.isInteger(production?.printedCount);
}

function publishCandidateProgress(chainKey, production) {
  const current = candidateOrdersByIdentity.get(chainKey);
  if (!current) {
    const prior = detachedPrintReceipts.get(chainKey);
    if (productionVersion(prior) > productionVersion(production)) return prior;
    detachedPrintReceipts.set(chainKey, production);
    return production;
  }
  const cached = current.canonical.production;
  if (productionVersion(cached) > productionVersion(production)) return cached;
  try {
    applyCandidateProduction(current, production);
  } catch (error) {
    console.warn('Unable to update the board after saving print progress', error);
  }
  return production;
}

function progressReadOnly(current) {
  return Object.assign(new Error('This order is read-only.'), {
    code: 'PRINT_PROGRESS_READ_ONLY',
    status: 403,
    details: { current }
  });
}

function makePrintProgressRequest(chainKey, input, current, afterConflict = false) {
  if (current?.archivedAt) throw progressReadOnly(current);
  const { mode, baseCount, baseTotal, progress } = input;
  const savedCount = current?.printedCount;
  const savedTotal = current?.garmentCount;
  const totalChanged = Number.isInteger(baseTotal) && Number.isInteger(savedTotal) && savedTotal !== baseTotal;
  const countChanged = savedCount !== baseCount;
  if (!validPrintProgress(current) || totalChanged || (afterConflict && !Number.isInteger(savedTotal))
      || (countChanged && mode === 'absolute')) throw progressConflict(current);

  let target = progress;
  if (countChanged) {
    const delta = progress - baseCount;
    target = savedCount + delta;
    if (!Number.isInteger(savedTotal) || !Number.isInteger(delta) || delta <= 0 || target > savedTotal) {
      throw progressConflict(current);
    }
  }
  return {
    chainKey,
    mode,
    baseCount: savedCount,
    baseTotal: Number.isInteger(savedTotal) ? savedTotal : baseTotal,
    progress: target,
    payload: { expectedVersion: productionVersion(current), patch: { printed_count: target }, idempotencyKey: newIdempotencyKey('print') }
  };
}

async function sendPrintProgress(orderKey, request, replay = false) {
  const submit = async () => {
    const result = await requestPrintProgress(signal =>
      window.api.updateProductionMetadata(orderKey, request.payload, { signal }));
    if (!validPrintProgress(result?.production)) throw new Error('The response did not confirm the saved print count.');
    return result;
  };
  try {
    return await submit();
  } catch (error) {
    if (!progressOutcomeUnknown(error)) {
      if (replay) throw progressUnconfirmed(request, error);
      throw progressAuthFailed(error) ? progressAuthError() : error;
    }
    try {
      return await submit();
    } catch (retryError) {
      // A later conflict cannot tell us whether the earlier request committed.
      throw progressUnconfirmed(request, retryError);
    }
  }
}

async function performCandidatePrintProgress(reference, input) {
  const { provider, orderKey } = reference;
  const chainKey = JSON.stringify([provider, orderKey]);
  const fetchProduction = async () => {
    try {
      const result = await requestPrintProgress(signal => window.api.getProductionMetadata(orderKey, { signal }));
      return result?.production;
    } catch (error) {
      throw progressAuthFailed(error) ? progressAuthError() : error;
    }
  };
  if (!isShopifyCandidateView()) throw new Error('The order source changed. Review the order before saving.');
  if (input.retryRequest) {
    if (input.retryRequest.chainKey !== chainKey) throw new Error('The pending save belongs to a different order.');
    const result = await sendPrintProgress(orderKey, input.retryRequest, true);
    return { ...result, production: publishCandidateProgress(chainKey, result.production) };
  }

  const order = candidateOrdersByIdentity.get(chainKey);
  let current = order?.canonical.production || detachedPrintReceipts.get(chainKey);
  if (order?._historyReadOnly || order?._capabilities?.productionWrite === false) throw progressReadOnly(current);
  if (!validPrintProgress(current) || productionVersion(current) < order?._version
      || (current.printedCount !== input.baseCount && !Number.isInteger(current.garmentCount))) {
    current = await fetchProduction();
  }
  const request = makePrintProgressRequest(chainKey, input, current);
  let result;
  try {
    result = await sendPrintProgress(orderKey, request);
  } catch (error) {
    if (error?.code !== 'VERSION_CONFLICT' || error.status !== 409) throw error;
    current = error.details?.current || await fetchProduction();
    if (validPrintProgress(current)) current = publishCandidateProgress(chainKey, current);
    const rebased = makePrintProgressRequest(chainKey, request, current, true);
    try {
      result = await sendPrintProgress(orderKey, rebased);
    } catch (retryError) {
      if (retryError?.code !== 'VERSION_CONFLICT' || retryError.status !== 409) throw retryError;
      let latest = retryError.details?.current || await fetchProduction();
      if (validPrintProgress(latest)) latest = publishCandidateProgress(chainKey, latest);
      throw progressConflict(latest);
    }
  }
  return { ...result, production: publishCandidateProgress(chainKey, result.production) };
}

window.api.updateProgress = async (a, b) => {
  const payload = (a && typeof a === "object") ? a : { name: a, progress: b };
  const reference = payload.provider && payload.orderKey ? { provider: payload.provider, orderKey: payload.orderKey } : payload.name;
  if (!isShopifyCandidateView() && reference && typeof reference === 'object') throw new Error('The order source changed. Review the order before saving.');
  if (isShopifyCandidateView()) {
    if (payload.mode === 'increment' || payload.mode === 'absolute' || payload.retryRequest) {
      const order = typeof reference === 'object' ? reference : candidateByName(reference);
      const provider = order.provider || order._provider;
      const orderKey = order.orderKey || order._orderKey || order._gid;
      if (!['shopify', 'etsy'].includes(provider) || !orderKey) {
        throw new Error('The order identity is missing. Reopen the order before saving.');
      }
      const descriptor = { provider, orderKey: String(orderKey) };
      return queueCandidateMutation(JSON.stringify([provider, descriptor.orderKey]),
        () => performCandidatePrintProgress(descriptor, payload), false);
    }
    const metadataPatch = { printed_count: Number(payload.progress || 0) };
    if (payload.stage === "print" || payload.stage === "completed") metadataPatch.stage = payload.stage;
    return updateCandidateOrder(reference, metadataPatch, { trackSave: false });
  }
  return apiFetch("/order-manager/v1/legacy/queue/mutate", {
    method: "POST",
    body: JSON.stringify({ orderName: payload.name, patch: { progress: payload.progress } }),
  });
};

window.api.updateName = async (a, b) => {
  const payload = (a && typeof a === "object") ? a : { name: a, newName: b };
  if (isShopifyCandidateView()) {
    throw new Error("Customer names come from the commerce source and cannot be changed from the production board.");
  }
  return apiFetch("/order-manager/v1/legacy/queue/mutate", {
    method: "POST",
    body: JSON.stringify({ orderName: payload.name, patch: { custName: payload.newName ?? payload.custName } }),
  });
};

window.api.updateTargetDate = async (name, targetDate, baseline) => {
  if (!isShopifyCandidateView() || candidateByName(name)._historyReadOnly) {
    throw new Error('Target dates can only be changed on the active production board.');
  }
  return updateCandidateOrder(name, { target_date: targetDate }, { targetDateBaseline: baseline || null });
};

window.api.updatePrintableItem = async (name, itemId, included) => {
  if (!isShopifyCandidateView()) throw new Error('Printable item settings require the Shopify board.');
  return updateCandidateOrder(name, { print_eligibility: { [itemId]: included } });
};

window.api.deleteOrder = async (a) => {
  const payload = (a && typeof a === "object") ? a : { name: a };
  if (!isShopifyCandidateView()) throw new Error('The order source changed. Review the order before removing it.');
  const key = String(payload.orderKey || '');
  if (payload.provider !== 'etsy' || !/^etsy:[^:\s]+:[^:\s]+$/.test(key))
    throw new Error('Only Etsy orders can be removed from the board.');
  const reference = { provider: 'etsy', orderKey: key };
  const order = candidateByName(reference);
  if (order._provider !== 'etsy' || String(order._orderKey || order._gid) !== key
    || (order.canonical?.source?.provider && order.canonical.source.provider !== 'etsy'))
    throw new Error('Only Etsy orders can be removed from the board.');
  if (order._historyReadOnly || order._capabilities?.productionWrite !== true
    || String(order.displayFulfillmentStatus).toUpperCase() === 'FULFILLED') throw new Error('This order is read-only.');
  return updateCandidateOrder(reference, { archived_at: new Date().toISOString() });
};

window.api.updateBundleStatus = async (bundleName, status) => {
  const payload = (bundleName && typeof bundleName === "object")
    ? bundleName
    : { bundle: bundleName, name: bundleName, status };

  if (isShopifyCandidateView()) {
    const names = [...candidateOrdersByName.values()]
      .filter((order) => order.bundle === payload.bundle)
      .map((order) => order.name);
    return Promise.all(names.map((name) =>
      updateCandidateOrder(name, { stage: boardStageToCandidate(payload.status, candidateByName(name)) })
    ));
  }
  return apiFetch("/order-manager/v1/legacy/queue/mutate", {
    method: "POST",
    body: JSON.stringify({ bundleName: payload.bundle, patch: { status: payload.status } }),
  });
};

const pendingSupplierIntents = new Map();
window.api.processBatch = async (orderIds) => {
  const names = Array.isArray(orderIds) ? orderIds : [];
  if (!isShopifyCandidateView() && names.some(value => value && typeof value === 'object'))
    throw Object.assign(new Error('The order source changed. Review the selection before submitting.'), { supplierRequestSent: false });
  if (isShopifyCandidateView()) {
    const orders = names.map(candidateByName);
    const providers = new Set(orders.map(order => order._provider));
    if (providers.size !== 1) {
      throw Object.assign(new Error("Submit Shopify and Etsy Build Order cards as separate S&S batches."), { supplierRequestSent: false });
    }
    const isEtsyBatch = providers.has("etsy");
    const selection = JSON.stringify(orders.map(candidateIdentity).sort());
    const intent = pendingSupplierIntents.get(selection) || { idempotencyKey: newIdempotencyKey('batch'), inFlight: false };
    if (intent.inFlight) throw Object.assign(new Error('This submission is already running. No second request was sent.'), { code: 'BATCH_REQUEST_IN_FLIGHT', supplierRequestSent: false });
    pendingSupplierIntents.set(selection, intent);
    intent.inFlight = true;
    const idempotencyKey = intent.idempotencyKey;
    let result;
    try { result = await apiFetch(isEtsyBatch ? "/order-manager/v1/provider-batches/commit" : "/order-manager/v1/batches/commit", {
      method: "POST",
      body: JSON.stringify({
        ...(isEtsyBatch ? { orderKeys: orders.map((order) => order._orderKey).sort() } : { orderIds: orders.map((order) => order._gid).sort() }),
        idempotencyKey,
      }),
    }); } catch (error) {
      const saved = error.details?.report;
      // Retain the same intent key after a potentially dispatched unknown result.
      if (saved?.preflightFailed || saved?.outcome === 'rejected') pendingSupplierIntents.delete(selection);
      throw error;
    } finally { intent.inFlight = false; }
    if (result?.outcome !== 'unknown') pendingSupplierIntents.delete(selection);
    const resultByOrderId = new Map((result?.orderResults || []).map(order => [order.orderId, order]));
    const acceptedOrders = result?.autoAdvanceAllowed === false ? [] : resultByOrderId.size
      ? orders.filter(order => resultByOrderId.get(order._gid || order._orderKey)?.outcome === "confirmed")
      : result?.outcome === "confirmed" ? orders : [];
    const now = Date.now();
    acceptedOrders.forEach((order) => {
      // The shared renderer owns the visible toOrder -> blanks transition so it
      // can repaint both columns. Mutating status here first loses the source
      // column from patchLocalOrders() and leaves stale Build Order cards.
      order.blanksOrdered = 0;
      order._batchConfirmedAt = now;
      if (result?.poNumber) order.blanksPo = [result.poNumber];
    });
    result.acceptedOrderNames = acceptedOrders.map(order => order.name);
    result.acceptedOrderKeys = acceptedOrders.map(candidateIdentity);
    result.canonicalStageUpdated = true;
    return result;
  }
  return apiFetch("/order-manager/v1/legacy/ss/batch", {
    method: "POST",
    body: JSON.stringify({ orderIds: names }),
  });
};

window.api.printBatches = async (method = 'GET', payload = {}) => {
  if (!isShopifyCandidateView()) throw new Error('Open the active Shopify board to manage print batches.');
  const query = method === 'GET' ? buildQuery(payload) : '';
  const result = await apiFetch('/order-manager/v1/print-batches' + query, { method,
    ...(method === 'GET' ? {} : { body: JSON.stringify(payload) }) });
  return result;
};
window.api.receiveFullBlanksBatch = (id, expectedUpdatedAt, moveReadyToPrint = false) => apiFetch('/order-manager/blanks-batches', {
  method: 'PATCH', body: JSON.stringify({ id, action: 'receive-all', confirmComplete: true, expectedUpdatedAt, moveReadyToPrint })
});
window.api.createBlanksBatch = async (payload = {}) => {
  return apiFetch("/order-manager/blanks-batches", {
    method: "POST",
    body: JSON.stringify(payload),
  });
};

window.api.listBlanksBatches = async () => {
  return apiFetch("/order-manager/blanks-batches", { method: "GET" });
};

window.api.getBlanksBatch = async (id) => {
  if (!id) throw new Error("Batch ID is required");
  const query = buildQuery({ id });
  return apiFetch(`/order-manager/blanks-batches${query}`, { method: "GET" });
};

window.api.lookupSupplierOrder = async orderNumber => {
  if (!isShopifyCandidateView()) throw new Error('Open the Shopify board to look up S&S orders.');
  return apiFetch("/order-manager/blanks-batches/lookup", {
    method: "POST", body: JSON.stringify({ orderNumber })
  });
};

window.api.refreshBlanksBatchSupplierStatus = async (id) => {
  if (!id) throw new Error("Batch ID is required");
  return apiFetch("/order-manager/blanks-batches/status-refresh", {
    method: "POST",
    body: JSON.stringify({ id }),
  });
};

window.api.updateBlanksBatchReceiving = async (id, updates = []) => {
  if (!id) throw new Error("Batch ID is required");
  const cleanUpdates = Array.isArray(updates) ? updates.filter(Boolean) : [];
  return apiFetch("/order-manager/blanks-batches", {
    method: "PATCH",
    body: JSON.stringify({ id, updates: cleanUpdates }),
  });
};

window.api.confirmBlanksBatchAllocation = async (id, itemKey, allocations) => {
  return apiFetch("/order-manager/blanks-batches", {
    method: "PATCH",
    body: JSON.stringify({ id, action: "confirm-allocation", itemKey, allocations }),
  });
};

window.api.updateBlanksBatchReference = async (id, reference) => {
  return apiFetch("/order-manager/blanks-batches", {
    method: "PATCH",
    body: JSON.stringify({ id, action: "update-reference", ...reference }),
  });
};

window.api.removeOrdersFromBlanksBatch = async (id, orderNames = []) => {
  if (!id) throw new Error("Batch ID is required");
  const names = Array.isArray(orderNames) ? orderNames.filter(Boolean) : [];
  return apiFetch("/order-manager/blanks-batches", {
    method: "PATCH",
    body: JSON.stringify({ id, action: "remove-orders", orderNames: names }),
  });
};

window.api.addOrdersToBlanksBatch = async (id, orders = []) => {
  if (!id) throw new Error("Batch ID is required");
  const cleanOrders = Array.isArray(orders) ? orders.filter(Boolean) : [];
  return apiFetch("/order-manager/blanks-batches", {
    method: "PATCH",
    body: JSON.stringify({ id, action: "add-orders", orders: cleanOrders }),
  });
};

window.api.getLatestBatchResult = async () => {
  if (!isShopifyCandidateView()) return null;
  const response = await apiFetch("/order-manager/v1/batches/latest");
  return response?.result || null;
};

window.api.assignOrdersToBlanksBatch = async (id, orders = []) => {
  if (!id) throw new Error("Batch ID is required");
  const cleanOrders = Array.isArray(orders) ? orders.filter(Boolean) : [];
  return apiFetch("/order-manager/blanks-batches", {
    method: "PATCH",
    body: JSON.stringify({ id, action: "assign-orders", orders: cleanOrders }),
  });
};

window.api.listStorageObjects = async ({ prefix, cursor, limit, delimiter, signal } = {}) => {
  const query = buildQuery({ prefix, cursor, limit, delimiter });
  return apiFetch(`/order-manager/storage/list${query}`, { method: "GET", signal });
};

window.api.headStorageObject = async (key, { signal } = {}) => {
  if (!key) throw new Error("Storage key is required");
  const query = buildQuery({ key });
  return apiFetch(`/order-manager/storage/head${query}`, { method: "GET", signal });
};

window.api.getStudioUsage = (query, { signal } = {}) => apiFetch(`/order-manager/studio-usage${buildQuery(query)}`, { method: 'GET', signal });

window.api.listStudioUploads = async ({ after, before, cursor, limit, signal } = {}) => {
  const query = buildQuery({ after, before, cursor, limit });
  return apiFetch(`/order-manager/storage/uploads${query}`, { method: "GET", signal });
};

window.api.listStudioCheckoutExports = ({ after, before, cursor, limit, signal } = {}) =>
  apiFetch(`/order-manager/storage/checkout-exports${buildQuery({ after, before, cursor, limit })}`, { method: "GET", signal });

const studioUploadUrls = new Map();
async function studioPrivateImage(id, path, { refresh = false } = {}) {
  if (!id) throw new Error("Upload reference is required");
  if (refresh && studioUploadUrls.has(id)) {
    studioUploadUrls.get(id).then(url => URL.revokeObjectURL(url)).catch(() => {});
    studioUploadUrls.delete(id);
  }
  if (!studioUploadUrls.has(id)) {
    if (studioUploadUrls.size >= 200) {
      const oldest = studioUploadUrls.keys().next().value;
      studioUploadUrls.get(oldest).then(url => URL.revokeObjectURL(url)).catch(() => {});
      studioUploadUrls.delete(oldest);
    }
    const load = apiFetch(path, { method: "GET", expect: "blob" })
      .then(blob => URL.createObjectURL(blob)).catch(error => { studioUploadUrls.delete(id); throw error; });
    studioUploadUrls.set(id, load);
  }
  return studioUploadUrls.get(id);
}
window.api.getStudioUploadUrl = (id, options) => studioPrivateImage(id, `/order-manager/storage/uploads/${encodeURIComponent(id)}`, options);
window.api.getStudioProjectThumbnailUrl = (ref, options) => studioPrivateImage(`project:${ref}`, `/order-manager/studio-usage/projects/${encodeURIComponent(ref)}/thumbnail`, options);

const storageObjectUrls = new Map();
const storageObjectUrlLoads = new Map();

window.api.getStorageObjectUrl = async (key, { refresh = false } = {}) => {
  if (!key) return "";
  if (refresh && storageObjectUrls.has(key)) {
    URL.revokeObjectURL(storageObjectUrls.get(key));
    storageObjectUrls.delete(key);
  }
  if (storageObjectUrls.has(key)) return storageObjectUrls.get(key);
  if (storageObjectUrlLoads.has(key)) return storageObjectUrlLoads.get(key);
  const load = (async () => {
    const query = buildQuery({ key });
    const blob = await apiFetch(`/order-manager/storage/object${query}`, { method: "GET", expect: "blob" });
    const url = URL.createObjectURL(blob);
    if (storageObjectUrls.size >= 200) {
      const oldestKey = storageObjectUrls.keys().next().value;
      URL.revokeObjectURL(storageObjectUrls.get(oldestKey));
      storageObjectUrls.delete(oldestKey);
    }
    storageObjectUrls.set(key, url);
    return url;
  })().finally(() => {
    storageObjectUrlLoads.delete(key);
  });
  storageObjectUrlLoads.set(key, load);
  return load;
};

window.api.updateBoardMove = async (name, patch = {}, options = {}) => {
  if (!isShopifyCandidateView() && name && typeof name === 'object')
    throw new Error('The order source changed. Review the selection before moving.');
  if (!isShopifyCandidateView()) {
    await window.api.updateStatus(name, patch.status);
    if (Object.prototype.hasOwnProperty.call(patch, "blanksOrdered")) {
      await window.api.updateReady({ name, blanksOrdered: Number(patch.blanksOrdered) ? 1 : 0 });
    }
    return true;
  }
  const order = candidateByName(name);
  const status = patch.status || order.status;
  const currentBlanksOrdered = Object.prototype.hasOwnProperty.call(patch, "blanksOrdered")
    ? Number(patch.blanksOrdered)
    : Number(order.blanksOrdered);
  const metadataPatch = {
    stage: status === "blanks"
      ? (currentBlanksOrdered ? "blanks_ordered" : "blanks_cart")
      : boardStageToCandidate(status, order),
  };
  // The Blanks tabs are separate canonical stages, but the existing shared
  // renderer still reads this readiness field. Persist both in the same CAS
  // mutation so a board reload cannot observe a contradictory state.
  if (status === "blanks") metadataPatch.blanks_ordered = currentBlanksOrdered ? 1 : 0;
  return updateCandidateOrder(name, metadataPatch, options);
};

async function hydrateAssetUrls(result, { onManifest } = {}) {
  const manifests = result?.orders && typeof result.orders === "object"
    ? Object.values(result.orders)
    : [result];
  await runWithConcurrency(manifests, ASSET_HYDRATION_CONCURRENCY, async (manifest) => {
    for (const asset of (manifest?.assets || [])) {
      if (asset?.key) asset.url = await window.api.getStorageObjectUrl(asset.key);
    }
    if (typeof onManifest === "function") await onManifest(manifest);
  });
  return result;
}

window.api.listManualMockups = async (orderNumber) => {
  if (!orderNumber) throw new Error("Order number is required");
  const query = buildQuery({ orderNumber });
  return hydrateAssetUrls(await apiFetch(`/order-manager/orders/manual-mockups${query}`, { method: "GET" }));
};

window.api.uploadManualMockup = async (orderNumber, file) => {
  if (!orderNumber) throw new Error("Order number is required");
  if (!file) throw new Error("Mockup file is required");
  const form = new FormData();
  form.set("file", file, file.name || "mockup");
  const query = buildQuery({ orderNumber });
  return hydrateAssetUrls(await apiFetch(`/order-manager/orders/manual-mockups${query}`, {
    method: "POST",
    body: form,
  }));
};

window.api.deleteManualMockup = async (orderNumber, assetId) => {
  if (!orderNumber) throw new Error("Order number is required");
  if (!assetId) throw new Error("Mockup asset ID is required");
  const query = buildQuery({ orderNumber, assetId });
  return apiFetch(`/order-manager/orders/manual-mockups${query}`, { method: "DELETE" });
};

window.api.bulkListManualMockups = async (orderNumbers, { onOrder } = {}) => {
  const unique = Array.from(new Set((Array.isArray(orderNumbers) ? orderNumbers : []).filter(Boolean)));
  if (!unique.length) return { orders: {} };
  const result = await apiFetch("/order-manager/orders/manual-mockups/bulk", {
    method: "POST",
    body: JSON.stringify({ orderNumbers: unique }),
  });
  return hydrateAssetUrls(result, {
    onManifest: (manifest) => {
      if (typeof onOrder === "function") {
        return onOrder(String(manifest?.orderNumber || ""), manifest);
      }
      return undefined;
    },
  });
};

window.api.listManualChecklist = async (orderNumber) => {
  if (!orderNumber) throw new Error("Order number is required");
  const query = buildQuery({ orderNumber });
  return apiFetch(`/order-manager/orders/manual-checklist${query}`, { method: "GET" });
};

window.api.bulkListManualChecklist = async (orderNumbers) => {
  const unique = Array.from(new Set((Array.isArray(orderNumbers) ? orderNumbers : []).filter(Boolean)));
  if (!unique.length) return { orders: {} };
  return apiFetch("/order-manager/orders/manual-checklist/bulk", {
    method: "POST",
    body: JSON.stringify({ orderNumbers: unique }),
  });
};

window.api.updateManualChecklistItem = async (orderNumber, itemId, checked, item = {}) => {
  if (!orderNumber) throw new Error("Order number is required");
  if (!itemId) throw new Error("Checklist item ID is required");
  return apiFetch("/order-manager/orders/manual-checklist", {
    method: "PATCH",
    body: JSON.stringify({ orderNumber, itemId, checked: Boolean(checked), item }),
  });
};

window.api.updateManualChecklistItems = async (updates) => {
  const clean = Array.isArray(updates) ? updates.filter(Boolean) : [];
  if (!clean.length) return { ok: true, results: [] };
  return apiFetch("/order-manager/orders/manual-checklist/bulk", {
    method: "POST",
    body: JSON.stringify({ updates: clean }),
  });
};

function filenameFromDisposition(disposition = "", fallback = "order-asset") {
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;\r\n]+)/i.exec(disposition);
  if (encoded) {
    try {
      const filename = decodeURIComponent(encoded[1].trim());
      if (filename) return filename;
    } catch (_) {
      // Use the ASCII header or saved filename if the encoded value is invalid.
    }
  }
  const match = /(?:^|;)\s*filename\s*=\s*(?:(["'])(.*?)\1|([^;\r\n]*))/i.exec(disposition);
  return (match?.[2] ?? match?.[3]?.trim()) || fallback;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

window.api.readArtworkSvg = async assetId => {
  const url = await candidateAssetObjectUrl({ assetId });
  const response = await fetch(url);
  if (!response.ok) throw new Error('Could not load artwork.');
  return response.text();
};

window.api.downloadAsset = async (url, filename, assetId) => {
  const resolvedUrl = assetId
    ? await candidateAssetObjectUrl({ assetId, name: filename })
    : url;
  if (!resolvedUrl) throw new Error("Asset URL is required");

  const res = resolvedUrl.startsWith(API_BASE)
    ? await apiFetch(resolvedUrl.slice(API_BASE.length), { method: "GET", rawResponse: true })
    : await fetch(resolvedUrl, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`Download failed: ${res.status} ${res.statusText}`);
  }

  const blob = await res.blob();
  const disposition = res.headers.get("content-disposition") || "";
  const safeName = filenameFromDisposition(disposition, filename || "order-asset");
  triggerBlobDownload(blob, safeName);
  return true;
};

window.api.subscribeQueueChanges = (onEvent) => {
  // Phase 1 uses authenticated polling; Phase 2 replaces this with one-use WS tickets.
  const timer = setInterval(() => {
    if (!document.hidden) onEvent({ type: "queue_changed" });
  }, 30000);
  return () => clearInterval(timer);
};
