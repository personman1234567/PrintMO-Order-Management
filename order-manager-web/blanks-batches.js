(() => {
  const MODULE_FLAG = '__printmoBlanksBatchFoundationLoaded';
  if (window[MODULE_FLAG]) return;
  window[MODULE_FLAG] = true;

  const PRINT_TITLE_FALLBACK = new Set([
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

  let markOrderedInFlight = false;
  let batchIndex = [];
  let activeBatch = null;
  let draftReceived = new Map();
  let dirty = false;
  let receiveAutoSaveTimer = null;
  let receiveStatusPollTimer = null;
  let receiveStatusPollBusy = false;
  let receivingSavePromise = null;
  let newlyCompleteOrders = [];
  let newlyCompleteBatchId = '';
  let receiveSearch = '';
  let receiveAttentionOnly = false;
  let allocationSaveBusy = false;
  let allocationNeedsRefresh = false;
  let allocationFeedback = '';
  const reviewModel = window.ReceivingReviewModel;
  let outsideOrderSelection = [];
  const batchDetailsById = new Map();
  const orderAccountingByName = new Map();
  let accountingHydratePromise = null;
  let detailAccountingOrderName = '';
  let detailReceivingKey = '';
  let detailReceivingEditing = false;
  let activeBlanksView = 'cart';
  let activeSuppliesView = 'cart';
  let suppliesHoverTimer = null;
  const inlineReceivingMutations = new Map();

  function currentOrders() {
    try {
      if (Array.isArray(allOrders)) return allOrders;
    } catch (error) {
      return [];
    }
    return [];
  }

  function isShopifyBoard() {
    return document.body?.dataset.orderSource === 'shopify';
  }

  function syncBlanksViewUi() {
    if (!isShopifyBoard()) return;
    const blanksOrders = currentOrders().filter(order => (order.status || 'received') === 'blanks');
    const operationalBlanks = blanksOrders.filter(order => {
      try {
        return typeof orderIsVisibleOnOperationalBoard !== 'function' || orderIsVisibleOnOperationalBoard(order);
      } catch (error) {
        return true;
      }
    });
    const excludedFulfilled = blanksOrders.length - operationalBlanks.length;
    const displayed = operationalBlanks.filter(order => window.OrderBoardModel?.matchesOrderSource?.(order) !== false);
    const cartCount = displayed.filter(order => !isOrdered(order)).length;
    const orderedCount = displayed.length - cartCount;
    const section = document.getElementById('blanks-section');
    if (section) {
      section.dataset.blanksView = activeBlanksView;
      section.dataset.excludedFulfilled = String(excludedFulfilled);
    }
    const grid = document.getElementById('col-blanks');
    if (grid) {
      const source = window.OrderBoardModel?.sourceFilter?.get() || 'all';
      if (source === 'all') delete grid.dataset.emptyMessage;
      else grid.dataset.emptyMessage = activeBlanksView === 'ordered'
        ? 'No ordered blanks match this source'
        : 'No orders in S&S cart match this source';
    }
    [
      ['blanks-view-cart', 'cart'],
      ['blanks-view-ordered', 'ordered'],
      ['supplies-view-cart', 'cart'],
      ['supplies-view-ordered', 'ordered']
    ].forEach(([id, view]) => {
      const button = document.getElementById(id);
      const selected = view === activeBlanksView;
      button?.classList.toggle('active', selected);
      button?.setAttribute('aria-selected', selected ? 'true' : 'false');
      button?.setAttribute('tabindex', selected ? '0' : '-1');
    });
    const cart = document.getElementById('blanks-cart-count');
    const ordered = document.getElementById('blanks-ordered-count');
    const suppliesCart = document.getElementById('supplies-cart-count');
    const suppliesOrdered = document.getElementById('supplies-ordered-count');
    const total = document.getElementById('count-blanks');
    if (cart) cart.textContent = String(cartCount);
    if (ordered) ordered.textContent = String(orderedCount);
    if (suppliesCart) suppliesCart.textContent = String(cartCount);
    if (suppliesOrdered) suppliesOrdered.textContent = String(orderedCount);
    if (total) total.textContent = String(displayed.length);
    syncSuppliesLayout();
    window.garmentCosts?.renderBoard();
  }

  window.setActiveBlanksView = function setActiveBlanksView(view, { render = true } = {}) {
    if (!isShopifyBoard()) return;
    activeBlanksView = view === 'ordered' ? 'ordered' : 'cart';
    activeSuppliesView = activeBlanksView;
    syncBlanksViewUi();
    if (render && typeof renderStatusColumn === 'function') renderStatusColumn('blanks');
  };

  function isSuppliesDesktop() {
    return isShopifyBoard() && window.matchMedia('(min-width: 901px)').matches;
  }

  function syncSuppliesLayout() {
    const panel = document.querySelector('.panel.create');
    const createBody = panel?.querySelector('.create-body');
    const blanksSection = document.getElementById('blanks-section');
    const fulfillmentBody = document.querySelector('.panel.fulfillment > .panel-body');
    const printSection = document.getElementById('print-section');
    if (!panel || !createBody || !blanksSection || !fulfillmentBody || !printSection) return;

    const desktopSupplies = isSuppliesDesktop();
    if (desktopSupplies && blanksSection.parentElement !== panel) {
      panel.appendChild(blanksSection);
    } else if (!desktopSupplies && blanksSection.parentElement !== fulfillmentBody) {
      fulfillmentBody.insertBefore(blanksSection, printSection);
    }

    const dropArea = document.getElementById('col-toOrder');
    const stagedList = document.getElementById('picked-cards');
    if (dropArea && stagedList) {
      if (desktopSupplies && stagedList.parentElement !== dropArea) dropArea.append(stagedList);
      if (!desktopSupplies && stagedList.parentElement === dropArea) dropArea.after(stagedList);
      const label = dropArea.querySelector('.stage-drop-label');
      const message = desktopSupplies ? 'Drag orders here to stage garments' : 'Drag cards here';
      if (label && label.textContent !== message) label.textContent = message;
    }
    panel.classList.toggle('supplies-desktop-active', desktopSupplies);
    panel.dataset.suppliesView = desktopSupplies ? activeSuppliesView : '';
    createBody.hidden = desktopSupplies && activeSuppliesView !== 'build';
    blanksSection.hidden = desktopSupplies && activeSuppliesView === 'build';
    createBody.setAttribute('aria-hidden', createBody.hidden ? 'true' : 'false');
    blanksSection.setAttribute('aria-hidden', blanksSection.hidden ? 'true' : 'false');
    blanksSection.setAttribute('aria-labelledby', activeSuppliesView === 'ordered'
      ? 'supplies-view-ordered'
      : 'supplies-view-cart');

    [
      ['supplies-view-build', 'build'],
      ['supplies-view-cart', 'cart'],
      ['supplies-view-ordered', 'ordered']
    ].forEach(([id, view]) => {
      const button = document.getElementById(id);
      if (!button) return;
      const selected = desktopSupplies && view === activeSuppliesView;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-selected', selected ? 'true' : 'false');
      button.tabIndex = selected ? 0 : -1;
    });
  }

  function setActiveSuppliesView(view) {
    if (!isSuppliesDesktop()) return;
    const nextView = ['build', 'cart', 'ordered'].includes(view) ? view : 'cart';
    if (nextView === 'cart' || nextView === 'ordered') {
      window.setActiveBlanksView(nextView);
      return;
    }
    activeSuppliesView = 'build';
    syncSuppliesLayout();
  }

  function draggedFromPipeline() {
    return Boolean(document.querySelector('#col-received .card.dragging, #col-received .bundle-card.dragging'));
  }

  function setupSuppliesTabs() {
    const panel = document.querySelector('.panel.create');
    if (!panel || panel.dataset.suppliesTabsReady === '1') return;
    panel.dataset.suppliesTabsReady = '1';

    const views = ['build', 'cart', 'ordered'];
    views.forEach((view, index) => {
      const button = document.getElementById(`supplies-view-${view}`);
      if (!button) return;
      button.addEventListener('click', () => setActiveSuppliesView(view));
      button.addEventListener('keydown', event => {
        if (!isSuppliesDesktop() || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        let nextIndex = index;
        if (event.key === 'ArrowLeft') nextIndex = (index + views.length - 1) % views.length;
        if (event.key === 'ArrowRight') nextIndex = (index + 1) % views.length;
        if (event.key === 'Home') nextIndex = 0;
        if (event.key === 'End') nextIndex = views.length - 1;
        const nextView = views[nextIndex];
        setActiveSuppliesView(nextView);
        document.getElementById(`supplies-view-${nextView}`)?.focus();
      });
      if (view === 'cart' || view === 'ordered') {
        button.addEventListener('dragover', event => {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          button.classList.add('drag-over');
        });
        button.addEventListener('dragleave', () => button.classList.remove('drag-over'));
        button.addEventListener('drop', async event => {
          event.preventDefault();
          button.classList.remove('drag-over');
          document.body.classList.remove('dragging-cursor');
          document.querySelectorAll('.dragging').forEach(card => card.classList.remove('dragging'));
          try {
            await handleBatchAwareDrop(event.dataTransfer.getData('text/plain'), 'blanks', {
              blanksOrdered: view === 'ordered' ? 1 : 0,
              activateBlanksView: view
            });
          } catch (error) {
            console.error('Unable to move order to Supplies view', error);
            showMoveNotice(`Could not move order. ${error?.message || error}`);
          }
        });
      }
    });

    const activateBuildFromPipeline = () => {
      if (!isSuppliesDesktop() || !draggedFromPipeline() || activeSuppliesView === 'build') return;
      window.clearTimeout(suppliesHoverTimer);
      suppliesHoverTimer = window.setTimeout(() => setActiveSuppliesView('build'), 180);
    };
    panel.addEventListener('dragenter', activateBuildFromPipeline);
    panel.addEventListener('dragover', activateBuildFromPipeline);
    panel.addEventListener('dragleave', event => {
      if (event.relatedTarget instanceof Node && panel.contains(event.relatedTarget)) return;
      window.clearTimeout(suppliesHoverTimer);
    });
    document.addEventListener('dragend', () => window.clearTimeout(suppliesHoverTimer));

    const desktopQuery = window.matchMedia('(min-width: 901px)');
    desktopQuery.addEventListener('change', syncSuppliesLayout);
    const sourceObserver = new MutationObserver(syncSuppliesLayout);
    sourceObserver.observe(document.body, { attributes: true, attributeFilter: ['data-order-source'] });
    syncSuppliesLayout();
  }

  window.blanksOrderedValueForActiveView = function blanksOrderedValueForActiveView() {
    return isShopifyBoard() && activeBlanksView === 'ordered' ? 1 : 0;
  };

  function patchBlanksColumnView() {
    try {
      if (typeof renderStatusColumn !== 'function' || renderStatusColumn.__shopifyBlanksViewPatched) return true;
      const original = renderStatusColumn;
      renderStatusColumn = function renderFilteredBlanksColumn(status) {
        if (!isShopifyBoard() || status !== 'blanks') return original(status);
        try {
          return original(status, order => (activeBlanksView === 'ordered') === isOrdered(order));
        } finally {
          syncBlanksViewUi();
        }
      };
      renderStatusColumn.__shopifyBlanksViewPatched = true;
      return true;
    } catch (error) {
      console.warn('Unable to install Shopify blanks view filter', error);
      return false;
    }
  }

  function showMoveNotice(message, tone = 'error') {
    let notice = document.getElementById('order-move-toast');
    if (!notice) {
      notice = document.createElement('div');
      notice.id = 'order-move-toast';
      notice.className = 'order-move-toast';
      notice.setAttribute('role', 'status');
      notice.setAttribute('aria-live', 'polite');
      document.body.appendChild(notice);
    }
    notice.textContent = message;
    notice.dataset.tone = tone;
    notice.classList.add('visible');
    window.clearTimeout(showMoveNotice.timer);
    showMoveNotice.timer = window.setTimeout(() => notice.classList.remove('visible'), 4200);
  }

  window.applyOptimisticOrderUpdate = async function applyOptimisticOrderUpdate(
    orderNames,
    patch,
    persist,
    failureLabel = 'Could not save order change'
  ) {
    if (!isShopifyBoard()) {
      await persist(orderNames);
      if (typeof renderBoard === 'function') await renderBoard();
      return true;
    }
    const names = new Set(orderNames || []);
    const snapshots = new Map(currentOrders()
      .filter(order => names.has(order.name))
      .map(order => [order.name, {
        status: order.status,
        blanksOrdered: order.blanksOrdered,
        blanksStatus: order.blanksStatus,
        printsStatus: order.printsStatus,
        printsOrdered: order.printsOrdered
      }]));
    const intent = window.beginOrderManagerMove?.(orderNames, patch);
    const touched = typeof patchLocalOrders === 'function'
      ? patchLocalOrders(orderNames, order => {
        if (intent) applyPendingBoardMove(order);
        return patch;
      })
      : new Set(['received', 'toOrder', 'blanks', 'print']);
    if (typeof renderBoardFromLocalState === 'function') {
      await renderBoardFromLocalState(touched);
    } else if (typeof renderBoard === 'function') {
      await renderBoard();
    }
    document.dispatchEvent(new CustomEvent('printmo:order-move-painted', { detail: { orderNames } }));
    try {
      await persist(orderNames);
      if (intent) {
        const settled = window.finishOrderManagerMove(intent, true);
        await renderBoardFromLocalState(settled);
      }
      return true;
    } catch (error) {
      if (intent) {
        const settled = window.finishOrderManagerMove(intent, false);
        settled.forEach(status => touched.add(status));
      } else if (typeof patchLocalOrders === 'function') {
        patchLocalOrders(orderNames, order => snapshots.get(order.name) || {});
      }
      if (typeof renderBoardFromLocalState === 'function') {
        await renderBoardFromLocalState(touched);
      } else if (typeof renderBoard === 'function') {
        await renderBoard();
      }
      showMoveNotice(`${failureLabel}. The latest saved state is shown. ${error?.message || error}`);
      throw error;
    }
  };

  function isOrdered(order) {
    if (isShopifyBoard() && order?.productionStage) {
      return order.productionStage === 'blanks_ordered';
    }
    try {
      if (typeof isBlanksOrdered === 'function') return isBlanksOrdered(order);
    } catch (error) {
      // Fall through to direct field check.
    }
    return Boolean(Number(order?.blanksOrdered || 0));
  }

  function isPrintLineItem(item) {
    try {
      if (typeof isPrintItem === 'function') return isPrintItem(item);
    } catch (error) {
      // Fall through to the local title list.
    }
    return PRINT_TITLE_FALLBACK.has(item?.title);
  }

  function isGarmentLineItem(item) {
    try {
      if (typeof isGarmentItem === 'function') return isGarmentItem(item);
    } catch (error) {
      // Fall through to the local conservative rule.
    }
    return !isPrintLineItem(item) && Boolean(cleanText(item?.sku))
      && cleanText(item?.sku || item?.supplierSku) !== 'PM-ART-BG-REMOVE';
  }

  function orderParts(orderName) {
    const [number, customer = ''] = String(orderName || '').split(' \u2013 ');
    return {
      number: number || String(orderName || ''),
      customer
    };
  }

  function cleanText(value) {
    return String(value ?? '').trim();
  }

  function lineItemPayload(item) {
    return {
      id: item?.id ?? '',
      lineItemId: item?.lineItemId ?? '',
      shopifyLineItemId: item?.shopifyLineItemId ?? '',
      admin_graphql_api_id: item?.admin_graphql_api_id ?? '',
      title: cleanText(item?.title || 'Untitled garment'),
      variantTitle: cleanText(item?.variantTitle),
      sku: cleanText(item?.sku),
      qty: Math.max(0, Number(item?.qty) || 0)
    };
  }

  function orderPayload(order) {
    const parts = orderParts(order?.name);
    const items = (Array.isArray(order?.items) ? order.items : [])
      .filter(item => item && isGarmentLineItem(item) && Number(item.qty) > 0)
      .map(lineItemPayload);

    return {
      orderId: cleanText(order?._gid || order?.id),
      name: cleanText(order?.name),
      orderNumber: parts.number,
      customer: parts.customer,
      receivedAt: cleanText(order?.receivedAt),
      items
    };
  }

  function buildBlanksBatchPayload(orders, shelfByOrder = new Map()) {
    const cleanOrders = (Array.isArray(orders) ? orders : [])
      .map(order => {
        const payload = orderPayload(order);
        const snapshot = shelfByOrder.get(payload.orderId);
        if (snapshot?.lines?.length) {
          if (snapshot.needsReview || snapshot.lines.some(line => line.needsReview))
            throw new Error('A shelf claim needs review before receiving this order.');
          const claimed = new Map(snapshot.lines.map(line => [line.lineItemId, line.claimed]));
          payload.items = payload.items.map(item => ({ ...item,
            qty: Math.max(0, item.qty - (claimed.get(item.id || item.lineItemId || item.shopifyLineItemId) || 0))
          })).filter(item => item.qty > 0);
        }
        return payload;
      })
      .filter(order => order.name && order.items.length > 0);
    const expectedGarments = cleanOrders.reduce((sum, order) => {
      return sum + order.items.reduce((itemSum, item) => itemSum + item.qty, 0);
    }, 0);

    return {
      source: 'mark-in-cart-ordered',
      expectedGarments,
      orders: cleanOrders
    };
  }

  async function saveBatchForOrders(orders, options = {}) {
    if (!window.api || typeof window.api.createBlanksBatch !== 'function') return null;
    const shelfByOrder = new Map();
    if (typeof window.api.getShelfOrder === 'function') {
      for (const order of orders) {
        if (!order?._candidate || order?._provider !== 'shopify' || !order._gid) continue;
        try {
          shelfByOrder.set(order._gid, await window.api.getShelfOrder(order._gid));
        } catch (error) {
          if (error?.status !== 404) throw error;
        }
      }
    }
    options.beforeSave?.();
    const payload = { ...buildBlanksBatchPayload(orders, shelfByOrder), ...options };
    delete payload.beforeSave;
    if (payload.supplierOrderNumber && reviewModel?.trackableReference) {
      payload.supplierOrderNumber = reviewModel.trackableReference(payload.supplierOrderNumber);
      if (!payload.supplierOrderNumber) throw new Error('Enter numeric S&S order numbers separated by commas, or leave blank to link later.');
    }
    if (options.requireAllOrders && payload.orders.length !== orders.length)
      throw new Error('Every selected order must have supplier garments remaining after shelf claims. Review shelf-covered orders in detail.');
    delete payload.requireAllOrders;
    if (!payload.orders.length || !payload.expectedGarments) return null;

    const result = await window.api.createBlanksBatch(payload);
    if (result?.batch?.id) {
      batchDetailsById.set(result.batch.id, result.batch);
      if (result.indexEntry) batchIndex = [result.indexEntry, ...batchIndex.filter(entry => entry.id !== result.batch.id)];
      buildOrderAccounting();
      annotateAccountingCards();
      checkLinkedPurchase(result.batch);
    }
    return result;
  }

  function visibleOrderNames() {
    return new Set(currentOrders().map(order => order?.name).filter(Boolean));
  }

  function batchTouchesVisibleOrders(batch, orderNames = visibleOrderNames()) {
    const names = Array.isArray(batch?.orderNames) ? batch.orderNames : [];
    return names.some(name => orderNames.has(name))
      || (batch.orderIds || []).some(id => currentOrders().some(order => order?._gid === id));
  }

  async function hydrateAccountingForCurrentOrders(options = {}) {
    const { force = false } = options;
    if (!window.api || typeof window.api.listBlanksBatches !== 'function' || typeof window.api.getBlanksBatch !== 'function') return;
    if (accountingHydratePromise && !force) return accountingHydratePromise;

    accountingHydratePromise = (async () => {
      await loadBatchIndex();
      const orderNames = visibleOrderNames();
      const relevant = batchIndex.filter(batch => batchTouchesVisibleOrders(batch, orderNames));

      await Promise.all(relevant.map(async batch => {
        const cached = batchDetailsById.get(batch.id);
        if (!force && cached?.updatedAt && cached.updatedAt === batch.updatedAt) return;
        const data = await window.api.getBlanksBatch(batch.id);
        if (data?.batch?.id) batchDetailsById.set(data.batch.id, data.batch);
      }));

      buildOrderAccounting();
      shipmentChanged();
      annotateAccountingCards();
      window.garmentCosts?.renderDetail();
      renderDetailAccounting(detailAccountingOrderName || currentDetailOrderName());
    })().catch(error => {
      console.warn('Unable to hydrate blanks batch accounting', error);
    }).finally(() => {
      accountingHydratePromise = null;
    });

    return accountingHydratePromise;
  }

  function buildOrderAccounting() {
    orderAccountingByName.clear();
    batchDetailsById.forEach(batch => {
      const batchLabel = batch.label || batch.id;
      const orderSummary = new Map((batch.orders || []).map(order => [order.name, order]));

      (batch.manifest || []).forEach(line => {
        (line.orderLines || []).forEach(orderLine => {
          const orderName = orderLine.orderName;
          if (!orderName) return;
          if (!orderAccountingByName.has(orderName)) {
            const summary = orderSummary.get(orderName) || {};
            orderAccountingByName.set(orderName, {
              orderName,
              expectedGarments: Number(summary.garmentCount) || 0,
              accountedGarments: Number(summary.accountedGarments) || 0,
              missingGarments: Number(summary.missingGarments) || 0,
              fullyAccounted: Boolean(summary.fullyAccounted),
              batches: new Map(),
              lines: []
            });
          }

          const accounting = orderAccountingByName.get(orderName);
          accounting.batches.set(batch.id, batchLabel);
          accounting.lines.push({
            batchId: batch.id,
            batchLabel,
            itemKey: line.itemKey,
            lineId: orderLine.lineId,
            title: orderLine.title || line.title || 'Untitled garment',
            variantTitle: orderLine.variantTitle || line.variantTitle || '',
            sku: orderLine.sku || line.sku || '',
            expectedQty: Number(orderLine.expectedQty) || 0,
            accountedQty: Number(orderLine.accountedQty) || 0,
            allocationPending: line.allocationConfirmed === false
          });
        });
      });
    });

    orderAccountingByName.forEach(accounting => {
      const expected = accounting.lines.reduce((sum, line) => sum + line.expectedQty, 0);
      const accounted = accounting.lines.reduce((sum, line) => sum + line.accountedQty, 0);
      accounting.expectedGarments = expected;
      accounting.accountedGarments = Math.min(expected, accounted);
      accounting.missingGarments = Math.max(0, expected - accounting.accountedGarments);
      accounting.fullyAccounted = expected > 0 && accounting.missingGarments === 0
        && !accounting.lines.some(line => line.allocationPending);
    });
    document.dispatchEvent(new CustomEvent('printmo:blanks-accounting-updated'));
    shipmentChanged();
  }

  function accountingForOrder(orderName) {
    return orderAccountingByName.get(orderName) || null;
  }

  function manifestLineForAccounting(accountingLine) {
    const batch = batchDetailsById.get(accountingLine?.batchId);
    return (batch?.manifest || []).find(line => line.itemKey === accountingLine?.itemKey) || null;
  }

  async function refreshAccountingAfterReceiving(batch) {
    if (batch?.id) {
      const before = batchDetailsById.get(batch.id);
      batchDetailsById.set(batch.id, batch);
      if (activeBatch?.id === batch.id) activeBatch = batch;
      if (before) captureNewlyComplete(before, batch);
    }
    await loadBatchIndex();
    buildOrderAccounting();
    annotateAccountingCards();
    renderDetailAccounting(detailAccountingOrderName || currentDetailOrderName());
    if (isReceiveOverlayOpen() && activeBatch?.id) {
      draftReceived = new Map((activeBatch.manifest || []).map(line => [
        line.itemKey,
        Number(line.receivedQty) || 0
      ]));
      dirty = false;
      renderBatchDetail();
    }
  }

  async function saveInlineReceivingLine(accountingLine, desiredOrderQty, control) {
    const manifestLine = manifestLineForAccounting(accountingLine);
    if (!manifestLine || !window.api || typeof window.api.updateBlanksBatchReceiving !== 'function') {
      throw new Error('The receiving record is not available yet. Refresh batches and try again.');
    }

    const desired = Math.min(
      Math.max(0, parseInt(desiredOrderQty, 10) || 0),
      Math.max(0, Number(accountingLine.expectedQty) || 0)
    );
    const currentForOrder = Math.max(0, Number(accountingLine.accountedQty) || 0);
    const currentForBatch = Math.max(0, Number(manifestLine.receivedQty) || 0);
    const nextForBatch = Math.max(0, currentForBatch + (desired - currentForOrder));
    if (nextForBatch === currentForBatch) return;

    const mutationKey = `${accountingLine.batchId}::${accountingLine.itemKey}`;
    if (inlineReceivingMutations.has(mutationKey)) return inlineReceivingMutations.get(mutationKey);

    control?.classList.add('is-saving');
    control?.querySelectorAll('button, input').forEach(element => { element.disabled = true; });
    const message = control?.querySelector('.inline-accounting-message');
    if (message) {
      message.textContent = 'Saving…';
      message.dataset.tone = 'neutral';
    }

    const mutation = (async () => {
      try {
        const result = await window.api.updateBlanksBatchReceiving(accountingLine.batchId, [{
          itemKey: accountingLine.itemKey,
          receivedQty: nextForBatch
        }]);
        await refreshAccountingAfterReceiving(result?.batch);
      } catch (error) {
        console.error('Unable to update inline garment receiving', error);
        control?.classList.remove('is-saving');
        control?.querySelectorAll('button, input').forEach(element => { element.disabled = false; });
        if (message) {
          message.textContent = `Could not save receiving. ${error?.message || error}`;
          message.dataset.tone = 'error';
          message.setAttribute('role', 'alert');
        }
        throw error;
      } finally {
        inlineReceivingMutations.delete(mutationKey);
      }
    })();
    inlineReceivingMutations.set(mutationKey, mutation);
    return mutation;
  }

  function currentDetailOrderName() {
    try {
      if (detailOrder?.name) return detailOrder.name;
    } catch (error) {
      return '';
    }
    return '';
  }

  function patchRenderBoardForAccounting() {
    try {
      if (typeof renderBoard !== 'function' || renderBoard.__blanksBatchAccountingPatched) return;
      const originalRenderBoard = renderBoard;
      renderBoard = async function patchedRenderBoard(...args) {
        const result = await originalRenderBoard.apply(this, args);
        window.garmentCosts?.refreshBoard();
        if (!args[0]?.useLocalOrders && !result?.deferred) hydrateAccountingForCurrentOrders().catch(error => {
          console.warn('Unable to update blanks accounting after board render', error);
        });
        return result;
      };
      renderBoard.__blanksBatchAccountingPatched = true;
    } catch (error) {
      console.warn('Unable to patch board render for blanks accounting', error);
    }
  }

  function patchRenderStatusColumnForAccounting() {
    try {
      if (
        typeof renderStatusColumn !== 'function'
        || renderStatusColumn.__blanksBatchAccountingPatched
      ) return;
      const originalRenderStatusColumn = renderStatusColumn;
      renderStatusColumn = function patchedRenderStatusColumn(status, ...args) {
        const result = originalRenderStatusColumn.call(this, status, ...args);
        if (status === 'blanks' || status === 'print') annotateAccountingCards();
        if (status === 'blanks') window.garmentCosts?.refreshBoard();
        return result;
      };
      renderStatusColumn.__blanksBatchAccountingPatched = true;
    } catch (error) {
      console.warn('Unable to patch column rendering for blanks accounting', error);
    }
  }

  function patchOpenDetailForAccounting() {
    try {
      if (typeof openDetail !== 'function' || openDetail.__blanksBatchAccountingPatched) return;
      const originalOpenDetail = openDetail;
      openDetail = function patchedOpenDetail(order, ...args) {
        const key = `${order?._provider || 'legacy'}:${order?._gid || order?._orderKey || order?.name || ''}`;
        if (key !== detailReceivingKey) detailReceivingEditing = false;
        detailReceivingKey = key;
        detailAccountingOrderName = order?.name || '';
        const result = originalOpenDetail.call(this, order, ...args);
        window.garmentCosts?.openDetail(order);
        renderDetailAccounting(detailAccountingOrderName);
        hydrateAccountingForCurrentOrders().catch(error => {
          console.warn('Unable to update blanks accounting for detail', error);
        });
        return result;
      };
      openDetail.__blanksBatchAccountingPatched = true;
    } catch (error) {
      console.warn('Unable to patch order detail for blanks accounting', error);
    }
  }

  function annotateAccountingCards() {
    document.querySelectorAll('#col-blanks .card[data-order-id], #col-print .card[data-order-id]').forEach(card => {
      const orderName = card.dataset.orderId;
      const accounting = accountingForOrder(orderName);
      upsertAccountingChip(card, accounting);
      const order = currentOrders().find(item => card.dataset.orderKey
        ? (item?._orderKey || item?._gid || item?.name) === card.dataset.orderKey
        : item?.name === orderName);
      upsertSupplierDeliveryBadge(card, order);
      const pending = card.closest('#col-print') && order && !Number(order.printsStatus || 0);
      upsertPrintsPendingBadge(card, pending);
    });

    document.querySelectorAll('#col-blanks .bundle-card[data-bundle-name], #col-print .bundle-card[data-bundle-name]').forEach(card => {
      const accounting = accountingForBundle(card.dataset.bundleName);
      upsertAccountingChip(card, accounting);
      const pending = Boolean(card.closest('#col-print')) && currentOrders()
        .some(order => order?.bundle === card.dataset.bundleName && !Number(order.printsStatus || 0));
      upsertPrintsPendingBadge(card, pending);
    });
  }

  function attachPurchaseLookup(input, rows, onSelection = () => {}) {
    if (!window.api?.lookupSupplierOrder || !input || !reviewModel?.trackableReference) return;
    const ui = document.createElement('div');
    ui.className = 'supplier-order-lookup';
    const lookup = document.createElement('button');
    lookup.type = 'button';
    lookup.className = 'manual-add-action manual-add-action-secondary';
    lookup.textContent = rows ? 'Find matching orders' : 'Look up order';
    const message = document.createElement('span');
    message.setAttribute('role', 'status');
    ui.append(lookup, message);
    input.closest('label').after(ui);
    let generation = 0;
    let suggested = [];
    const reset = () => {
      generation++;
      for (const box of suggested) box.checked = false;
      if (suggested.length) onSelection();
      suggested = [];
      input.setCustomValidity('');
      message.textContent = '';
      lookup.disabled = false;
    };
    input.addEventListener('input', reset);
    lookup.onclick = async () => {
      if (!isShopifyBoard()) return;
      reset();
      const number = reviewModel.trackableReference(input.value);
      if (!number || number.includes(',')) {
        message.textContent = 'Look up one numeric S&S order number at a time.';
        input.focus();
        return;
      }
      const token = generation;
      const current = () => generation === token && ui.isConnected && number === reviewModel.trackableReference(input.value);
      const options = rows?.() || [];
      const selected = options.map(row => row.input.checked);
      lookup.disabled = true;
      message.textContent = 'Looking up S&S order…';
      try {
        const { item } = await window.api.lookupSupplierOrder(number);
        if (!current()) return;
        if (!item || item.orderNumber !== number) throw new Error('Invalid supplier response');
        if (item.testOrder || ['canceled', 'not_found'].includes(item.state)) {
          message.textContent = item.testOrder ? 'Test order. Enter the actual purchase number.' : supplierStatusLabel(item) + '. Check the order number.';
          input.setCustomValidity(message.textContent);
          return;
        }
        const invoices = item.invoices || [];
        const locations = [...new Set(invoices.map(invoice => invoice.warehouse).filter(Boolean))];
        const description = [supplierStatusLabel(item), item.totalBoxes && `${item.totalBoxes} box${item.totalBoxes === 1 ? '' : 'es'}`,
          locations.join(', ')].filter(Boolean).join(' · ');
        const lines = invoices.flatMap(invoice => (invoice.lines || []).map(line =>
          [invoice.warehouse, line.sku, line.colorName, line.sizeName, line.qtyOrdered && '× ' + line.qtyOrdered].filter(Boolean).join(' · ')));
        message.textContent = description;
        if (lines.length) {
          const details = document.createElement('details');
          const summary = document.createElement('summary');
          summary.textContent = item.linesTruncated ? 'View partial S&S item list' : 'View S&S items';
          details.append(summary);
          for (const text of lines) {
            const row = document.createElement('div');
            row.textContent = text;
            details.append(row);
          }
          message.append(details);
        }
        if (!rows) return;
        const eligible = options.filter(row => row.order?._candidate && row.order._gid && !row.order._historyReadOnly
          && row.order._capabilities?.supplierBatch !== false && !row.order._synthetic);
        const ids = reviewModel.suggestedMembers(item, eligible.map(row => orderPayload(row.order)));
        const matches = eligible.filter(row => ids.includes(row.order._gid));
        // Recheck shelf claims before proposing a full supplier quantity.
        let shelfConflict = false;
        if (matches.length && window.api.getShelfOrder) {
          for (const { order } of matches) {
            if (order._provider !== 'shopify') continue;
            try {
              const shelf = await window.api.getShelfOrder(order._gid);
              if (shelf?.needsReview || shelf?.lines?.some(line => line.needsReview || Number(line.claimed) > 0)) {
                shelfConflict = true;
                break;
              }
            } catch (error) {
              if (error?.status !== 404) { shelfConflict = true; break; }
            }
          }
        }
        if (!current()) return;
        const selectedOther = options.some((row, i) => !row.input.isConnected || row.input.checked !== selected[i] || row.input.checked && !matches.includes(row));
        if (!matches.length || selectedOther || shelfConflict) {
          message.append(' Review the customer orders manually. No selections changed.');
          return;
        }
        suggested = matches.filter(row => !row.input.checked).map(row => row.input);
        for (const box of suggested) box.checked = true;
        onSelection();
        message.append(` ${matches.length} suggested by SKU and quantity. Verify the selection before saving.`);
      } catch {
        if (current()) message.textContent = 'S&S lookup unavailable. Select the orders manually or try again.';
      } finally {
        if (current()) lookup.disabled = false;
      }
    };
    return reset;
  }

  async function suggestConfirmedPurchase(input, rows, onSelection) {
    if (!window.api?.getLatestBatchResult || !rows.some(row => row.order.blanksPo?.length)) return;
    try {
      const report = await window.api.getLatestBatchResult();
      if (!input.isConnected || input.value || rows.some(row => row.input.checked)) return;
      const matching = rows.filter(row => report?.orderResults?.some(result => result.orderId === row.order._gid));
      const reference = reviewModel.confirmedPurchase(report, matching.map(row => row.order));
      if (!reference || batchIndex.some(batch => reference.split(',').some(number =>
        reviewModel.trackableReference(batch.supplierOrderNumber).split(',').includes(number)))) return;
      input.value = reference;
      matching.forEach(row => { row.input.checked = true; });
      input.addEventListener('input', () => {
        matching.forEach(row => { row.input.checked = false; });
        onSelection();
      }, { once: true });
      onSelection();
      return true;
    } catch { /* A saved supplier report is optional. The purchase can still be entered by hand. */ }
  }

  function shipmentChanged() {
    document.dispatchEvent(new CustomEvent('printmo:supplier-status-changed'));
  }

  // A display name is not sufficient evidence of membership in a shipment.
  function supplierShipmentsForOrder(order) {
    const id = order?._gid || order?._orderKey;
    if (!id || !order?._candidate || !isShopifyBoard()) return [];
    return batchIndex.flatMap(entry => {
      const detail = batchDetailsById.get(entry.id);
      const current = detail && detail.updatedAt === entry.updatedAt ? detail : null;
      const member = current?.orders?.find(row => row.orderId === id);
      if (entry.orderIds?.length ? !entry.orderIds.includes(id) : !member) return [];
      let receivedForOrder = null;
      if (member && current?.manifest) {
        const lines = current.manifest.flatMap(line => (line.orderLines || [])
          .filter(part => part.orderId === id)
          .map(part => ({ total: Number(part.expectedQty), received: line.allocationConfirmed === false ? 0 : Number(part.accountedQty) || 0 })));
        const total = lines.reduce((sum, line) => sum + line.total, 0);
        const received = lines.reduce((sum, line) => sum + line.received, 0);
        if (total > 0 && total === Number(member.garmentCount) && received >= 0 && received <= total)
          receivedForOrder = { total, received };
      }
      const breakdown = receivedForOrder && reviewModel?.garmentShipments?.(entry, current, id);
      const garmentShipments = breakdown?.total === receivedForOrder?.total && breakdown ? breakdown : null;
      return [{ ...entry, receivedForOrder, garmentShipments }];
    });
  }

  const supplierChecks = new Map();
  function checkSupplierBatch(id) {
    if (!id || !window.api?.refreshBlanksBatchSupplierStatus)
      return Promise.reject(new Error('S&S updates are unavailable.'));
    if (supplierChecks.has(id)) return supplierChecks.get(id);
    const reference = batchIndex.find(batch => batch.id === id)?.supplierOrderNumber;
    const request = (async () => {
      const data = await window.api.refreshBlanksBatchSupplierStatus(id);
      const current = batchIndex.find(batch => batch.id === id);
      if (current && current.supplierOrderNumber !== reference) return;
      if (!data?.supplierStatus) throw new Error('No current S&S update. Try again later.');
      if (current) current.supplierStatus = data.supplierStatus;
      if (activeBatch?.id === id && activeBatch.supplierOrderNumber === reference) {
        activeBatch.supplierStatus = data.supplierStatus;
        if (isReceiveOverlayOpen()) renderSupplierStatusPanel();
      }
      annotateAccountingCards();
      document.dispatchEvent(new CustomEvent('printmo:blanks-accounting-updated'));
      shipmentChanged();
      if (data.supplierStatus.refreshFailed) throw new Error('S&S could not refresh all shipments. Try again later.');
      return data.supplierStatus;
    })().finally(() => supplierChecks.delete(id));
    supplierChecks.set(id, request);
    return request;
  }

  function checkLinkedPurchase(batch) {
    if (!window.api?.refreshBlanksBatchSupplierStatus || !reviewModel?.trackableReference(batch?.supplierOrderNumber)) return;
    // Tracking failure must never turn a saved purchase into a retry of the purchase itself.
    checkSupplierBatch(batch.id).catch(() => {
      const current = batchIndex.find(entry => entry.id === batch.id);
      if (!current || current.supplierOrderNumber !== batch.supplierOrderNumber) return;
      current.supplierStatus = { state: 'unavailable', ...current.supplierStatus, refreshFailed: true };
      annotateAccountingCards();
      shipmentChanged();
    });
  }

  async function openShipmentBatch(id, order) {
    if (!isShopifyBoard() || order?._historyReadOnly) return;
    if (!await openReceiveOverlay() || !isReceiveOverlayOpen()) return;
    try {
      const existing = supplierShipmentsForOrder(order);
      if (id && order && !existing.some(entry => entry.id === id)) {
        showMoveNotice('This shipment changed. Review the current batch list.');
        return;
      }
      const target = id || (existing.length === 1 && existing[0].id);
      if (target) {
        await openBatchFromList(target);
        if (!activeBatch?.supplierOrderNumber) document.getElementById('blanks-receive-reference-number')?.focus();
      } else if (order?._gid && !existing.length) {
        if (outsideOrderCandidates().some(candidate => candidate._gid === order._gid)) openOutsideOrderForm(order._gid);
        else showMoveNotice('Review existing batch membership before linking this order.');
      }
    } catch {
      showMoveNotice('Unable to open this shipment. Refresh the batch list and try again.');
    }
  }

  function supplierStatusLabel(status, missing) {
    if (status?.refreshFailed && !status.observedAt) return 'Update unavailable';
    const labels = {
      pending: 'Awaiting first check', unavailable: 'Update unavailable', unknown: 'Status unknown', unconfirmed: 'Box unconfirmed',
      picked_up: missing ? 'Picked up · check in' : 'Picked up', processing: 'Preparing at S&S', in_transit: 'In transit',
      out_for_delivery: 'Out for delivery', partially_delivered: 'Partly delivered',
      delivered: missing ? 'Delivered · check in' : 'Delivered',
      pickup_ready: 'Ready for pickup', exception: 'Delivery exception',
      canceled: 'S&S canceled', not_found: 'S&S order not found',
    };
    return labels[status?.state] || '';
  }

  // Presentation reads the same supplier cache as the board. No fetch or write.
  function supplierSummaryForOrder(orderName, order) {
    const matches = order ? supplierShipmentsForOrder(order).filter(batch => batch.supplierStatus)
      : batchIndex.filter(batch => (batch.orderNames || []).includes(orderName) && batch.supplierStatus);
    if (!matches.length) return null;
    const stateFor = batch => batch.garmentShipments?.state || batch.supplierStatus.state;
    const label = batch => supplierStatusLabel({ ...batch.supplierStatus, state: stateFor(batch) }, batch.receivedForOrder
      ? batch.receivedForOrder.received < batch.receivedForOrder.total : Number(batch.missingGarments) > 0);
    if (matches.length > 1) {
      const labels = [...new Set(matches.map(label).filter(Boolean))];
      return { label: `${matches.length} S&S batches · ${labels.join(' / ')}`, multiple: true,
        stale: matches.some(batch => batch.supplierStatus.refreshFailed || batch.supplierStatus.observedAt && Date.now() - Date.parse(batch.supplierStatus.observedAt) > 30 * 60 * 1000) };
    }
    const batch = matches[0];
    const observedAt = batch.supplierStatus.observedAt;
    return { label: label(batch),
      state: stateFor(batch), observedAt,
      stale: Boolean(batch.supplierStatus.refreshFailed || observedAt && Date.now() - Date.parse(observedAt) > 30 * 60 * 1000) };
  }

  function upsertSupplierDeliveryBadge(card, order) {
    const summary = order && supplierSummaryForOrder(order.name, order);
    const label = summary?.label;
    let badge = card.querySelector('.blanks-supplier-delivery');
    if (!label) { badge?.remove(); return; }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'blanks-supplier-delivery';
      (card.querySelector('.production-card-statuses') || card.querySelector('.card-body') || card).appendChild(badge);
    }
    const stale = summary.stale;
    badge.textContent = `S&S: ${label}${stale ? ' · check overdue' : ''}`;
    badge.dataset.state = summary.state || 'pending';
    const checked = summary.observedAt;
    badge.title = checked ? `Checked ${new Date(checked).toLocaleString()}. Carrier delivery does not confirm garment check-in.` : 'Awaiting the next S&S status check';
  }

  function upsertPrintsPendingBadge(card, pending) {
    let badge = card.querySelector('.blanks-prints-pending');
    if (isShopifyBoard()) { badge?.remove(); return; }
    if (pending && !badge) {
      badge = document.createElement('span');
      badge.className = 'blanks-prints-pending';
      (card.querySelector('.production-card-statuses') || card.querySelector('.card-body') || card).appendChild(badge);
    }
    if (badge) {
      if (pending) {
        badge.textContent = 'Prints pending · do not press';
        badge.title = 'Transfer or print materials have not been marked ready';
      } else badge.remove();
    }
  }

  function accountingForBundle(bundleName) {
    const orders = currentOrders().filter(order => order?.bundle === bundleName);
    const entries = orders.map(order => accountingForOrder(order.name)).filter(Boolean);
    if (!entries.length) return null;

    const expectedGarments = entries.reduce((sum, entry) => sum + entry.expectedGarments, 0);
    const accountedGarments = entries.reduce((sum, entry) => sum + entry.accountedGarments, 0);
    const missingGarments = Math.max(0, expectedGarments - accountedGarments);
    return {
      expectedGarments,
      accountedGarments,
      missingGarments,
      fullyAccounted: expectedGarments > 0 && missingGarments === 0 && entries.every(entry => entry.fullyAccounted)
    };
  }

  function upsertAccountingChip(card, accounting) {
    const existing = card.querySelector('.blanks-accounting-chip');
    if (!accounting || !accounting.expectedGarments) {
      existing?.remove();
      card.classList.remove('supplies-accounted', 'supplies-missing');
      return;
    }

    const chip = existing || document.createElement('span');
    chip.className = `blanks-accounting-chip ${accounting.fullyAccounted ? 'is-complete' : 'is-missing'}`;
    chip.textContent = accounting.fullyAccounted
      ? 'Garments accounted'
      : !accounting.missingGarments ? 'Allocation needs review'
      : `Supplies ${accounting.accountedGarments}/${accounting.expectedGarments}`;
    chip.title = accounting.fullyAccounted
      ? 'All garments are accounted for in the S&S batch'
      : !accounting.missingGarments ? 'Confirm the suggested customer-order allocation before moving cards'
      : `${accounting.missingGarments} garment${accounting.missingGarments === 1 ? '' : 's'} still missing`;

    const statusRegion = card.querySelector('.production-card-statuses');
    const body = card.querySelector('.compact-body') || card.querySelector('.card-body') || card;
    const anchor = body.querySelector('.card-status-badge');
    if (!existing) {
      if (statusRegion) statusRegion.appendChild(chip);
      else if (anchor?.nextSibling) body.insertBefore(chip, anchor.nextSibling);
      else if (anchor) body.appendChild(chip);
      else body.insertBefore(chip, body.firstChild);
    }
    card.classList.toggle('supplies-accounted', accounting.fullyAccounted);
    card.classList.toggle('supplies-missing', !accounting.fullyAccounted);
  }

  function renderDetailAccounting(orderName) {
    window.garmentCosts?.renderDetail();
    // Clean up the old standalone panel if it still exists in the DOM.
    const oldPanel = document.getElementById('detail-blanks-accounting-section');
    if (oldPanel) oldPanel.remove();

    detailAccountingOrderName = orderName || detailAccountingOrderName || currentDetailOrderName();
    const accounting = accountingForOrder(detailAccountingOrderName);
    const itemsSection = document.getElementById('detail-items-section');
    if (!itemsSection) return;
    const compact = isShopifyBoard();
    let readOnly = false;
    try { readOnly = Boolean(detailOrder?._historyReadOnly); } catch (_) {}
    const canReceive = Boolean(accounting?.expectedGarments && accounting.batches.size && !readOnly);
    let receivingToggle = document.getElementById('detail-receiving-toggle');
    if (compact && canReceive) {
      if (!receivingToggle) {
        receivingToggle = document.createElement('button');
        receivingToggle.id = 'detail-receiving-toggle';
        receivingToggle.className = 'fullscreen-btn';
        receivingToggle.type = 'button';
        receivingToggle.setAttribute('aria-controls', 'detail-items');
        receivingToggle.onclick = () => {
          detailReceivingEditing = !detailReceivingEditing;
          itemsSection.classList.toggle('is-receiving', detailReceivingEditing);
          itemsSection.querySelectorAll('.detail-accounting-action-row').forEach(row => { row.hidden = !detailReceivingEditing; });
          itemsSection.querySelectorAll('.detail-receipt-status').forEach(status => { status.hidden = detailReceivingEditing; });
          const batchButton = document.getElementById('detail-inline-receive-batch-btn');
          if (batchButton) batchButton.hidden = !detailReceivingEditing;
          receivingToggle.textContent = detailReceivingEditing ? 'Hide receiving' : 'Receive garments';
          receivingToggle.setAttribute('aria-expanded', String(detailReceivingEditing));
          receivingToggle.focus({ preventScroll: true });
        };
        itemsSection.querySelector('.detail-items-header-row')?.append(receivingToggle);
      }
      receivingToggle.textContent = detailReceivingEditing ? 'Hide receiving' : 'Receive garments';
      receivingToggle.setAttribute('aria-expanded', String(detailReceivingEditing));
    } else { receivingToggle?.remove(); detailReceivingEditing = false; }
    itemsSection.classList.toggle('is-receiving', compact && detailReceivingEditing);

    // --- Receive Batch button in the Items in Order header ---
    let receiveBatchBtn = document.getElementById('detail-inline-receive-batch-btn');
    if (!canReceive) {
      if (receiveBatchBtn) receiveBatchBtn.remove();
    } else {
      if (!receiveBatchBtn) {
        receiveBatchBtn = document.createElement('button');
        receiveBatchBtn.id = 'detail-inline-receive-batch-btn';
        receiveBatchBtn.className = 'fullscreen-btn';
        receiveBatchBtn.type = 'button';
        receiveBatchBtn.addEventListener('click', () => {
          openBatchForOrder(detailAccountingOrderName || currentDetailOrderName()).catch(error => {
            console.error('Unable to open accounting batch', error);
            alert(`Could not open batch: ${error?.message || error}`);
          });
        });
      }
      receiveBatchBtn.textContent = accounting.batches.size > 1 ? 'Receive Batches' : 'Receive Batch';
      receiveBatchBtn.hidden = compact && !detailReceivingEditing;
      const h4 = itemsSection.querySelector('h3, h4');
      if (h4 && receiveBatchBtn.parentElement !== h4.parentElement) {
        // Wrap header in a flex row if not already wrapped
        let headerRow = itemsSection.querySelector('.detail-items-header-row');
        if (!headerRow) {
          headerRow = document.createElement('div');
          headerRow.className = 'detail-items-header-row';
          h4.parentNode.insertBefore(headerRow, h4);
          headerRow.appendChild(h4);
        }
        headerRow.appendChild(receiveBatchBtn);
      }
    }

    // --- Compact accounting summary chip under header ---
    let summaryChip = itemsSection.querySelector('.inline-accounting-summary');
    if (!accounting || !accounting.expectedGarments) {
      if (summaryChip) summaryChip.remove();
    } else {
      if (!summaryChip) {
        summaryChip = document.createElement('div');
        summaryChip.className = 'inline-accounting-summary';
        const headerRow = itemsSection.querySelector('.detail-items-header-row') || itemsSection.querySelector('h4');
        if (headerRow?.nextSibling) {
          headerRow.parentNode.insertBefore(summaryChip, headerRow.nextSibling);
        } else {
          itemsSection.insertBefore(summaryChip, itemsSection.querySelector('#detail-items-wrapper'));
        }
      }
      const statusClass = accounting.fullyAccounted ? 'is-complete' : 'is-missing';
      summaryChip.className = `inline-accounting-summary ${statusClass}`;
      summaryChip.textContent = `${accounting.accountedGarments}/${accounting.expectedGarments} supplier garments received${accounting.fullyAccounted ? '' : ` · ${accounting.missingGarments} remaining`}`;
    }

    // --- Add a dedicated receiving action beneath each garment row ---
    const tbody = document.querySelector('#detail-items tbody');
    if (!tbody) return;

    tbody.querySelectorAll('.detail-accounting-action-row').forEach(row => row.remove());
    tbody.querySelectorAll('.detail-receipt-status').forEach(status => status.remove());
    tbody.querySelectorAll('.detail-item-row.has-accounting-action').forEach(row => {
      row.classList.remove('has-accounting-action');
    });

    if (!accounting || !accounting.expectedGarments) return;

    // Build a lookup map from the accounting lines keyed by title + variant
    const accountingByKey = new Map();
    accounting.lines.forEach(line => {
      const key = `${(line.title || '').trim().toLowerCase()}||${(line.sku || '').trim().toLowerCase()}||${(line.variantTitle || '').trim().toLowerCase()}`;
      // Aggregate in case multiple batch lines map to same item
      if (accountingByKey.has(key)) {
        const existing = accountingByKey.get(key);
        existing.accountedQty += line.accountedQty;
        existing.expectedQty += line.expectedQty;
        existing.lines.push(line);
      } else {
        accountingByKey.set(key, {
          accountedQty: line.accountedQty,
          expectedQty: line.expectedQty,
          lines: [line]
        });
      }
    });

    // Keep the order data cells clean. Receiving is a secondary workflow action,
    // so it gets a quiet, full-width sub-row that works at desktop and phone sizes.
    Array.from(tbody.rows).forEach(row => {
      const cells = row.cells;
      if (cells.length < 4) return;
      const title = (cells[1]?.textContent || '').trim().toLowerCase();
      let sku = (cells[2]?.textContent || '').trim().toLowerCase();
      let variant = (cells[3]?.textContent || '').trim().toLowerCase();
      // Normalize dash placeholders to empty (table may show – or - for missing variants)
      if (variant === '–' || variant === '-' || variant === 'no variant') variant = '';
      if (!sku || sku === '-' || sku === 'no sku' || /^\W+$/.test(sku)) sku = '';
      const key = `${title}||${sku}||${variant}`;
      const match = accountingByKey.get(key);
      if (!match) return;

      const complete = match.accountedQty >= match.expectedQty;
      if (compact) {
        const receipt = document.createElement('span');
        receipt.className = 'detail-receipt-status';
        receipt.hidden = detailReceivingEditing;
        receipt.textContent = `${match.accountedQty}/${match.expectedQty} received`;
        cells[3].append(receipt);
      }
      if (readOnly) return;
      const actionRow = document.createElement('tr');
      actionRow.className = `detail-accounting-action-row ${complete ? 'is-complete' : 'is-missing'}`;
      actionRow.hidden = compact && !detailReceivingEditing;
      const actionCell = document.createElement('td');
      actionCell.colSpan = cells.length;

      const control = document.createElement('div');
      control.className = `inline-accounting-control ${complete ? 'is-complete' : 'is-missing'}`;

      const label = document.createElement('span');
      label.className = 'inline-accounting-label';
      label.textContent = 'Garment receiving';

      const result = document.createElement('span');
      result.className = 'inline-accounting-result';
      const status = document.createElement('span');
      status.className = 'inline-accounting-status';
      status.textContent = `${match.accountedQty}/${match.expectedQty} received`;
      result.appendChild(status);

      if (match.lines.length === 1) {
        const [line] = match.lines;
        const stepper = document.createElement('span');
        stepper.className = 'inline-accounting-stepper';
        const decrement = document.createElement('button');
        decrement.type = 'button';
        decrement.textContent = '−';
        decrement.setAttribute('aria-label', `Decrease received count for ${title}, ${variant}, ${sku}`);
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '0';
        input.max = String(match.expectedQty);
        input.inputMode = 'numeric';
        input.value = String(match.accountedQty);
        input.setAttribute('aria-label', `Received quantity for ${title}, ${variant}, ${sku}`);
        const increment = document.createElement('button');
        increment.type = 'button';
        increment.textContent = '+';
        increment.setAttribute('aria-label', `Increase received count for ${title}, ${variant}, ${sku}`);
        const save = document.createElement('button');
        save.type = 'button';
        save.className = 'inline-accounting-save';
        save.textContent = 'Save';

        const commit = value => {
          saveInlineReceivingLine(line, value, control).catch(() => {});
        };
        decrement.addEventListener('click', () => commit(Math.max(0, (parseInt(input.value, 10) || 0) - 1)));
        increment.addEventListener('click', () => commit(Math.min(match.expectedQty, (parseInt(input.value, 10) || 0) + 1)));
        save.addEventListener('click', () => commit(input.value));
        input.addEventListener('keydown', event => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          commit(input.value);
        });
        stepper.append(decrement, input, increment, save);
        result.appendChild(stepper);
      } else {
        const manage = document.createElement('button');
        manage.type = 'button';
        manage.className = 'inline-accounting-manage';
        manage.textContent = 'Manage batches';
        manage.addEventListener('click', () => {
          openBatchForOrder(detailAccountingOrderName || currentDetailOrderName()).catch(error => {
            console.error('Unable to open garment receiving records', error);
          });
        });
        result.appendChild(manage);
      }

      const message = document.createElement('span');
      message.className = 'inline-accounting-message';
      message.setAttribute('aria-live', 'polite');
      control.append(label, result, message);
      actionCell.appendChild(control);
      actionRow.appendChild(actionCell);
      row.classList.add('has-accounting-action');
      row.insertAdjacentElement('afterend', actionRow);
    });
  }

  async function openBatchForAccountingLine(orderName, line) {
    if (!line?.batchId) return openBatchForOrder(orderName);
    await openReceiveOverlay();
    await openBatchFromList(line.batchId);
    window.requestAnimationFrame(() => {
      const target = document.querySelector(`.blanks-receive-line[data-item-key="${cssEscape(line.itemKey)}"]`);
      target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      target?.querySelector('[data-receive-input]')?.focus({ preventScroll: true });
    });
  }

  async function openBatchForOrder(orderName) {
    const accounting = accountingForOrder(orderName);
    if (!accounting || !accounting.batches.size) return;
    if (accounting.batches.size > 1) {
      await openReceiveOverlay();
      return;
    }
    const [batchId] = accounting.batches.keys();
    await openReceiveOverlay();
    await openBatchFromList(batchId);
  }

  function statusLabel(status, blanksOrdered = null) {
    if (status === 'received') return 'Pipeline';
    if (status === 'toOrder') return 'Create Blanks Order';
    if (status === 'print') return 'Ready To Print';
    if (status === 'blanks') return Number(blanksOrdered) ? 'Blanks Ordered' : 'In S&S Cart';
    return 'this stage';
  }

  function movePatchForDropTarget(status, options = {}) {
    const patch = { status };
    if (status === 'blanks') {
      const forced = Object.prototype.hasOwnProperty.call(options, 'blanksOrdered')
        ? options.blanksOrdered
        : (typeof blanksOrderedValueForActiveView === 'function' ? blanksOrderedValueForActiveView() : 0);
      patch.blanksOrdered = forced ? 1 : 0;
    }
    if (status === 'received' || status === 'toOrder') {
      patch.blanksOrdered = 0;
    }
    return patch;
  }

  function orderNamesFromDragId(dragId) {
    const id = String(dragId || '');
    if (!id) return [];
    if (id.startsWith('bundle:')) {
      const bundleName = id.slice(7);
      return currentOrders()
        .filter(order => order?.bundle === bundleName)
        .map(order => order.name)
        .filter(Boolean);
    }
    return [id];
  }

  async function batchRefsForOrders(orderNames) {
    await hydrateAccountingForCurrentOrders();
    const refs = new Map();
    orderNames.forEach(orderName => {
      const accounting = accountingForOrder(orderName);
      accounting?.batches?.forEach((label, id) => {
        refs.set(id, { id, label: label || id });
      });
    });
    return Array.from(refs.values());
  }

  function moveTouchesBatchMembership(status, patch, batchRefs) {
    if (!batchRefs.length) return false;
    if (status === 'received' || status === 'toOrder') return true;
    if (status === 'blanks' && Number(patch.blanksOrdered) === 0) return true;
    return false;
  }

  async function handleBatchAwareDrop(dragId, status, options = {}) {
    const orderNames = orderNamesFromDragId(dragId);
    if (!orderNames.length) {
      console.warn('Drop ignored: no order ID present');
      document.dispatchEvent(new CustomEvent('printmo:drop-finished', { detail: { orderNames, dragId } }));
      return;
    }

    if (typeof markActiveDragDropAccepted === 'function') markActiveDragDropAccepted();

    try {
      if (options.activateBlanksView && typeof setActiveBlanksView === 'function') {
        setActiveBlanksView(options.activateBlanksView, { render: false });
      }

      const patch = movePatchForDropTarget(status, options);
      // Only these destinations can require changing an existing membership.
      // Production/Ordered moves must not await unrelated supplier accounting.
      const mayCorrectBatch = status === 'received' || status === 'toOrder'
        || (status === 'blanks' && Number(patch.blanksOrdered) === 0);
      let batchRefs = [];
      if (mayCorrectBatch) {
        window.setOrderManagerMoveChecking?.(orderNames, true);
        try { batchRefs = await batchRefsForOrders(orderNames); }
        finally { window.setOrderManagerMoveChecking?.(orderNames, false); }
      }
      let batchChoice = 'keep';

      if (moveTouchesBatchMembership(status, patch, batchRefs)) {
        batchChoice = await resolveBatchCorrection({
          orderNames,
          batchRefs,
          targetLabel: statusLabel(status, patch.blanksOrdered)
        });
        if (batchChoice === 'cancel') return;
      }

      const moved = await applyBatchAwareOrderMove(orderNames, status, patch);
      if (!moved) return;

      if (batchChoice === 'remove') {
        await removeOrderNamesFromBatchRefs(orderNames, batchRefs);
      }
    } finally {
      document.dispatchEvent(new CustomEvent('printmo:drop-finished', { detail: { orderNames, dragId } }));
    }
  }

  async function applyBatchAwareOrderMove(orderNames, status, patch) {
    if (typeof applyOptimisticOrderUpdate !== 'function') {
      await persistOrderMove(orderNames, status, patch);
      if (typeof renderBoard === 'function') await renderBoard();
      return true;
    }

    return applyOptimisticOrderUpdate(
      orderNames,
      patch,
      names => persistOrderMove(names, status, patch),
      'Could not move order'
    );
  }

  async function persistOrderMove(orderNames, status, patch) {
    if (isShopifyBoard() && typeof window.api.updateBoardMove === 'function') {
      const results = await Promise.allSettled(orderNames.map(orderName => {
        return window.api.updateBoardMove(orderName, { ...patch, status });
      }));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      return;
    }
    await Promise.all(orderNames.map(orderName => window.api.updateStatus(orderName, status)));
    if (Object.prototype.hasOwnProperty.call(patch, 'blanksOrdered')) {
      if (typeof updateBlanksOrderedForOrders === 'function') {
        await updateBlanksOrderedForOrders(orderNames, Number(patch.blanksOrdered) === 1);
      } else {
        await Promise.all(orderNames.map(orderName => {
          return window.api.updateReady({ name: orderName, blanksOrdered: Number(patch.blanksOrdered) === 1 ? 1 : 0 });
        }));
      }
    }
  }

  async function removeOrderNamesFromBatchRefs(orderNames, batchRefs) {
    if (!batchRefs.length || !window.api || typeof window.api.removeOrdersFromBlanksBatch !== 'function') return;
    const results = await Promise.all(batchRefs.map(batchRef => {
      return window.api.removeOrdersFromBlanksBatch(batchRef.id, orderNames);
    }));

    results.forEach(result => {
      if (result?.batch?.id) {
        batchDetailsById.set(result.batch.id, result.batch);
        if (activeBatch?.id === result.batch.id) activeBatch = result.batch;
      }
    });

    await loadBatchIndex();
    buildOrderAccounting();
    annotateAccountingCards();
    renderDetailAccounting(detailAccountingOrderName || currentDetailOrderName());
    if (isReceiveOverlayOpen()) {
      if (activeBatch?.id) renderBatchDetail();
      else renderBatchList();
    }
  }

  function ensureBatchCorrectionResolver() {
    let overlay = document.getElementById('batch-correction-overlay');
    if (overlay) return overlay;

    overlay = document.createElement('div');
    overlay.id = 'batch-correction-overlay';
    overlay.className = 'batch-correction-overlay hidden';
    overlay.innerHTML = `
      <div class="batch-correction-dialog" role="dialog" aria-modal="true" aria-labelledby="batch-correction-title">
        <h2 id="batch-correction-title">Move Batch Order</h2>
        <p id="batch-correction-copy"></p>
        <div id="batch-correction-batches" class="batch-correction-batches"></div>
        <div class="batch-correction-actions">
          <button class="batch-correction-primary" type="button" data-batch-choice="remove">Remove From Batch &amp; Move</button>
          <button type="button" data-batch-choice="keep">Move Only</button>
          <button type="button" data-batch-choice="cancel">Cancel</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    return overlay;
  }

  function resolveBatchCorrection({ orderNames, batchRefs, targetLabel }) {
    const overlay = ensureBatchCorrectionResolver();
    const title = overlay.querySelector('#batch-correction-title');
    const copy = overlay.querySelector('#batch-correction-copy');
    const batches = overlay.querySelector('#batch-correction-batches');
    const count = orderNames.length;
    const batchText = batchRefs.map(batchRef => batchRef.label).join(', ');

    if (title) title.textContent = `Move ${count === 1 ? 'Order' : `${count} Orders`} To ${targetLabel}`;
    if (copy) {
      copy.textContent = `${count === 1 ? 'This order is' : 'These orders are'} already part of ${batchText}. Choose what should happen to the saved S&S batch before the card moves.`;
    }
    if (batches) {
      batches.textContent = batchText;
    }

    overlay.classList.remove('hidden');

    return new Promise(resolve => {
      const finish = choice => {
        overlay.classList.add('hidden');
        overlay.removeEventListener('click', onOverlayClick);
        document.removeEventListener('keyup', onKey);
        overlay.querySelectorAll('[data-batch-choice]').forEach(button => {
          button.removeEventListener('click', onChoice);
        });
        resolve(choice);
      };
      const onChoice = event => finish(event.currentTarget.dataset.batchChoice || 'cancel');
      const onOverlayClick = event => {
        if (event.target === overlay) finish('cancel');
      };
      const onKey = event => {
        if (event.key === 'Escape') finish('cancel');
      };

      overlay.querySelectorAll('[data-batch-choice]').forEach(button => {
        button.addEventListener('click', onChoice);
      });
      overlay.addEventListener('click', onOverlayClick);
      document.addEventListener('keyup', onKey);
      requestAnimationFrame(() => {
        overlay.querySelector('[data-batch-choice="remove"]')?.focus();
      });
    });
  }

  function patchDropZonesForBatchCorrections() {
    try {
      if (typeof makeDropZone !== 'function' || makeDropZone.__blanksBatchCorrectionsPatched) return true;

      makeDropZone = function patchedBatchAwareDropZone(el, status) {
        if (!el) return;
        el.addEventListener('dragover', event => {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          if (el.classList.contains('drag-area')) el.classList.add('over');
        });
        el.addEventListener('dragleave', () => {
          el.classList.remove('over');
        });
        el.addEventListener('drop', async event => {
          event.preventDefault();
          el.classList.remove('over');
          document.body.classList.remove('dragging-cursor');
          document.querySelectorAll('.dragging').forEach(card => card.classList.remove('dragging'));
          const dragId = event.dataTransfer.getData('text/plain');
          try {
            await handleBatchAwareDrop(dragId, status);
          } catch (error) {
            console.error('Unable to move order', error);
            if (isShopifyBoard()) showMoveNotice(`Could not move order. ${error?.message || error}`);
            else alert(`Could not move order: ${error?.message || error}`);
          }
        });
      };
      makeDropZone.__blanksBatchCorrectionsPatched = true;
      return true;
    } catch (error) {
      console.warn('Unable to patch drop zones for batch corrections', error);
      return false;
    }
  }

  function setupBlanksTabDropTargets() {
    [
      { id: 'blanks-view-cart', blanksOrdered: 0, view: 'cart' },
      { id: 'blanks-view-ordered', blanksOrdered: 1, view: 'ordered' }
    ].forEach(target => {
      const button = document.getElementById(target.id);
      if (!button || button.dataset.batchDropReady === '1') return;
      button.dataset.batchDropReady = '1';
      button.addEventListener('click', () => window.setActiveBlanksView(target.view));
      button.addEventListener('keydown', event => {
        if (!isShopifyBoard() || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
        event.preventDefault();
        const next = target.view === 'cart' ? 'ordered' : 'cart';
        window.setActiveBlanksView(next);
        document.getElementById(next === 'cart' ? 'blanks-view-cart' : 'blanks-view-ordered')?.focus();
      });
      button.addEventListener('dragover', event => {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        button.classList.add('drag-over');
      });
      button.addEventListener('dragleave', () => {
        button.classList.remove('drag-over');
      });
      button.addEventListener('drop', async event => {
        event.preventDefault();
        button.classList.remove('drag-over');
        document.body.classList.remove('dragging-cursor');
        document.querySelectorAll('.dragging').forEach(card => card.classList.remove('dragging'));
        const dragId = event.dataTransfer.getData('text/plain');
        try {
          await handleBatchAwareDrop(dragId, 'blanks', {
            blanksOrdered: target.blanksOrdered,
            activateBlanksView: target.view
          });
        } catch (error) {
          console.error('Unable to move order to blanks view', error);
          if (isShopifyBoard()) showMoveNotice(`Could not move order. ${error?.message || error}`);
          else alert(`Could not move order: ${error?.message || error}`);
        }
      });
    });
  }

  function ensureReceiveButton() {
    const actions = document.querySelector('#blanks-section .section-actions');
    if (!actions || document.getElementById('blanks-receive-batches-btn')) return;

    const button = document.createElement('button');
    button.id = 'blanks-receive-batches-btn';
    button.className = 'fullscreen-btn blanks-receive-batches-btn';
    button.type = 'button';
    button.textContent = 'Apparel batches';
    button.addEventListener('click', openReceiveOverlay);
    actions.insertBefore(button, actions.firstChild);
  }

  function ensureReceiveOverlay() {
    if (document.getElementById('blanks-receive-overlay')) return;

    const overlay = document.createElement('div');
    overlay.id = 'blanks-receive-overlay';
    overlay.className = 'manual-add-overlay blanks-receive-overlay hidden';
    overlay.setAttribute('role', 'presentation');
    overlay.innerHTML = `
      <div class="manual-add-dialog blanks-receive-dialog" role="dialog" aria-modal="true" aria-labelledby="blanks-receive-title">
        <header class="manual-add-header">
          <div class="manual-add-heading">
            <span id="blanks-receive-eyebrow" class="manual-add-eyebrow">S&amp;S Batches</span>
            <h2 id="blanks-receive-title">Receive Batches</h2>
          </div>
          <button id="blanks-receive-close" class="manual-add-close" type="button">Close</button>
        </header>
        <section class="manual-add-stats" aria-label="Batch receiving progress">
          <div class="manual-add-stat">
            <span id="blanks-receive-stat-expected" class="manual-add-stat-value">0</span>
            <span class="manual-add-stat-label">Expected</span>
          </div>
          <div class="manual-add-stat">
            <span id="blanks-receive-stat-received" class="manual-add-stat-value">0</span>
            <span class="manual-add-stat-label">Received</span>
          </div>
          <div class="manual-add-stat">
            <span id="blanks-receive-stat-missing" class="manual-add-stat-value">0</span>
            <span class="manual-add-stat-label">Missing</span>
          </div>
        </section>
        <div class="manual-add-progress" aria-hidden="true">
          <div id="blanks-receive-progress-bar" class="manual-add-progress-bar"></div>
        </div>
        <div class="manual-add-actions blanks-receive-actions">
          <button id="blanks-receive-back" class="manual-add-action manual-add-action-secondary hidden" type="button">Back</button>
          <button id="blanks-receive-refresh" class="manual-add-action" type="button">Refresh</button>
          <button id="blanks-receive-create" class="manual-add-action" type="button">Add outside S&amp;S order</button>
          <button id="blanks-receive-add-cart" class="manual-add-action hidden" type="button">Add Orders</button>
          <button id="blanks-receive-mark-all" class="manual-add-action hidden" type="button" title="Use only when this delivery contains every outstanding garment in the receiving record">Mark remaining In hand</button>
          <button id="blanks-receive-save" class="manual-add-action blanks-receive-save hidden" type="button" disabled>Save Receiving</button>
        </div>
        <section id="blanks-receive-lookup" class="blanks-receive-lookup" aria-label="Find a shipment">
          <label for="blanks-receive-search">Find by S&amp;S order, invoice, PO or tracking number</label>
          <input id="blanks-receive-search" type="search" autocomplete="off" placeholder="Enter shipment number">
          <label class="blanks-receive-attention-toggle"><input id="blanks-receive-attention-only" type="checkbox"> <span id="blanks-receive-attention-label">Needs receiving attention</span></label>
          <span id="blanks-receive-results" role="status" aria-live="polite"></span>
        </section>
        <section id="blanks-receive-create-panel" class="blanks-receive-order-picker" hidden aria-labelledby="blanks-receive-create-title">
          <h3 id="blanks-receive-create-title">Outside S&amp;S purchase</h3>
          <p>Link a purchase made outside Order Manager to customer orders already on the board. This does not place another supplier order.</p>
          <label>Batch name (optional) <input id="blanks-receive-create-label" type="text" maxlength="120" placeholder="Automatic name if blank"></label>
          <label>Ordered date <input id="blanks-receive-create-date" type="date" required></label>
          <label>S&amp;S order number(s) <input id="blanks-receive-create-number" type="text" maxlength="80" autocomplete="off" placeholder="Separate multiple numbers with commas"></label>
          <label>Print-MO PO (optional) <input id="blanks-receive-create-po" type="text" maxlength="80"></label>
          <label>Tracking number (optional) <input id="blanks-receive-create-tracking" type="text" maxlength="120"></label>
          <div id="blanks-receive-create-options" class="blanks-receive-order-options"></div>
          <div class="blanks-receive-order-picker-actions">
            <span id="blanks-receive-create-message" class="blanks-receive-order-picker-message" aria-live="polite"></span>
            <button id="blanks-receive-create-cancel" class="manual-add-action manual-add-action-secondary" type="button">Cancel</button>
            <button id="blanks-receive-create-confirm" class="manual-add-action" type="button">Create receiving record</button>
          </div>
        </section>
        <section id="blanks-receive-reference" class="blanks-receive-order-picker" hidden aria-label="Batch details">
          <label>Batch name <input id="blanks-receive-reference-label" type="text" maxlength="120"></label>
          <label>Ordered date <input id="blanks-receive-reference-date" type="date" required></label>
          <label>S&amp;S order number(s) <input id="blanks-receive-reference-number" type="text" maxlength="80" placeholder="Separate multiple numbers with commas"></label>
          <label>Print-MO PO (optional) <input id="blanks-receive-reference-po" type="text" maxlength="80"></label>
          <label>Tracking number (optional) <input id="blanks-receive-reference-tracking" type="text" maxlength="120"></label>
          <div class="blanks-receive-order-picker-actions">
            <span id="blanks-receive-reference-message" class="blanks-receive-order-picker-message" aria-live="polite"></span>
            <button id="blanks-receive-reference-save" class="manual-add-action" type="button">Save reference</button>
          </div>
        </section>
        <section id="blanks-receive-supplier-status" class="blanks-receive-order-picker" hidden aria-live="polite"></section>
        <section id="blanks-receive-ready" class="blanks-receive-order-picker" hidden aria-label="Newly ready orders">
          <h3>Newly complete after check-in</h3>
          <div id="blanks-receive-ready-list"></div>
          <div class="blanks-receive-order-picker-actions">
            <button id="blanks-receive-ready-review" class="manual-add-action manual-add-action-secondary" type="button">Review</button>
            <button id="blanks-receive-ready-move" class="manual-add-action" type="button">Move all newly complete</button>
          </div>
        </section>
        <section id="blanks-receive-order-picker" class="blanks-receive-order-picker" hidden aria-labelledby="blanks-receive-order-picker-title">
          <div>
            <h3 id="blanks-receive-order-picker-title">Add or move orders</h3>
            <p>Select only the orders that belong in this batch. Orders already in another batch will be moved here.</p>
          </div>
          <div id="blanks-receive-order-options" class="blanks-receive-order-options"></div>
          <div class="blanks-receive-order-picker-actions">
            <span id="blanks-receive-order-picker-message" class="blanks-receive-order-picker-message" aria-live="polite"></span>
            <button id="blanks-receive-order-cancel" class="manual-add-action manual-add-action-secondary" type="button">Cancel</button>
            <button id="blanks-receive-order-confirm" class="manual-add-action" type="button" disabled>Add selected</button>
          </div>
        </section>
        <div class="manual-add-body">
          <section id="blanks-receive-allocation-review" class="blanks-receive-order-picker" hidden aria-label="Confirm fully received allocations">
            <h3>Fully received shared lines</h3>
            <p>Confirm after counting and sorting the usable garments for each order. Short lines stay in individual review.</p>
            <button id="blanks-receive-confirm-full" class="manual-add-action" type="button">Confirm all full lines</button>
            <p id="blanks-receive-allocation-feedback" tabindex="-1" role="status" aria-live="polite"></p>
          </section>
          <div id="blanks-receive-list" class="blanks-receive-list"></div>
          <div id="blanks-receive-empty" class="manual-add-empty" hidden>
            <strong>No S&amp;S batches yet</strong>
            <span>Mark an S&amp;S cart ordered or link a purchase made outside Order Manager.</span>
            <button id="blanks-receive-clear-filters" class="manual-add-action" type="button" hidden>Clear filters</button>
          </div>
        </div>
      </div>
    `;

    overlay.addEventListener('click', event => {
      if (event.target === overlay) closeReceiveOverlay();
    });
    overlay.querySelector('#blanks-receive-close')?.addEventListener('click', closeReceiveOverlay);
    overlay.querySelector('#blanks-receive-back')?.addEventListener('click', showBatchList);
    overlay.querySelector('#blanks-receive-refresh')?.addEventListener('click', refreshReceiveOverlay);
    overlay.querySelector('#blanks-receive-supplier-status')?.addEventListener('click', event => {
      if (event.target.closest('[data-check-ss-status]')) checkSupplierStatusNow();
    });
    overlay.querySelector('#blanks-receive-create')?.addEventListener('click', openOutsideOrderForm);
    overlay.querySelector('#blanks-receive-create-cancel')?.addEventListener('click', closeOutsideOrderForm);
    overlay.querySelector('#blanks-receive-create-confirm')?.addEventListener('click', createOutsideOrder);
    overlay.querySelector('#blanks-receive-reference-save')?.addEventListener('click', saveBatchReference);
    overlay.querySelector('#blanks-receive-ready-review')?.addEventListener('click', reviewNewlyComplete);
    overlay.querySelector('#blanks-receive-ready-move')?.addEventListener('click', moveNewlyComplete);
    overlay.querySelector('#blanks-receive-search')?.addEventListener('input', event => {
      receiveSearch = event.target.value.trim().toLowerCase();
      renderBatchList();
    });
    overlay.querySelector('#blanks-receive-attention-only')?.addEventListener('change', event => {
      receiveAttentionOnly = event.target.checked;
      renderBatchList();
    });
    overlay.querySelector('#blanks-receive-clear-filters')?.addEventListener('click', () => {
      receiveSearch = ''; receiveAttentionOnly = false;
      document.getElementById('blanks-receive-search').value = '';
      document.getElementById('blanks-receive-attention-only').checked = false;
      renderBatchList(); document.getElementById('blanks-receive-search').focus();
    });
    overlay.querySelector('#blanks-receive-confirm-full')?.addEventListener('click', () => {
      confirmFullAllocations().catch(error => console.error('Allocation confirmation failed', error));
    });
    overlay.querySelector('#blanks-receive-add-cart')?.addEventListener('click', openOrderPicker);
    overlay.querySelector('#blanks-receive-order-cancel')?.addEventListener('click', closeOrderPicker);
    overlay.querySelector('#blanks-receive-order-confirm')?.addEventListener('click', assignSelectedOrdersToActiveBatch);
    overlay.querySelector('#blanks-receive-order-options')?.addEventListener('change', syncOrderPickerSelection);
    overlay.querySelector('#blanks-receive-mark-all')?.addEventListener('click', receiveAllInHand);
    overlay.querySelector('#blanks-receive-save')?.addEventListener('click', saveReceiving);
    overlay.addEventListener('click', handleReceiveClick);
    overlay.addEventListener('input', handleReceiveInput);
    // Keep the shop-floor tasks in the scroll owner; shipment metadata follows the manifest.
    const body = overlay.querySelector('.manual-add-body');
    body.prepend(overlay.querySelector('#blanks-receive-ready'));
    body.append(overlay.querySelector('#blanks-receive-reference'), overlay.querySelector('#blanks-receive-supplier-status'));
    document.addEventListener('keyup', event => {
      if (event.key === 'Escape' && isReceiveOverlayOpen()) closeReceiveOverlay();
    });

    document.body.appendChild(overlay);
    attachPurchaseLookup(overlay.querySelector('#blanks-receive-create-number'), () =>
      Array.from(overlay.querySelectorAll('#blanks-receive-create-options input[data-order-index]'),
        input => ({ input, order: outsideOrderSelection[Number(input.dataset.orderIndex)] })));
    attachPurchaseLookup(overlay.querySelector('#blanks-receive-reference-number'));
  }

  function isReceiveOverlayOpen() {
    const overlay = document.getElementById('blanks-receive-overlay');
    return Boolean(overlay && !overlay.classList.contains('hidden'));
  }

  function outsideOrderCandidates() {
    const assigned = new Set(batchIndex.flatMap(batch => batch.orderIds || []));
    const assignedNames = new Set(batchIndex.flatMap(batch => batch.orderNames || []));
    return currentOrders().filter(order => {
      if (!['received', 'toOrder', 'blanks'].includes(order?.status || 'received')) return false;
      const payload = orderPayload(order);
      return payload.items.length > 0 && !assigned.has(payload.orderId) && !assignedNames.has(payload.name);
    });
  }

  function closeOutsideOrderForm() {
    document.getElementById('blanks-receive-create-panel').hidden = true;
    const input = document.getElementById('blanks-receive-create-number');
    input.value = '';
    input.dispatchEvent(new Event('input'));
    document.getElementById('blanks-receive-create-message').textContent = '';
    for (const field of ['label', 'po', 'tracking']) document.getElementById('blanks-receive-create-' + field).value = '';
    outsideOrderSelection = [];
  }

  function openOutsideOrderForm(preselectedId = '') {
    document.getElementById('blanks-receive-create-date').value = window.materialBatchUi?.today() || new Date().toISOString().slice(0,10);
    closeOrderPicker({ focus: false });
    const panel = document.getElementById('blanks-receive-create-panel');
    const options = document.getElementById('blanks-receive-create-options');
    const candidates = outsideOrderCandidates();
    outsideOrderSelection = candidates;
    options.replaceChildren();
    candidates.forEach((order, index) => {
      const label = document.createElement('label');
      label.className = 'blanks-receive-order-option';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.orderIndex = String(index);
      checkbox.checked = Boolean(preselectedId && order._gid === preselectedId);
      const name = document.createElement('span');
      name.textContent = `${order.name} · ${order.status === 'blanks' ? 'Supplies' : 'On board'}`;
      label.append(checkbox, name);
      options.appendChild(label);
    });
    if (!candidates.length) {
      const message = document.createElement('p');
      message.textContent = 'No unlinked customer orders with garments are available.';
      options.appendChild(message);
    }
    panel.hidden = false;
    document.getElementById('blanks-receive-create-number')?.focus();
  }

  async function createOutsideOrder() {
    const input = document.getElementById('blanks-receive-create-number');
    if (!input.reportValidity()) return;
    const number = reviewModel.trackableReference(input.value);
    const message = document.getElementById('blanks-receive-create-message');
    const button = document.getElementById('blanks-receive-create-confirm');
    const current = outsideOrderCandidates();
    const checked = Array.from(document.querySelectorAll('#blanks-receive-create-options input:checked'));
    const selected = checked
      .map(input => outsideOrderSelection[Number(input.dataset.orderIndex)])
      .map(snapshot => current.find(order => snapshot?._gid
        ? order?._gid === snapshot._gid : order?.name === snapshot?.name))
      .filter(Boolean);
    if (!number || !checked.length) {
      message.textContent = 'Enter numeric S&S order numbers separated by commas and select at least one customer order.';
      return;
    }
    if (selected.length !== checked.length) {
      message.textContent = 'The board changed. Reopen this form and select the orders again.';
      return;
    }
    button.disabled = true;
    message.textContent = 'Saving receiving record…';
    try {
      const result = await saveBatchForOrders(selected, {
        source: 'outside-order', requireAllOrders: true,
        label: document.getElementById('blanks-receive-create-label').value.trim(),
        orderedDate: document.getElementById('blanks-receive-create-date').value,
        supplierOrderNumber: number,
        purchaseOrderNumber: document.getElementById('blanks-receive-create-po')?.value.trim() || '',
        trackingNumber: document.getElementById('blanks-receive-create-tracking')?.value.trim() || ''
      });
      if (!result?.batch) throw new Error('Selected orders have no supplier garments to receive.');
      closeOutsideOrderForm();
      await loadBatchIndex();
      const names = selected.map(order => order.name).filter(Boolean);
      try {
        for (const name of names) {
          const moved = await applyBatchAwareOrderMove([name], 'blanks', { blanksOrdered: 1 });
          if (!moved) throw new Error(`${name} could not be marked ordered`);
        }
      } catch (error) {
        showMoveNotice(`Receiving record saved, but a card could not be moved: ${error?.message || error}`);
      }
      await loadBatch(result.batch.id);
      renderBatchDetail();
    } catch (error) {
      message.textContent = `Could not create receiving record. ${error?.message || error}`;
      message.setAttribute('role', 'alert');
    } finally {
      button.disabled = false;
    }
  }

  async function saveBatchReference() {
    if (!activeBatch?.id) return;
    const referenceInput = document.getElementById('blanks-receive-reference-number');
    if (!referenceInput.reportValidity()) return;
    const message = document.getElementById('blanks-receive-reference-message');
    const raw = referenceInput.value.trim();
    if (raw !== activeBatch.supplierOrderNumber && !reviewModel.trackableReference(raw)) {
      message.textContent = 'Enter numeric S&S order numbers separated by commas.';
      referenceInput.focus();
      return;
    }
    const button = document.getElementById('blanks-receive-reference-save');
    button.disabled = true;
    message.textContent = 'Saving…';
    try {
      const result = await window.api.updateBlanksBatchReference(activeBatch.id, {
        label: document.getElementById('blanks-receive-reference-label').value.trim(),
        orderedDate: document.getElementById('blanks-receive-reference-date').value,
        expectedUpdatedAt: activeBatch.updatedAt,
        supplierOrderNumber: reviewModel.trackableReference(referenceInput.value) || referenceInput.value.trim(),
        purchaseOrderNumber: document.getElementById('blanks-receive-reference-po').value.trim(),
        trackingNumber: document.getElementById('blanks-receive-reference-tracking').value.trim()
      });
      activeBatch = result.batch;
      metadataBaseline = { label: activeBatch.label, orderedDate: activeBatch.orderedDate };
      document.getElementById('blanks-receive-reference-label').value = activeBatch.label;
      document.getElementById('blanks-receive-reference-date').value = activeBatch.orderedDate;
      batchDetailsById.set(activeBatch.id, activeBatch);
      await loadBatchIndex();
      activeBatch.supplierStatus = batchIndex.find(batch => batch.id === activeBatch.id)?.supplierStatus || null;
      renderSupplierStatusPanel();
      message.textContent = 'Saved';
      checkLinkedPurchase(activeBatch);
      setHeaderMode('detail');
    } catch (error) {
      message.textContent = `Could not save reference. ${error?.message || error}`;
      message.setAttribute('role', 'alert');
    } finally {
      button.disabled = false;
    }
  }

  async function openReceiveOverlay() {
    ensureReceiveOverlay();
    const overlay = document.getElementById('blanks-receive-overlay');
    overlay?.classList.remove('hidden');
    document.body.classList.add('blanks-receive-open', 'manual-add-open');
    try {
      await loadBatchIndex();
      await showBatchList();
      if (!receiveStatusPollTimer) receiveStatusPollTimer = window.setInterval(pollVisibleSupplierStatuses, 60000);
    } catch (error) {
      console.error('Unable to load blanks batches', error);
      alert(`Could not load batches: ${error?.message || error}`);
      return false;
    }
    requestAnimationFrame(() => {
      if (!overlay?.contains(document.activeElement)) overlay?.querySelector('#blanks-receive-close')?.focus();
    });
    return true;
  }

  async function closeReceiveOverlay() {
    if (!(await saveDraftBeforeNavigation())) return;
    closeOrderPicker({ focus: false });
    closeOutsideOrderForm();
    if (receiveStatusPollTimer) window.clearInterval(receiveStatusPollTimer);
    receiveStatusPollTimer = null;
    document.getElementById('blanks-receive-overlay')?.classList.add('hidden');
    document.body.classList.remove('blanks-receive-open', 'manual-add-open');
    document.getElementById('blanks-receive-batches-btn')?.focus();
  }

  async function pollVisibleSupplierStatuses() {
    if (allocationSaveBusy || receiveStatusPollBusy || document.getElementById('blanks-receive-overlay')?.classList.contains('hidden')) return;
    receiveStatusPollBusy = true;
    try {
      await loadBatchIndex();
      if (activeBatch?.id) {
        const current = batchIndex.find(batch => batch.id === activeBatch.id);
        if (current) activeBatch.supplierStatus = current.supplierStatus;
        renderSupplierStatusPanel();
      } else renderBatchList();
      annotateAccountingCards();
    } catch (error) {
      console.warn('S&S status display refresh failed', error);
    } finally {
      receiveStatusPollBusy = false;
    }
  }

  async function refreshReceiveOverlay() {
    if (!(await saveDraftBeforeNavigation())) return;
    const refresh = document.getElementById('blanks-receive-refresh');
    if (refresh) refresh.disabled = true;
    try {
      if (activeBatch?.id) {
        await loadBatch(activeBatch.id);
        renderBatchDetail();
      } else {
        await loadBatchIndex();
        renderBatchList();
      }
    } finally {
      if (refresh) refresh.disabled = false;
    }
  }

  async function checkSupplierStatusNow() {
    if (!activeBatch?.id || !window.api?.refreshBlanksBatchSupplierStatus) return;
    const panel = document.getElementById('blanks-receive-supplier-status');
    const button = panel?.querySelector('[data-check-ss-status]');
    if (button) { button.disabled = true; button.textContent = 'Checking S&S…'; }
    try {
      const id = activeBatch.id;
      await checkSupplierBatch(id);
      if (activeBatch?.id !== id) return;
      const message = document.querySelector('#blanks-receive-supplier-status [data-ss-message]');
      if (message) message.textContent = 'Latest S&S check shown.';
      annotateAccountingCards();
    } catch (error) {
      if (panel) {
        const message = panel.querySelector('[data-ss-message]');
        if (message) message.textContent = error?.message || 'S&S status is unavailable. Try again later.';
      }
      if (button) { button.disabled = false; button.textContent = 'Check S&S now'; }
    }
  }

  async function loadBatchIndex() {
    if (!window.api || typeof window.api.listBlanksBatches !== 'function') {
      batchIndex = [];
      return;
    }
    const data = await window.api.listBlanksBatches();
    const previous = new Map(batchIndex.map(batch => [batch.id, batch]));
    batchIndex = (Array.isArray(data?.batches) ? data.batches : []).map(batch => {
      const prior = previous.get(batch.id);
      // An index request begun before a manual check must not erase that newer observation.
      if (prior?.supplierOrderNumber === batch.supplierOrderNumber && prior?.supplierStatus?.observedAt
        && !batch.supplierStatus?.refreshFailed && prior.supplierStatus.observedAt > (batch.supplierStatus?.observedAt || ''))
        return { ...batch, supplierStatus: prior.supplierStatus };
      return batch;
    });
    const ids = new Set(batchIndex.map(entry => entry.id));
    for (const id of batchDetailsById.keys()) if (!ids.has(id)) batchDetailsById.delete(id);
    shipmentChanged();
    document.dispatchEvent(new CustomEvent('printmo:blanks-accounting-updated'));
  }

  async function loadBatch(id) {
    if (!window.api || typeof window.api.getBlanksBatch !== 'function') return null;
    const data = await window.api.getBlanksBatch(id);
    activeBatch = data?.batch || null;
    allocationNeedsRefresh = false;
    allocationFeedback = '';
    if (activeBatch?.id) {
      batchDetailsById.set(activeBatch.id, activeBatch);
      buildOrderAccounting();
      annotateAccountingCards();
      renderDetailAccounting(detailAccountingOrderName || currentDetailOrderName());
    }
    draftReceived = new Map((activeBatch?.manifest || []).map(line => [
      line.itemKey,
      Number(line.receivedQty) || 0
    ]));
    dirty = false;
    return activeBatch;
  }

  async function showBatchList() {
    if (!(await saveDraftBeforeNavigation())) return;
    closeOrderPicker({ focus: false });
    activeBatch = null;
    draftReceived = new Map();
    dirty = false;
    setHeaderMode('list');
    renderBatchList();
  }

  function setHeaderMode(mode) {
    const isDetail = mode === 'detail';
    document.getElementById('blanks-receive-eyebrow').textContent = isDetail ? 'Batch Manifest' : 'S&S Batches';
    document.getElementById('blanks-receive-title').textContent = isDetail && activeBatch ? activeBatch.label : 'Receive Batches';
    document.getElementById('blanks-receive-lookup').hidden = isDetail;
    document.getElementById('blanks-receive-create').classList.toggle('hidden', isDetail);
    document.getElementById('blanks-receive-reference').hidden = !isDetail;
    document.getElementById('blanks-receive-back')?.classList.toggle('hidden', !isDetail);
    document.getElementById('blanks-receive-add-cart')?.classList.toggle('hidden', !isDetail);
    document.getElementById('blanks-receive-mark-all')?.classList.toggle('hidden', !isDetail);
    document.getElementById('blanks-receive-save')?.classList.toggle('hidden', !isDetail);
    document.getElementById('blanks-receive-allocation-review').hidden = !isDetail;
    if (!isDetail) {
      document.getElementById('blanks-receive-supplier-status').hidden = true;
      document.getElementById('blanks-receive-ready').hidden = true;
    }
    syncSaveState();
    syncAddCartOrdersState();
  }

  function totalFromIndex(field) {
    return batchIndex.reduce((sum, batch) => sum + (Number(batch?.[field]) || 0), 0);
  }

  function syncStats(expected, received, missing) {
    document.getElementById('blanks-receive-stat-expected').textContent = String(expected);
    document.getElementById('blanks-receive-stat-received').textContent = String(received);
    document.getElementById('blanks-receive-stat-missing').textContent = String(missing);
    const progress = expected ? Math.min(100, Math.round((received / expected) * 100)) : 0;
    document.getElementById('blanks-receive-progress-bar').style.width = `${progress}%`;
  }

  function renderBatchList() {
    const list = document.getElementById('blanks-receive-list');
    const empty = document.getElementById('blanks-receive-empty');
    if (!list || !empty) return;

    const expected = totalFromIndex('expectedGarments');
    const received = totalFromIndex('receivedGarments');
    const missing = totalFromIndex('missingGarments');
    syncStats(expected, received, missing);

    list.replaceChildren();
    const attentionCount = batchIndex.filter(batch => reviewModel.attentionReasons(batch).length).length;
    document.getElementById('blanks-receive-attention-label').textContent = `Needs receiving attention (${attentionCount})`;
    const filtered = batchIndex.filter(batch => (!receiveAttentionOnly || reviewModel.attentionReasons(batch).length)
      && [batch.supplierOrderNumber, batch.purchaseOrderNumber, batch.trackingNumber, batch.label, batch.id,
        ...(batch.supplierStatus?.items || []).flatMap(item => [...(item?.invoices || []), ...(item?.boxes || [])]
          .flatMap(row => [row.invoiceNumber, row.trackingNumber]))]
        .some(value => String(value || '').toLowerCase().includes(receiveSearch)));
    document.getElementById('blanks-receive-results').textContent = `${filtered.length} of ${batchIndex.length} shipments shown · Totals above cover all shipments`;
    const hasBatches = filtered.length > 0;
    empty.hidden = hasBatches;
    empty.querySelector('strong').textContent = batchIndex.length
      ? receiveAttentionOnly && !receiveSearch ? 'No shipments need receiving attention' : 'No matching shipments' : 'No S&S batches yet';
    empty.querySelector('span').textContent = batchIndex.length ? 'Clear filters to see all shipments.'
      : 'Mark an S&S cart ordered or link a purchase made outside Order Manager.';
    document.getElementById('blanks-receive-clear-filters').hidden = !receiveSearch && !receiveAttentionOnly;
    list.hidden = !hasBatches;

    filtered.forEach(batch => {
      list.appendChild(renderBatchCard(batch));
    });
  }

  function renderBatchCard(batch) {
    const card = document.createElement('button');
    card.className = 'blanks-receive-batch-card';
    card.type = 'button';
    card.dataset.batchId = batch.id;

    const expected = Number(batch.expectedGarments) || 0;
    const received = Number(batch.receivedGarments) || 0;
    const missing = Math.max(0, Number(batch.missingGarments) || 0);
    const allocationReview = Math.max(0, Number(batch.pendingAllocationLines) || 0) + Math.max(0,Number(batch.pendingReadinessOrders)||0);
    const created = batch.orderedDate || (batch.createdAt ? new Date(batch.createdAt).toLocaleDateString() : '');
    const delivery = supplierStatusLabel(batch.supplierStatus, missing > 0);

    card.innerHTML = `
      <span class="blanks-receive-batch-main">
        <strong>${escapeHtml(batch.label || batch.id)}</strong>
        <span>${batch.supplierOrderNumber ? `S&amp;S ${escapeHtml(batch.supplierOrderNumber)} · ` : ''}${batch.orderCount || 0} orders${batch.purchaseOrderNumber ? ` · PO ${escapeHtml(batch.purchaseOrderNumber)}` : ''}${batch.trackingNumber ? ` · Tracking ${escapeHtml(batch.trackingNumber)}` : ''}${created ? ` · ${escapeHtml(created)}` : ''}</span>
        ${delivery ? `<span class="blanks-supplier-delivery" data-state="${escapeHtml(batch.supplierStatus.state || 'pending')}">S&amp;S: ${escapeHtml(delivery)}</span>` : ''}
        ${receiveAttentionOnly ? reviewModel.attentionReasons(batch).map(reason => `<span class="blanks-receive-attention-reason">${escapeHtml(reason)}</span>`).join('') : ''}
      </span>
      <span class="blanks-receive-batch-counts">
        <span>${received}/${expected}</span>
        <span class="${missing || allocationReview ? 'is-missing' : 'is-complete'}">${allocationReview ? 'Review allocation' : missing ? `${missing} missing` : 'Complete'}</span>
      </span>
    `;
    return card;
  }

  async function openBatchFromList(batchId) {
    if (!batchId) return;
    if (!(await saveDraftBeforeNavigation())) return;
    await loadBatch(batchId);
    renderBatchDetail();
  }

  let metadataBatchId = null, metadataBaseline = null;
  function renderBatchDetail() {
    closeOrderPicker({ focus: false });
    setHeaderMode('detail');
    const list = document.getElementById('blanks-receive-list');
    const empty = document.getElementById('blanks-receive-empty');
    if (!list || !empty || !activeBatch) return;

    list.hidden = false;
    empty.hidden = true;
    list.replaceChildren();

    const fragment = document.createDocumentFragment();
    (activeBatch.manifest || []).forEach(line => {
      fragment.appendChild(renderManifestLine(line));
    });
    list.appendChild(fragment);
    const nameInput = document.getElementById('blanks-receive-reference-label'), dateInput = document.getElementById('blanks-receive-reference-date');
    const hasDraft = metadataBatchId === activeBatch.id && metadataBaseline && (nameInput.value !== metadataBaseline.label || dateInput.value !== metadataBaseline.orderedDate);
    if (!hasDraft) {
      nameInput.value = activeBatch.label || '';
      dateInput.value = activeBatch.orderedDate || (activeBatch.createdAt || '').slice(0,10);
      metadataBaseline = { label: nameInput.value, orderedDate: dateInput.value };
    }
    metadataBatchId = activeBatch.id;
    const referenceInput = document.getElementById('blanks-receive-reference-number');
    referenceInput.value = activeBatch.supplierOrderNumber || '';
    referenceInput.dispatchEvent(new Event('input'));
    document.getElementById('blanks-receive-reference-po').value = activeBatch.purchaseOrderNumber || '';
    document.getElementById('blanks-receive-reference-tracking').value = activeBatch.trackingNumber || '';
    renderSupplierStatusPanel();
    newlyCompleteBatchId = activeBatch.id;
    newlyCompleteOrders = activeBatch.orders.filter(order => order.fullyAccounted && newlyCompleteEligibility(order.name).eligible).map(order => order.name);
    renderNewlyComplete();
    syncDraftStats();
    syncAddCartOrdersState();
    syncAllocationReview();
  }

  function renderSupplierStatusPanel() {
    const panel = document.getElementById('blanks-receive-supplier-status');
    if (!panel || !activeBatch) return;
    const hasNumber = Boolean(activeBatch.supplierOrderNumber);
    panel.hidden = !hasNumber;
    if (!hasNumber) return;
    const status = activeBatch.supplierStatus;
    const trackable = Boolean(reviewModel.trackableReference(activeBatch.supplierOrderNumber));
    const missing = Number(activeBatch.totals?.missingGarments) > 0;
    const checked = status?.observedAt ? new Date(status.observedAt) : null;
    const stale = checked && Date.now() - checked.getTime() > 30 * 60 * 1000;
    const items = (status?.items || []).filter(Boolean);
    panel.innerHTML = `
      <div class="blanks-supplier-status-heading">
        <div><strong>S&amp;S delivery</strong><span>${escapeHtml(supplierStatusLabel(status, missing) || 'Waiting for first status check')}</span></div>
        ${trackable ? '<button class="manual-add-action manual-add-action-secondary" type="button" data-check-ss-status>Check S&amp;S now</button>' : ''}
      </div>
      <p>${status?.refreshFailed ? 'S&amp;S update failed. Try again. ' : ''}${!trackable ? 'Enter the numeric S&amp;S order number to enable automatic status updates.' : checked ? `${stale ? 'Last checked' : 'Checked'} ${escapeHtml(checked.toLocaleString())}` : 'Order Manager checks linked S&amp;S orders automatically every few minutes.'} Carrier delivery does not check garments in.</p>
      ${items.map(item => `<div class="blanks-supplier-status-item">
        <strong>Order ${escapeHtml(item.orderNumber)}</strong>
        <span>${escapeHtml(supplierStatusLabel(item, missing))}${item.totalBoxes > 1 ? ` · ${Number(item.deliveredBoxes)}/${Number(item.totalBoxes)} boxes delivered` : ''}</span>
        ${(item.invoices || []).map(invoice => `<small>${escapeHtml([invoice.warehouse, invoice.invoiceNumber && 'Invoice #' + invoice.invoiceNumber,
          supplierStatusLabel(invoice), invoice.expectedDeliveryDate && !['delivered','canceled','picked_up','pickup_ready'].includes(invoice.state) && 'ETA ' + invoice.expectedDeliveryDate.slice(0, 10)].filter(Boolean).join(' · '))}</small>`).join('')}
        ${(item.boxes || []).map(box => `<small>${escapeHtml([box.warehouse, box.carrier, box.trackingNumber,
          box.boxNumber && 'Box ' + box.boxNumber, box.deliveredAt ? 'Delivered' : box.checkpoint, box.checkpointLocation].filter(Boolean).join(' · '))}</small>`).join('')}
      </div>`).join('')}
      <span data-ss-message class="blanks-receive-order-picker-message" role="status"></span>
    `;
  }

  function availableOrdersForActiveBatch() {
    if (!activeBatch) return [];
    const existingNames = new Set(Array.isArray(activeBatch.orderNames) ? activeBatch.orderNames : []);
    const existingIds = new Set(Array.isArray(activeBatch.orderIds) ? activeBatch.orderIds : []);
    return currentOrders().filter(order => {
      const payload = orderPayload(order);
      return order?.status === 'blanks'
        && payload.items.length > 0
        && !existingNames.has(payload.name)
        && !(payload.orderId && existingIds.has(payload.orderId));
    });
  }

  function syncAddCartOrdersState() {
    const button = document.getElementById('blanks-receive-add-cart');
    if (!button || button.classList.contains('hidden')) return;
    const count = availableOrdersForActiveBatch().length;
    button.disabled = !activeBatch || dirty || count === 0;
    button.textContent = count ? `Add Orders (${count})` : 'Add Orders';
    button.title = dirty
      ? 'Save or discard receiving changes before adding orders to this batch'
      : 'Select unbatched orders or move orders here from another receiving batch';
  }

  function closeOrderPicker({ focus = true } = {}) {
    const picker = document.getElementById('blanks-receive-order-picker');
    if (!picker || picker.hidden) return;
    picker.hidden = true;
    const message = document.getElementById('blanks-receive-order-picker-message');
    if (message) message.textContent = '';
    if (focus) document.getElementById('blanks-receive-add-cart')?.focus();
  }

  function orderPickerMembership(order) {
    const accounting = accountingForOrder(order?.name);
    if (!accounting?.batches?.size) return isOrdered(order) ? 'Ordered · no saved batch' : 'In S&S Cart';
    const sourceLabels = Array.from(accounting.batches.entries())
      .filter(([batchId]) => batchId !== activeBatch?.id)
      .map(([, label]) => label);
    return sourceLabels.length ? `Move from ${sourceLabels.join(', ')}` : 'Already in this batch';
  }

  function syncOrderPickerSelection() {
    const selected = document.querySelectorAll('#blanks-receive-order-options input[type="checkbox"]:checked').length;
    const confirm = document.getElementById('blanks-receive-order-confirm');
    if (confirm) {
      confirm.disabled = selected === 0;
      confirm.textContent = selected ? `Add selected (${selected})` : 'Add selected';
    }
  }

  function openOrderPicker() {
    if (!activeBatch || dirty) return;
    const picker = document.getElementById('blanks-receive-order-picker');
    const options = document.getElementById('blanks-receive-order-options');
    if (!picker || !options) return;
    const orders = availableOrdersForActiveBatch();
    options.replaceChildren();
    orders.forEach((order, index) => {
      const option = document.createElement('label');
      option.className = 'blanks-receive-order-option';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.orderIndex = String(index);
      const copy = document.createElement('span');
      const name = document.createElement('strong');
      name.textContent = order.name || 'Unnamed order';
      const state = document.createElement('span');
      state.textContent = orderPickerMembership(order);
      copy.append(name, state);
      option.append(checkbox, copy);
      options.appendChild(option);
    });
    picker.hidden = false;
    picker.dataset.orderCount = String(orders.length);
    syncOrderPickerSelection();
    picker.querySelector('input')?.focus();
  }

  async function assignSelectedOrdersToActiveBatch() {
    if (!activeBatch || dirty || !window.api || typeof window.api.assignOrdersToBlanksBatch !== 'function') return;
    const available = availableOrdersForActiveBatch();
    const selected = Array.from(document.querySelectorAll('#blanks-receive-order-options input[type="checkbox"]:checked'))
      .map(input => available[Number(input.dataset.orderIndex)])
      .filter(Boolean);
    if (!selected.length) return;

    const confirm = document.getElementById('blanks-receive-order-confirm');
    const cancel = document.getElementById('blanks-receive-order-cancel');
    const message = document.getElementById('blanks-receive-order-picker-message');
    if (confirm) {
      confirm.disabled = true;
      confirm.textContent = 'Updating batch…';
    }
    if (cancel) cancel.disabled = true;
    if (message) message.textContent = '';

    try {
      const payload = buildBlanksBatchPayload(selected);
      const result = await window.api.assignOrdersToBlanksBatch(activeBatch.id, payload.orders);
      activeBatch = result?.batch || activeBatch;
      if (activeBatch?.id) batchDetailsById.set(activeBatch.id, activeBatch);
      (result?.affectedBatches || []).forEach(batch => {
        if (batch?.id) batchDetailsById.set(batch.id, batch);
      });
      (result?.removedBatchIds || []).forEach(batchId => batchDetailsById.delete(batchId));

      const newlyOrderedNames = selected.filter(order => !isOrdered(order)).map(order => order.name).filter(Boolean);
      let orderingWarning = '';
      try {
        if (newlyOrderedNames.length && typeof applyOptimisticOrderUpdate === 'function') {
          await applyOptimisticOrderUpdate(
            newlyOrderedNames,
            { status: 'blanks', blanksOrdered: 1 },
            names => updateBlanksOrderedForOrders(names, true),
            'Batch was updated, but orders could not be marked ordered'
          );
        } else if (newlyOrderedNames.length && typeof updateBlanksOrderedForOrders === 'function') {
          await updateBlanksOrderedForOrders(newlyOrderedNames, true);
          if (typeof renderBoard === 'function') await renderBoard();
        }
      } catch (error) {
        orderingWarning = ` Batch membership was saved, but the order stage was not updated: ${error?.message || error}`;
        console.error('Batch assignment saved but order stage update failed', error);
      }

      draftReceived = new Map((activeBatch?.manifest || []).map(line => [line.itemKey, Number(line.receivedQty) || 0]));
      dirty = false;
      closeOrderPicker({ focus: false });
      await loadBatchIndex();
      buildOrderAccounting();
      annotateAccountingCards();
      renderDetailAccounting(detailAccountingOrderName || currentDetailOrderName());
      renderBatchDetail();
      if (orderingWarning) {
        if (typeof showMoveNotice === 'function') showMoveNotice(orderingWarning.trim());
        else console.warn(orderingWarning.trim());
      }
    } catch (error) {
      console.error('Unable to assign orders to batch', error);
      if (message) {
        message.textContent = `Could not update batch. ${error?.message || error}`;
        message.setAttribute('role', 'alert');
      }
      if (confirm) confirm.disabled = false;
      if (cancel) cancel.disabled = false;
      syncOrderPickerSelection();
    }
  }

  async function addCurrentCartOrdersToActiveBatch() {
    // Kept as a compatibility hook for older callers; the picker now requires an explicit selection.
    openOrderPicker();
  }

  function renderManifestLine(line) {
    const row = document.createElement('article');
    row.className = 'blanks-receive-line';
    row.dataset.itemKey = line.itemKey;

    const expected = Number(line.expectedQty) || 0;
    const received = draftReceived.get(line.itemKey) ?? Number(line.receivedQty) ?? 0;
    const accounted = Number(line.accountedQty) || 0;
    const missing = Math.max(0, expected - accounted);
    const sku = line.sku ? `SKU ${escapeHtml(line.sku)}` : 'No SKU';

    row.innerHTML = `
      <div class="blanks-receive-line-copy">
        <strong>${escapeHtml(line.title || 'Untitled garment')}</strong>
        <span>${escapeHtml(line.variantTitle || 'No variant')} · ${sku}</span>
      </div>
      <div class="blanks-receive-line-status">
        <span>Expected ${expected}</span>
        <span class="${missing ? 'is-missing' : 'is-complete'}">${accounted}/${expected} accounted</span>
      </div>
      <div class="blanks-receive-stepper" aria-label="Received quantity">
        <button type="button" data-receive-action="decrement" aria-label="Decrease received quantity">-</button>
        <input type="number" min="0" inputmode="numeric" value="${received}" data-receive-input>
        <button type="button" data-receive-action="increment" aria-label="Increase received quantity">+</button>
        <button type="button" data-receive-action="all">All</button>
      </div>
    `;
    const byOrder = new Map();
    (line.orderLines || []).forEach(orderLine => {
      const entry = byOrder.get(orderLine.orderName) || { expected: 0, accounted: 0 };
      entry.expected += Number(orderLine.expectedQty) || 0;
      entry.accounted += Number(orderLine.accountedQty) || 0;
      byOrder.set(orderLine.orderName, entry);
    });
    if (byOrder.size > 1 && Number(line.receivedQty) > 0) {
      const allocation = document.createElement('div');
      allocation.className = `blanks-receive-allocation${line.allocationConfirmed ? ' is-confirmed' : ''}`;
      const title = document.createElement('strong');
      title.textContent = line.allocationConfirmed
        ? 'Allocation confirmed'
        : 'Suggested allocation · review before orders become ready';
      allocation.appendChild(title);
      byOrder.forEach((quantities, orderName) => {
        const label = document.createElement('label');
        label.textContent = `${orderName} · needs ${quantities.expected}`;
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '0';
        input.max = String(quantities.expected);
        input.step = '1';
        input.defaultValue = input.value = String(quantities.accounted);
        input.dataset.allocationOrder = orderName;
        label.appendChild(input);
        allocation.appendChild(label);
      });
      const confirm = document.createElement('button');
      confirm.type = 'button';
      confirm.dataset.confirmAllocation = line.itemKey;
      confirm.textContent = line.allocationConfirmed ? 'Update allocation' : 'Confirm allocation';
      allocation.appendChild(confirm);
      row.appendChild(allocation);
    }
    return row;
  }

  function reviewedFullAllocations() {
    return reviewModel.fullAllocations(activeBatch).filter(entry => {
      const row = Array.from(document.querySelectorAll('#blanks-receive-list .blanks-receive-line'))
        .find(row => row.dataset.itemKey === entry.itemKey);
      return row && Array.from(row.querySelectorAll('[data-allocation-order]'))
        .every(input => Number(input.value) === entry.allocations[input.dataset.allocationOrder]);
    });
  }

  function syncAllocationReview() {
    const panel = document.getElementById('blanks-receive-allocation-review');
    if (!panel) return;
    const entries = reviewedFullAllocations();
    panel.hidden = !activeBatch || (!entries.length && !allocationFeedback);
    const button = document.getElementById('blanks-receive-confirm-full');
    button.textContent = allocationSaveBusy ? 'Confirming allocations…'
      : `Confirm all ${entries.length} full ${entries.length === 1 ? 'line' : 'lines'}`;
    button.disabled = !entries.length || dirty || Boolean(receivingSavePromise) || allocationSaveBusy || allocationNeedsRefresh;
    const feedback = document.getElementById('blanks-receive-allocation-feedback');
    feedback.textContent = allocationFeedback || (dirty || receivingSavePromise ? 'Save receiving quantities before confirming allocations.' : '');
    document.querySelectorAll('#blanks-receive-list [data-confirm-allocation]').forEach(control => {
      control.disabled = allocationSaveBusy || allocationNeedsRefresh || dirty || Boolean(receivingSavePromise);
    });
  }

  async function confirmFullAllocations() {
    if (allocationSaveBusy || allocationNeedsRefresh || dirty || receivingSavePromise || !activeBatch?.id) return;
    const entries = reviewedFullAllocations();
    if (entries.length) await confirmAllocationEntries(entries);
  }

  async function confirmManifestAllocation(button) {
    if (allocationSaveBusy || allocationNeedsRefresh || receivingSavePromise) return;
    if (!activeBatch?.id || dirty) {
      showMoveNotice('Save the receiving quantities before confirming the allocation.');
      return;
    }
    const row = button.closest('.blanks-receive-line');
    const allocations = {};
    row.querySelectorAll('[data-allocation-order]').forEach(input => {
      allocations[input.dataset.allocationOrder] = Number(input.value);
    });
    await confirmAllocationEntries([{ itemKey: button.dataset.confirmAllocation, allocations }]);
  }

  async function confirmAllocationEntries(entries) {
    const batchId = activeBatch.id;
    const beforeConfirmation = activeBatch;
    const drafts = Array.from(document.querySelectorAll('#blanks-receive-list .blanks-receive-line'))
      .map(row => [row.dataset.itemKey, Array.from(row.querySelectorAll('[data-allocation-order]'))
        .map(input => [input.dataset.allocationOrder, input.value])]);
    const controls = Array.from(document.querySelectorAll('#blanks-receive-overlay button, #blanks-receive-overlay input, #blanks-receive-overlay select'))
      .map(control => [control, control.disabled]);
    allocationSaveBusy = true;
    allocationFeedback = `Confirming ${entries.length} ${entries.length === 1 ? 'line' : 'lines'}…`;
    controls.forEach(([control]) => { control.disabled = true; });
    document.getElementById('blanks-receive-overlay').setAttribute('aria-busy', 'true');
    syncAllocationReview();
    let saved = 0;
    try {
      if (entries.some(entry => entry.signature)) {
        const fresh = await window.api.getBlanksBatch(batchId);
        const signatures = new Map(reviewModel.fullAllocations(fresh?.batch).map(entry => [entry.itemKey, entry.signature]));
        if (entries.some(entry => signatures.get(entry.itemKey) !== entry.signature)) {
          throw new Error('This shipment changed. Refresh and review its current quantities.');
        }
        activeBatch = fresh.batch;
      }
      for (const entry of entries) {
        const result = await window.api.confirmBlanksBatchAllocation(batchId, entry.itemKey, entry.allocations);
        if (result?.batch?.id !== batchId) throw new Error('The saved allocation could not be confirmed.');
        activeBatch = result.batch;
        batchDetailsById.set(batchId, activeBatch);
        saved++;
      }
      allocationFeedback = `${saved} ${saved === 1 ? 'line' : 'lines'} confirmed. Short or edited lines remain in individual review.`;
    } catch (error) {
      allocationNeedsRefresh = true;
      allocationFeedback = `${saved} of ${entries.length} lines confirmed. Stopped at line ${saved + 1}; its save is not confirmed. Refresh before retrying. ${error?.message || error}`;
    } finally {
      allocationSaveBusy = false;
      controls.forEach(([control, disabled]) => { control.disabled = disabled; });
      document.getElementById('blanks-receive-overlay').removeAttribute('aria-busy');
      captureNewlyComplete(beforeConfirmation, activeBatch);
      draftReceived = new Map((activeBatch?.manifest || []).map(line => [line.itemKey, Number(line.receivedQty) || 0]));
      buildOrderAccounting();
      annotateAccountingCards();
      renderDetailAccounting(detailAccountingOrderName || currentDetailOrderName());
      renderBatchDetail();
      const savedKeys = new Set(entries.slice(0, saved).map(entry => entry.itemKey));
      for (const [itemKey, values] of drafts) {
        if (savedKeys.has(itemKey)) continue;
        const row = Array.from(document.querySelectorAll('#blanks-receive-list .blanks-receive-line'))
          .find(row => row.dataset.itemKey === itemKey);
        row?.querySelectorAll('[data-allocation-order]').forEach(input => {
          const draft = values.find(([name]) => name === input.dataset.allocationOrder);
          if (draft) input.value = draft[1];
        });
      }
      syncAllocationReview();
      document.getElementById('blanks-receive-allocation-feedback')?.focus({ preventScroll: true });
      try { await loadBatchIndex(); } catch { /* Keep the confirmed result; Refresh can reload the index. */ }
    }
  }

  function handleReceiveClick(event) {
    const allocationButton = event.target.closest?.('[data-confirm-allocation]');
    if (allocationButton) {
      confirmManifestAllocation(allocationButton).catch(error => console.error('Allocation confirmation failed', error));
      return;
    }
    const batchCard = event.target.closest?.('.blanks-receive-batch-card');
    if (batchCard) {
      openBatchFromList(batchCard.dataset.batchId).catch(error => {
        console.error('Unable to open blanks batch', error);
        alert(`Could not open batch: ${error?.message || error}`);
      });
      return;
    }

    const actionButton = event.target.closest?.('[data-receive-action]');
    if (!actionButton) return;

    const row = actionButton.closest('.blanks-receive-line');
    if (!row) return;
    const line = lineByKey(row.dataset.itemKey);
    if (!line) return;

    const current = draftReceived.get(line.itemKey) ?? Number(line.receivedQty) ?? 0;
    const action = actionButton.dataset.receiveAction;
    let next = current;
    if (action === 'decrement') next = Math.max(0, current - 1);
    if (action === 'increment') next = current + 1;
    if (action === 'all') next = Number(line.expectedQty) || 0;
    setDraftReceived(line.itemKey, next);
  }

  function handleReceiveInput(event) {
    if (event.target.closest?.('[data-allocation-order]')) { syncAllocationReview(); return; }
    const input = event.target.closest?.('[data-receive-input]');
    if (!input) return;
    const row = input.closest('.blanks-receive-line');
    const line = lineByKey(row?.dataset.itemKey);
    if (!line) return;
    setDraftReceived(line.itemKey, input.value);
  }

  function lineByKey(itemKey) {
    return (activeBatch?.manifest || []).find(line => line.itemKey === itemKey);
  }

  function setDraftReceived(itemKey, value) {
    const numeric = Math.max(0, parseInt(value, 10) || 0);
    draftReceived.set(itemKey, numeric);
    dirty = true;

    const row = document.querySelector(`.blanks-receive-line[data-item-key="${cssEscape(itemKey)}"]`);
    const input = row?.querySelector('[data-receive-input]');
    if (input && document.activeElement !== input) input.value = String(numeric);
    syncDraftStats();
    syncSaveState();
    window.clearTimeout(receiveAutoSaveTimer);
    receiveAutoSaveTimer = window.setTimeout(() => {
      saveReceiving().catch(error => console.error('Automatic receiving save failed', error));
    }, 1200);
  }

  function syncDraftStats() {
    if (!activeBatch) {
      syncStats(0, 0, 0);
      return;
    }
    const expected = (activeBatch.manifest || []).reduce((sum, line) => sum + (Number(line.expectedQty) || 0), 0);
    const received = (activeBatch.manifest || []).reduce((sum, line) => {
      return sum + (draftReceived.get(line.itemKey) ?? Number(line.receivedQty) ?? 0);
    }, 0);
    const missing = Math.max(0, expected - received);
    syncStats(expected, received, missing);
  }

  function syncSaveState() {
    const save = document.getElementById('blanks-receive-save');
    if (save) save.disabled = !dirty;
    syncAddCartOrdersState();
    syncAllocationReview();
  }

  async function receiveAllInHand() {
    if (!activeBatch || allocationSaveBusy || receivingSavePromise || dirty) {
      showMoveNotice('Finish saving edited quantities before receiving the complete batch.'); return;
    }
    if (Array.from(document.querySelectorAll('#blanks-receive-list [data-allocation-order]')).some(input => input.value !== input.defaultValue)) {
      showMoveNotice('Review edited allocations individually or Refresh before receiving the complete batch.'); return;
    }
    const batch = activeBatch;
    const missing = (batch.manifest || []).reduce((sum,line)=>sum+Math.max(0,Number(line.expectedQty)-Number(line.receivedQty||0)),0);
    if (!window.confirm(batch.label + '\nOrdered ' + (batch.orderedDate || batch.createdAt.slice(0,10)) +
      '\n' + missing + ' remaining garments · ' + batch.orders.length + ' customer orders\n\n' +
      batch.orders.map(order=>order.name).join(', ') + '\n\nConfirm all remaining garments are counted, usable and each listed order receives its full quantities. For a partial delivery, Cancel and enter received quantities.\n\nPaid orders with all garments and prints in hand and no holds move to To Print. Other orders stay for review.')) return;
    const controls = Array.from(document.querySelectorAll('#blanks-receive-overlay button, #blanks-receive-overlay input')).map(control=>[control,control.disabled]);
    allocationSaveBusy = true; controls.forEach(([control])=>control.disabled=true);
    try {
      const result = await window.api.receiveFullBlanksBatch(batch.id, batch.updatedAt, true);
      if (result?.batch?.id !== batch.id) throw new Error('Receipt could not be confirmed. Refresh before retrying.');
      activeBatch = result.batch; batchDetailsById.set(batch.id,activeBatch);
      captureNewlyComplete(batch,activeBatch);
      draftReceived = new Map(activeBatch.manifest.map(line=>[line.itemKey,Number(line.receivedQty)||0]));
      buildOrderAccounting(); annotateAccountingCards();
      await loadBatchIndex(); renderBatchDetail();
      const unresolved = (result.receiptResults || []).filter(item=>item.outcome !== 'in-hand');
      const moved = (result.receiptResults || []).filter(item => item.movedToPrint).length;
      showMoveNotice((moved ? `${moved} moved to To Print. ` : '') + (unresolved.length
        ? 'Receipt saved. Review garment readiness for ' + unresolved.map(item=>item.name).join(', ') + '.'
        : 'Garments marked In hand.'), 'info');
      try { await window.refreshOrderManagerNow?.(); renderBatchDetail(); } catch { /* Saved receipt remains recoverable in this batch. */ }
    } catch(error) { showMoveNotice('Receipt not fully confirmed. Refresh this batch before retrying. ' + error.message); }
    finally { allocationSaveBusy=false; controls.forEach(([control,disabled])=>{if(control.isConnected)control.disabled=disabled;}); syncAllocationReview(); }
  }

  function markAllManifestReceived() {
    if (!activeBatch) return;
    (activeBatch.manifest || []).forEach(line => {
      draftReceived.set(line.itemKey, Math.max(Number(line.receivedQty) || 0, Number(line.expectedQty) || 0));
    });
    dirty = true;
    renderBatchDetail();
    syncSaveState();
  }

  function captureNewlyComplete(before, after) {
    if (newlyCompleteBatchId !== after?.id) {
      newlyCompleteBatchId = after?.id || '';
      newlyCompleteOrders = [];
    }
    const prior = new Map((before?.orders || []).map(order => [order.name, Boolean(order.fullyAccounted)]));
    const added = (after?.orders || []).filter(order => order.fullyAccounted && !prior.get(order.name))
      .map(order => order.name);
    newlyCompleteOrders = Array.from(new Set([...newlyCompleteOrders, ...added]));
    renderNewlyComplete();
    if (added.length && !isReceiveOverlayOpen()) showNewlyCompleteToast(after.id);
  }

  function showNewlyCompleteToast(batchId) {
    let toast = document.getElementById('blanks-newly-complete-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'blanks-newly-complete-toast';
      toast.className = 'blanks-newly-complete-toast';
      toast.setAttribute('role', 'status');
      document.body.appendChild(toast);
    }
    toast.replaceChildren();
    const text = document.createElement('span');
    text.textContent = `${newlyCompleteOrders.length} customer order${newlyCompleteOrders.length === 1 ? '' : 's'} newly complete after check-in.`;
    const review = document.createElement('button');
    review.type = 'button';
    review.textContent = 'Review';
    review.addEventListener('click', async () => {
      await openReceiveOverlay();
      await openBatchFromList(batchId);
      toast.remove();
    });
    const move = document.createElement('button');
    move.type = 'button';
    move.textContent = 'Move all newly complete';
    move.disabled = !newlyCompleteOrders.some(name => newlyCompleteEligibility(name).eligible);
    move.addEventListener('click', async () => {
      ensureReceiveOverlay();
      await moveNewlyComplete();
      if (newlyCompleteOrders.length) showNewlyCompleteToast(batchId);
      else toast.remove();
    });
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', () => toast.remove());
    toast.append(text, review, move, dismiss);
  }

  function newlyCompleteEligibility(name, orders = currentOrders(), batch = activeBatch) {
    const order = orders.find(item => item?.name === name);
    if (!order) return { eligible: false, reason: 'Order no longer on board' };
    if (order.status === 'print' || order.status === 'completed') return { eligible: false, reason: 'Already moved' };
    if (order.status !== 'blanks') return { eligible: false, reason: 'Review current stage' };
    if (batch?.canonicalReceiptRequired && (!Number(order.blanksStatus) || batch.orders.find(member=>member.name===name)?.canonicalReceiptState !== 'in-hand')) return { eligible: false, reason: 'Review garment readiness' };
    if (String(order.displayFinancialStatus || order.financialStatus || '').toUpperCase() !== 'PAID') {
      return { eligible: false, reason: 'Payment required before production' };
    }
    return { eligible: true, reason: Number(order.printsStatus || 0) ? 'Prints ready' : 'Prints pending · do not press' };
  }

  function renderNewlyComplete() {
    const panel = document.getElementById('blanks-receive-ready');
    if (!panel) return;
    panel.hidden = !activeBatch || activeBatch.id !== newlyCompleteBatchId || newlyCompleteOrders.length === 0;
    if (panel.hidden) return;
    const list = document.getElementById('blanks-receive-ready-list');
    list.replaceChildren();
    newlyCompleteOrders.forEach(name => {
      const row = document.createElement('div');
      row.className = 'blanks-receive-ready-row';
      const strong = document.createElement('strong');
      strong.textContent = name;
      const reason = document.createElement('span');
      reason.textContent = newlyCompleteEligibility(name).reason;
      row.append(strong, reason);
      list.appendChild(row);
    });
    const count = newlyCompleteOrders.filter(name => newlyCompleteEligibility(name).eligible).length;
    const button = document.getElementById('blanks-receive-ready-move');
    button.disabled = count === 0;
    button.textContent = count ? `Move ${count} newly complete` : 'No eligible orders to move';
  }

  function reviewNewlyComplete() {
    const list = document.getElementById('blanks-receive-ready-list');
    list?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    list?.setAttribute('tabindex', '-1');
    list?.focus();
  }

  async function moveNewlyComplete() {
    const button = document.getElementById('blanks-receive-ready-move');
    if (button) {
      button.disabled = true;
      button.textContent = 'Checking current orders…';
    }
    try {
      const freshBatch = await window.api.getBlanksBatch(newlyCompleteBatchId);
      if (!freshBatch?.batch) throw new Error('Receiving record is no longer available.');
      const stillComplete = new Set((freshBatch?.batch?.orders || [])
        .filter(order => order.fullyAccounted).map(order => order.name));
      const fresh = [];
      for (const name of newlyCompleteOrders) {
        const boardOrder = currentOrders().find(order => order?.name === name);
        if (!boardOrder?._gid) continue;
        const detail = await window.api.getOrderDetail(boardOrder._gid);
        const stage = detail?.production?.stage;
        fresh.push({ ...boardOrder,
          status: stage === 'blanks_cart' || stage === 'blanks_ordered' ? 'blanks' : stage,
          blanksStatus: Number(detail?.production?.blanksStatus || 0),
          displayFinancialStatus: detail?.commerce?.financialStatus || '' });
      }
      const eligible = newlyCompleteOrders.filter(name => stillComplete.has(name) && newlyCompleteEligibility(name, fresh, freshBatch.batch).eligible);
      const moved = [];
      for (const name of eligible) {
        const result = await applyBatchAwareOrderMove([name], 'print', { status: 'print' });
        if (result) moved.push(name);
      }
      newlyCompleteOrders = newlyCompleteOrders.filter(name => !moved.includes(name));
      renderNewlyComplete();
      if (moved.length) showMoveNotice(`${moved.length} newly complete order${moved.length === 1 ? '' : 's'} moved to Ready to Print. Check prints before pressing.`, 'info');
    } catch (error) {
      showMoveNotice(`Could not finish moving orders. ${error?.message || error}`);
      renderNewlyComplete();
    }
  }

  async function saveReceiving() {
    window.clearTimeout(receiveAutoSaveTimer);
    if (receivingSavePromise) return receivingSavePromise;
    if (!activeBatch || !dirty || !window.api || typeof window.api.updateBlanksBatchReceiving !== 'function') return true;
    receivingSavePromise = performReceivingSave();
    try { return await receivingSavePromise; }
    finally { receivingSavePromise = null; syncAllocationReview(); }
  }

  async function performReceivingSave() {
    const save = document.getElementById('blanks-receive-save');
    document.querySelectorAll('#blanks-receive-list [data-receive-input], #blanks-receive-list [data-receive-action], #blanks-receive-mark-all')
      .forEach(control => { control.disabled = true; });
    if (save) {
      save.disabled = true;
      save.textContent = 'Saving...';
    }

    const updates = (activeBatch.manifest || []).map(line => ({
      itemKey: line.itemKey,
      receivedQty: draftReceived.get(line.itemKey) ?? Number(line.receivedQty) ?? 0
    }));

    try {
      const before = activeBatch;
      const result = await window.api.updateBlanksBatchReceiving(activeBatch.id, updates);
      activeBatch = result?.batch || activeBatch;
      captureNewlyComplete(before, activeBatch);
      if (activeBatch?.id) batchDetailsById.set(activeBatch.id, activeBatch);
      draftReceived = new Map((activeBatch.manifest || []).map(line => [
        line.itemKey,
        Number(line.receivedQty) || 0
      ]));
      dirty = false;
      await loadBatchIndex();
      buildOrderAccounting();
      annotateAccountingCards();
      renderDetailAccounting(detailAccountingOrderName || currentDetailOrderName());
      renderBatchDetail();
      if (save) save.textContent = 'Saved';
      window.setTimeout(() => {
        const currentSave = document.getElementById('blanks-receive-save');
        if (currentSave) currentSave.textContent = 'Save Receiving';
      }, 900);
      return true;
    } catch (error) {
      console.error('Unable to save batch receiving', error);
      showMoveNotice(`Could not save receiving. ${error?.message || error}`);
      syncSaveState();
      return false;
    } finally {
      const currentSave = document.getElementById('blanks-receive-save');
      if (currentSave) {
        currentSave.textContent = currentSave.textContent === 'Saving...' ? 'Save Receiving' : currentSave.textContent;
        currentSave.disabled = !dirty;
      }
      document.querySelectorAll('#blanks-receive-list [data-receive-input], #blanks-receive-list [data-receive-action], #blanks-receive-mark-all')
        .forEach(control => { control.disabled = false; });
    }
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(value);
    return String(value).replace(/["\\]/g, '\\$&');
  }

  async function saveDraftBeforeNavigation() {
    if (allocationSaveBusy) return false;
    if (activeBatch && metadataBatchId === activeBatch.id && metadataBaseline) {
      const name = document.getElementById('blanks-receive-reference-label'), date = document.getElementById('blanks-receive-reference-date');
      if (name && date && (name.value !== metadataBaseline.label || date.value !== metadataBaseline.orderedDate)) {
        if (!window.confirm('Batch name or ordered date has unsaved changes. Discard those changes and leave? Choose Cancel to return and save them.')) return false;
        name.value = metadataBaseline.label; date.value = metadataBaseline.orderedDate;
      }
    }
    return !dirty && !receivingSavePromise ? true : saveReceiving();
  }

  // Selection callers provide exact orders; never expand a bundle or a column.
  function assertReceivingNames(orders) {
    for (const order of orders) {
      if (currentOrders().filter(value => value._provider === order._provider && value.name === order.name).length !== 1)
        throw new Error('Receiving names are ambiguous. Use detail to review these orders before changing batch membership.');
    }
  }

  async function prepareExplicitMove(orders, status, options = {}) {
    const patch = movePatchForDropTarget(status, options);
    const shopifyOrders = orders.filter(order => order._provider === 'shopify');
    assertReceivingNames(shopifyOrders);
    const batchRefs = shopifyOrders.length ? await batchRefsForOrders(shopifyOrders.map(order => order.name)) : [];
    const batchChoice = moveTouchesBatchMembership(status, patch, batchRefs)
      ? await resolveBatchCorrection({ orderNames: orders.map(order => order.name), batchRefs, targetLabel: statusLabel(status, patch.blanksOrdered) }) : 'keep';
    return { patch, batchRefs, batchChoice };
  }

  async function moveExplicitOrder(reference, patch, baseline) {
    await window.api.updateBoardMove(reference, patch, { workflowBaseline: baseline });
    const touched = patchLocalOrders([reference], patch);
    touched.add(patch.status);
    await renderBoardFromLocalState(touched);
  }

  async function correctExplicitBatch(order, batchRefs) {
    assertReceivingNames([order]);
    // Update one manifest at a time so a confirmed correction is not discarded
    // when another manifest fails. A retry only revisits remaining memberships.
    for (const ref of batchRefs) {
      const current = batchDetailsById.get(ref.id);
      if (current && !(current.orderNames || []).includes(order.name)) continue;
      await removeOrderNamesFromBatchRefs([order.name], [ref]);
    }
  }

  async function recordExplicitOrdered(orders, supplierOrderNumber, beforeSave) {
    assertReceivingNames(orders);
    const saved = await saveBatchForOrders(orders, { supplierOrderNumber, requireAllOrders: true, beforeSave });
    if (!saved?.batch) throw new Error('These orders have no supplier garments to receive. Review shelf claims and items in detail.');
    return saved;
  }

  function setupMarkInCartOrdered() {
    const button = document.getElementById('blanks-mark-ordered-btn');
    if (!button || button.dataset.markInCartOrderedReady === '1') return;
    button.dataset.markInCartOrderedReady = '1';
    const defaultLabel = button.textContent;

    button.addEventListener('click', async () => {
      if (markOrderedInFlight || !isShopifyBoard()) return;

      const cartOrders = currentOrders()
        .filter(order => order?.status === 'blanks' && !isOrdered(order));
      if (!cartOrders.length) {
        showMoveNotice('No orders are currently in In S&S Cart.', 'info');
        return;
      }

      const includesHidden = cartOrders.some(order => window.OrderBoardModel?.matchesOrderSource?.(order) === false);
      const choice = await window.materialBatchUi.pick({ kind: 'apparel', orders: cartOrders,
        showSupplier: true, title: includesHidden ? 'Mark apparel Ordered · all sources' : 'Mark apparel Ordered · save batch' });
      if (!choice || !isShopifyBoard()) return;
      const selectedOrders = choice.orders;
      const orderNames = selectedOrders.map(order => order.name).filter(Boolean);
      markOrderedInFlight = true;
      button.disabled = true;
      button.textContent = `Marking ${orderNames.length} ordered...`;
      let manifestSaved = false;
      try {
        assertReceivingNames(selectedOrders);
        const patch = { status: 'blanks', blanksOrdered: 1 };
        window.setActiveBlanksView?.('ordered', { render: false });
        await applyOptimisticOrderUpdate(orderNames, patch, async names => {
          const saved = await saveBatchForOrders(selectedOrders, {
            supplierOrderNumber: choice.supplierOrderNumber,
            label: choice.label,
            orderedDate: choice.orderedDate,
            requireAllOrders: true
          });
          if (!saved?.batch) throw new Error('These orders have no supplier garments to receive.');
          manifestSaved = true;
          await persistOrderMove(names, 'blanks', patch);
        });
      } catch (error) {
        console.error('Unable to mark In S&S Cart orders as ordered', error);
        if (activeBlanksView === 'ordered') window.setActiveBlanksView?.('cart');
        const message = manifestSaved
          ? 'Receiving record saved. Move any remaining cards from Cart to Ordered.'
          : 'Could not confirm the receiving record. Check Receive Batches before retrying.';
        showMoveNotice(message + (error?.message ? " " + error.message : ""));
      } finally {
        markOrderedInFlight = false;
        button.disabled = false;
        button.textContent = defaultLabel;
      }
    });
  }

  window.blanksBatchFoundation = {
    buildPayload: buildBlanksBatchPayload,
    saveBatchForOrders,
    prepareExplicitMove, moveExplicitOrder, correctExplicitBatch, recordExplicitOrdered,
    openReceiveOverlay,
    hydrateAccounting: hydrateAccountingForCurrentOrders,
    accountingForOrder,
    supplierSummaryForOrder, supplierShipmentsForOrder, supplierStatusLabel, checkSupplierBatch, openShipmentBatch,
    attachPurchaseLookup, suggestConfirmedPurchase,
    costSnapshotForOrder(order) {
      for (const batch of batchDetailsById.values()) {
        const match = (batch.orders || []).find(entry => entry.orderId
          ? entry.orderId === order._gid : entry.name === order.name);
        if (match?.garmentCostSnapshot) return match.garmentCostSnapshot;
      }
      return null;
    }
  };

  document.addEventListener('printmo:detail-items-rendered', event => {
    renderDetailAccounting(event.detail?.orderName || detailAccountingOrderName || currentDetailOrderName());
  });

  patchRenderBoardForAccounting();
  patchRenderStatusColumnForAccounting();
  patchOpenDetailForAccounting();
  patchDropZonesForBatchCorrections();
  patchBlanksColumnView();

  document.addEventListener('DOMContentLoaded', () => {
    setupSuppliesTabs();
    ensureReceiveButton();
    ensureReceiveOverlay();
    setupBlanksTabDropTargets();
    setupMarkInCartOrdered();
    syncBlanksViewUi();
    patchRenderBoardForAccounting();
    patchRenderStatusColumnForAccounting();
    patchOpenDetailForAccounting();
    patchDropZonesForBatchCorrections();
    patchBlanksColumnView();
    hydrateAccountingForCurrentOrders().catch(error => {
      console.warn('Unable to hydrate blanks accounting on load', error);
    });
  });

})();
