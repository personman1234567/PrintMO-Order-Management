// renderer.js

let allOrders = [];
let renderTimer = null;
let boardFetchGeneration = 0;
let boardHasRendered = false;
let boardEnumerationPending = false;
let boardEnumerationComplete = false;
const candidateBoardCards = new Map();
const pendingBoardMoves = new Map();
const pendingBoardChecks = new Map();
let boardMoveSequence = 0;
let boardRefreshDeferred = false;
let boardRefreshFrame = 0;

function boardOrderIdentity(order) {
  return JSON.stringify([order._provider || 'shopify', order._orderKey || order._gid || order.name]);
}

function boardMoveSnapshot(order) {
  return Object.fromEntries(['status', 'productionStage', 'blanksOrdered', 'blanksStatus', 'printsOrdered', 'printsStatus']
    .map(field => [field, order[field]]));
}

function pruneCandidateBoardCards() {
  const activeKeys = new Set(allOrders.flatMap(order => [boardOrderIdentity(order), `bundle:${order.status}:${order.bundle}`]));
  for (const key of candidateBoardCards.keys()) if (!activeKeys.has(key)) candidateBoardCards.delete(key);
}

function applyPendingBoardMove(order) {
  const state = pendingBoardMoves.get(boardOrderIdentity(order));
  const intent = state?.intents.at(-1);
  if (intent) Object.assign(order, intent.patch);
}

function boardInteractionBusy() {
  return pendingBoardMoves.size > 0 || pendingBoardChecks.size > 0 || document.body.classList.contains('desktop-drag-active')
    || document.body.classList.contains('dragging-cursor') || Boolean(document.querySelector('.drag-handoff-ghost'));
}

function syncBoardMoveFeedback() {
  document.querySelectorAll('.card[data-order-key]').forEach(card => {
    const key = JSON.stringify([card.dataset.provider || 'shopify', card.dataset.orderKey]);
    const move = pendingBoardMoves.get(key);
    const check = pendingBoardChecks.get(key);
    const pending = Boolean(move || check);
    const visible = pending && Date.now() - (move?.started || check?.started) >= 180;
    card.setAttribute('aria-busy', String(pending));
    if (visible) card.dataset.moveState = move ? 'saving' : 'checking';
    else delete card.dataset.moveState;
    let label = card.querySelector('.order-move-state');
    if (visible && !label) {
      label = document.createElement('span'); label.className = 'order-move-state';
      label.setAttribute('role', 'status'); card.append(label);
    }
    if (visible) label.textContent = move ? 'Saving move' : 'Checking supplier batch';
    else label?.remove();
  });
}

window.setOrderManagerMoveChecking = (names, checking) => {
  for (const order of allOrders.filter(order => names.includes(order.name))) {
    const key = boardOrderIdentity(order);
    if (checking) pendingBoardChecks.set(key, { count: (pendingBoardChecks.get(key)?.count || 0) + 1, started: Date.now() });
    else {
      const state = pendingBoardChecks.get(key);
      if (state?.count > 1) state.count--;
      else pendingBoardChecks.delete(key);
    }
  }
  syncBoardMoveFeedback();
  if (checking) setTimeout(syncBoardMoveFeedback, 190);
  else flushDeferredBoardRefresh();
};

function flushDeferredBoardRefresh() {
  if (!boardRefreshDeferred || boardInteractionBusy() || boardRefreshFrame) return;
  boardRefreshFrame = requestAnimationFrame(() => {
    boardRefreshFrame = 0;
    if (boardInteractionBusy()) return;
    boardRefreshDeferred = false;
    const refresh = window.OrderManagerLoadUi?.manualRequested && typeof window.refreshOrderManagerNow === 'function'
      ? window.refreshOrderManagerNow() : renderBoard();
    void Promise.resolve(refresh).catch(error => console.warn('Deferred board refresh failed', error));
  });
}

// Each outstanding move is an intent layered over the latest server-confirmed
// state. An older acknowledgment/failure must not undo a newer drag.
window.beginOrderManagerMove = (names, patch) => {
  const token = { id: ++boardMoveSequence, orders: [] };
  for (const order of allOrders.filter(order => names.includes(order.name))) {
    const key = boardOrderIdentity(order);
    let state = pendingBoardMoves.get(key);
    if (!state) {
      state = { confirmed: boardMoveSnapshot(order), version: order._version || 0, intents: [], started: Date.now() };
      pendingBoardMoves.set(key, state);
    }
    const applied = { ...patch };
    if (patch.status) applied.productionStage = patch.status === 'blanks'
      ? (Number(patch.blanksOrdered ?? order.blanksOrdered) ? 'blanks_ordered' : 'blanks_cart')
      : ({ toOrder: 'to_order' }[patch.status] || patch.status);
    state.intents.push({ id: token.id, patch: applied });
    token.orders.push({ key, version: state.version, patch: applied });
  }
  setTimeout(syncBoardMoveFeedback, 190);
  return token;
};

window.finishOrderManagerMove = (token, success) => {
  const touched = new Set();
  for (const entry of token.orders) {
    const state = pendingBoardMoves.get(entry.key);
    if (!state) continue;
    // Compatibility with hosts that acknowledge without a canonical DTO.
    if (success && state.version <= entry.version) Object.assign(state.confirmed, entry.patch);
    state.intents = state.intents.filter(intent => intent.id !== token.id);
    for (const order of allOrders.filter(order => boardOrderIdentity(order) === entry.key)) {
      touched.add(order.status);
      Object.assign(order, state.confirmed);
      applyPendingBoardMove(order);
      touched.add(order.status);
    }
    if (!state.intents.length) pendingBoardMoves.delete(entry.key);
  }
  syncBoardMoveFeedback();
  flushDeferredBoardRefresh();
  return touched;
};
document.addEventListener('printmo:drag-settled', flushDeferredBoardRefresh);
function publishOrderManagerBoardSnapshot() {
  if (typeof window.CustomEvent === 'function' && typeof document.dispatchEvent === 'function') {
    document.dispatchEvent(new window.CustomEvent('printmo:board-updated'));
  }
}
window.getOrderManagerBoardSnapshot = () => {
  const snapshot = allOrders.slice();
  window.orderManagerPerformanceDebug?.log?.('board-snapshot-read', {
    orders: snapshot.length
  });
  return snapshot;
};
function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(async () => {
    renderTimer = null;
    await renderBoard();
  }, 200);
}
let bundleMode = null; // {status, selected:Set<string>}
let detailOrder = null;
let fileRemoveMode = false;
const selectedFiles = new Set();
let notesResizeHandler = null;
let detailAssetRenderToken = 0;
const detailAssetBlobUrls = new Set();
const manualMockupsByOrderNumber = new Map();
const manualMockupsHydratedOrderNumbers = new Set();
const manualMockupsHydratingOrderNumbers = new Set();
const manualMockupHydrationFailures = new Set();
const manualMockupHydrationVersions = new Map();
let manualMockupHydrationRun = 0;
let activeCardDrag = null;

const APPAREL_ICON = typeof window.getAssetPath === 'function'
  ? window.getAssetPath('ApparelCount.svg')
  : 'Assets/ApparelCount.svg';
const PRINT_ICON   = typeof window.getAssetPath === 'function'
  ? window.getAssetPath('PrintCount.svg')
  : 'Assets/PrintCount.svg';
const APPAREL_ICON_GREEN = typeof window.getAssetPath === 'function'
  ? window.getAssetPath('ApparelCountGreen.svg')
  : 'Assets/ApparelCountGreen.svg';
const PRINT_ICON_GREEN   = typeof window.getAssetPath === 'function'
  ? window.getAssetPath('PrintCountGreen.svg')
  : 'Assets/PrintCountGreen.svg';
// utility to detect “print” items by SKU or title
function isPrintItem(li) {
  return PRINT_TITLES.has(li.title);
}

function hasSupplierSku(li) {
  return Boolean(String(li?.sku || '').trim());
}

function isGarmentItem(li) {
  return !isPrintItem(li) && hasSupplierSku(li) && String(li?.sku || li?.supplierSku || '').trim() !== 'PM-ART-BG-REMOVE';
}

function printablePieceTotal(order) {
  if (window.OrderBoardModel) return window.OrderBoardModel.printableTotal(order, { isGarmentItem });
  return (order.items || []).reduce((total, item) => {
    const overrides = order._candidate ? order.printEligibility || {} : {};
    const included = Object.hasOwn(overrides, item.id) ? overrides[item.id] : isGarmentItem(item);
    return total + (included ? Math.max(0, Number(item.qty) || 0) : 0);
  }, 0);
}

function renderPrintableItemControls(order) {
  let panel = document.getElementById('printable-items');
  if (!order?._candidate || order._historyReadOnly || typeof window.api.updatePrintableItem !== 'function') {
    panel?.remove();
    return;
  }
  if (!panel) {
    panel = document.createElement('details');
    panel.id = 'printable-items';
    panel.className = 'printable-items';
    document.getElementById('detail-production-card')?.appendChild(panel);
  }
  const summary = document.createElement('summary');
  summary.textContent = `Printable pieces · ${printablePieceTotal(order)} — Edit items`;
  const hint = document.createElement('p');
  hint.textContent = 'Choose which items count toward pieces printed. Transfers and fees usually stay excluded. Supplier ordering is unchanged.';
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const rows = (order.items || []).filter(item => item.id).map(item => {
    const row = document.createElement('label');
    row.className = 'printable-item-row';
    const title = document.createElement('span');
    title.textContent = `${item.qty} × ${item.title}${item.variantTitle ? ` · ${item.variantTitle}` : ''}`;
    const select = document.createElement('select');
    select.dataset.lineItemId = item.id;
    select.setAttribute('aria-label', `Count ${item.title} toward printable pieces`);
    const automatic = isGarmentItem(item);
    for (const [value, text] of [['auto', `Automatic (${automatic ? 'included' : 'excluded'})`], ['true', 'Include in printable pieces'], ['false', 'Exclude from printable pieces']]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = text;
      select.appendChild(option);
    }
    const prior = Object.hasOwn(order.printEligibility || {}, item.id) ? String(order.printEligibility[item.id]) : 'auto';
    select.value = prior;
    select.disabled = Boolean(order._eligibilityMutationPending);
    select.onchange = async () => {
      if (order._progressMutationPending) {
        select.value = prior;
        status.textContent = 'Wait for the print count to finish saving, then try again.';
        return;
      }
      panel.querySelectorAll('select').forEach(control => { control.disabled = true; });
      order._eligibilityMutationPending = true;
      order._updateProgressUI?.();
      status.textContent = 'Saving printable pieces…';
      try {
        const result = await window.api.updatePrintableItem(order.name, item.id, select.value === 'auto' ? null : select.value === 'true');
        window.OrderDetailState.mergeCanonicalProductionState(order, result.production);
        order.totalApparel = printablePieceTotal(order);
        order._eligibilityMutationPending = false;
        if (detailOrder === order) {
          order._updateProgressUI?.();
          renderPrintableItemControls(order);
          Array.from(panel.querySelectorAll('select')).find(control => control.dataset.lineItemId === item.id)?.focus();
          progressSaveStatus(`Printable pieces saved: ${order.totalApparel}`, 'success');
        }
        await renderBoardFromLocalState([order.status || 'print']);
      } catch (error) {
        select.value = prior;
        status.textContent = error.message || 'Unable to save printable pieces. Try again.';
        panel.querySelectorAll('select').forEach(control => { control.disabled = false; });
      } finally {
        order._eligibilityMutationPending = false;
        if (detailOrder === order) order._updateProgressUI?.();
      }
    };
    row.append(title, select);
    return row;
  });
  panel.replaceChildren(summary, hint, ...rows, status);
}

const PRINT_TITLES = new Set([
  'T-shirt Breast Print',
  'T-shirt Chest Print',
  'T-shirt Full Print',
  'T-shirt Full Back Print',
  'T-shirt Half Back Print',
  'T-shirt Back Tag Print',
  'T-shirt Neck Tag Print',
  'T-shirt Sleeve Print',
  'Full Sleeve Print',
  'Half Sleeve Print',
  'Hood Print',
  'Sweatpants Small Logo Print',
  'Sweatpants Half Leg Print',
  'Sweatpants Full Leg Print',
  'Hat Front Print',
  'Hat Side Print',
  'Hat Back Print',
  'Drawstring Bag Full Print',
  'Drawstring Bag Small Print',
  'Tote Bag Small Print',
  'Tote Bag Half Print',
  'Tote Bag Full Print',
  'DTF Print'
]);

const MOBILE_TAB_BREAKPOINT = 900;
const MOBILE_TABS = ['pipeline', 'blanksCart', 'blanksOrdered', 'readyToPrint', 'storage', 'history'];
const PRINT_VIEWS = ['toPrint', 'printed'];
let activeMobileTab = MOBILE_TABS[0];
let activePrintView = PRINT_VIEWS[0];
let activePrintDelivery = 'all';
let isMobileViewport = false;
let mobileMediaQuery = null;

/**
 * Apply the current mobile tab so CSS can scope visibility without re-rendering.
 * This keeps tab switches instant while providing a single hook for future
 * selection-mode UI to anchor itself to the active stage.
 * @param {string} tab - One of MOBILE_TABS to activate.
 * @param {{scrollTop?: boolean}} [opts] - Allows skipping scroll reset when the tab is applied programmatically.
 */
function setActiveMobileTab(tab, opts = {}) {
  const { scrollTop = true } = opts;
  const nextTab = MOBILE_TABS.includes(tab) ? tab : MOBILE_TABS[0];
  if (window.OrderManagerNavigation && !opts.workspaceReady) {
    return window.OrderManagerNavigation.navigate(nextTab === 'storage' ? 'storage'
      : nextTab === 'history' ? 'previous' : 'orders', { mobileTab: nextTab, scrollTop });
  }
  activeMobileTab = nextTab;
  if (document.body) {
    document.body.dataset.activeTab = nextTab;
    if (!window.OrderManagerNavigation) document.body.dataset.activeView = nextTab === 'storage'
      ? 'storage' : nextTab === 'history' ? 'previous' : 'orders';
  }
  document.querySelectorAll('.mobile-tab').forEach(btn => {
    const isActive = btn.dataset.tab === nextTab;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  });
  if (scrollTop && isMobileViewport) {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
}

/**
 * Sync a cached mobile flag with the breakpoint so other behaviors (such as
 * future selection mode) can branch cleanly without re-querying media state.
 * @param {boolean} matches - Whether the mobile media query currently matches.
 */
function updateMobileViewportFlag(matches) {
  isMobileViewport = matches;
  if (document.body) {
    document.body.classList.toggle('mobile-mode', matches);
  }
  if (matches) {
    setActiveMobileTab(activeMobileTab, { scrollTop: false });
  }
}

/**
 * Initialize the mobile tab bar so only one stage renders at a time on small
 * screens. The layout is handled by mobile.css; this just tracks state and
 * wires up taps.
 */
function initMobileTabs() {
  mobileMediaQuery = window.matchMedia(`(max-width: ${MOBILE_TAB_BREAKPOINT}px)`);
  updateMobileViewportFlag(mobileMediaQuery.matches);
  mobileMediaQuery.addEventListener('change', ev => updateMobileViewportFlag(ev.matches));

  const initialTab = document.body?.dataset.activeTab || activeMobileTab;
  setActiveMobileTab(initialTab, { scrollTop: false });

  document.querySelectorAll('.mobile-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      const detailWasOpen = isMobileViewport && document.body?.classList.contains('detail-open');
      if (detailWasOpen) document.getElementById('detail-close')?.click();
      setActiveMobileTab(btn.dataset.tab);
      if (detailWasOpen) {
        window.setTimeout(() => btn.focus({ preventScroll: true }), 0);
      }
    });
  });
}

function isShopifyBoardView() {
  return document.body?.dataset.orderSource === 'shopify';
}

function boardLoadErrorPresentation(error, hasRenderedBoard = boardHasRendered) {
  if (error?.code === 'SHOPIFY_CONTEXT_MISSING') {
    return {
      title: 'Open PrintMO from Shopify Admin',
      message: 'This page is missing the Shopify sign-in context needed to load orders.'
    };
  }
  if (error?.code === 'SHOPIFY_AUTH_TIMEOUT') {
    return {
      title: 'Shopify is still connecting',
      message: 'Try again in a moment. If this keeps happening, reopen PrintMO from Shopify Admin.'
    };
  }
  return {
    title: hasRenderedBoard ? 'Couldn’t refresh orders' : 'Couldn’t load orders',
    message: hasRenderedBoard
      ? 'The last loaded board is still shown. Check your connection and try again.'
      : 'Check your connection and try again.'
  };
}

function setBoardLoadState(state, detail = {}) {
  if (document.body) document.body.dataset.boardLoadState = state;
  syncProductionWorkloadUi();
  const region = document.getElementById('board-load-state');
  if (!region) return;
  const title = document.getElementById('board-load-state-title');
  const message = document.getElementById('board-load-state-message');
  const retry = document.getElementById('board-load-retry');
  const ready = state === 'ready';
  region.hidden = ready;
  region.dataset.state = state;
  region.setAttribute('role', state === 'error' ? 'alert' : 'status');
  if (title && detail.title) title.textContent = detail.title;
  if (message && detail.message) message.textContent = detail.message;
  if (retry) retry.hidden = state !== 'error';
}

function setupBoardLoadRecovery() {
  const retry = document.getElementById('board-load-retry');
  if (!retry || retry.dataset.boardLoadWired) return;
  retry.dataset.boardLoadWired = 'true';
  retry.addEventListener('click', async () => {
    retry.disabled = true;
    try {
      await renderBoard();
    } catch (error) {
      console.error('Order board retry failed', error);
    } finally {
      retry.disabled = false;
    }
  });
}

function printViewForOrder(order) {
  return order?.productionStage === 'completed' ? 'printed' : 'toPrint';
}

function visibleShopifyPrintOrders(view = activePrintView) {
  return allOrders.filter(order => {
    if ((order.status || 'received') !== 'print' || !order._candidate) return false;
    const orderView = printViewForOrder(order);
    if (orderView !== view) return false;
    if (orderView === 'printed') return true;
    return String(order.displayFulfillmentStatus || '').toUpperCase() !== 'FULFILLED';
  });
}

let productionWorkloadSnapshot = null;
window.getOrderManagerProductionWorkload = () => productionWorkloadSnapshot;

function syncProductionWorkloadUi() {
  const metric = document.getElementById('production-workload');
  const count = document.getElementById('production-workload-count');
  const trigger = document.getElementById('production-workload-toggle');
  if (!metric || !count || !isShopifyBoardView()) return;
  const orders = visibleShopifyPrintOrders('toPrint');
  const loadState = document.body.dataset.boardLoadState;
  const incomplete = orders.some(order => order.canonical?.commerce?.lineItemsComplete === false
    || order.canonical?.sync?.partial);
  const available = loadState === 'ready' && !incomplete;
  const workload = available ? window.OrderBoardModel.productionWorkload(orders, {
    isGarmentItem, garmentType: window.OrderGarmentSummary?.garmentType
  }) : { total: null, remaining: null, types: [] };
  const nextSnapshot = Object.freeze({ available, loading: loadState === 'loading' || !loadState, ...workload });
  const changed = JSON.stringify(nextSnapshot) !== JSON.stringify(productionWorkloadSnapshot);
  productionWorkloadSnapshot = nextSnapshot;
  const text = available ? workload.remaining.toLocaleString('en-US') : '—';
  if (count.textContent !== text) count.textContent = text;
  const source = window.OrderBoardModel.sourceFilter?.get() || 'all';
  const label = metric.querySelector?.('.production-workload-value span');
  if (label) label.textContent = source === 'all' ? 'garments left' : 'garments left · all sources';
  metric.title = available
    ? 'Printable garments remaining across all To Print orders. Show full quantities by garment type.'
    : loadState === 'loading' || !loadState
      ? 'Loading the total garments left across all To Print orders.'
      : 'The garment total is unavailable until complete order data can be loaded. Refresh orders to retry.';
  const scope = source === 'all' ? '' : ' across all sources';
  trigger?.setAttribute('aria-label', available ? `${text} garments left${scope}. Show garment types` : `${metric.title} Show garment types`);
  if (changed && typeof window.CustomEvent === 'function') {
    document.dispatchEvent(new window.CustomEvent('printmo:production-workload-updated'));
  }
}

function syncPrintViewUi() {
  const section = document.getElementById('print-section');
  const container = document.getElementById('col-print');
  if (!section || !container) return;

  section.dataset.printView = activePrintView;
  const deliveryControls = document.getElementById('production-delivery-controls');
  if (deliveryControls) deliveryControls.hidden = !isShopifyBoardView();
  const deliverySelect = document.getElementById('production-delivery-filter');
  if (deliverySelect) deliverySelect.value = activePrintDelivery;
  const model = window.OrderBoardModel;
  const source = (isShopifyBoardView() && model?.sourceFilter?.get()) || 'all';
  const matchesFilters = order => model.matchesOrderSource?.(order, source) !== false
    && model.matchesDelivery(order, activePrintDelivery);
  const counts = {
    toPrint: visibleShopifyPrintOrders('toPrint').filter(matchesFilters).length,
    printed: visibleShopifyPrintOrders('printed').filter(matchesFilters).length
  };

  PRINT_VIEWS.forEach(view => {
    const button = document.getElementById(`print-view-${view === 'toPrint' ? 'to-print' : 'printed'}`);
    const selected = view === activePrintView;
    button?.classList.toggle('active', selected);
    button?.setAttribute('aria-selected', selected ? 'true' : 'false');
    if (button) button.tabIndex = selected ? 0 : -1;
  });

  const toPrintCount = document.getElementById('print-to-print-count');
  const printedCount = document.getElementById('print-printed-count');
  if (toPrintCount) toPrintCount.textContent = String(counts.toPrint);
  if (printedCount) printedCount.textContent = String(counts.printed);
  syncProductionWorkloadUi();

  const activeTabId = activePrintView === 'printed' ? 'print-view-printed' : 'print-view-to-print';
  container.setAttribute('aria-labelledby', activeTabId);
  container.dataset.emptyMessage = activePrintView === 'printed'
    ? 'No printed orders awaiting handoff'
    : 'No orders waiting to be printed';
  if (source !== 'all') container.dataset.emptyMessage = activePrintView === 'printed'
    ? 'No printed orders match these filters'
    : 'No To Print orders match these filters';
  else if (activePrintDelivery !== 'all') container.dataset.emptyMessage = activePrintView === 'printed'
    ? 'No printed orders match this delivery filter'
    : 'No To Print orders match this delivery filter';
}

function setPrintDeliveryFilter(value) {
  if (!isShopifyBoardView() || !window.OrderBoardModel.DELIVERY_FILTERS.some(option => option[0] === value)) return;
  activePrintDelivery = value;
  renderStatusColumn('print');
  syncPrintViewUi();
  const container = document.getElementById('col-print');
  if (container) container.scrollTop = 0;
}

function setActivePrintView(view, { render = true } = {}) {
  if (!isShopifyBoardView()) return;
  const nextView = PRINT_VIEWS.includes(view) ? view : PRINT_VIEWS[0];
  const viewChanged = nextView !== activePrintView;
  activePrintView = nextView;
  syncPrintViewUi();
  if (render) renderStatusColumn('print');
  if (viewChanged) {
    const container = document.getElementById('col-print');
    if (container) container.scrollTop = 0;
  }
}

function initPrintTabs() {
  document.getElementById('production-delivery-filter')?.addEventListener('change', event => setPrintDeliveryFilter(event.target.value));
  const tabIds = ['print-view-to-print', 'print-view-printed'];
  tabIds.forEach((id, index) => {
    const button = document.getElementById(id);
    if (!button) return;
    button.addEventListener('click', () => {
      setActivePrintView(index === 0 ? 'toPrint' : 'printed');
    });
    button.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      let nextIndex = index;
      if (event.key === 'ArrowLeft') nextIndex = (index + tabIds.length - 1) % tabIds.length;
      if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabIds.length;
      if (event.key === 'Home') nextIndex = 0;
      if (event.key === 'End') nextIndex = tabIds.length - 1;
      setActivePrintView(nextIndex === 0 ? 'toPrint' : 'printed');
      document.getElementById(tabIds[nextIndex])?.focus();
    });
  });

  const sourceObserver = new MutationObserver(() => {
    if (isShopifyBoardView()) {
      syncPrintViewUi();
      renderStatusColumn('print');
    }
  });
  sourceObserver.observe(document.body, {
    attributes: true,
    attributeFilter: ['data-order-source']
  });
  syncPrintViewUi();
}

window.setActivePrintView = setActivePrintView;


function timeAgo(isoDate) {
  const then = new Date(isoDate);
  const now  = new Date();
  const diff = now - then;               // ms
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function sortBundlesByOldest(entries) {
  return entries.sort(([, a], [, b]) => {
    const aOldest = Math.min(...a.map(o => new Date(o.receivedAt).getTime()));
    const bOldest = Math.min(...b.map(o => new Date(o.receivedAt).getTime()));
    return aOldest - bOldest;
  });
}

const BOARD_STATUSES = ['received', 'toOrder', 'blanks', 'print'];
const STATUS_COLUMN_CONFIG = {
  received: {
    containerId: 'col-received',
    cardStyle: 'pipeline',
    bundleStyle: 'pipeline',
    countId: 'pipeline-count'
  },
  toOrder: {
    containerId: 'picked-cards',
    cardStyle: 'picked',
    bundleStyle: 'picked'
  },
  blanks: {
    containerId: 'col-blanks',
    cardStyle: 'pipeline',
    bundleStyle: 'pipeline'
  },
  print: {
    containerId: 'col-print',
    cardStyle: 'printProgress',
    bundleStyle: 'pipeline'
  }
};

/**
 * Collapse status input into known board columns so callers can pass one status,
 * a Set from a mutation, or nothing for a full board paint.
 * @param {Iterable<string>|string|null|undefined} statuses - Statuses to render.
 * @returns {string[]} Stable list of status columns to refresh.
 */
function normalizeBoardStatuses(statuses) {
  if (!statuses) return BOARD_STATUSES.slice();
  const list = typeof statuses === 'string' ? [statuses] : Array.from(statuses);
  return Array.from(new Set(list)).filter(status => STATUS_COLUMN_CONFIG[status]);
}

function candidateAssetRenderFingerprint(asset) {
  if (typeof asset === 'string') return asset;
  if (!asset || typeof asset !== 'object') return '';
  return {
    assetId: asset.assetId || '',
    contentType: asset.contentType || '',
    filename: asset.filename || asset.name || '',
    lineItemId: asset.lineItemId || '',
    role: asset.role || '',
    side: asset.side || '',
    placement: asset.placement || '',
    assignmentStatus: asset.assignmentStatus || '',
    assignmentLabel: asset.assignmentLabel || '',
    originDraftId: asset.originDraftId || '',
    state: asset.state || '',
    previewState: asset._previewState || ''
  };
}

function candidateOrderRenderFingerprint(order) {
  return JSON.stringify({
    id: order._gid || order.name || '',
    provider: order._provider || 'shopify',
    synthetic: Boolean(order._synthetic),
    name: order.name || '',
    receivedAt: order.receivedAt || '',
    status: order.status || 'received',
    productionStage: order.productionStage || '',
    targetDate: order.targetDate || null,
    items: (order.items || []).map(item => ({
      id: item.id || '',
      title: item.title || '',
      productId: item.productId || '',
      variantTitle: item.variantTitle || '',
      sku: item.sku || '',
      qty: Number(item.qty || 0),
      price: Number(item.unitPrice ?? item.price ?? 0),
      properties: item.properties || {},
      customAttributes: item.customAttributes || [],
      catalogPreview: item.catalogPreview ? { previewId: item.catalogPreview.previewId, state: item.catalogPreview._previewState } : null,
      assets: (item.assets || []).map(candidateAssetRenderFingerprint)
    })),
    subtotal: Number(order.subtotal || 0),
    discount: Number(order.discount || 0),
    total: Number(order.total || 0),
    notes: order.notes || '',
    bundle: order.bundle || '',
    progress: Number(order.progress || 0),
    printEligibility: order.printEligibility || {},
    printPlacements: order.printPlacements || {},
    blanksStatus: Number(order.blanksStatus || 0),
    printsStatus: Number(order.printsStatus || 0),
    blanksOrdered: Number(order.blanksOrdered || 0),
    printsOrdered: Number(order.printsOrdered || 0),
    printsOnSavedSheet: Boolean(order.printsOnSavedSheet),
    displayFulfillmentStatus: order.displayFulfillmentStatus || '',
    deliveryMethod: order.canonical?.commerce?.deliveryMethod || order.deliveryMethod || null,
    assets: (order.assets || []).map(candidateAssetRenderFingerprint)
  });
}

function changedCandidateBoardStatuses(previousOrders, nextOrders) {
  if (!boardHasRendered) return new Set(BOARD_STATUSES);
  if (
    previousOrders.some(order => !order?._candidate)
    || nextOrders.some(order => !order?._candidate)
  ) {
    return new Set(BOARD_STATUSES);
  }

  const keyed = orders => new Map(orders.map((order, index) => [
    order._gid || order.name || `candidate-${index}`,
    order
  ]));
  const previous = keyed(previousOrders);
  const next = keyed(nextOrders);
  const changed = new Set();
  new Set([...previous.keys(), ...next.keys()]).forEach(key => {
    const before = previous.get(key);
    const after = next.get(key);
    if (
      before
      && after
      && candidateOrderRenderFingerprint(before) === candidateOrderRenderFingerprint(after)
    ) {
      return;
    }
    if (before) changed.add(before.status || 'received');
    if (after) changed.add(after.status || 'received');
  });
  return changed;
}

function refreshVisibleRelativeTimes() {
  const ordersByName = new Map(allOrders.map(order => [order.name, order]));
  document.querySelectorAll('.card[data-order-id] .time-ago-pill').forEach(pill => {
    const orderName = pill.closest('.card')?.dataset.orderId;
    const order = ordersByName.get(orderName);
    if (order?.receivedAt) pill.textContent = timeAgo(order.receivedAt);
  });
  document.querySelectorAll('.card[data-order-id]').forEach(card => {
    const order = ordersByName.get(card.dataset.orderId);
    if (order) renderCardTargetDate(card, order);
  });
  document.querySelectorAll('.bundle-card[data-bundle-name]').forEach(card => {
    renderCardTargetDate(card, allOrders.filter(order => order.bundle === card.dataset.bundleName
      && order.status === card.dataset.bundleStatus && orderIsVisibleOnOperationalBoard(order)));
  });
}

function renderCardTargetDate(card, order) {
  const orders = Array.isArray(order) ? order : [order];
  const dated = orders.filter(item => item?._candidate).map(item => ({
    order: item, date: window.OrderDetailState?.targetDatePresentation(item)
  })).filter(item => item.date);
  // Finished members must not obscure a still-active bundle's next deadline.
  const active = dated.filter(item => !item.date.complete);
  const earliest = (active.length ? active : dated).sort((a, b) => a.order.targetDate.localeCompare(b.order.targetDate))[0];
  const rush = orders.some(item => window.OrderDetailState?.isRushOrder(item));
  let region = card.querySelector('.order-schedule');
  if (!earliest && !rush) { region?.remove(); card.querySelector('.target-date-badge')?.remove(); return; }
  if (!region) {
    region = document.createElement('div'); region.className = 'order-schedule';
    card.querySelector('.card-header')?.after(region);
    if (!region.parentNode) card.prepend(region);
  }
  let priority = region.querySelector('.order-rush-marker');
  if (rush) {
    if (!priority) { priority = document.createElement('span'); priority.className = 'order-rush-marker'; region.prepend(priority); }
    priority.textContent = Array.isArray(order) ? 'Includes rush' : 'Rush';
  } else priority?.remove();
  const date = earliest?.date;
  let badge = card.querySelector('.target-date-badge');
  if (!badge) badge = document.createElement('span');
  badge.className = `target-date-badge target-date-${date?.tone || 'neutral'}`;
  badge.textContent = !date ? 'No date set' : Array.isArray(order)
    ? `Earliest ${date.label.replace(/^(Due|Target|Overdue)/, word => word.toLowerCase())}` : date.label;
  badge.title = date?.accessible || 'No internal finish-by date set';
  badge.setAttribute('aria-label', `${Array.isArray(order) ? 'Earliest bundle ' : ''}${badge.title}`);
  if (badge.parentNode !== region) region.append(badge);
}

function orderIsVisibleOnOperationalBoard(order) {
  if (!order?._candidate) return true;
  const fulfillment = String(order.displayFulfillmentStatus || '').trim().toUpperCase();
  return fulfillment !== 'FULFILLED';
}

/**
 * Render one status column from the cached allOrders array.
 * @param {string} status - Queue status represented by the target column.
 * @param {(order: object) => boolean} matchesView - Optional local stage filter.
 */
function renderStatusColumn(status, matchesView = () => true) {
  const config = STATUS_COLUMN_CONFIG[status];
  if (!config) return;

  const container = document.getElementById(config.containerId);
  if (!container) return;

  const model = window.OrderBoardModel;
  const source = (isShopifyBoardView() && model?.sourceFilter?.get()) || 'all';
  const matchesSource = order => model?.matchesOrderSource?.(order, source) !== false;
  const orders = allOrders.filter(order => {
    if (!orderIsVisibleOnOperationalBoard(order)) return false;
    if ((order.status || 'received') !== status) return false;
    if (!matchesView(order) || !matchesSource(order)) return false;
    if (status !== 'print' || !order._candidate) return true;
    if (window.productionPlanner?.matchesOrder && !window.productionPlanner.matchesOrder(order)) return false;
    if (printViewForOrder(order) !== activePrintView) return false;
    if (!window.OrderBoardModel.matchesDelivery(order, activePrintDelivery)) return false;
    return order.productionStage === 'completed'
      || String(order.displayFulfillmentStatus || '').toUpperCase() !== 'FULFILLED';
  });
  // A bundle action includes every member, even when only one source is visible.
  const splitBundles = source === 'all' ? new Set() : new Set(
    allOrders.filter(order => order.bundle && !matchesSource(order)).map(order => order.bundle)
  );
  const groups = {};
  const singles = [];
  orders.forEach(order => {
    if (order.bundle && !splitBundles.has(order.bundle)) {
      if (!groups[order.bundle]) groups[order.bundle] = [];
      groups[order.bundle].push(order);
    } else {
      singles.push(order);
    }
  });

  const incremental = isShopifyBoardView() && orders.every(order => order._candidate);
  if (!incremental) candidateBoardCards.clear();
  const cards = [];
  const retain = (key, signature, factory) => {
    const previous = incremental && candidateBoardCards.get(key);
    if (previous && previous.signature === signature) return previous.card;
    const card = factory();
    if (previous) {
      const oldSlot = previous.card.querySelector('.mockup-slot');
      const newSlot = card.querySelector('.mockup-slot');
      const image = oldSlot?.querySelector('img.preview-image');
      if (oldSlot?.dataset.assetId && oldSlot.dataset.assetId === newSlot?.dataset.assetId
        && image?.complete && image.naturalWidth && image.dataset.previewLoadFailed !== 'true') {
        newSlot.replaceWith(oldSlot);
        window.OrderCardPresentation?.refreshPreview(oldSlot, allOrders.find(order => boardOrderIdentity(order) === key));
      }
    }
    if (incremental) candidateBoardCards.set(key, { card, signature });
    return card;
  };
  sortBundlesByOldest(Object.entries(groups))
    .forEach(([name, bundleOrders]) => {
      cards.push(retain(`bundle:${status}:${name}`, JSON.stringify([config.bundleStyle, ...bundleOrders.map(candidateOrderRenderFingerprint)]),
        () => makeBundleCard(name, bundleOrders, config.bundleStyle)));
    });
  singles.forEach(order => {
    cards.push(retain(boardOrderIdentity(order), JSON.stringify([config.cardStyle, candidateOrderRenderFingerprint(order)]),
      () => makeCard(order, config.cardStyle)));
  });
  if (incremental) {
    const wanted = new Set(cards);
    for (const child of Array.from(container.children)) {
      if (child.classList.contains('card') && !wanted.has(child)) child.remove();
    }
    let anchor = container.firstElementChild;
    for (const card of cards) {
      if (card === anchor) anchor = anchor.nextElementSibling;
      else container.insertBefore(card, anchor);
    }
  } else container.replaceChildren(...cards);

  if (config.countId) {
    document.getElementById(config.countId).textContent = orders.length;
  }
  if (status === 'toOrder') {
    updateSummary();
  }
  if (status === 'print') {
    syncPrintViewUi();
  }
  syncBoardMoveFeedback();
  publishOrderManagerBoardSnapshot();
}

/**
 * Refresh only the visible bundle modal body when its underlying orders change.
 * The board columns own their own DOM, so the modal needs a small parallel patch.
 */
function refreshOpenBundleModal() {
  const overlay = document.getElementById('bundle-overlay');
  if (!overlay || overlay.classList.contains('hidden')) return;

  const bundleName = document.getElementById('bundle-title')?.textContent || '';
  const container = document.getElementById('bundle-cards');
  if (!bundleName || !container) return;

  const bundleOrders = allOrders.filter(order =>
    order.bundle === bundleName && orderIsVisibleOnOperationalBoard(order)
  );
  const fragment = document.createDocumentFragment();
  bundleOrders.forEach(order => fragment.appendChild(makeCard(order, 'pipeline')));
  container.replaceChildren(fragment);
}

/**
 * Patch cached orders and return the board statuses that need to be repainted.
 * @param {string[]} orderNames - Names as they existed before the patch.
 * @param {Record<string, any>|((order: Record<string, any>) => Record<string, any>|void)} patcher
 * @returns {Set<string>} Statuses touched before or after the patch.
 */
function patchLocalOrders(orderNames, patcher) {
  const names = new Set((orderNames || []).filter(value => typeof value === "string"));
  const identities = new Set((orderNames || []).filter(value => value && typeof value === "object").map(value => JSON.stringify([value.provider, String(value.orderKey)])));
  const touchedStatuses = new Set();
  if (!names.size && !identities.size) return touchedStatuses;

  allOrders.forEach(order => {
    if (!names.has(order.name) && !identities.has(JSON.stringify([order._provider, String(order._orderKey || order._gid)]))) return;
    touchedStatuses.add(order.status || 'received');
    const patch = typeof patcher === 'function' ? patcher(order) : patcher;
    if (patch && typeof patch === 'object') {
      Object.assign(order, patch);
    }
    touchedStatuses.add(order.status || 'received');
  });

  return touchedStatuses;
}

/**
 * Remove orders from local state and return only the columns that lost cards.
 * @param {string[]} orderNames - Queue order names to remove.
 * @returns {Set<string>} Statuses requiring a repaint.
 */
function removeLocalOrders(orderNames) {
  const names = new Set((orderNames || []).filter(value => typeof value === 'string'));
  const identities = new Set((orderNames || []).filter(value => value && typeof value === 'object')
    .map(value => JSON.stringify([value.provider, String(value.orderKey)])));
  const touchedStatuses = new Set();
  if (!names.size && !identities.size) return touchedStatuses;

  allOrders = allOrders.filter(order => {
    if (!names.has(order.name) && !identities.has(boardOrderIdentity(order))) return true;
    touchedStatuses.add(order.status || 'received');
    return false;
  });

  return touchedStatuses;
}

/**
 * Repaint only mutated columns from already-cached order data.
 * @param {Iterable<string>|string} statuses - Board statuses impacted by a mutation.
 * @param {{invalidateQueueLoads?: boolean}} [options] - Asset-only repaints preserve the active hydration run.
 */
async function renderBoardFromLocalState(statuses, { invalidateQueueLoads = true } = {}) {
  await renderBoard({ useLocalOrders: true, statuses, invalidateQueueLoads });
}

// Adapter acknowledgments and conflict reconciliation share the displayed
// snapshot by immutable identity, including when a refresh replaced its objects.
window.mergeOrderManagerProduction = (saved, previousStatus) => {
  if (document.body.dataset.orderSource !== 'shopify') return;
  const fields = ['_version', 'productionStage', 'status', 'bundle', 'notes', 'targetDate',
    'progress', 'printEligibility', 'printPlacements', 'blanksStatus', 'printsStatus', 'blanksOrdered', 'printsOrdered',
    'printsOnSavedSheet', 'artworkReferences', 'artworkNote'];
  const move = pendingBoardMoves.get(boardOrderIdentity(saved));
  if (move && (saved._version || 0) >= move.version) {
    move.confirmed = boardMoveSnapshot(saved);
    move.version = saved._version || 0;
  }
  const touched = patchLocalOrders([{ provider: saved._provider, orderKey: saved._orderKey || saved._gid }], order => {
    if (order._version > saved._version) return null;
    const patch = Object.fromEntries(fields.map(field => [field, saved[field]]));
    order.canonical.production = { ...saved.canonical.production };
    const intent = move?.intents.at(-1);
    if (intent) Object.assign(patch, intent.patch);
    return patch;
  });
  touched.add(previousStatus); touched.add(saved.status);
  publishOrderManagerBoardSnapshot();
  void renderBoardFromLocalState(touched);
};

/**
 * Capture enough pointer and layout data to animate an invalid desktop drop
 * back to the original card slot after the browser's native drag image vanishes.
 * @param {HTMLElement} card - Card or bundle card being dragged.
 * @param {DragEvent} event - Native drag start event with pointer coordinates.
 */
function beginCardDrag(card, event) {
  const rect = card.getBoundingClientRect();
  const fallbackX = rect.left + rect.width / 2;
  const fallbackY = rect.top + rect.height / 2;
  const hasPointer = Number.isFinite(event.clientX)
    && Number.isFinite(event.clientY)
    && !(event.clientX === 0 && event.clientY === 0);
  const pointerX = hasPointer ? event.clientX : fallbackX;
  const pointerY = hasPointer ? event.clientY : fallbackY;

  activeCardDrag = {
    card,
    startRect: rect,
    offsetX: pointerX - rect.left,
    offsetY: pointerY - rect.top,
    currentX: pointerX,
    currentY: pointerY,
    validDrop: false
  };
}

/**
 * Track the latest cursor position while dragging so invalid drops can animate
 * from the user's actual release point instead of from the original card slot.
 * @param {DragEvent} event - Drag or dragover event carrying cursor coordinates.
 */
function updateActiveCardDragPosition(event) {
  const hasPointer = Number.isFinite(event?.clientX)
    && Number.isFinite(event?.clientY)
    && !(event.clientX === 0 && event.clientY === 0);
  if (!activeCardDrag || !hasPointer) return;
  activeCardDrag.currentX = event.clientX;
  activeCardDrag.currentY = event.clientY;
}

/**
 * Mark the current drag as handled by a real drop zone so dragend cleanup skips
 * the invalid-drop return animation.
 */
function markActiveDragDropAccepted() {
  if (activeCardDrag) {
    activeCardDrag.validDrop = true;
  }
}

/**
 * Draw a temporary copy at the release point and animate it to the card's
 * starting rectangle. The real card is restored immediately for interaction.
 */
function animateInvalidDropReturn() {
  if (!activeCardDrag?.card?.isConnected) return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

  const { card, startRect, offsetX, offsetY, currentX, currentY } = activeCardDrag;
  const ghost = card.cloneNode(true);
  ghost.removeAttribute('id');
  ghost.draggable = false;
  ghost.setAttribute('aria-hidden', 'true');
  ghost.classList.remove('dragging');
  ghost.classList.add('drop-return-ghost');

  const fromLeft = (currentX || startRect.left + offsetX) - offsetX;
  const fromTop = (currentY || startRect.top + offsetY) - offsetY;
  ghost.style.left = '0';
  ghost.style.top = '0';
  ghost.style.width = `${startRect.width}px`;
  ghost.style.height = `${startRect.height}px`;
  ghost.style.transform = `translate3d(${fromLeft}px, ${fromTop}px, 0) scale(1.03)`;
  document.body.appendChild(ghost);

  requestAnimationFrame(() => {
    ghost.style.transform = `translate3d(${startRect.left}px, ${startRect.top}px, 0) scale(1)`;
    ghost.style.opacity = '0';
  });

  window.setTimeout(() => ghost.remove(), 260);
}

/**
 * Clear drag styling and optionally play the invalid-drop return animation.
 * @param {HTMLElement|null} card - Card whose drag just ended.
 */
function finishCardDrag(card = null) {
  if (!activeCardDrag && !card) return;
  const draggedCard = card || activeCardDrag?.card;
  if (draggedCard) draggedCard.classList.remove('dragging');
  document.body.classList.remove('dragging-cursor');

  if (activeCardDrag && !activeCardDrag.validDrop) {
    animateInvalidDropReturn();
  }

  activeCardDrag = null;
  document.dispatchEvent(new CustomEvent('printmo:drag-settled'));
}

// shrink the font size of `el` until its text fits on one line
function shrinkTextToFit(el, min = 8) {
  if (!el) return;
  let size = parseFloat(getComputedStyle(el).fontSize);
  while (el.scrollWidth > el.offsetWidth && size > min) {
    size -= 0.5;
    el.style.fontSize = size + 'px';
  }
}

// shorten name to first name + last initial if it wraps
function shortenNameIfWrapped(el) {
  if (!el) return;
  if (el.closest('.recognition-card')) return;
  const lineHeight = parseFloat(getComputedStyle(el).lineHeight);
  if (el.scrollHeight > lineHeight * 1.1) {
    const txt = el.textContent.trim();
    const idx = txt.indexOf(' ');
    if (idx > 0 && idx < txt.length - 1) {
      el.textContent = `${txt.slice(0, idx)} ${txt[idx + 1]}.`;
    }
  }
}

// Legacy queue records predate the current money-field contract and can retain
// string values such as "50.00". Rendering must never turn that data-shape
// issue into a post-save failure after the mutation has already succeeded.
function formatCardMoney(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount.toFixed(2) : '0.00';
}

function sourceBadgeMarkup(order) {
  const provider = String(order?._provider || order?.source?.provider || 'shopify').toLowerCase();
  const label = provider === 'etsy' ? 'Etsy' : 'PrintMO';
  const test = order?._synthetic ? '<span class="order-test-badge">TEST</span>' : '';
  return `<span class="source-badge-group"><span class="order-source-badge source-${provider}">${label}</span>${test}</span>`;
}

// build a card from the record’s `items` array
function makeCard(o, style = 'default') {
  const card = document.createElement('div');
  card.className   = 'card';
  card.draggable   = true;
  card.dataset.orderId = o.name;
  card.dataset.orderKey = o._orderKey || o._gid || o.name;
  card.dataset.provider = o._provider || 'shopify';
  card.classList.add(`source-${o._provider || 'shopify'}`);
  if (o._synthetic) card.classList.add('synthetic-order');

  // split “#1234 – John Smith”
  const [orderNum, custNameRaw] = o.name.split(' – ');
  const custName = custNameRaw || '';

  // count apparel vs prints
  let apparel = 0, prints = 0, other = 0;
  if (window.OrderBoardModel) {
    const counts = window.OrderBoardModel.quantities(o, { isPrintItem, isGarmentItem });
    apparel = counts.garments;
    prints = counts.prints;
    other = counts.other;
  } else {
    (o.items || []).forEach(it => {
      if (isPrintItem(it)) prints += it.qty;
      else if (isGarmentItem(it)) apparel += it.qty;
      else other += it.qty;
    });
  }
  const firstMockupUrl = getFirstMockupUrl(o);
  const hasMockup = !!firstMockupUrl;
  const showBoardPreview = hasMockup || Boolean(o._candidate);
  const boardPreviewState = getProductionMockupState(o, hasMockup);
  const productionCompleteBadge = o.productionStage === 'completed'
    ? '<span class="card-status-badge production-complete">Production complete</span>'
    : '';

  if (style === 'pipeline') {
    // PIPELINE style
    card.classList.add('pipeline-card');
    card.innerHTML = `
      <div class="card-header">
        <span class="order-number">${orderNum}</span>
        ${sourceBadgeMarkup(o)}
        ${productionCompleteBadge}
        <span class="time-ago-pill">${timeAgo(o.receivedAt)}</span>
      </div>
      <div class="card-body ${showBoardPreview ? 'has-mockup' : 'no-mockup'} production-preview-${boardPreviewState}">
        ${showBoardPreview ? productionMockupSlotMarkup(firstMockupUrl, boardPreviewState, orderNum) : ''}
        <div class="production-card-statuses"></div>
        <div class="cust-name">${custName}</div>
        <div class="counts">
          <span class="apparel-count"><img class="count-icon" src="${o.blanksOrdered ? APPAREL_ICON_GREEN : APPAREL_ICON}" alt="" /> ${apparel}</span>
          <span class="prints-count"><img class="count-icon" src="${o.printsOrdered ? PRINT_ICON_GREEN : PRINT_ICON}" alt="" /> ${prints}</span>
          ${other ? `<span class="other-count">Other ${other}</span>` : ''}
        </div>
      </div>
      <div class="card-footer">
        <span class="footer-label">Subtotal</span>
        <span class="footer-value">$${formatCardMoney(o.subtotal)}</span>
      </div>
    `;
    requestAnimationFrame(() => {
      card.querySelectorAll('.cust-name').forEach(shortenNameIfWrapped);
    });
    const hdr = card.querySelector('.card-header');
    const ftr = card.querySelector('.card-footer');
    let cls = '';
    if (o.blanksStatus && o.printsStatus) cls = 'status-green';
    else if (o.blanksStatus || o.printsStatus) cls = 'status-yellow';
    if (cls) {
      hdr.classList.add(cls);
      if (ftr) ftr.classList.add(cls);
    }
  } else if (style === 'printProgress') {
    // Ready to Print style with progress percentage
    const totalApparel = printablePieceTotal(o);
    const prog = typeof o.progress === 'number' ? o.progress : 0;
    const pct = window.OrderBoardModel
      ? window.OrderBoardModel.progress(o, totalApparel).percent
      : totalApparel ? Math.round((prog / totalApparel) * 100) : 0;
    const showProductionPreview = Boolean(o._candidate);
    const productionMockupState = getProductionMockupState(o, hasMockup);
    card.classList.add('pipeline-card', 'print-card');
    card.innerHTML = `
      <div class="card-header">
        <span class="order-number">${orderNum}</span>
        ${sourceBadgeMarkup(o)}
        <span class="time-ago-pill">${timeAgo(o.receivedAt)}</span>
      </div>
      <div class="card-body ${showProductionPreview ? 'has-mockup' : 'no-mockup'} production-preview-${productionMockupState}">
        ${showProductionPreview ? productionMockupSlotMarkup(firstMockupUrl, productionMockupState, orderNum) : ''}
        <div class="print-card-details">
          <div class="print-card-statuses production-card-statuses">
            ${productionCompleteBadge}
          </div>
          <div class="progress-view">
            <div class="cust-name">${custName}</div>
            <div class="progress-row">
              <div class="progress-pct">${pct}%</div>
              <div class="progress-count">${prog} / ${totalApparel}</div>
            </div>
          </div>
        </div>
        <div class="normal-view">
          <div class="cust-name">${custName}</div>
          <div class="counts">
            <span class="apparel-count"><img class="count-icon" src="${o.blanksOrdered ? APPAREL_ICON_GREEN : APPAREL_ICON}" alt="" /> ${apparel}</span>
            <span class="prints-count"><img class="count-icon" src="${o.printsOrdered ? PRINT_ICON_GREEN : PRINT_ICON}" alt="" /> ${prints}</span>
            ${other ? `<span class="other-count">Other ${other}</span>` : ''}
          </div>
        </div>
      </div>
      <div class="card-footer">
        <span class="footer-label">Subtotal</span>
        <span class="footer-value">$${formatCardMoney(o.subtotal)}</span>
      </div>
    `;
    requestAnimationFrame(() => {
      card.querySelectorAll('.cust-name').forEach(shortenNameIfWrapped);
    });
    const hdr = card.querySelector('.card-header');
    const ftr = card.querySelector('.card-footer');
    let cls = '';
    if (o.blanksStatus && o.printsStatus) cls = 'status-green';
    else if (o.blanksStatus || o.printsStatus) cls = 'status-yellow';
    if (cls) {
      hdr.classList.add(cls);
      if (ftr) ftr.classList.add(cls);
    }
  } else if (style === 'picked') {
    // picked card style for middle section
    card.classList.add('pipeline-card');
    card.innerHTML = `
      <div class="card-header"><span class="cust-name">${custName}</span>${sourceBadgeMarkup(o)}</div>
      <div class="card-body picked-body">
        <div class="counts"><strong>${apparel}</strong> garments</div>
      </div>
    `;
    requestAnimationFrame(() => {
      const nameEl = card.querySelector('.cust-name');
      shrinkTextToFit(nameEl);
      shortenNameIfWrapped(nameEl);
      shrinkTextToFit(card.querySelector('.counts strong'), 10);
    });
    const hdr = card.querySelector('.card-header');
    let cls = '';
    if (o.blanksStatus && o.printsStatus) cls = 'status-green';
    else if (o.blanksStatus || o.printsStatus) cls = 'status-yellow';
    if (cls) hdr.classList.add(cls);
    if (o._candidate && window.OrderGarmentSummary) {
      const { styles, unresolved } = window.OrderGarmentSummary.catalogStyles(o.items, isGarmentItem);
      const single = styles.length === 1 && !unresolved ? styles[0] : null;
      let summary = apparel ? 'View garments' : 'No garments recorded';
      if (!unresolved && styles.length > 1) summary = `${styles.length} styles`;
      const colors = single?.colors || [];
      const colorLabel = colors.length > 1 ? `${colors.length} colors` : colors[0] || '';
      if (single) summary = single.label;
      const returnKey = !o._historyReadOnly && o._capabilities?.productionWrite !== false
        ? window.OrderBoardModel?.orderKey(o) : null;
      appendStagedOrderRow(card, custName || orderNum, custName ? orderNum : '', summary, apparel, styles.length > 1, colorLabel, returnKey);
    }
  } else {
    // DEFAULT style (your existing square card)
    card.innerHTML = `
      <div class="order-number">${orderNum}</div>
      ${sourceBadgeMarkup(o)}
      <div class="order-cust">${custName}</div>
      <div class="counts">Apparel: ${apparel}, Prints: ${prints}</div>
    `;
    requestAnimationFrame(() => {
      card.querySelectorAll('.order-cust').forEach(shortenNameIfWrapped);
    });
  }

  renderCardTargetDate(card, o);
  if (o._candidate && (o._provider || 'shopify') === 'shopify' && customerItemInstructionGroups(o.items).length) {
    const indicator = document.createElement('span');
    indicator.className = 'customer-item-instructions-indicator';
    indicator.textContent = 'Item instructions';
    (card.querySelector('.production-card-statuses') || card.querySelector('.counts') || card).appendChild(indicator);
  }
  const mockupSlot = card.querySelector('.mockup-slot');
  const mockupAssetIdentity = getFirstMockupAssetIdentity(o);
  if (mockupSlot && mockupAssetIdentity) mockupSlot.dataset.assetId = mockupAssetIdentity;
  trackBoardMockupImage(mockupSlot?.querySelector('img'));

  card.style.position = 'relative';

  const del = document.createElement('button');
  del.className   = 'delete-btn';
  del.textContent = '×';
  del.title       = 'Delete this order';
  del.addEventListener('click', async e => {
    e.stopPropagation();
    await removeOrderFromBoard(o);
  });
  if (window.OrderActionModel?.canRemoveFromBoard(o)) card.appendChild(del);

  // drag handlers
  card.addEventListener('dragstart', e => {
    document.body.classList.add('dragging-cursor');
    card.classList.add('dragging');
    beginCardDrag(card, e);
    e.dataTransfer.setData('text/plain', o.name);
  });

  card.addEventListener('drag', updateActiveCardDragPosition);
  card.addEventListener('dragend', () => finishCardDrag(card));

  if (card.classList.contains('pipeline-card')) {
    const delay = (Math.random() * 3).toFixed(2) + 's';
    card.style.setProperty('--shimmer-delay', delay);
  }

  card.addEventListener('click', () => {
    const current = o._candidate ? allOrders.find(order => boardOrderIdentity(order) === boardOrderIdentity(o)) : o;
    if (current) openDetail(current, {
      fromBuildOrder: style === 'picked' && Boolean(card.closest('.supplies-desktop-active'))
    });
  });

  window.OrderCardPresentation?.decorate(card, o, { apparel, prints, other, style });
  if (o._candidate) window.OrderActions?.attach(card, window.OrderBoardModel?.orderKey(o));
  return card;
}

function appendStagedOrderRow(card, name, orderNumber, summary, count, mixed, color = '', returnKey = null) {
  const row = document.createElement('div');
  row.className = 'staged-order-row';
  const garment = mixed
    ? '<path d="M2 7.5 10 3l8 4.5-8 4.5-8-4.5Zm0 3.5 8 4.5 8-4.5M2 14.5l8 4.5 8-4.5"/>'
    : '<path d="M7 3.5 2 6l2 4 2-1v8h8V9l2 1 2-4-5-2.5a3 3 0 0 1-6 0Z"/>';
  const unit = count === 1 ? 'garment' : 'garments';
  row.innerHTML = `
    <span class="staged-order-icon" aria-hidden="true">
      <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round">${garment}</svg>
    </span>
    <span class="staged-order-copy">
      <span class="staged-order-identity"><strong></strong><span></span></span>
      <span class="staged-order-summary"><span></span></span>
    </span>
    <span class="staged-order-quantity"><strong>${count}</strong> ${unit}</span>
    <svg class="staged-order-chevron" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>`;
  const identity = row.querySelector('.staged-order-identity');
  identity.firstElementChild.textContent = name;
  identity.lastElementChild.textContent = orderNumber;
  const description = row.querySelector('.staged-order-summary');
  description.firstElementChild.textContent = summary;
  if (color) {
    const colorText = document.createElement('span');
    colorText.textContent = ` · ${color}`;
    description.append(colorText);
  }
  description.title = description.textContent;
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'staged-order-open';
  open.setAttribute('aria-label', `View items for ${[name, orderNumber, description.textContent, `${count} ${unit}`].filter(Boolean).join(', ')}`);
  row.append(open);
  if (returnKey && window.OrderManagerViews?.returnStagedOrder) {
    const returnButton = document.createElement('button');
    returnButton.type = 'button';
    returnButton.className = 'staged-order-return';
    returnButton.title = 'Return to Order Pipeline';
    returnButton.setAttribute('aria-label', `Return ${[name, orderNumber].filter(Boolean).join(' ')} to Order Pipeline`);
    returnButton.innerHTML = '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 6 3 10l4 4M3 10h10a4 4 0 0 1 4 4v1"/></svg><span>Return</span>';
    returnButton.addEventListener('dragstart', event => {
      event.preventDefault();
      event.stopPropagation();
    });
    returnButton.addEventListener('click', async event => {
      event.stopPropagation();
      if (returnButton.disabled) return;
      const keyboard = event.detail === 0;
      returnButton.disabled = true;
      try {
        await window.OrderManagerViews.returnStagedOrder(returnKey);
      } catch (error) {
        window.OrderActions?.announce(error.message || 'Could not return this order. Try again.', true);
      } finally {
        returnButton.disabled = false;
        if (keyboard && document.activeElement === document.body) {
          const tab = document.getElementById('supplies-view-build');
          const restore = returnButton.isConnected ? returnButton : tab;
          if (restore?.getClientRects().length) restore.focus({ preventScroll: true });
        }
      }
    });
    row.append(returnButton);
  }
  card.append(row);
}

async function removeOrderFromBoard(order) {
  if (!window.OrderActionModel?.canRemoveFromBoard(order)) return;
  if (!confirm(order._candidate ? `Remove ${order.name} from the board?` : `Delete ${order.name}?`)) return;
  const reference = order._candidate
    ? { provider: order._provider || 'shopify', orderKey: String(order._orderKey || order._gid) }
    : order.name;
  await window.api.deleteOrder(reference);
  const touchedStatuses = removeLocalOrders([reference]);
  if (detailOrder && (order._candidate ? boardOrderIdentity(detailOrder) === boardOrderIdentity(order) : detailOrder.name === order.name)) closeDetail();
  await renderBoardFromLocalState(touchedStatuses);
}

function makeBundleCard(name, orders, style = 'pipeline') {
  const card = document.createElement('div');
  card.className = 'card bundle-card pipeline-card';
  card.dataset.bundleName = name;
  card.dataset.bundleStatus = orders[0]?.status || '';
  card.draggable = true;

  let allReady = true,
      anyReady = false;
  orders.forEach(o => {
    if (!(o.blanksStatus && o.printsStatus)) allReady = false;
    if (o.blanksStatus || o.printsStatus) anyReady = true;
  });

  let bodyHtml = `<div class="counts"><strong>${orders.length} Orders</strong></div>`;
  if (style === 'picked') {
    let apparel = 0;
    orders.forEach(o => (o.items || []).forEach(it => {
      if (isGarmentItem(it)) apparel += it.qty;
    }));
    bodyHtml = `<div class="counts"><strong>${apparel} garments</strong></div>`;
  }
  card.innerHTML = `
    <div class="card-header"><span class="cust-name">${name}</span></div>
    <div class="card-body">${bodyHtml}</div>
  `;
  renderCardTargetDate(card, orders);
  if (style === 'picked' && orders.every(order => order._candidate)) {
    const garmentCount = orders.reduce((total, order) =>
      total + window.OrderBoardModel.quantities(order, { isPrintItem, isGarmentItem }).garments, 0);
    appendStagedOrderRow(card, name, '', `${orders.length} orders`, garmentCount, true);
  }

  if (allReady) card.classList.add('status-green');
  else if (anyReady) card.classList.add('status-yellow');

  card.addEventListener('click', () => openBundleModal(name, orders[0]?._candidate
    ? allOrders.filter(order => order.bundle === name && order.status === card.dataset.bundleStatus && orderIsVisibleOnOperationalBoard(order))
    : orders));

  card.addEventListener('dragstart', e => {
    document.body.classList.add('dragging-cursor');
    card.classList.add('dragging');
    beginCardDrag(card, e);
    e.dataTransfer.setData('text/plain', `bundle:${name}`);
  });

  card.addEventListener('drag', updateActiveCardDragPosition);
  card.addEventListener('dragend', () => finishCardDrag(card));

  return card;
}

function openBundleModal(name, orders) {
  const overlay = document.getElementById('bundle-overlay');
  document.getElementById('bundle-title').textContent = name;
  const container = document.getElementById('bundle-cards');
  container.innerHTML = '';
  orders.forEach(o => container.appendChild(makeCard(o, 'pipeline')));
  const destroyBtn = document.getElementById('bundle-destroy');
  destroyBtn.onclick = async () => {
    if (!confirm(`Destroy bundle "${name}"?`)) return;
    const ids = orders.map(o => o.name);
    await window.api.setBundle(ids, '');
    const touchedStatuses = patchLocalOrders(ids, { bundle: '' });
    closeBundleModal();
    await renderBoardFromLocalState(touchedStatuses);
  };
  const onOverlayClick = e => {
    if (e.target.id === 'bundle-overlay') closeBundleModal();
  };
  overlay.classList.remove('hidden');
  overlay.onclick = onOverlayClick;
}

function closeBundleModal() {
  const overlay = document.getElementById('bundle-overlay');
  overlay.classList.add('hidden');
  overlay.onclick = null;
}

const ASSET_PREVIEW_MAX_ATTEMPTS = 3;
const ASSET_PREVIEW_RETRY_DELAY = 800;

function cleanupDetailAssetPreviews() {
  detailAssetBlobUrls.forEach(url => URL.revokeObjectURL(url));
  detailAssetBlobUrls.clear();
}

function detailAssetFilename(url, idx) {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  } catch (err) {
    // ignore parse issues
  }
  return `order-asset-${idx + 1}`;
}

function assetLabelFromUrl(url, idx) {
  const base = detailAssetFilename(url, idx);
  const noQuery = base.split('?')[0];
  const trimmed = noQuery.replace(/\.(png|svg|jpe?g)$/i, '');
  return trimmed || base;
}

function getAssetUrlValue(asset) {
  if (typeof asset === 'string') return asset;
  if (asset && typeof asset.url === 'string') return asset.url;
  return '';
}

function getAssetDimensionsIn(asset) {
  const url = getAssetUrlValue(asset);
  const meta = asset && typeof asset === 'object'
    ? (typeof asset.metadata === 'object' && asset.metadata) || (typeof asset.meta === 'object' && asset.meta) || null
    : null;
  const candidates = [
    // query param on the asset URL if present
    (() => {
      if (!url) return '';
      try {
        const params = new URL(url).searchParams;
        return params.get('dimensionsin') || params.get('dimensionsIn') || '';
      } catch (err) {
        return '';
      }
    })(),
    asset && typeof asset === 'object' ? asset.dimensionsIn : undefined,
    asset && typeof asset === 'object' ? asset.dimensionsin : undefined,
    meta && meta.dimensionsIn,
    meta && meta.dimensionsin,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  const findByKey = obj => {
    if (!obj || typeof obj !== 'object') return '';
    for (const [k, v] of Object.entries(obj)) {
      if (typeof k === 'string' && k.toLowerCase() === 'dimensionsin') {
        if (typeof v === 'string' && v.trim()) return v.trim();
        if (typeof v === 'number' && Number.isFinite(v)) return String(v);
      }
    }
    return '';
  };
  const metaKey = findByKey(meta);
  if (metaKey) return metaKey;
  const directKey = asset && typeof asset === 'object' ? findByKey(asset) : '';
  if (directKey) return directKey;
  return '';
}

function designLabelFromAsset(assetEntry, idx) {
  if (assetEntry?.originDraftId) {
    const placement = String(assetEntry.placement || 'other').replace(/-/g, ' ');
    return `${placement.charAt(0).toUpperCase()}${placement.slice(1)} · ${assetEntry.name || 'Print file'}`;
  }
  const dims = getAssetDimensionsIn(assetEntry);
  if (dims) return dims;
  const url = getAssetUrlValue(assetEntry);
  return assetLabelFromUrl(url, idx);
}

function orderNumberFromOrder(order) {
  const explicit = String(order?.orderNumber || '').replace(/^#/, '').trim();
  if (explicit) return explicit;
  const match = String(order?.name || '').match(/^#?(\d+)/);
  return match ? match[1] : '';
}

function normalizeManualMockupAsset(asset) {
  if (!asset || typeof asset !== 'object' || typeof asset.url !== 'string' || !asset.url) return null;
  return { ...asset, isManual: true, isSvg: false };
}

function manualMockupSignature(assets) {
  return (assets || []).map(asset => [
    asset.id || '',
    asset.key || '',
    asset.uploadedAt || '',
    asset.filename || ''
  ].join(':')).join('|');
}

function setManualMockups(orderNumber, assets) {
  const next = (Array.isArray(assets) ? assets : []).map(normalizeManualMockupAsset).filter(Boolean);
  const changed = manualMockupSignature(manualMockupsByOrderNumber.get(orderNumber)) !== manualMockupSignature(next);
  manualMockupsByOrderNumber.set(orderNumber, next);
  return changed;
}

function getManualMockupsForOrder(order) {
  return manualMockupsByOrderNumber.get(orderNumberFromOrder(order)) || [];
}

function canReadManualMockupsForOrder(order) {
  const provider = String(order?._provider || order?.source?.provider || '').toLowerCase();
  return provider !== 'etsy' && typeof window.api?.listManualMockups === 'function';
}

async function refreshManualMockupsForOrder(order) {
  const orderNumber = orderNumberFromOrder(order);
  if (!orderNumber || typeof window.api?.listManualMockups !== 'function') return false;
  const run = ++manualMockupHydrationRun;
  manualMockupHydrationVersions.set(orderNumber, run);
  manualMockupsHydratingOrderNumbers.add(orderNumber);
  manualMockupHydrationFailures.delete(orderNumber);
  try {
    const manifest = await window.api.listManualMockups(orderNumber);
    if (manualMockupHydrationVersions.get(orderNumber) !== run) return false;
    const wasHydrated = manualMockupsHydratedOrderNumbers.has(orderNumber);
    const changed = setManualMockups(orderNumber, manifest?.assets || []);
    manualMockupsHydratedOrderNumbers.add(orderNumber);
    reconcileManualMockupCard(order, changed, wasHydrated);
    return changed;
  } catch (error) {
    if (manualMockupHydrationVersions.get(orderNumber) === run) {
      manualMockupHydrationFailures.add(orderNumber);
      reconcileManualMockupCard(order, true, false);
    }
    throw error;
  } finally {
    if (manualMockupHydrationVersions.get(orderNumber) === run) {
      manualMockupsHydratingOrderNumbers.delete(orderNumber);
    }
  }
}

function reconcileManualMockupCard(order, changed, wasHydrated) {
  if (!order || (!changed && wasHydrated)) return;
  // A queue refresh may have replaced this DTO while its manual lookup was
  // pending. Reconcile the manifest with today's artwork, not the older DTO.
  const identity = order._orderKey || order._gid;
  const current = allOrders.find(candidate => identity
    ? (candidate._orderKey || candidate._gid) === identity && candidate._provider === order._provider
    : candidate.name === order.name) || order;
  if (typeof window.updateBoardMockupPreview === 'function') {
    window.updateBoardMockupPreview(current, { resolvePlaceholder: true });
    return;
  }
  // Compatibility fallback for hosts that have not loaded the shared card
  // updater. Only actual asset changes warrant rebuilding a status column.
  if (changed) void renderBoardFromLocalState([current.status || 'received'], { invalidateQueueLoads: false });
}

async function hydrateManualMockupsForOrders(orders, { refresh = false } = {}) {
  if (typeof window.api?.bulkListManualMockups !== 'function') return;
  const eligibleOrders = (orders || []).filter(order =>
    String(order?._provider || order?.source?.provider || '').toLowerCase() !== 'etsy'
  );
  const knownOrderNumbers = Array.from(new Set(eligibleOrders.map(orderNumberFromOrder).filter(Boolean)));
  const orderNumbers = knownOrderNumbers
    .filter(orderNumber =>
      (refresh || !manualMockupsHydratedOrderNumbers.has(orderNumber))
      && !manualMockupsHydratingOrderNumbers.has(orderNumber)
    );
  if (!orderNumbers.length) return;
  const ordersByNumber = new Map(eligibleOrders.map(order => [orderNumberFromOrder(order), order]));
  const run = ++manualMockupHydrationRun;
  const requested = new Set(orderNumbers);
  const completed = new Set();
  orderNumbers.forEach(orderNumber => {
    manualMockupsHydratingOrderNumbers.add(orderNumber);
    manualMockupHydrationVersions.set(orderNumber, run);
    manualMockupHydrationFailures.delete(orderNumber);
  });
  const acceptManifest = (orderNumber, manifest) => {
    if (!requested.has(orderNumber) || manualMockupHydrationVersions.get(orderNumber) !== run) return;
    const wasHydrated = manualMockupsHydratedOrderNumbers.has(orderNumber);
    const changed = setManualMockups(orderNumber, manifest?.assets || []);
    manualMockupsHydratedOrderNumbers.add(orderNumber);
    manualMockupHydrationFailures.delete(orderNumber);
    completed.add(orderNumber);
    reconcileManualMockupCard(ordersByNumber.get(orderNumber), changed, wasHydrated);
  };
  const failManifest = orderNumber => {
    if (completed.has(orderNumber) || manualMockupHydrationVersions.get(orderNumber) !== run) return;
    manualMockupHydrationFailures.add(orderNumber);
    reconcileManualMockupCard(ordersByNumber.get(orderNumber), true, false);
  };
  // The Worker accepts at most 250 order numbers per request. A missing result
  // is an unsuccessful lookup, never evidence that the order has no artwork.
  for (let offset = 0; offset < orderNumbers.length; offset += 250) {
    const batch = orderNumbers.slice(offset, offset + 250);
    try {
      const result = await window.api.bulkListManualMockups(batch, { onOrder: acceptManifest });
      batch.forEach(orderNumber => {
        if (Object.hasOwn(result?.orders || {}, orderNumber)) acceptManifest(orderNumber, result.orders[orderNumber]);
        else failManifest(orderNumber);
      });
    } catch (error) {
      console.warn('Unable to load manual mockups', error);
      batch.forEach(failManifest);
    } finally {
      batch.forEach(orderNumber => {
        if (manualMockupHydrationVersions.get(orderNumber) === run) manualMockupsHydratingOrderNumbers.delete(orderNumber);
      });
    }
  }
}

function splitOrderAssets(order) {
  const seen = new Set();
  const draftEntries = new Map();
  const buckets = { mockups: [], front: [], back: [], extras: [] };
  (order.items || []).forEach(item => {
    const assets = Array.isArray(item?.assets) ? item.assets : [];
    assets.forEach(asset => {
      const url = getAssetUrlValue(asset);
      if (typeof url !== 'string') return;
      const isPrivateManifest = Boolean(asset && typeof asset === 'object' && asset.assetId);
      if (!url.toLowerCase().includes('/orders/') && !isPrivateManifest) return;
      const norm = [
        asset?.originDraftId ? String(asset.assetId) : url.toLowerCase(),
        String(asset?.role || '').toLowerCase(),
        String(asset?.side || '').toLowerCase()
      ].join('|');
      if (seen.has(norm)) {
        const retained = draftEntries.get(norm);
        if (retained && asset?.originDraftId) {
          retained.lineItemIds = [...new Set([...retained.lineItemIds, ...(asset.lineItemIds || []), asset.lineItemId].filter(Boolean))];
        }
        return;
      }
      seen.add(norm);

      const assetName = asset && typeof asset === 'object' ? String(asset.name || '') : '';
      const classify = `${assetName} ${url}`.toLowerCase();
      const isSvg = String(asset?.contentType || '').toLowerCase() === 'image/svg+xml' || /\.svg(\?|$)/i.test(classify);
      const isMockup = asset?.role === 'mockup' || /side\.png(\?|$)/i.test(classify);
      const isFront = asset?.originDraftId ? asset.placement === 'front' : asset?.side === 'front' || /(front\.(svg|png|jpe?g)|_front(?:\.[a-z0-9]+)?)(\?|$)/i.test(classify);
      const isBack = asset?.originDraftId ? asset.placement === 'back' : asset?.side === 'back' || /(back\.(svg|png|jpe?g)|_back(?:\.[a-z0-9]+)?)(\?|$)/i.test(classify);

      const metadata = asset && typeof asset === 'object'
        ? (typeof asset.metadata === 'object' && asset.metadata) || (typeof asset.meta === 'object' && asset.meta) || undefined
        : undefined;
      const dimensionsIn = getAssetDimensionsIn(asset);
      const entry = asset && typeof asset === 'object'
        ? { ...asset, url, isSvg }
        : { url, isSvg };
      if (entry.originDraftId) {
        entry.lineItemIds = [...new Set([...(entry.lineItemIds || []), entry.lineItemId].filter(Boolean))];
        draftEntries.set(norm, entry);
      }
      if (metadata) entry.metadata = metadata;
      if (dimensionsIn) entry.dimensionsIn = dimensionsIn;
      if (isMockup) {
        buckets.mockups.push(entry);
      } else if (isFront) {
        buckets.front.push(entry);
      } else if (isBack) {
        buckets.back.push(entry);
      } else {
        buckets.extras.push(entry);
      }
    });
  });
  return buckets;
}

function getFirstMockupUrl(order) {
  const manual = getManualMockupsForOrder(order)[0];
  if (manual?.url) return manual.url;
  const assets = splitOrderAssets(order);
  const entry = assets.mockups[0];
  if (entry) return getAssetUrlValue(entry);
  const catalogPreview = (order?.items || []).map(item => item?.catalogPreview).find(preview => preview?.url);
  return catalogPreview?.url || '';
}

function candidateMockupManifests(order) {
  const assets = [
    ...(Array.isArray(order?.assets) ? order.assets : []),
    ...(order?.items || []).flatMap(item => Array.isArray(item?.assets) ? item.assets : [])
  ];
  const seen = new Set();
  return assets.filter(asset => {
    if (!asset || typeof asset !== 'object') return false;
    const key = asset.assetId || asset.id || `${asset.name || asset.filename || ''}:${asset.lineItemId || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    if (asset.role === 'mockup') return true;
    return /(?:^|[/_-])side\.(?:png|jpe?g|webp)(?:$|\?)/i.test(String(asset.name || asset.filename || ''));
  });
}

function getFirstMockupAssetIdentity(order) {
  const manual = getManualMockupsForOrder(order)[0];
  if (manual?.url) {
    const manualIdentity = manual.id || manual.key || manual.uploadedAt || manual.filename || manual.name;
    return manualIdentity ? `manual:${manualIdentity}` : '';
  }
  const asset = candidateMockupManifests(order)[0];
  if (asset?.assetId || asset?.id) return String(asset.assetId || asset.id);
  const catalogPreview = (order?.items || []).map(item => item?.catalogPreview).find(preview => preview?.previewId);
  return catalogPreview?.previewId ? `catalog:${catalogPreview.previewId}` : '';
}

function trackBoardMockupImage(image) {
  if (!image || image.dataset.previewLoadTracked === 'true') return;
  image.dataset.previewLoadTracked = 'true';
  image.addEventListener('load', () => {
    delete image.dataset.previewLoadFailed;
  });
  image.addEventListener('error', () => {
    image.dataset.previewLoadFailed = 'true';
    window.orderManagerPerformanceDebug?.log?.('tile-image-failed');
  });
}

function getProductionMockupState(order, hasMockup) {
  if (hasMockup) return 'ready';
  if (!order?._candidate) return 'unavailable';
  const catalogPreviews = (order?.items || []).map(item => item?.catalogPreview).filter(Boolean);
  const sources = [...catalogPreviews, ...candidateMockupManifests(order)];
  const orderNumber = orderNumberFromOrder(order);
  const provider = String(order._provider || order.source?.provider || 'shopify').toLowerCase();
  const canCheckManual = provider !== 'etsy' && Boolean(orderNumber)
    && (typeof window.api?.bulkListManualMockups === 'function' || typeof window.api?.listManualMockups === 'function');
  const manualHydrated = manualMockupsHydratedOrderNumbers.has(orderNumber);
  const manualFailed = manualMockupHydrationFailures.has(orderNumber) && !manualHydrated;
  if (sources.some(asset => asset._previewState !== 'failed')
    || (canCheckManual && !manualHydrated && !manualFailed)) return 'loading';
  if (sources.some(asset => asset._previewState === 'failed') || manualFailed) return 'failed';
  return 'unavailable';
}

function productionMockupSlotMarkup(url, state, orderNumber) {
  if (state === 'ready' && url) {
    return `
      <div class="mockup-slot mockup-slot-ready">
        <img src="${url}" alt="Mockup preview for order ${orderNumber}" loading="eager" decoding="async" fetchpriority="high" />
      </div>
    `;
  }
  const label = state === 'loading' ? 'Loading preview' : state === 'failed' ? 'Preview could not load' : 'No preview';
  const ariaLabel = state === 'loading'
    ? `Preview image for order ${orderNumber} is loading`
    : state === 'failed' ? `Preview image for order ${orderNumber} could not be loaded`
    : `No preview image is available for order ${orderNumber}`;
  return `
    <div class="mockup-slot mockup-slot-${state}" aria-label="${ariaLabel}">
      <span class="mockup-placeholder-label" aria-hidden="true">${label}</span>
    </div>
  `;
}

function updateBoardMockupPreview(order, { resolvePlaceholder = false } = {}) {
  if (!order?.name) return false;
  if (document.body?.dataset.mobileWorkspace === 'true') {
    document.dispatchEvent(new CustomEvent('printmo:mobile-recognition-updated'));
  }
  const url = getFirstMockupUrl(order);
  if (!url && !resolvePlaceholder) return false;
  const orderNumber = String(order.orderNumber || order.name.match(/^#?(\d+)/)?.[1] || order.name).replace(/^#/, '');
  const state = getProductionMockupState(order, Boolean(url));
  const assetIdentity = getFirstMockupAssetIdentity(order);
  let updated = false;
  let preservedSources = 0;

  document.querySelectorAll('.card[data-order-id]').forEach(card => {
    if (card.dataset.orderId !== order.name) return;
    const body = card.querySelector('.card-body');
    if (!body) return;
    if (!url && !card.classList.contains('print-card') && !card.classList.contains('recognition-card')) return;

    let slot = body.querySelector('.mockup-slot');
    if (!slot) {
      slot = document.createElement('div');
      body.insertBefore(slot, body.firstChild);
      updated = true;
    }
    const existingImage = slot.querySelector('img:not(.preview-approved-icon)');
    const existingSource = existingImage?.getAttribute('src') || '';
    const existingIdentity = slot.dataset.assetId || '';
    const preserveExistingSource = Boolean(
      existingImage
      && existingSource
      && assetIdentity
      && existingIdentity === assetIdentity
      && existingImage.dataset.previewLoadFailed !== 'true'
    );
    const renderedState = preserveExistingSource ? 'ready' : state;
    slot.className = `mockup-slot mockup-slot-${renderedState}`;
    if (assetIdentity) slot.dataset.assetId = assetIdentity;
    else delete slot.dataset.assetId;

    if (preserveExistingSource) {
      slot.removeAttribute('aria-label');
      trackBoardMockupImage(existingImage);
      existingImage.setAttribute('alt', `Mockup preview for order ${orderNumber}`);
      if (url && existingSource !== url) preservedSources += 1;
    } else if (url) {
      slot.removeAttribute('aria-label');
      let image = existingImage;
      if (!image) {
        image = document.createElement('img');
        slot.replaceChildren(image);
        updated = true;
      }
      trackBoardMockupImage(image);
      if (image.getAttribute('src') !== url) {
        image.setAttribute('src', url);
        updated = true;
      }
      image.setAttribute('alt', `Mockup preview for order ${orderNumber}`);
      image.setAttribute('loading', 'eager');
      image.setAttribute('decoding', 'async');
      image.setAttribute('fetchpriority', 'high');
    } else {
      const loading = state === 'loading';
      slot.setAttribute('aria-label', loading
        ? `Preview image for order ${orderNumber} is loading`
        : state === 'failed' ? `Preview image for order ${orderNumber} could not be loaded`
        : `No preview image is available for order ${orderNumber}`);
      const label = document.createElement('span');
      label.className = 'mockup-placeholder-label';
      label.setAttribute('aria-hidden', 'true');
      label.textContent = loading ? 'Loading preview' : state === 'failed' ? 'Preview could not load' : 'No preview';
      slot.replaceChildren(label);
      updated = true;
    }

    body.classList.remove('no-mockup', 'production-preview-ready', 'production-preview-loading', 'production-preview-unavailable', 'production-preview-failed');
    body.classList.add('has-mockup');
    if (card.classList.contains('print-card')) body.classList.add(`production-preview-${renderedState}`);
    window.OrderCardPresentation?.refreshPreview(slot, order);
  });

  if (preservedSources) {
    window.orderManagerPerformanceDebug?.log?.('tile-preview-source-preserved', {
      count: preservedSources
    });
  }

  return updated;
}

window.updateBoardMockupPreview = updateBoardMockupPreview;

function addCacheBustParam(url, attempt) {
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}cb=${Date.now()}_${attempt}`;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchAssetBlobWithRetry(url, attempts = ASSET_PREVIEW_MAX_ATTEMPTS, delayMs = ASSET_PREVIEW_RETRY_DELAY) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const resp = await fetch(url, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.blob();
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        await delay(delayMs);
      }
    }
  }
  throw lastErr;
}

async function loadSvgPreview(url, token) {
  const blob = await fetchAssetBlobWithRetry(url);
  const objectUrl = URL.createObjectURL(blob);
  if (token !== detailAssetRenderToken) {
    URL.revokeObjectURL(objectUrl);
    return null;
  }
  detailAssetBlobUrls.add(objectUrl);
  return objectUrl;
}

function loadRasterPreview(img, url, token, onFail) {
  let attempt = 0;
  const setSrc = () => {
    if (token !== detailAssetRenderToken) return;
    attempt += 1;
    img.src = attempt === 1 ? url : addCacheBustParam(url, attempt);
  };
  const handleError = () => {
    if (token !== detailAssetRenderToken) return;
    if (attempt < ASSET_PREVIEW_MAX_ATTEMPTS) {
      setTimeout(setSrc, ASSET_PREVIEW_RETRY_DELAY);
    } else if (typeof onFail === 'function') {
      onFail();
    }
  };
  img.addEventListener('error', handleError);
  img.addEventListener('load', () => {
    img.dataset.loaded = 'true';
  }, { once: true });
  setSrc();
}

function openAssetViewer(url) {
  const overlay = document.getElementById('asset-viewer');
  const img = document.getElementById('asset-viewer-img');
  if (!overlay || !img) return;
  img.src = url;
  overlay.classList.remove('hidden');
}

function closeAssetViewer() {
  const overlay = document.getElementById('asset-viewer');
  const img = document.getElementById('asset-viewer-img');
  if (!overlay || !img) return;
  img.src = '';
  overlay.classList.add('hidden');
}

async function handleAssetDownload(asset, filename, btn) {
  if (!window.api || typeof window.api.downloadAsset !== 'function') {
    alert('Download is not available in this build.');
    return;
  }
  const originalText = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Downloading...';
  try {
    await window.api.downloadAsset(
      getAssetUrlValue(asset),
      filename,
      asset && typeof asset === 'object' ? asset.assetId : undefined
    );
  } catch (err) {
    console.error('Failed to download asset', err);
    alert(`Download failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = originalText;
  }
}

function renderDraftArtworkWarnings(order) {
  document.getElementById('draft-order-artwork-warning')?.remove();
  const reviewDrafts = [...new Set((order.assets || []).filter(asset => asset.assignmentStatus === 'needs_review').map(asset => asset.originDraftId).filter(Boolean))];
  if (reviewDrafts.length && window.openDraftArtworkReview) {
    const warning = document.createElement('section');
    warning.id = 'draft-order-artwork-warning';
    warning.className = 'draft-order-artwork-warning';
    const message = document.createElement('p');
    message.textContent = 'Draft artwork is retained, but some garment assignments need review before printing.';
    warning.appendChild(message);
    reviewDrafts.forEach(id => {
      const review = document.createElement('button'); review.type = 'button'; review.textContent = 'Review artwork assignments';
      review.onclick = () => { closeDetail(); window.openDraftArtworkReview(id); };
      warning.appendChild(review);
    });
    document.getElementById('detail-design-panel')?.before(warning);
  }
}

function renderOrderAssets(order) {
  renderDraftArtworkWarnings(order);
  const mockupTrack = document.getElementById('detail-mockups-track');
  const mockupPlaceholder = document.getElementById('detail-mockups-placeholder');
  const designPlaceholder = document.getElementById('detail-designs-placeholder');
  const lists = {
    front: document.getElementById('design-front-list'),
    back: document.getElementById('design-back-list'),
    extras: document.getElementById('design-extras-list'),
  };
  const groups = {
    front: document.getElementById('design-group-front'),
    back: document.getElementById('design-group-back'),
    extras: document.getElementById('design-group-extras'),
  };
  const mockupFeature = document.getElementById('detail-mockup-feature');
  const mockupMain = document.getElementById('detail-mockup-main');
  const mockupMainContent = document.getElementById('detail-mockup-main-content');
  const mockupCount = document.getElementById('detail-mockup-count');
  const mockupDots = document.getElementById('detail-mockup-dots');

  if (!mockupTrack || !mockupPlaceholder || !designPlaceholder ||
      !lists.front || !lists.back || !lists.extras ||
      !groups.front || !groups.back || !groups.extras) return;

  const token = ++detailAssetRenderToken;
  cleanupDetailAssetPreviews();
  mockupTrack.innerHTML = '';
  if (mockupDots) mockupDots.innerHTML = '';
  Object.values(lists).forEach(list => { list.innerHTML = ''; });
  Object.values(groups).forEach(g => g.classList.remove('hidden'));

  const assets = splitOrderAssets(order);
  const catalogPreviews = (order?.items || [])
    .map(item => ({
      preview: item?.catalogPreview,
      label: item?.variantTitle || item?.properties?.Color || '',
      lineItemId: item?.id || ''
    }))
    .filter(entry => entry.preview?.previewId && entry.preview?.url)
    .map(entry => ({
      id: `catalog:${entry.preview.previewId}`,
      url: entry.preview.url,
      isCatalogPreview: true,
      catalogLabel: entry.label,
      lineItemIds: entry.lineItemId ? [entry.lineItemId] : [],
    }));
  const mockupSources = [
    ...getManualMockupsForOrder(order),
    ...assets.mockups.map(asset => ({ ...asset, isManual: false })),
    ...catalogPreviews,
  ];
  const mockupsByIdentity = new Map();
  mockupSources.forEach((asset, index) => {
    const identity = asset.isCatalogPreview
      ? asset.id
      : asset.isManual
        ? `manual:${asset.id || asset.url || index}`
        : asset.assetId || asset.id || asset.url || `mockup:${index}`;
    const lineItemIds = [
      ...(Array.isArray(asset.lineItemIds) ? asset.lineItemIds : []),
      asset.lineItemId
    ].filter(Boolean);
    const existing = mockupsByIdentity.get(identity);
    if (existing) {
      existing.lineItemIds = [...new Set([...existing.lineItemIds, ...lineItemIds])];
      return;
    }
    mockupsByIdentity.set(identity, { ...asset, lineItemIds: [...new Set(lineItemIds)] });
  });
  const mockups = [...mockupsByIdentity.values()];

  if (!mockups.length) {
    if (mockupFeature) mockupFeature.classList.add('hidden');
    if (mockupDots) mockupDots.classList.add('hidden');
    mockupTrack.classList.remove('left-align', 'center-align');
    mockupPlaceholder.classList.remove('hidden');
    if (mockupCount) mockupCount.textContent = '0 mockups';
  } else {
    if (mockupFeature) mockupFeature.classList.remove('hidden');
    mockupPlaceholder.classList.add('hidden');
    mockupTrack.classList.remove('left-align', 'center-align');
    mockupTrack.classList.add(mockups.length >= 4 ? 'left-align' : 'center-align');

    let activeIndex = 0;
    const loadedUrls = new Array(mockups.length).fill(null);
    const thumbElements = [];
    const dotElements = [];

    const updateStage = (index) => {
      activeIndex = index;
      const targetUrl = loadedUrls[index] || mockups[index].url;
      if (mockupMainContent) {
        const featuredImage = document.createElement('img');
        featuredImage.src = targetUrl;
        const entry = mockups[index];
        featuredImage.alt = entry.isCatalogPreview
          ? `Etsy catalog preview${entry.catalogLabel ? ` — ${entry.catalogLabel}` : ''}`
          : `Mockup ${index + 1} of ${mockups.length}`;
        mockupMainContent.replaceChildren(featuredImage);
      }
      if (mockupMain) {
        mockupMain.onclick = () => openAssetViewer(targetUrl);
      }
      if (mockupCount) {
        mockupCount.textContent = `${index + 1} of ${mockups.length} mockup${mockups.length === 1 ? '' : 's'}`;
      }
      thumbElements.forEach((el, i) => {
        const isSelected = i === index;
        el.classList.toggle('is-selected', isSelected);
        el.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      });
      dotElements.forEach((dot, i) => {
        const isActive = i === index;
        dot.classList.toggle('is-active', isActive);
        dot.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      });
    };

    if (mockupDots) {
      if (mockups.length > 1) {
        mockupDots.classList.remove('hidden');
        mockups.forEach((_, idx) => {
          const dot = document.createElement('button');
          dot.type = 'button';
          dot.className = `mockup-dot${idx === 0 ? ' is-active' : ''}`;
          dot.setAttribute('aria-label', `Show mockup ${idx + 1} of ${mockups.length}`);
          dot.setAttribute('aria-pressed', idx === 0 ? 'true' : 'false');
          dot.onclick = () => updateStage(idx);
          mockupDots.appendChild(dot);
          dotElements.push(dot);
        });
      } else {
        mockupDots.classList.add('hidden');
      }
    }

    mockups.forEach((asset, idx) => {
      const { url, isSvg, isManual } = asset;
      if (token !== detailAssetRenderToken) return;
      const thumb = document.createElement('div');
      thumb.className = `mockup-thumb${isManual ? ' manual-mockup-thumb' : ''}${idx === 0 ? ' is-selected' : ''}`;
      thumb.tabIndex = 0;
      thumb.setAttribute('role', 'button');
      thumb.setAttribute('aria-label', asset.isCatalogPreview
        ? `Show Etsy catalog preview${asset.catalogLabel ? ` — ${asset.catalogLabel}` : ''}`
        : `Show mockup ${idx + 1} of ${mockups.length}`);
      thumb.setAttribute('aria-pressed', idx === 0 ? 'true' : 'false');
      thumb.dataset.lineItemIds = (asset.lineItemIds || []).join('|');
      if (asset.assetId) thumb.dataset.mockupAssetId = asset.assetId;
      thumb.dataset.exactArtworkAssignments = asset.originDraftId ? 'true' : 'false';
      thumb.dataset.artworkPlacement = asset.originDraftId ? String(asset.placement || '').replace(/-/g, ' ') : '';
      thumb.dataset.mockupScope = asset.isCatalogPreview ? 'catalog-preview' : asset.isManual ? 'order-level' : 'linked-artwork';

      const img = document.createElement('img');
      img.alt = asset.isCatalogPreview
        ? `Etsy catalog preview${asset.catalogLabel ? ` — ${asset.catalogLabel}` : ''}`
        : `Mockup ${idx + 1}`;
      img.loading = 'lazy';
      thumb.appendChild(img);
      thumbElements.push(thumb);

      thumb.addEventListener('click', () => updateStage(idx));
      thumb.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        updateStage(idx);
      });
      if (isManual) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'manual-mockup-delete';
        remove.dataset.assetId = asset.id || '';
        remove.title = 'Remove mockup';
        remove.setAttribute('aria-label', 'Remove mockup');
        remove.textContent = '×';
        remove.addEventListener('click', async event => {
          event.preventDefault();
          event.stopPropagation();
          if (!confirm(`Remove "${asset.filename || 'this mockup'}"?`)) return;
          try {
            await window.api.deleteManualMockup(orderNumberFromOrder(order), asset.id);
            await refreshManualMockupsForOrder(order);
            renderOrderAssets(order);
            await renderBoardFromLocalState([order.status || 'received']);
          } catch (err) {
            alert(`Delete failed: ${err?.message || err}`);
          }
        });
        thumb.appendChild(remove);
      }

      const showUnavailable = () => {
        if (!thumb.querySelector('.detail-asset-status')) {
          const status = document.createElement('div');
          status.className = 'detail-asset-status';
          status.textContent = 'Preview unavailable';
          thumb.appendChild(status);
        }
      };

      if (isSvg) {
        loadSvgPreview(url, token)
          .then(objectUrl => {
            if (objectUrl && token === detailAssetRenderToken) {
              img.src = objectUrl;
              loadedUrls[idx] = objectUrl;
              if (idx === activeIndex) updateStage(idx);
            } else if (objectUrl) {
              URL.revokeObjectURL(objectUrl);
            }
          })
          .catch(err => {
            console.warn('Unable to load SVG preview', err);
            if (token === detailAssetRenderToken) {
              img.remove();
              showUnavailable();
            }
          });
      } else {
        loadRasterPreview(img, url, token, () => {
          if (token !== detailAssetRenderToken) return;
          img.remove();
          showUnavailable();
        });
        loadedUrls[idx] = url;
        if (idx === 0) updateStage(0);
      }

      mockupTrack.appendChild(thumb);
    });
  }

  if (window.ProductionArtworkWorkspace?.render(order, assets)) return;

  const totalDesigns = assets.front.length + assets.back.length + assets.extras.length;
  designPlaceholder.classList.toggle('hidden', totalDesigns > 0);

  const renderDesignGroup = (listEl, wrapEl, items) => {
    wrapEl.classList.toggle('hidden', !items.length);
    if (!items.length) return;
    items.forEach((item, idx) => {
      const { url, isSvg } = item;
      if (token !== detailAssetRenderToken) return;
      const tile = document.createElement('div');
      tile.className = 'design-tile';

      const thumb = document.createElement('div');
      thumb.className = 'design-thumb';
      const img = document.createElement('img');
      const labelText = designLabelFromAsset(item, idx);
      img.alt = labelText;
      img.loading = 'lazy';
      thumb.appendChild(img);
      thumb.addEventListener('click', () => openAssetViewer(img.src || url));
      tile.appendChild(thumb);

      const label = document.createElement('div');
      label.className = 'design-label';
      label.textContent = labelText;
      tile.appendChild(label);
      if (item.originDraftId && item.assignmentLabel) {
        const appliesTo = document.createElement('div');
        appliesTo.className = 'design-label';
        appliesTo.textContent = `${item.assignmentStatus === 'needs_review' ? 'Needs reassignment · ' : 'Applies to: '}${item.assignmentLabel}`;
        tile.appendChild(appliesTo);
      }

      const actions = document.createElement('div');
      actions.className = 'design-actions';
      const downloadBtn = document.createElement('button');
      downloadBtn.className = 'detail-asset-download';
      downloadBtn.textContent = 'Download';
      const filename = item.name || item.filename || detailAssetFilename(url, idx);
      downloadBtn.addEventListener('click', () => handleAssetDownload(item, filename, downloadBtn));
      actions.appendChild(downloadBtn);
      if (item?.removable && item?.assetId) {
        const removeBtn = document.createElement('button');
        removeBtn.className = 'detail-asset-remove';
        removeBtn.type = 'button';
        removeBtn.textContent = 'Remove';
        removeBtn.addEventListener('click', async () => {
          if (!confirm(`Remove "${filename}" from this order?`)) return;
          const originalText = removeBtn.textContent;
          removeBtn.disabled = true;
          removeBtn.textContent = 'Removing…';
          try {
            await window.api.deleteOrderDesignAsset(item.assetId, item.side || 'extra');
            await window.refreshCanonicalOrderDetail?.();
          } catch (err) {
            alert(`Remove failed: ${err?.message || err}`);
            removeBtn.disabled = false;
            removeBtn.textContent = originalText;
          }
        });
        actions.appendChild(removeBtn);
      }
      tile.appendChild(actions);

      const status = document.createElement('div');
      status.className = 'detail-asset-status hidden';
      status.textContent = 'Preview unavailable';
      tile.appendChild(status);

      const showUnavailable = () => {
        status.classList.remove('hidden');
      };

      if (isSvg) {
        loadSvgPreview(url, token)
          .then(objectUrl => {
            if (objectUrl && token === detailAssetRenderToken) {
              img.src = objectUrl;
            } else if (objectUrl) {
              URL.revokeObjectURL(objectUrl);
            }
          })
          .catch(err => {
            console.warn('Unable to load SVG preview', err);
            if (token === detailAssetRenderToken) {
              img.remove();
              showUnavailable();
            }
          });
      } else {
        loadRasterPreview(img, url, token, () => {
          if (token !== detailAssetRenderToken) return;
          img.remove();
          showUnavailable();
        });
      }

      listEl.appendChild(tile);
    });
  };

  renderDesignGroup(lists.front, groups.front, assets.front);
  renderDesignGroup(lists.back, groups.back, assets.back);
  renderDesignGroup(lists.extras, groups.extras, assets.extras);
}

let manualMockupUploadPending = false;
let manualMockupClipboardReadPending = false;

function setManualMockupStatus(message, state = '') {
  const status = document.getElementById('manual-mockup-status');
  if (!status) return;
  status.textContent = message;
  status.dataset.state = state;
  status.hidden = !message;
}

function resetManualMockupPaste() {
  const area = document.getElementById('manual-mockup-paste-area');
  if (area) area.hidden = true;
  const target = document.getElementById('manual-mockup-paste-target');
  if (target) target.value = '';
  setManualMockupStatus('');
}

function showManualMockupPasteTarget() {
  const area = document.getElementById('manual-mockup-paste-area');
  const target = document.getElementById('manual-mockup-paste-target');
  if (!area || !target) {
    alert('Clipboard access is unavailable here. Use Upload mockup instead.');
    return;
  }
  area.hidden = false;
  target.focus({ preventScroll: true });
  setManualMockupStatus('Touch and hold in the paste field, then choose Paste. On a keyboard, use Ctrl+V or Command+V.');
}

async function uploadManualMockupFiles(files, order = detailOrder) {
  if (manualMockupUploadPending || !order || order !== detailOrder || order._historyReadOnly) return;
  if (order?._capabilities?.artworkUpload === false) {
    alert('Artwork uploads are unavailable for this Etsy test order.');
    return;
  }
  const orderNumber = orderNumberFromOrder(order);
  const accepted = Array.from(files || []).filter(file =>
    ['image/png', 'image/jpeg', 'image/webp'].includes(String(file?.type || '').toLowerCase())
  );
  if (!order || !orderNumber || !accepted.length) {
    if (files?.length) alert('Only PNG, JPG, and WebP mockups can be uploaded.');
    return;
  }
  const upload = document.getElementById('manual-mockup-upload-btn');
  const paste = document.getElementById('manual-mockup-paste-btn');
  const input = document.getElementById('manual-mockup-file-input');
  const original = upload?.textContent || 'Upload mockup';
  manualMockupUploadPending = true;
  if (paste) paste.disabled = true;
  if (input) input.disabled = true;
  if (upload) upload.textContent = 'Uploading...';
  setManualMockupStatus('Uploading mockup…', 'uploading');
  try {
    for (const file of accepted) await window.api.uploadManualMockup(orderNumber, file);
    await refreshManualMockupsForOrder(order);
    if (detailOrder === order) {
      renderOrderAssets(order);
      resetManualMockupPaste();
      setManualMockupStatus('Mockup uploaded.', 'success');
    }
    await renderBoardFromLocalState([order.status || 'received']);
  } catch (err) {
    if (detailOrder === order) setManualMockupStatus(`Upload failed: ${err?.message || err}. Try again or use Upload.`, 'error');
  } finally {
    manualMockupUploadPending = false;
    if (paste) paste.disabled = false;
    if (input) input.disabled = false;
    if (upload) upload.textContent = original;
    if (input) input.value = '';
  }
}

async function pasteManualMockupFromClipboard() {
  const order = detailOrder;
  if (!order || order._historyReadOnly || order?._capabilities?.artworkUpload === false
    || manualMockupUploadPending || manualMockupClipboardReadPending) return;
  if (typeof navigator.clipboard?.read !== 'function') {
    showManualMockupPasteTarget();
    return;
  }
  manualMockupClipboardReadPending = true;
  try {
    // Invoke directly in the click's user activation. No permission-query await:
    // Safari and embedded mobile browsers do not share Chromium's permission API.
    const clipboardItems = await navigator.clipboard.read();
    if (detailOrder !== order) return;
    const files = [];
    for (const item of clipboardItems) {
      const imageType = ['image/png', 'image/jpeg', 'image/webp'].find(type => item.types.includes(type));
      if (imageType) {
        const blob = await item.getType(imageType);
        files.push(new File([blob], `pasted-mockup.${imageType === 'image/jpeg' ? 'jpg' : imageType.split('/')[1]}`, { type: imageType }));
      }
    }
    if (detailOrder !== order) return;
    if (!files.length) {
      showManualMockupPasteTarget();
      setManualMockupStatus('Copy an image first, then paste it here. PNG, JPG, and WebP are supported.', 'error');
      return;
    }
    await uploadManualMockupFiles(files, order);
  } catch (err) {
    if (detailOrder === order) showManualMockupPasteTarget();
  } finally {
    manualMockupClipboardReadPending = false;
  }
}

function setupManualMockupControls() {
  const input = document.getElementById('manual-mockup-file-input');
  const paste = document.getElementById('manual-mockup-paste-btn');
  if (input) input.addEventListener('change', () => uploadManualMockupFiles(input.files));
  if (paste) paste.addEventListener('click', pasteManualMockupFromClipboard);
  const target = document.getElementById('manual-mockup-paste-target');
  const cancel = document.getElementById('manual-mockup-paste-cancel');
  if (cancel) cancel.addEventListener('click', () => {
    resetManualMockupPaste();
    paste?.focus();
  });
  if (target) target.addEventListener('paste', event => {
    event.preventDefault();
    const order = detailOrder;
    if (!order || order._historyReadOnly || order?._capabilities?.artworkUpload === false || manualMockupUploadPending) return;
    const data = event.clipboardData;
    const files = Array.from(data?.files || []);
    if (!files.length) {
      for (const item of Array.from(data?.items || [])) {
        if (item.kind !== 'file') continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    target.value = '';
    if (!files.length) {
      setManualMockupStatus('No image was pasted. Copy the image itself, or use Upload to choose it from Photos or Files.', 'error');
      return;
    }
    void uploadManualMockupFiles(files, order);
  });
}

function canUploadManualDesign(order) {
  const provider = String(order?._provider || order?.source?.provider || 'shopify').toLowerCase();
  return order?._candidate === true
    && provider === 'shopify'
    && Boolean(order?._gid)
    && order?._capabilities?.artworkUpload !== false;
}

function setManualDesignUploadStatus(message, state = '') {
  const status = document.getElementById('manual-design-upload-status');
  if (!status) return;
  status.textContent = message || '';
  status.dataset.state = state;
}

async function uploadManualDesignFiles(files) {
  const order = detailOrder;
  if (order?._candidate && (order._provider || 'shopify') === 'shopify' && window.ProductionArtworkWorkspace) {
    window.ProductionArtworkWorkspace.stage(order, files);
    const fileInput = document.getElementById('manual-design-file-input');
    if (fileInput) fileInput.value = '';
    return;
  }
  const input = document.getElementById('manual-design-file-input');
  const upload = document.getElementById('manual-design-upload-btn');
  const placementControl = document.getElementById('manual-design-side');
  const tools = document.querySelector('.manual-design-tools');
  const side = placementControl?.value || 'extra';
  const acceptedTypes = new Set(['image/svg+xml', 'image/png', 'image/jpeg', 'image/webp']);
  const selected = Array.from(files || []);
  const accepted = selected.filter(file => acceptedTypes.has(String(file?.type || '').toLowerCase())
    || /\.(svg|png|jpe?g|webp)$/i.test(String(file?.name || '')));
  if (!canUploadManualDesign(order)) {
    if (selected.length) setManualDesignUploadStatus('Design uploads require a current Shopify order.', 'error');
    if (input) input.value = '';
    return;
  }
  if (!accepted.length || accepted.length !== selected.length) {
    setManualDesignUploadStatus('Choose SVG, PNG, JPG, or WebP files.', 'error');
    if (input) input.value = '';
    return;
  }

  const originalText = upload?.textContent || 'Add design';
  if (upload) {
    upload.textContent = `Uploading 0/${accepted.length}`;
    upload.setAttribute('aria-disabled', 'true');
  }
  if (input) input.disabled = true;
  if (placementControl) placementControl.disabled = true;
  if (tools) tools.setAttribute('aria-busy', 'true');
  setManualDesignUploadStatus(`Uploading ${accepted.length} ${accepted.length === 1 ? 'file' : 'files'}…`, 'busy');
  try {
    for (let index = 0; index < accepted.length; index += 1) {
      if (upload) upload.textContent = `Uploading ${index + 1}/${accepted.length}`;
      await window.api.uploadOrderDesignAsset(order._gid, accepted[index], side);
    }
    await window.refreshCanonicalOrderDetail?.();
    setManualDesignUploadStatus(`${accepted.length} ${accepted.length === 1 ? 'design' : 'designs'} added.`, 'success');
  } catch (err) {
    setManualDesignUploadStatus(`Upload failed: ${err?.message || err}`, 'error');
  } finally {
    if (upload) {
      upload.textContent = originalText;
      upload.removeAttribute('aria-disabled');
    }
    if (input) {
      input.disabled = false;
      input.value = '';
    }
    if (placementControl) placementControl.disabled = false;
    if (tools) tools.removeAttribute('aria-busy');
  }
}

function setupManualDesignControls() {
  const input = document.getElementById('manual-design-file-input');
  if (input) input.addEventListener('change', () => uploadManualDesignFiles(input.files));
}

/**
 * Collapse Shopify's batch-split lines into the commercial rows an operator
 * needs to read. The underlying order items and their IDs remain untouched;
 * this helper is presentation-only.
 */
function customerItemAttributes(item) {
  const attributes = Object.fromEntries((item?.customAttributes || []).map(attribute => [attribute.key, attribute.value]));
  // Prepared checkouts keep production metadata private in Shopify checkout.
  if (attributes._preparedOrderId) {
    for (const key of ['group_id', 'batch_id', 'group_role', 'batch_role', 'garment_color', 'garment_size']) {
      if (attributes['_'+key] !== undefined) attributes[key] = attributes['_'+key];
    }
  }
  return attributes;
}

function customerItemInstructionKey(item, index) {
  const attributes = customerItemAttributes(item);
  const role = attributes.batch_role || attributes.group_role;
  if (role && role !== 'garment') return '';
  return attributes.group_id ? `group:${attributes.group_id}` : `line:${item.id || index}`;
}

function customerItemInstructionGroups(items = []) {
  const groups = new Map();
  (items || []).forEach((item, index) => {
    const attributes = customerItemAttributes(item);
    const key = customerItemInstructionKey(item, index);
    const text = String(attributes._designer_item_instructions || '').replace(/\r\n?/g, '\n').trim();
    const qty = Number(item.currentQuantity ?? item.qty ?? item.quantity ?? 0);
    if (!key || !text || qty <= 0) return;
    let group = groups.get(key);
    if (!group) {
      group = { key, name: String(attributes._designerItemName || item.title || 'Item'),
        description: [attributes._designerItemName ? item.title : '', attributes.garment_color].filter(Boolean).join(' · '), notes: [] };
      groups.set(key, group);
    }
    let note = group.notes.find(note => note.text === text);
    if (!note) { note = { text, sizes: Object.create(null) }; group.notes.push(note); }
    const size = String(attributes.garment_size || item.variantTitle || 'Items');
    note.sizes[size] = (note.sizes[size] || 0) + qty;
  });
  return [...groups.values()];
}

function customerInstructionContent(group) {
  const block = document.createElement('div');
  block.className = 'customer-item-instruction';
  const title = document.createElement('strong');
  title.textContent = group.name;
  block.appendChild(title);
  if (group.description) {
    const description = document.createElement('div');
    description.className = 'customer-item-instruction-context';
    description.textContent = group.description;
    block.appendChild(description);
  }
  group.notes.forEach(note => {
    const sizes = document.createElement('div');
    sizes.className = 'customer-item-instruction-context';
    sizes.textContent = Object.entries(note.sizes).map(([size, qty]) => `${size} × ${qty}`).join(' · ');
    const text = document.createElement('p');
    text.textContent = note.text;
    block.append(sizes, text);
  });
  return block;
}

function renderCustomerItemInstructions(order, items = order?.items || []) {
  document.getElementById('customer-item-instructions')?.remove();
  document.querySelectorAll('.customer-item-instructions-row').forEach(row => row.remove());
  if (!order?._candidate || (order._provider || 'shopify') !== 'shopify') return;
  const groups = customerItemInstructionGroups(items);
  if (!groups.length) return;
  const designPanel = document.getElementById('detail-design-panel');
  if (designPanel) {
    const workspace = designPanel.classList.contains('production-artwork-active');
    const section = document.createElement(workspace ? 'details' : 'section');
    section.id = 'customer-item-instructions';
    section.className = `customer-item-instructions${workspace ? ' production-all-instructions' : ''}`;
    section.setAttribute('aria-labelledby', 'customer-item-instructions-title');
    const heading = document.createElement(workspace ? 'summary' : 'h3');
    heading.id = 'customer-item-instructions-title';
    heading.textContent = workspace ? 'All item instructions' : 'Customer item instructions';
    section.append(heading, ...groups.map(customerInstructionContent));
    if (workspace) designPanel.after(section);
    else designPanel.before(section);
  }
  const rows = [...document.querySelectorAll('#detail-items tbody tr[data-instruction-key]')];
  groups.forEach(group => {
    const anchor = rows.filter(row => row.dataset.instructionKey === group.key).at(-1);
    if (!anchor) return;
    const row = document.createElement('tr');
    row.className = 'customer-item-instructions-row';
    const cell = document.createElement('td');
    cell.colSpan = anchor.cells.length;
    const label = document.createElement('div');
    label.className = 'customer-item-instruction-label';
    label.textContent = 'Customer item instructions';
    cell.append(label, customerInstructionContent(group));
    row.appendChild(cell);
    anchor.after(row);
  });
}

function escapeItemDetailText(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
}

// Only explicit line links in the current manifest can identify a garment's artwork.
function mockupsByLineItem(assets) {
  const byLine = new Map();
  if (!Array.isArray(assets)) return byLine;
  for (const asset of assets) {
    if (asset?.role !== 'mockup' || !asset.lineItemId || !asset.assetId) continue;
    const id = asset.lineItemId;
    if (!byLine.has(id)) byLine.set(id, new Map());
    if (asset.assignmentStatus === 'needs_review') {
      byLine.set(id, null);
      continue;
    }
    byLine.get(id)?.set(asset.assetId, (asset.placement || asset.side) === 'front');
  }
  return byLine;
}

function sharedItemMockup(links) {
  const first = links[0];
  if (!first?.size) return '';
  // A grouped row must agree on all views, even when the fronts match.
  const views = [...first];
  for (const set of links) {
    if (set?.size !== first.size || views.some(([id, front]) => set.get(id) !== front)) return '';
  }
  if (views.length === 1) return views[0][0];
  const fronts = views.filter(([, front]) => front);
  return fronts.length === 1 ? fronts[0][0] : '';
}

function consolidateLineItemsForDisplay(items = [], assets = []) {
  const mockups = mockupsByLineItem(assets);
  const groups = new Map();
  const amount = value => Number(value?.amount ?? value ?? 0) || 0;
  const quantity = item => Number(item?.currentQuantity ?? item?.qty ?? item?.quantity ?? 0) || 0;
  const normalizedAttributeKey = attribute => String(attribute?.key || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  const hiddenAttributeKeys = new Set([
    'group_id', 'batch_id', 'role', 'group_role', 'batch_role', '_designer_item_instructions', '_designeritemname', '_designer_front_preview_url'
  ]);

  (Array.isArray(items) ? items : []).forEach((item, index) => {
    const attributes = customerItemAttributes(item);
    const instructionKey = customerItemInstructionKey(item, index);
    const designerIdentity = (attributes.batch_role || attributes.group_role) === 'garment' && attributes.group_id
      ? instructionKey : attributes._designer_item_instructions ? instructionKey : '';
    const key = JSON.stringify([
      designerIdentity,
      String(item?.title || '').trim().toLowerCase(),
      String(item?.sku || '').trim().toLowerCase(),
      String(item?.variantTitle || '').trim().toLowerCase()
    ]);
    const qty = quantity(item);
    const unitPrice = amount(item?.unitPrice ?? item?.price);
    const allocatedDiscount = (item?.discountAllocations || []).reduce((total, allocation) => {
      const allocationMoney = allocation?.allocatedAmountSet?.shopMoney || allocation;
      return total + amount(allocationMoney);
    }, 0);
    const currentTotal = item?.currentTotal == null
      ? Math.max(0, (unitPrice * qty) - allocatedDiscount)
      : amount(item.currentTotal);
    let group = groups.get(key);
    if (!group) {
      group = {
        ...item,
        qty: 0,
        quantity: 0,
        currentQuantity: 0,
        _displayCurrentTotal: 0,
        _displayLineCount: 0,
        _mockupLinks: [],
        _displayInstructionKey: instructionKey,
        customAttributes: [],
        _displayAttributeKeys: new Set()
      };
      groups.set(key, group);
    }
    group.qty += qty;
    group.quantity += qty;
    group.currentQuantity += qty;
    group._displayCurrentTotal += currentTotal;
    group._displayLineCount += 1;
    if (qty > 0 && mockups.size) group._mockupLinks.push(mockups.get(item.id));
    (item?.customAttributes || []).forEach(attribute => {
      const attributeKey = normalizedAttributeKey(attribute);
      if (!attributeKey || hiddenAttributeKeys.has(attributeKey)) return;
      const signature = `${attributeKey}\u0000${String(attribute?.value || '')}`;
      if (group._displayAttributeKeys.has(signature)) return;
      group._displayAttributeKeys.add(signature);
      group.customAttributes.push(attribute);
    });
  });

  return Array.from(groups.values(), group => {
    group._displayMockupId = sharedItemMockup(group._mockupLinks);
    delete group._mockupLinks;
    delete group._displayAttributeKeys;
    return group;
  });
}

function openDetail(o) {
  if (window.ProductionArtworkWorkspace?.canLeave(o) === false) return false;
  activeProgressEditor?.close();
  resetManualMockupPaste();
  const historyReadOnly = Boolean(o?._historyReadOnly);
  detailOrder = o;
  const orderActions = document.getElementById('detail-order-actions');
  if (orderActions) {
    orderActions.hidden = !o._candidate || historyReadOnly;
    orderActions.open = false;
    const removeButton = orderActions.querySelector('button');
    removeButton.onclick = async () => {
      removeButton.disabled = true;
      try { await removeOrderFromBoard(o); }
      catch (error) { alert(`Could not remove order: ${error?.message || error}`); }
      finally { removeButton.disabled = false; }
    };
  }
  renderOrderAssets(o);
  // Reading existing manual mockups is independent of permission to upload or
  // remove artwork. Fulfilled history is intentionally view-only, but it must
  // still display the private mockups already attached to the Shopify order.
  if (canReadManualMockupsForOrder(o)) {
    refreshManualMockupsForOrder(o).then(changed => {
      if (changed && detailOrder === o) renderOrderAssets(o);
    }).catch(err => console.warn('Unable to refresh manual mockups', err));
  }
  // fill header & badges
  document.getElementById('detail-timestamp').textContent = new Date(o.receivedAt || o.createdAt).toLocaleString();
  const finBadge = document.getElementById('badge-financial');
  if (finBadge) finBadge.textContent = o.displayFinancialStatus || 'PAID';
  const fulBadge = document.getElementById('badge-fulfillment');
  if (fulBadge) fulBadge.textContent = o.displayFulfillmentStatus || 'UNFULFILLED';
  const sourceBadge = document.getElementById('badge-source');
  const provider = String(o._provider || o.source?.provider || 'shopify').toLowerCase();
  if (sourceBadge) {
    sourceBadge.textContent = provider === 'etsy' ? 'Etsy' : 'PrintMO';
    sourceBadge.className = `order-source-badge source-${provider}`;
  }
  const testBadge = document.getElementById('badge-test-order');
  if (testBadge) testBadge.classList.toggle('hidden', !o._synthetic);
  const historyBadge = document.getElementById('badge-history-readonly');
  if (historyBadge) historyBadge.classList.toggle('hidden', !historyReadOnly);
  const mockupActions = document.querySelector('.manual-mockup-actions');
  if (mockupActions) {
    mockupActions.classList.toggle('hidden', o?._capabilities?.artworkUpload === false);
  }
  const designActions = document.querySelector('.manual-design-upload-actions');
  if (designActions) designActions.classList.toggle('hidden', !canUploadManualDesign(o));
  setManualDesignUploadStatus('');

  // customer & notes
  const [orderNum, custName = ''] = (o.name || '').split(' – ');
  document.getElementById('detail-order-id').textContent = `Order ${orderNum}`;
  const headerCust = document.getElementById('detail-header-customer');
  if (headerCust) headerCust.textContent = custName;
  document.getElementById('detail-cust-name').textContent = custName || 'No customer name';
  document.getElementById('detail-notes').textContent = o.notes || 'No special instructions';
  const editNameButton = document.getElementById('detail-edit-name-btn');
  const nameSourceNote = document.getElementById('detail-cust-name-source-note');
  const canEditCustomerName = o?._candidate !== true && o?._capabilities?.commerceWrite !== false;
  if (editNameButton) {
    editNameButton.classList.toggle('hidden', !canEditCustomerName);
    editNameButton.disabled = !canEditCustomerName;
    editNameButton.onclick = canEditCustomerName ? () => openNameModal(o) : null;
  }
  if (nameSourceNote) {
    const sourceLabel = provider === 'etsy' ? 'Etsy' : 'Shopify';
    nameSourceNote.textContent = canEditCustomerName ? '' : `Managed by ${sourceLabel}`;
    nameSourceNote.classList.toggle('hidden', canEditCustomerName);
  }
  document.getElementById('detail-edit-notes-btn').onclick = () => openNotesModal(o);
  document.getElementById('detail-view-notes-btn').onclick = () => openViewNotesModal(o);

  // Customer Checkout Note Banner
  const custNoteBanner = document.getElementById('customer-checkout-note-banner');
  const custNoteText = document.getElementById('customer-checkout-note-text');
  if (o.shopifyNote && custNoteBanner && custNoteText) {
    custNoteText.textContent = o.shopifyNote;
    custNoteBanner.classList.remove('hidden');
  } else if (custNoteBanner) {
    custNoteBanner.classList.add('hidden');
  }

  // progress
  const canEditProgress = !historyReadOnly && o._capabilities?.productionWrite !== false;
  const totalApparel = printablePieceTotal(o);
  o.totalApparel = totalApparel;
  if (typeof o.progress !== 'number') o.progress = 0;
  const progressText = document.getElementById('progress-text');
  const progressBar = document.getElementById('progress-bar');
  const updateProgressUI = () => {
    const currentTotal = Math.max(0, Number(o.totalApparel) || 0);
    const state = getPrintProgressSaveState(o);
    const count = state?.saving ? state.desiredProgress : o.progress;
    progressText.textContent = `${count} / ${currentTotal} pieces printed`;
    const pct = currentTotal ? Math.min(100, (count / currentTotal) * 100) : 0;
    progressBar.style.width = pct + '%';
    const nextFrom = state?.retryAttempt ? state.desiredProgress : count;
    progressPlusOne.disabled = !canEditProgress || currentTotal === 0 || nextFrom >= currentTotal;
    document.getElementById('progress-custom').disabled = !canEditProgress;
    syncPrintProgressFeedback(o);
  };
  const progressPlusOne = document.getElementById('progress-plus1');
  o._updateProgressUI = updateProgressUI;
  updateProgressUI();
  renderPrintableItemControls(o);
  progressPlusOne.onclick = async () => {
    const currentTotal = Math.max(0, Number(o.totalApparel) || 0);
    const state = getPrintProgressSaveState(o);
    if (state?.error?.requiresReview) return openProgressModal(o, updateProgressUI);
    const count = state?.saving || state?.retryAttempt ? state.desiredProgress : o.progress;
    if (count >= currentTotal) return false;
    return saveProductionProgress(o, count + 1, updateProgressUI, { mode: 'increment' });
  };
  document.getElementById('progress-custom').onclick = () => openProgressModal(o, updateProgressUI);

  // tab badge items count
  const badgeItems = document.getElementById('tab-badge-items');
  const displayItems = consolidateLineItemsForDisplay(o.items || [], o._candidate ? o.assets : []);
  if (badgeItems) badgeItems.textContent = displayItems.length;

  // line items with custom attributes sub-rows
  const tbody = document.querySelector('#detail-items tbody');
  const itemColumnCount = document.querySelectorAll('#detail-items thead th').length || 4;
  const separateSkuColumn = itemColumnCount >= 5;
  tbody.innerHTML = displayItems.map(i => {
    const p = Number(i.unitPrice) || 0;
    const lineTotal = Number.isFinite(i._displayCurrentTotal)
      ? i._displayCurrentTotal.toFixed(2)
      : (p * i.qty).toFixed(2) || 0;
    const skuLabel = !separateSkuColumn && i.sku
      ? `<br><small style="color:#64748b;">SKU: ${escapeItemDetailText(i.sku)}</small>`
      : '';
    const skuCell = separateSkuColumn
      ? `<td style="padding:8px;">${escapeItemDetailText(i.sku || '–')}</td>`
      : '';
    let attrsHtml = '';
    if (Array.isArray(i.customAttributes) && i.customAttributes.length > 0) {
      const chips = i.customAttributes.map(a => `<span class="attribute-chip"><strong>${escapeItemDetailText(a.key)}:</strong> ${escapeItemDetailText(a.value)}</span>`).join('');
      attrsHtml = `<tr><td colspan="${itemColumnCount}" class="line-item-attributes">${chips}</td></tr>`;
    }
    return `
      <tr data-instruction-key="${escapeItemDetailText(i._displayInstructionKey)}"${i._displayMockupId ? ` data-item-mockup-id="${escapeItemDetailText(i._displayMockupId)}"` : ''}>
        <td style="padding:8px;">${i.qty}</td>
        <td style="padding:8px;"><strong>${escapeItemDetailText(i.title)}</strong>${skuLabel}</td>
        ${skuCell}
        <td style="padding:8px;">${escapeItemDetailText(i.variantTitle || '–')}</td>
        <td style="padding:8px; text-align:right;">$${lineTotal}</td>
      </tr>
      ${attrsHtml}`;
  }).join('');

  renderCustomerItemInstructions(o);
  window.renderShelfAllocationForOrder?.(o);

  // discount & total
  const disc = Number(o.discount) || 0;
  const tot  = Number(o.total)    || 0;
  
  document.getElementById('detail-discount').textContent = `-$${disc.toFixed(2)}`;
  document.getElementById('detail-total').textContent    = `$${tot.toFixed(2)}`;

  // Logistics & Customer Tabs Population
  const addrText = document.getElementById('logistics-address-text');
  if (addrText) {
    addrText.replaceChildren();
    if (o.shippingAddress) {
      const a = o.shippingAddress;
      [
        { tag: 'strong', text: a.name || custName },
        { tag: 'span', text: [a.address1, a.address2].filter(Boolean).join(' ') },
        { tag: 'span', text: [a.city, a.provinceCode, a.zip].filter(Boolean).join(', ') }
      ].filter(line => line.text).forEach(line => {
        const element = document.createElement(line.tag);
        element.textContent = line.text;
        addrText.appendChild(element);
      });
    } else {
      const unavailable = document.createElement('span');
      unavailable.className = 'redacted-info-badge';
      unavailable.textContent = 'Customer data unavailable or redacted by Shopify';
      addrText.appendChild(unavailable);
    }
  }

  const emailVal = document.getElementById('customer-email-val');
  if (emailVal) emailVal.textContent = o.email || '🔒 Redacted by Shopify';
  const phoneVal = document.getElementById('customer-phone-val');
  if (phoneVal) phoneVal.textContent = o.phone || '🔒 Redacted by Shopify';

  const chkBlanks = document.getElementById('chk-blanks');
  const chkPrints = document.getElementById('chk-prints');
  const chkBlanksOrd = document.getElementById('chk-blanks-ordered');
  const chkPrintsOrd = document.getElementById('chk-prints-ordered');
  const applyBtn  = document.getElementById('ready-apply');
  chkBlanks.checked = !!o.blanksStatus;
  chkPrints.checked = !!o.printsStatus;
  chkBlanksOrd.checked = !!o.blanksOrdered;
  chkPrintsOrd.checked = !!o.printsOrdered;
  applyBtn.classList.add('hidden');

  const updateApply = () => {
    const b  = chkBlanks.checked ? 1 : 0;
    const p  = chkPrints.checked ? 1 : 0;
    const bo = chkBlanksOrd.checked ? 1 : 0;
    const po = chkPrintsOrd.checked ? 1 : 0;
    if (b !== (o.blanksStatus || 0) || p !== (o.printsStatus || 0) ||
        bo !== (o.blanksOrdered || 0) || po !== (o.printsOrdered || 0)) {
      applyBtn.classList.remove('hidden');
    } else {
      applyBtn.classList.add('hidden');
    }
  };
  [chkBlanks, chkPrints, chkBlanksOrd, chkPrintsOrd].forEach(el => {
    el.onchange = updateApply;
  });
  applyBtn.onclick = async () => {
    const blanks = chkBlanks.checked ? 1 : 0;
    const prints = chkPrints.checked ? 1 : 0;
    const blanksOrd = chkBlanksOrd.checked ? 1 : 0;
    const printsOrd = chkPrintsOrd.checked ? 1 : 0;
    await window.api.updateReady(o.name, blanks, prints, blanksOrd, printsOrd);
    const touchedStatuses = patchLocalOrders([o.name], {
      blanksStatus: blanks,
      printsStatus: prints,
      blanksOrdered: blanksOrd,
      printsOrdered: printsOrd
    });
    await renderBoardFromLocalState(touchedStatuses);
    applyBtn.classList.add('hidden');
  };

  document.body.classList.toggle('history-detail-readonly', historyReadOnly);
  const editNotesButton = document.getElementById('detail-edit-notes-btn');
  if (editNotesButton) {
    editNotesButton.disabled = historyReadOnly;
    editNotesButton.classList.toggle('hidden', historyReadOnly);
    if (historyReadOnly) editNotesButton.onclick = null;
  }
  document.getElementById('progress-custom').disabled = historyReadOnly;
  [chkBlanks, chkPrints, chkBlanksOrd, chkPrintsOrd].forEach(input => {
    input.disabled = historyReadOnly;
  });
  applyBtn.disabled = historyReadOnly;
  if (historyReadOnly) applyBtn.classList.add('hidden');

  // The desktop detail surface still exposes the legacy aggregate Files button.
  // The Shopify web detail surface renders mockups/design files inline instead,
  // so this control is intentionally absent there.
  const detailFilesBtn = document.getElementById('detail-files-btn');
  if (detailFilesBtn) detailFilesBtn.onclick = () => openFilesModal(o);

  // The mobile detail is a fixed app viewport. Reset its only scroll owner
  // before opening, then once again after layout has settled.
  const detailContent = document.getElementById('detail-content');
  detailContent?.scrollTo({ top: 0, behavior: 'auto' });

  // show overlay
  document.getElementById('detail-overlay')
    .classList.replace('hidden', 'visible');

  document.getElementById('detail-overlay').classList.add('visible');
  document.body.classList.add('detail-open');

  document.querySelector('.pipeline').classList.add('no-delete');
  requestAnimationFrame(() => detailContent?.scrollTo({ top: 0, behavior: 'auto' }));

  const notesWrapper = document.getElementById('detail-notes-wrapper');
  const detailCard = document.getElementById('detail-card');
  const updateNotesLimit = () => {
    notesWrapper.style.maxHeight = Math.round(detailCard.clientHeight * 0.15) + 'px';
  };
  setTimeout(updateNotesLimit, 0);
  window.addEventListener('resize', updateNotesLimit);
  notesResizeHandler = updateNotesLimit;
}

function closeDetail() {
  if (window.ProductionArtworkWorkspace?.canLeave(null) === false) return false;
  activeProgressEditor?.close();
  detailOrder = null;
  resetManualMockupPaste();
  window.ProductionArtworkWorkspace?.close();
  const overlay = document.getElementById('detail-overlay');
  overlay.classList.replace('visible', 'hidden');
  overlay.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('detail-open');
  document.body.classList.remove('history-detail-readonly');
  cleanupDetailAssetPreviews();
  const mockupTrack = document.getElementById('detail-mockups-track');
  if (mockupTrack) mockupTrack.innerHTML = '';
  const mockupPlaceholder = document.getElementById('detail-mockups-placeholder');
  if (mockupPlaceholder) mockupPlaceholder.classList.remove('hidden');
  const designPlaceholder = document.getElementById('detail-designs-placeholder');
  if (designPlaceholder) designPlaceholder.classList.remove('hidden');
  ['design-front-list', 'design-back-list', 'design-extras-list'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = '';
  });
  ['design-group-front', 'design-group-back', 'design-group-extras'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.remove('hidden');
  });
  closeAssetViewer();
  document.querySelector('.pipeline').classList.remove('no-delete');
  if (notesResizeHandler) {
    window.removeEventListener('resize', notesResizeHandler);
    notesResizeHandler = null;
  }
  if (typeof window.CustomEvent === 'function' && typeof document.dispatchEvent === 'function') {
    document.dispatchEvent(new window.CustomEvent('printmo:detail-closed'));
  }
}

window.openOrderManagerDetail = openDetail;

function renderFileList(order) {
  const container = document.getElementById('file-list');
  const files = order.attachments || [];
  container.innerHTML = files.map(f => {
    let thumb = '';
    if (/png|jpe?g/i.test(f.mime)) {
      thumb = `<img src="data:${f.mime};base64,${f.data}" />`;
    } else {
      thumb = '<div class="svg-placeholder"></div>';
    }
    const sel = selectedFiles.has(f.name) ? ' file-selected' : '';
    return `<div class="file-item${sel}" data-name="${f.name}">${thumb}<div>${f.name}</div></div>`;
  }).join('');
  container.querySelectorAll('.file-item').forEach(el => {
    el.onclick = () => {
      const name = el.dataset.name;
      if (fileRemoveMode) {
        if (selectedFiles.has(name)) {
          selectedFiles.delete(name);
          el.classList.remove('file-selected');
        } else {
          selectedFiles.add(name);
          el.classList.add('file-selected');
        }
        return;
      }
      const f = files.find(x => x.name === name);
      if (!f) return;
      const a = document.createElement('a');
      a.href = `data:${f.mime};base64,${f.data}`;
      a.download = f.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
    };
  });
}

function openFilesModal(order) {
  cancelFileRemoval();
  renderFileList(order);
  const overlay = document.getElementById('files-overlay');
  overlay.classList.remove('hidden');

  const drop = document.getElementById('file-drop');
  drop.classList.remove('over');
  const onDragOver = e => { e.preventDefault(); drop.classList.add('over'); };
  const onDragLeave = () => drop.classList.remove('over');
  const onDrop = async e => {
    e.preventDefault();
    drop.classList.remove('over');
    for (const file of e.dataTransfer.files) {
      const reader = new FileReader();
      reader.onload = async () => {
        const base64 = reader.result.split(',')[1];
        const obj = { name: file.name, mime: file.type || 'application/octet-stream', data: base64 };
        await window.api.addFile(order.name, obj);
        if (!Array.isArray(order.attachments)) order.attachments = [];
        order.attachments.push(obj);
        renderFileList(order);
      };
      reader.readAsDataURL(file);
    }
  };
  drop.addEventListener('dragover', onDragOver);
  drop.addEventListener('dragleave', onDragLeave);
  drop.addEventListener('drop', onDrop);

  document.getElementById('files-remove-btn').onclick = () => startFileRemoval(order);
  document.getElementById('files-cancel-btn').onclick = cancelFileRemoval;
  document.getElementById('files-delete-btn').onclick = () => confirmFileRemoval(order);

  overlay.onclick = e => { if (e.target.id === 'files-overlay') { closeFilesModal(onDragOver,onDragLeave,onDrop); } };
}

function closeFilesModal(ov, lv, dp) {
  cancelFileRemoval();
  const overlay = document.getElementById('files-overlay');
  overlay.classList.add('hidden');
  const drop = document.getElementById('file-drop');
  drop.removeEventListener('dragover', ov);
  drop.removeEventListener('dragleave', lv);
  drop.removeEventListener('drop', dp);
  overlay.onclick = null;
}

function startFileRemoval(order) {
  fileRemoveMode = true;
  selectedFiles.clear();
  document.getElementById('files-remove-btn').classList.add('hidden');
  document.getElementById('files-delete-btn').classList.remove('hidden');
  document.getElementById('files-cancel-btn').classList.remove('hidden');
  renderFileList(order);
}

function cancelFileRemoval() {
  fileRemoveMode = false;
  selectedFiles.clear();
  document.getElementById('files-remove-btn').classList.remove('hidden');
  document.getElementById('files-delete-btn').classList.add('hidden');
  document.getElementById('files-cancel-btn').classList.add('hidden');
  if (detailOrder) renderFileList(detailOrder);
}

async function confirmFileRemoval(order) {
  const names = Array.from(selectedFiles);
  if (!names.length) { cancelFileRemoval(); return; }
  await window.api.removeFiles(order.name, names);
  order.attachments = order.attachments.filter(f => !selectedFiles.has(f.name));
  cancelFileRemoval();
  renderFileList(order);
}

function openNotesModal(order) {
  const overlay = document.getElementById('notes-overlay');
  const input = document.getElementById('notes-input');
  const confirmBtn = document.getElementById('notes-confirm');
  const cancelBtn = document.getElementById('notes-cancel');
  const status = document.getElementById('notes-modal-status');

  input.value = order.notes || 'No special instructions';
  if (status) status.textContent = '';

  const cleanup = () => {
    overlay.classList.add('hidden');
    confirmBtn.onclick = null;
    cancelBtn.onclick = null;
    overlay.onclick = null;
    confirmBtn.disabled = false;
    confirmBtn.textContent = 'Confirm';
    if (status) status.textContent = '';
  };

  confirmBtn.onclick = async () => {
    const val = input.value;
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Saving…';
    if (status) status.textContent = 'Saving notes…';
    try {
      await window.api.updateNotes(order.name, val);
      order.notes = val;
      document.getElementById('detail-notes').textContent = val || 'No special instructions';
      cleanup();
    } catch (error) {
      console.error('Unable to save order notes', error);
      confirmBtn.disabled = false;
      confirmBtn.textContent = 'Try again';
      if (status) status.textContent = `Notes were not saved: ${error?.message || 'Please try again.'}`;
      input.focus();
    }
  };

  cancelBtn.onclick = () => cleanup();
  overlay.onclick = e => { if (e.target.id === 'notes-overlay') cleanup(); };

  overlay.classList.remove('hidden');
  input.focus();
}

function openNameModal(order) {
  if (order?._candidate === true || order?._capabilities?.commerceWrite === false) return;
  const overlay = document.getElementById('name-overlay');
  const input = document.getElementById('name-input');
  const confirmBtn = document.getElementById('name-confirm');
  const cancelBtn = document.getElementById('name-cancel');

  const [orderNum, custName = ''] = (order.name || '').split(' – ');
  input.value = custName;

  const cleanup = () => {
    overlay.classList.add('hidden');
    confirmBtn.onclick = null;
    cancelBtn.onclick = null;
    overlay.onclick = null;
  };

  confirmBtn.onclick = async () => {
    const val = input.value.trim();
    const oldName = order.name;
    const newName = `${orderNum} – ${val}`;
    await window.api.updateName(oldName, val);
    const touchedStatuses = patchLocalOrders([oldName], { name: newName });
    document.getElementById('detail-cust-name').textContent = val;
    cleanup();
    await renderBoardFromLocalState(touchedStatuses);
  };

  cancelBtn.onclick = () => cleanup();
  overlay.onclick = e => { if (e.target.id === 'name-overlay') cleanup(); };

  overlay.classList.remove('hidden');
  input.focus();
}

function openViewNotesModal(order) {
  const overlay = document.getElementById('view-notes-overlay');
  const text = document.getElementById('view-notes-text');

  text.textContent = order.notes || 'No special instructions';

  const cleanup = () => {
    overlay.classList.add('hidden');
    overlay.onclick = null;
  };

  overlay.onclick = e => { if (e.target.id === 'view-notes-overlay') cleanup(); };

  overlay.classList.remove('hidden');
}

let activeProgressEditor = null;

function openProgressModal(order, updateFn) {
  activeProgressEditor?.close();
  const overlay = document.getElementById('progress-overlay');
  const input = document.getElementById('progress-input');
  const confirmBtn = document.getElementById('progress-confirm');
  const cancelBtn = document.getElementById('progress-cancel');
  const decrementBtn = document.getElementById('progress-decrement');
  const incrementBtn = document.getElementById('progress-increment');
  const completeBtn = document.getElementById('progress-complete');
  const summary = document.getElementById('progress-modal-summary');
  const validation = document.getElementById('progress-validation');
  const pending = getPrintProgressSaveState(order);
  const initialCount = pending?.confirmedProgress ?? order.progress;
  const editor = { order, close, renderStatus };

  function printTotal() {
    return Math.max(0, Number(order.totalApparel) || 0);
  }

  function syncTotal() {
    const total = printTotal();
    input.max = String(total);
    completeBtn.textContent = total ? `Mark all ${total} printed` : 'No printable pieces selected';
    completeBtn.disabled = total === 0;
  }

  function renderStatus(state, savedMessage = '') {
    syncTotal();
    const saved = state?.confirmedProgress ?? order.progress;
    summary.textContent = `${saved} of ${printTotal()} pieces currently saved`;
    const message = state?.error ? productionProgressErrorMessage(state.error, state)
      : state?.saving ? 'Saving…' : savedMessage;
    if (validation.textContent !== message) validation.textContent = message;
    confirmBtn.textContent = state?.error?.code === 'PRINT_PROGRESS_CONFLICT' ? 'Save this count'
      : state?.error?.retryRequest && Number(input.value) === state.desiredProgress ? 'Retry save' : 'Save count';
    confirmBtn.disabled = Boolean(state?.saving && Number(input.value) === state.desiredProgress);
  }

  function close() {
    if (activeProgressEditor !== editor) return;
    activeProgressEditor = null;
    overlay.classList.add('hidden');
    confirmBtn.onclick = null;
    cancelBtn.onclick = null;
    decrementBtn.onclick = null;
    incrementBtn.onclick = null;
    completeBtn.onclick = null;
    input.oninput = null;
    input.onkeydown = null;
    overlay.onclick = null;
    confirmBtn.disabled = false;
    validation.textContent = '';
    input.removeAttribute('aria-invalid');
    syncPrintProgressFeedback(order);
  }

  async function saveCount() {
    const raw = input.value.trim();
    const count = Number(raw);
    const total = printTotal();
    if (!/^\d+$/.test(raw) || !Number.isInteger(count) || count < 0 || count > total) {
      validation.textContent = `Enter a whole number from 0 to ${total}.`;
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      return;
    }
    input.removeAttribute('aria-invalid');
    const state = getPrintProgressSaveState(order);
    const versionConflict = ['PRINT_PROGRESS_CONFLICT', 'VERSION_CONFLICT'].includes(state?.error?.code);
    const result = !versionConflict && state?.error?.retryRequest && count === state.desiredProgress
      ? retryPrintProgress(order, updateFn)
      : saveProductionProgress(order, count, updateFn, {
          mode: 'absolute',
          baseCount: versionConflict || state?.saving ? state.confirmedProgress : initialCount,
          baseTotal: total,
          replacePending: state?.error?.requiresReview,
        });
    if (await result) {
      if (activeProgressEditor === editor && input.value.trim() === raw) close();
    }
  }

  function setInputValue(count) {
    input.value = String(Math.min(printTotal(), Math.max(0, count)));
    input.oninput();
  }

  activeProgressEditor = editor;
  input.value = String(pending?.desiredProgress ?? order.progress);
  overlay.classList.remove('hidden');
  syncPrintProgressFeedback(order);
  confirmBtn.onclick = saveCount;
  decrementBtn.onclick = () => setInputValue((Number(input.value) || 0) - 1);
  incrementBtn.onclick = () => setInputValue((Number(input.value) || 0) + 1);
  completeBtn.onclick = () => { setInputValue(printTotal()); void saveCount(); };
  input.oninput = () => {
    input.removeAttribute('aria-invalid');
    renderStatus(getPrintProgressSaveState(order));
  };
  input.onkeydown = event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    confirmBtn.click();
  };
  cancelBtn.onclick = close;
  overlay.onclick = event => { if (event.target === overlay) close(); };
  input.focus();
  input.select();
}

function productionProgressErrorMessage(error, state) {
  const current = error?.details?.current;
  const count = current?.printedCount ?? state?.confirmedProgress;
  const total = current?.garmentCount ?? state?.total;
  if (error?.code === 'PRINTS_NOT_READY') {
    return 'This server still requires Prints to be marked In hand before saving progress.';
  }
  if (error?.code === 'INVALID_PRINTED_COUNT') {
    return Number.isInteger(total)
      ? `This order has ${total} printable pieces. Enter a whole number from 0 to ${total}.`
      : 'The print count is outside the printable total. Check the order’s printable pieces.';
  }
  if (error?.code === 'PRINT_PROGRESS_CONFLICT' || error?.code === 'VERSION_CONFLICT') {
    if (error.requiresReview && Number.isInteger(count)) {
      return 'The earlier save couldn’t be confirmed. The saved count is ' + count + '. Review your entry.';
    }
    if (Number.isInteger(current?.garmentCount) && Number.isInteger(state?.baseTotal) && current.garmentCount !== state.baseTotal) {
      return 'The printable total is now ' + current.garmentCount + '. Review your pending count.';
    }
    return Number.isInteger(count)
      ? `The saved count is now ${count}. Review your pending count.`
      : 'This order changed while saving. Review the current count.';
  }
  if (error?.code === 'GARMENT_COUNT_UNAVAILABLE' || error?.code === 'GARMENT_COUNT_INCOMPLETE') {
    return 'Couldn’t load all printable pieces for this order. Retry to check again.';
  }
  if (error?.authRequired) return 'Reconnect from Shopify Admin, then retry to confirm this save.';
  if (error?.status === 401 || error?.code === 'PRINT_PROGRESS_AUTH_REQUIRED' || error?.code === 'SHOPIFY_CONTEXT_MISSING') {
    return 'Reconnect from Shopify Admin to save this count.';
  }
  if (error?.status === 403 || error?.code === 'PRINT_PROGRESS_READ_ONLY') {
    return 'This order is read only. Your entry is still here.';
  }
  if (error?.status === 404 || error?.code === 'PRINT_PROGRESS_ORDER_UNAVAILABLE') {
    return 'Couldn’t find this order. Retry to check whether it’s still available.';
  }
  if (error?.retryRequest || error?.code === 'PRINT_PROGRESS_UNCONFIRMED') {
    const submitted = error?.retryRequest?.payload?.patch?.printed_count ?? state?.retryAttempt?.target ?? state?.desiredProgress;
    return Number.isInteger(submitted)
      ? `Couldn’t confirm whether ${submitted} was saved. Your entry is still here.`
      : 'Couldn’t confirm the save. Your entry is still here.';
  }
  return 'Order Manager couldn’t save the count. Your entry is still here.';
}

let productionProgressCoordinator = null;

function progressSaveStatus(message, tone = '') {
  const status = document.getElementById('progress-save-status');
  if (!status) return;
  status.classList.remove('is-success', 'is-error');
  if (tone) status.classList.add(`is-${tone}`);
  if (status.textContent !== message) status.textContent = message;
}

function getPrintProgressSaveState(order) {
  return productionProgressCoordinator?.stateFor(order) || null;
}

function syncPrintProgressFeedback(order, savedMessage = '') {
  if (!detailOrder || boardOrderIdentity(order) !== boardOrderIdentity(detailOrder)) return;
  const state = getPrintProgressSaveState(order);
  const reminder = document.getElementById('progress-readiness-note');
  if (reminder) reminder.hidden = !order._candidate || !order.totalApparel || Boolean(order.printsStatus) || order.progress >= order.totalApparel;
  const retry = document.getElementById('progress-retry');
  if (activeProgressEditor && boardOrderIdentity(activeProgressEditor.order) === boardOrderIdentity(order)) {
    activeProgressEditor.renderStatus(state, savedMessage);
    progressSaveStatus('');
    if (retry) retry.classList.add('hidden');
    return;
  }
  if (state?.error) progressSaveStatus(productionProgressErrorMessage(state.error, state), 'error');
  else if (state?.saving) progressSaveStatus('Saving…');
  else progressSaveStatus(savedMessage, savedMessage ? 'success' : '');
  if (!retry) return;
  const review = ['PRINT_PROGRESS_CONFLICT', 'VERSION_CONFLICT', 'INVALID_PRINTED_COUNT'].includes(state?.error?.code);
  retry.classList.toggle('hidden', !state?.error || state.error.status === 403 || state.error.code === 'PRINT_PROGRESS_READ_ONLY');
  retry.textContent = review ? 'Review count' : 'Retry';
  retry.onclick = review
    ? () => openProgressModal(detailOrder, detailOrder._updateProgressUI)
    : () => retryPrintProgress(detailOrder, detailOrder._updateProgressUI);
}

function getProductionProgressCoordinator() {
  if (productionProgressCoordinator) return productionProgressCoordinator;
  if (typeof window.OrderDetailState?.createProgressSaveCoordinator !== 'function') {
    throw new Error('Order Detail progress state is unavailable.');
  }
  productionProgressCoordinator = window.OrderDetailState.createProgressSaveCoordinator({
    commit: (order, progress, stage, attempt) => window.api.updateProgress({
      name: order.name,
      ...(order._candidate ? {
        provider: order._provider || 'shopify', orderKey: String(order._orderKey || order._gid),
        mode: attempt.mode, baseCount: attempt.baseCount, baseTotal: attempt.baseTotal,
        retryRequest: attempt.retryRequest,
      } : {}),
      progress,
      ...(stage ? { stage } : {}),
    }),
    notify: ({ phase, order, state, error, stageChanged }) => {
      if (order._candidate) {
        patchLocalOrders([{ provider: order._provider, orderKey: order._orderKey || order._gid }], candidate => {
          if (candidate._version > state.confirmedVersion && phase !== 'saving') return null;
          return { progress: order.progress };
        });
        syncProductionWorkloadUi();
      }
      document.dispatchEvent(new CustomEvent('printmo:progress-save', { detail: { phase, order, error, stageChanged } }));
      if (detailOrder && boardOrderIdentity(detailOrder) === boardOrderIdentity(order)) {
        if (detailOrder !== order) {
          if (phase === 'saving' || detailOrder._version <= state.confirmedVersion) detailOrder.progress = order.progress;
          detailOrder._updateProgressUI?.();
        }
        const message = phase !== 'saved' ? '' : !stageChanged ? 'Saved'
          : order.productionStage === 'completed' ? 'Moved to Printed' : 'Returned to To Print';
        if (phase === 'saved') {
          document.getElementById('badge-production-complete')
            ?.classList.toggle('hidden', order.productionStage !== 'completed');
        }
        syncPrintProgressFeedback(detailOrder, message);
      }
      if (phase === 'saved') void renderBoardFromLocalState([order.status || 'received'], { invalidateQueueLoads: false });
      if (phase === 'error') console.error('Unable to save print progress', error);
    },
  });
  return productionProgressCoordinator;
}

function saveProductionProgress(order, nextProgress, updateFn, options = {}) {
  return getProductionProgressCoordinator().request(order, nextProgress, {
    ...options, total: options.total ?? order.totalApparel ?? printablePieceTotal(order), update: updateFn,
  });
}

function retryPrintProgress(order, updateFn) {
  return getProductionProgressCoordinator().retry(order, updateFn);
}

// close handlers
document.getElementById('detail-close').addEventListener('click', closeDetail);
const closeSplitBtn = document.getElementById('detail-close-btn');
if (closeSplitBtn) closeSplitBtn.addEventListener('click', closeDetail);

document.getElementById('detail-overlay')
  .addEventListener('click', e => {
    if (e.target.id === 'detail-overlay') {
      closeDetail();
    }
  });

document.addEventListener('dragover', updateActiveCardDragPosition);
document.addEventListener('dragend', () => finishCardDrag());
window.addEventListener('blur', () => finishCardDrag());

// fetch & render every zone
/**
 * Render the order board from Redis or from the cached order array.
 * Full refreshes still fetch the queue, while mutation paths pass
 * useLocalOrders/statuses so only impacted columns are rebuilt.
 * @param {{useLocalOrders?: boolean, statuses?: Iterable<string>|string, invalidateQueueLoads?: boolean}} [options]
 */
async function renderBoard(options = {}) {
  const { useLocalOrders = false, statuses = null, invalidateQueueLoads = true } = options;
  if (!useLocalOrders && boardHasRendered && boardInteractionBusy()) {
    boardRefreshDeferred = true;
    return { rendered: false, deferred: true, statuses: [] };
  }
  const restartPendingRead = useLocalOrders && boardEnumerationPending && boardEnumerationComplete;
  let statusesToRender = normalizeBoardStatuses(statuses);
  let renderedAnySnapshot = false;
  const renderedStatuses = new Set();
  if (useLocalOrders) {
    // A local mutation or asset hydration is newer than any queue read that
    // started before it. Prevent that older response from repainting stale data.
    // Initial pagination merges acknowledged writes in the adapter; keep it alive
    // while local preview or production facts repaint the first visible page.
    if (!boardEnumerationPending || boardEnumerationComplete) boardFetchGeneration += 1;
    if ((!boardEnumerationPending || boardEnumerationComplete) && invalidateQueueLoads && typeof window.api.invalidateQueueLoads === 'function') {
      window.api.invalidateQueueLoads();
    }
    if (restartPendingRead) boardRefreshDeferred = true;
  } else {
    const fetchGeneration = ++boardFetchGeneration;
    const allowProgressivePaint = isShopifyBoardView() && !boardHasRendered;
    boardEnumerationPending = true;
    window.OrderManagerLoadUi?.begin();
    if (!boardHasRendered) {
      setBoardLoadState('loading', {
        title: 'Loading orders',
        message: 'Connecting to Shopify Admin…'
      });
    }
    const applyQueueSnapshot = (nextOrders, { page = null, hasMore = false } = {}) => {
      if (fetchGeneration !== boardFetchGeneration) return false;
      if (boardHasRendered && boardInteractionBusy()) {
        boardRefreshDeferred = true;
        return false;
      }
      for (const order of nextOrders) {
        const save = getPrintProgressSaveState(order);
        if (save?.saving) order.progress = save.desiredProgress;
      }
      const changedStatuses = changedCandidateBoardStatuses(allOrders, nextOrders);
      allOrders = nextOrders;
      const snapshotStatuses = statuses
        ? normalizeBoardStatuses(statuses)
        : normalizeBoardStatuses(changedStatuses);
      if (boardHasRendered && snapshotStatuses.length === 0) {
        refreshVisibleRelativeTimes();
        publishOrderManagerBoardSnapshot();
        return false;
      }
      snapshotStatuses.forEach(status => {
        renderStatusColumn(status);
        renderedStatuses.add(status);
      });
      pruneCandidateBoardCards();
      boardHasRendered = true;
      renderedAnySnapshot = true;
      if (allowProgressivePaint) {
        window.OrderManagerLoadUi?.snapshot({ loaded: nextOrders.length, hasMore });
        if (hasMore) setBoardLoadState('partial');
      }
      refreshOpenBundleModal();
      window.orderManagerPerformanceDebug?.log?.("board-snapshot-painted", {
        generation: fetchGeneration,
        page,
        hasMore,
        orders: nextOrders.length,
        statuses: snapshotStatuses,
      });
      return true;
    };

    let nextOrders;
    try {
      nextOrders = await window.api.getQueue({
        onPage: allowProgressivePaint
          ? (pageOrders, pageInfo) => {
            const painted = applyQueueSnapshot(pageOrders, pageInfo);
            if (painted) void hydrateManualMockupsForOrders(pageOrders, { refresh: true });
            return painted;
          }
          : undefined,
      });
    } catch (error) {
      if (fetchGeneration === boardFetchGeneration) {
        boardEnumerationPending = false;
        const presentation = boardLoadErrorPresentation(error);
        setBoardLoadState('error', presentation);
        window.OrderManagerLoadUi?.fail(presentation);
      }
      throw error;
    }
    if (fetchGeneration !== boardFetchGeneration) {
      return { rendered: false, stale: true, statuses: [] };
    }
    applyQueueSnapshot(nextOrders);
    boardEnumerationPending = false;
    boardEnumerationComplete = true;
    setBoardLoadState('ready');
    window.OrderManagerLoadUi?.complete();
    if (!allowProgressivePaint) void hydrateManualMockupsForOrders(allOrders, { refresh: true });
    return {
      rendered: renderedAnySnapshot,
      stale: false,
      statuses: Array.from(renderedStatuses),
    };
  }

  statusesToRender.forEach(renderStatusColumn);
  pruneCandidateBoardCards();
  boardHasRendered = true;
  refreshOpenBundleModal();
  if (!isShopifyBoardView() || !boardEnumerationPending && boardEnumerationComplete) setBoardLoadState('ready');
  if (restartPendingRead) flushDeferredBoardRefresh();
  return { rendered: true, stale: false, statuses: statusesToRender };
}

function countOrdersHiddenBySource(orders) {
  if (!isShopifyBoardView()) return 0;
  return orders.filter(order => window.OrderBoardModel?.matchesOrderSource?.(order) === false).length;
}

// recalc summary from “toOrder” items
// Build Order actions use the full staged order set.
function updateSummary() {
  const picks = allOrders.filter(x => x.status === 'toOrder' && orderIsVisibleOnOperationalBoard(x));
  const summary = { Garments: 0, Prints: 0 };
  picks.forEach(o =>
    (o.items || []).forEach(it => {
      if (isPrintItem(it)) summary.Prints += it.qty;
      else if (isGarmentItem(it)) summary.Garments += it.qty;
    })
  );
  const ul = document.getElementById('summary-list');
  ul.innerHTML = Object.entries(summary)
    .map(([k, v]) => `<li>${k}: ${v}</li>`)
    .join('');
  const cartTotal = document.getElementById('cart-total');
  cartTotal.textContent = `Total garments: ${summary.Garments}`;
  if (isShopifyBoardView()) {
    const compactTotal = document.createElement('span');
    const orderLabel = picks.length === 1 ? 'order' : 'orders';
    const garmentLabel = summary.Garments === 1 ? 'garment' : 'garments';
    compactTotal.className = 'staged-order-total';
    const hiddenCount = countOrdersHiddenBySource(picks);
    const sourceNote = hiddenCount ? ` · ${hiddenCount} hidden by Source` : '';
    compactTotal.textContent = `${picks.length} ${orderLabel} · ${summary.Garments} ${garmentLabel} staged${sourceNote}`;
    const originalTotal = document.createElement('span');
    originalTotal.className = 'staged-order-original-total';
    originalTotal.textContent = cartTotal.textContent;
    cartTotal.replaceChildren(compactTotal, originalTotal);
  }
}

function startBundle(status) {
  if (bundleMode) return;
  const colId = status === 'received' ? 'col-received'
               : status === 'blanks' ? 'col-blanks'
               : 'col-print';
  const container = document.getElementById(colId);
  bundleMode = { status, container, selected: new Set() };
  container.querySelectorAll('.pipeline-card:not(.bundle-card)').forEach(c => {
    c.addEventListener('click', toggleBundleSelect, true);
  });
}

function toggleBundleSelect(e) {
  e.stopPropagation();
  e.stopImmediatePropagation();
  const card = e.currentTarget;
  const id = card.dataset.orderId;
  if (bundleMode.selected.has(id)) {
    bundleMode.selected.delete(id);
    card.classList.remove('bundle-selected');
  } else {
    bundleMode.selected.add(id);
    card.classList.add('bundle-selected');
  }
}

function cancelBundle() {
  if (!bundleMode) return;
  bundleMode.container.querySelectorAll('.pipeline-card:not(.bundle-card)').forEach(c => {
    c.removeEventListener('click', toggleBundleSelect, true);
    c.classList.remove('bundle-selected');
  });
  bundleMode = null;
}

async function confirmBundle(name) {
  if (!bundleMode) return;
  const ids = Array.from(bundleMode.selected);
  await window.api.setBundle(ids, name);
  const touchedStatuses = patchLocalOrders(ids, { bundle: name });
  cancelBundle();
  await renderBoardFromLocalState(touchedStatuses);
}

function promptBundleName() {
  return new Promise(resolve => {
    const overlay = document.getElementById('bundle-name-overlay');
    const input = document.getElementById('bundle-name-input');
    const confirmBtn = document.getElementById('bundle-name-confirm');
    const cancelBtn = document.getElementById('bundle-name-cancel');

    function cleanup() {
      overlay.classList.add('hidden');
      confirmBtn.removeEventListener('click', onConfirm);
      cancelBtn.removeEventListener('click', onCancel);
      input.removeEventListener('keydown', onKey);
    }

    function onConfirm() {
      const val = input.value.trim();
      cleanup();
      resolve(val);
    }

    function onCancel() {
      cleanup();
      resolve('');
    }

    function onKey(e) {
      if (e.key === 'Enter') onConfirm();
      if (e.key === 'Escape') onCancel();
    }

    overlay.classList.remove('hidden');
    input.value = '';
    input.focus();

    confirmBtn.addEventListener('click', onConfirm);
    cancelBtn.addEventListener('click', onCancel);
    input.addEventListener('keydown', onKey);
  });
}

function makeDropZone(el, status) {
  el.addEventListener('dragover', e => {
    e.preventDefault();
    // highlight only the drag‐area if desired:
    e.dataTransfer.dropEffect = 'move';  // show move cursor instead of “no‐drop”
    if (el.classList.contains('drag-area')) {
      el.classList.add('over');
    }
  });

  el.addEventListener('dragleave', () => {
    el.classList.remove('over');
  });

  el.addEventListener('drop', async e => {
    e.preventDefault();
    el.classList.remove('over');
    markActiveDragDropAccepted();

    // 1) Grab the ID that was set on dragstart
    const id = e.dataTransfer.getData('text/plain');
    console.log(`→ drop: id="${id}" status="${status}"`);

    if (!id) {
      console.warn('Drop ignored: no order ID present');
      return;
    }

    try {
      if (id.startsWith('bundle:')) {
        const name = id.slice(7);
        const orderNames = allOrders
          .filter(order => order.bundle === name)
          .map(order => order.name);
        await window.api.updateBundleStatus(name, status);
        const touchedStatuses = patchLocalOrders(orderNames, { status });
        await renderBoardFromLocalState(touchedStatuses);
      } else {
        await window.api.updateStatus(id, status);
        const touchedStatuses = patchLocalOrders([id], { status });
        await renderBoardFromLocalState(touchedStatuses);
      }
    } catch (err) {
      console.error('Error updating status on drop:', err);
    }
  });
}

function setupDropZones() {
  // Order Pipeline → you can drop back as ‘received’
  makeDropZone(document.getElementById('col-received'), 'received');
  // Drag area itself ⇒ toOrder
  const dragArea = document.getElementById('col-toOrder');
  makeDropZone(dragArea, 'toOrder');
  // Blanks Ordered
  makeDropZone(document.getElementById('col-blanks'), 'blanks');
  // Ready To Print
  makeDropZone(document.getElementById('col-print'), 'print');
}

let lastSupplierSubmissionReport = null;

function normalizedSupplierSubmissionReport(value, fallbackMessage = '') {
  if (window.SupplierResultModel) {
    const result = window.SupplierResultModel.normalize(value);
    return { ...result, summary: result.summary || fallbackMessage || 'Review the supplier result.' };
  }
  const source = value && typeof value === 'object' ? value : {};
  const outcome = ['confirmed', 'partial', 'rejected', 'unknown'].includes(source.outcome)
    ? source.outcome
    : source.ok === true
      ? 'confirmed'
      : 'unknown';
  const acceptedLines = Array.isArray(source.acceptedLines) ? source.acceptedLines : [];
  const rejectedLines = Array.isArray(source.rejectedLines) ? source.rejectedLines : [];
  const orderResults = Array.isArray(source.orderResults) ? source.orderResults : [];
  const orderCount = Number(source.orderCount ?? source.count ?? orderResults.length) || 0;
  const acceptedOrderCount = Number(source.acceptedOrderCount ?? orderResults.filter(order => order?.outcome === 'confirmed').length) || 0;
  return {
    ...source,
    outcome,
    acceptedLines,
    rejectedLines,
    orderResults,
    orderCount,
    acceptedOrderCount: outcome === 'confirmed' && !acceptedOrderCount ? orderCount : acceptedOrderCount,
    supplierOrderNumbers: Array.isArray(source.supplierOrderNumbers)
      ? source.supplierOrderNumbers.filter(Boolean)
      : [source.supplierOrderNumber].filter(Boolean),
    summary: (source.summary === 'S&S did not return a definite result. Do not retry until the PO is reconciled.'
      ? 'S&S did not confirm the submission. Check S&S before trying again.'
      : source.summary) || fallbackMessage || (
      outcome === 'confirmed'
        ? 'S&S accepted the submission.'
        : outcome === 'partial'
          ? 'S&S accepted part of the submission. Review the rejected garments.'
          : outcome === 'rejected'
            ? 'S&S rejected the submission.'
            : 'S&S did not return a definite result. Do not retry until it is reconciled.'
    )
  };
}

function supplierSubmissionReportFromError(error) {
  const report = error?.details?.report
    || error?.payload?.error?.details?.report
    || error?.payload?.report;
  if (report) return normalizedSupplierSubmissionReport(report, error?.message);
  const rejected = error?.code === 'SUPPLIER_REJECTED' || Number(error?.status) === 422;
  const blocked = ['BATCH_REVIEW_REQUIRED', 'BATCH_RECONCILIATION_REQUIRED', 'SUPPLIER_ATTENTION_REQUIRED'].includes(error?.code);
  const notSent = blocked || error?.supplierRequestSent === false || ['BATCH_IDEMPOTENCY_CONFLICT', 'INVALID_BATCH_STAGE', 'INVALID_PROVIDER_BATCH_STAGE', 'BATCH_HAS_NO_SUPPLIER_SKUS'].includes(error?.code);
  return normalizedSupplierSubmissionReport({
    outcome: rejected ? 'rejected' : 'unknown',
    submissionAction: blocked ? 'blocked' : notSent ? 'not_sent' : 'attempted',
    supplierRequestSent: !notSent,
    actionMessage: notSent ? error?.message || 'No new S&S request was sent.' : null,
    summary: error?.message || String(error || 'S&S submission failed.'),
    batchId: error?.details?.batchId || error?.payload?.error?.details?.batchId || null,
    rejectedLines: rejected ? [{ reason: error?.message || 'S&S rejected the submission.' }] : []
  });
}

function supplierOutcomePresentation(outcome, preflightFailed = false) {
  if (preflightFailed) return { title: 'Order request not sent', lineLabel: 'accepted', status: 'No S&S order request was sent. Retry when the issue clears.' };
  if (outcome === 'confirmed') return { title: 'All items accepted', lineLabel: 'accepted', status: 'Submitted to S&S.' };
  if (outcome === 'partial') return { title: 'Some items need attention', lineLabel: 'accepted', status: 'Partially submitted. Review the S&S feedback.' };
  if (outcome === 'rejected') return { title: 'Submission rejected', lineLabel: 'accepted', status: 'S&S rejected the submission.' };
  return { title: 'Result needs reconciliation', lineLabel: 'confirmed', status: 'S&S returned an uncertain result. Do not retry yet.' };
}

function showSupplierSubmissionReport(value) {
  const report = normalizedSupplierSubmissionReport(value);
  lastSupplierSubmissionReport = report;
  if (window.SupplierResults) return window.SupplierResults.show(report);
  // Keep the native reference visible if the dedicated report UI failed to load.
  const status = document.getElementById('ss-submit-status');
  if (status) status.textContent = `${report.supplierOrderNumbers.length ? `S&S returned order ${report.supplierOrderNumbers.join(', ')}. ` : ''}${report.summary} The result view is unavailable. Review S&S Order History before sending these garments again.`;
  return false;
}
function closeSupplierSubmissionReport() {
  document.getElementById('ss-submission-overlay')?.classList.add('hidden');
}

// Explicit order references let Board and List share supplier submission and reporting.
async function submitOrderManagerSupplierOrders(orderRefs) {
        const result = await window.api.processBatch(orderRefs);
        const report = normalizedSupplierSubmissionReport(result);
        const acceptedOrderNames = Array.isArray(result?.acceptedOrderKeys) && orderRefs.some(value => typeof value === "object")
          ? orderRefs.filter(value => result.acceptedOrderKeys.includes(JSON.stringify([value.provider, String(value.orderKey)])))
          : Array.isArray(result?.acceptedOrderNames)
          ? result.acceptedOrderNames
          : report.outcome === 'confirmed'
            ? orderRefs
            : [];

        // A confirmed supplier submission always enters In S&S Cart.
        if (acceptedOrderNames.length && !result?.canonicalStageUpdated && typeof window.api.updateStatuses === 'function') {
          await window.api.updateStatuses(acceptedOrderNames, 'blanks');
        } else if (acceptedOrderNames.length && !result?.canonicalStageUpdated) {
          await Promise.all(acceptedOrderNames.map(id => window.api.updateStatus(id, 'blanks')));
        }

        const pendingRepair = new Set(report.metadataRepairRequired || []);
        const visibleAccepted = acceptedOrderNames.filter(value => typeof value !== 'object' || !pendingRepair.has(value.orderKey));
        const touchedStatuses = patchLocalOrders(visibleAccepted, order => ({ status: 'blanks', blanksOrdered: 0,
          ...(order._candidate && !pendingRepair.has(order._orderKey || order._gid) ? { productionStage: 'blanks_cart' } : {}) }));
        // Both ends of the move must repaint even if an adapter has already
        // adopted canonical batch metadata in its local cache.
        touchedStatuses.add('toOrder');
        touchedStatuses.add('blanks');
        if (
          document.body?.dataset.orderSource === 'shopify'
          && typeof window.setActiveBlanksView === 'function'
        ) {
          window.setActiveBlanksView('cart', { render: false });
        }
        await renderBoardFromLocalState(touchedStatuses);
        showSupplierSubmissionReport(report);
        return { result, report, accepted: acceptedOrderNames };
}
window.submitOrderManagerSupplierOrders = submitOrderManagerSupplierOrders;
window.showOrderManagerSupplierError = error => showSupplierSubmissionReport(supplierSubmissionReportFromError(error));

function setupSupplierSubmissionReport() {
  const overlay = document.getElementById('ss-submission-overlay');
  window.SupplierResults?.init();
  document.getElementById('ss-submission-close')?.addEventListener('click', closeSupplierSubmissionReport);
  document.getElementById('ss-submission-done')?.addEventListener('click', closeSupplierSubmissionReport);
  document.getElementById('ss-last-result')?.addEventListener('click', () => {
    if (lastSupplierSubmissionReport) showSupplierSubmissionReport(lastSupplierSubmissionReport);
  });
  document.getElementById('ss-submission-copy')?.addEventListener('click', async event => {
    const reference = document.getElementById('ss-submission-reference')?.textContent || '';
    if (!reference || reference === 'Unavailable') return;
    try {
      await navigator.clipboard.writeText(reference);
      event.currentTarget.textContent = 'Copied';
      setTimeout(() => { event.currentTarget.textContent = 'Copy reference'; }, 1600);
    } catch (_) {
      event.currentTarget.textContent = 'Copy unavailable';
    }
  });
  overlay?.addEventListener('click', event => {
    if (event.target === overlay) closeSupplierSubmissionReport();
  });

  if (typeof window.api?.getLatestBatchResult === 'function') {
    window.api.getLatestBatchResult().then(result => {
      if (!result) return;
      lastSupplierSubmissionReport = normalizedSupplierSubmissionReport(result);
      document.getElementById('ss-last-result')?.classList.remove('hidden');
    }).catch(error => console.warn('Unable to load the latest S&S result', error));
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  // --- real-time: debounce renders so bursts of updates don't spam the UI ---
  let renderTimer = null;
  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(async () => {
      renderTimer = null;
      await renderBoard();
    }, 200);
  }

  // Subscribe to server push updates (via web-shim)
  if (window.api && typeof window.api.subscribeQueueChanges === 'function') {
    window.api.subscribeQueueChanges((evt) => {
      if (evt?.type === 'queue_changed') scheduleRender();
    });
  } else {
    console.warn('⚠️ window.api.subscribeQueueChanges is not available (check web-shim.js)');
  }

  initMobileTabs();
  initPrintTabs();
  window.OrderBoardModel?.sourceFilter?.subscribe(() => {
    if (!isShopifyBoardView() || !boardHasRendered) return;
    if (bundleMode) document.getElementById(`${bundleMode.status}-bundle-cancel`)?.click();
    const bundleOverlay = document.getElementById('bundle-overlay');
    if (bundleOverlay && !bundleOverlay.classList.contains('hidden')) closeBundleModal();
    BOARD_STATUSES.forEach(status => renderStatusColumn(status));
    window.applyOrderManagerPipelineTriage?.();
  });
  setupBoardLoadRecovery();
  setupManualMockupControls();
  setupManualDesignControls();
  setupSupplierSubmissionReport();

  // wire up the four zones

  // Submit button
  const submitBtn = document.getElementById('order-submit');
  if (!submitBtn) {
    console.warn('⚠️ #order-submit button not found');
  } else {
    submitBtn.addEventListener('click', async () => {
      const buildOrders = allOrders.filter(x => x.status === 'toOrder' && orderIsVisibleOnOperationalBoard(x));
      const submitOrders = buildOrders.filter(order => !window.SupplierResults?.submissionBlocked(order));
      const heldCount = buildOrders.length - submitOrders.length;
      const toOrder = submitOrders.map(order => order.name);
      if (!toOrder.length) {
        if (heldCount) {
          document.getElementById('ss-submit-status').textContent = `${heldCount} orders need their saved S&S result checked before another submission.`;
          if (lastSupplierSubmissionReport) showSupplierSubmissionReport(lastSupplierSubmissionReport);
          return;
        }
        return alert('Drag some cards into “Drag cards here” first.');
      }

      const hiddenCount = countOrdersHiddenBySource(submitOrders);
      if (hiddenCount && !window.confirm(`Submit ${toOrder.length} eligible staged orders to S&S, including ${hiddenCount} hidden by the Source filter?`)) return;

      submitBtn.textContent = 'Submitting…';
      submitBtn.disabled = true;
      submitBtn.setAttribute('aria-busy', 'true');
      const submitStatus = document.getElementById('ss-submit-status');
      if (submitStatus) submitStatus.textContent = 'Sending the selected garment lines to S&S…';

      try {
        const { report } = await submitOrderManagerSupplierOrders(toOrder);
        const presentation = supplierOutcomePresentation(report.outcome, report.preflightFailed);
        submitBtn.textContent = report.outcome === 'partial' ? 'Review result' : 'Submitted';
        if (submitStatus) submitStatus.textContent = `${presentation.status}${heldCount ? ` ${heldCount} orders requiring review were not submitted.` : ''}`;

        setTimeout(() => {
          submitBtn.textContent = 'Place S&S order';
        }, 3000);

      } catch (err) {
        const report = supplierSubmissionReportFromError(err);
        const reportShown = showSupplierSubmissionReport(report);
        if (!reportShown) alert(report.summary);
        submitBtn.textContent = 'Review result';
        if (submitStatus) submitStatus.textContent = report.supplierRequestSent === false
          ? 'No new S&S request was sent. Review the previous attempt or the issue shown.'
          : supplierOutcomePresentation(report.outcome, report.preflightFailed).status;
        setTimeout(() => {
          submitBtn.textContent = 'Place S&S order';
        }, 3000);
      } finally {
        submitBtn.disabled = false;
        submitBtn.removeAttribute('aria-busy');
      }
    });
  }

  const clearBtn = document.getElementById('clear-picked');
  if (!clearBtn) {
    console.warn('⚠️ #clear-picked button not found');
  } else {
    clearBtn.addEventListener('click', async () => {
      const staged = allOrders.filter(order => order.status === 'toOrder' && orderIsVisibleOnOperationalBoard(order));
      if (!staged.length) return;

      const hiddenCount = countOrdersHiddenBySource(staged);
      if (hiddenCount && !window.confirm(`Return all ${staged.length} staged orders to Pipeline, including ${hiddenCount} hidden by the Source filter?`)) return;

      const toOrder = staged.map(order => order.name);
      clearBtn.disabled = true;
      try {
        if (typeof window.api.updateStatuses === 'function') {
          await window.api.updateStatuses(toOrder, 'received');
        } else {
          await Promise.all(toOrder.map(id => window.api.updateStatus(id, 'received')));
        }
        const touchedStatuses = patchLocalOrders(toOrder, { status: 'received' });
        await renderBoardFromLocalState(touchedStatuses);
      } finally {
        clearBtn.disabled = false;
      }
    });
  }

  const fsBtn = document.getElementById('blanks-fullscreen-btn');
  const blanksSection = document.getElementById('blanks-section');
  const blanksOverlay = document.getElementById('blanks-overlay');
  if (fsBtn && blanksSection && blanksOverlay) {
    fsBtn.addEventListener('click', () => {
      blanksOverlay.classList.remove('hidden');
      blanksSection.classList.add('fullscreen');
    });
    blanksOverlay.addEventListener('click', (e) => {
      if (e.target === blanksOverlay) {
        blanksOverlay.classList.add('hidden');
        blanksSection.classList.remove('fullscreen');
      }
    });
  }

  const printFsBtn = document.getElementById('print-fullscreen-btn');
  const printSection = document.getElementById('print-section');
  const printOverlay = document.getElementById('print-overlay');
  if (printFsBtn && printSection && printOverlay) {
    printFsBtn.addEventListener('click', () => {
      printOverlay.classList.remove('hidden');
      printSection.classList.add('fullscreen');
    });
    printOverlay.addEventListener('click', (e) => {
      if (e.target === printOverlay) {
        printOverlay.classList.add('hidden');
        printSection.classList.remove('fullscreen');
      }
    });
  }

  // Bundle buttons
  const bundleConfigs = [
    { start: 'received-bundle-start', confirm: 'received-bundle-confirm', cancel: 'received-bundle-cancel', status: 'received' },
    { start: 'blanks-bundle-start', confirm: 'blanks-bundle-confirm', cancel: 'blanks-bundle-cancel', status: 'blanks' },
    { start: 'print-bundle-start', confirm: 'print-bundle-confirm', cancel: 'print-bundle-cancel', status: 'print' }
  ];
  bundleConfigs.forEach(cfg => {
    const s = document.getElementById(cfg.start);
    const c = document.getElementById(cfg.confirm);
    const x = document.getElementById(cfg.cancel);
    if (!s || !c || !x) return;

    s.addEventListener('click', () => {
      startBundle(cfg.status);
      s.classList.add('hidden');
      c.classList.remove('hidden');
      x.classList.remove('hidden');
    });

    x.addEventListener('click', () => {
      cancelBundle();
      s.classList.remove('hidden');
      c.classList.add('hidden');
      x.classList.add('hidden');
    });

    c.addEventListener('click', async () => {
      const name = await promptBundleName();
      if (name) {
        await confirmBundle(name);
      } else {
        cancelBundle();
      }
      s.classList.remove('hidden');
      c.classList.add('hidden');
      x.classList.add('hidden');
    });
  });

  const assetViewer = document.getElementById('asset-viewer');
  const assetViewerClose = document.getElementById('asset-viewer-close');
  if (assetViewer) {
    assetViewer.addEventListener('click', (e) => {
      if (e.target === assetViewer) closeAssetViewer();
    });
  }
  if (assetViewerClose) {
    assetViewerClose.addEventListener('click', closeAssetViewer);
  }
  document.addEventListener('keyup', (e) => {
    if (e.key === 'Escape') closeAssetViewer();
  });

  setupDropZones();

  // Initial render (await so allOrders is populated before interactions happen)
  try {
    await renderBoard();
  } catch (error) {
    console.error('Initial order board load failed', error);
  }
});
