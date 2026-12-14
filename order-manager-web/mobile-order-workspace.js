/* A mobile presentation of the shared order snapshot and existing workflows. */
(() => {
  function setup() {
    const model = window.MobileOrderModel, board = window.OrderBoardModel;
    const navigation = window.OrderManagerNavigation, list = window.OrderManagerViews;
    if (!model || !board || !navigation || !list) return;
    const media = matchMedia('(max-width: 900px)');
    const enabled = () => media.matches && document.body.dataset.orderSource === 'shopify'
      && new URLSearchParams(location.search).get('printmo_list_preview') !== '0';
    let storage; try { storage = localStorage; } catch { /* Optional preferences. */ }
    const state = model.create(storage, board.sourceFilter), records = new Map();
    const progressDrafts = new Map();
    let area = 'orders', selected = new Set(), selectionMode = false, busy = false, frame = 0;
    let editor = null, origin = null, pendingLeave = null, previousEnabled = false;
    let currentRows = [], lastResults = [], restoredScroll = false, returnFocus = null;
    const titles = { orders: 'Orders', supplies: 'Supplies', print: 'Print', more: 'More' };
    const el = (tag, copy, className) => { const node = document.createElement(tag); if (copy != null) node.textContent = copy; if (className) node.className = className; return node; };
    const button = (copy, action, className = '') => { const node = el('button', copy, className); node.type = 'button'; node.addEventListener('click', action); return node; };
    const icon = path => `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
    const paths = { orders: 'M8 4h12v17H4V4h4m0-2h8v4H8zM8 11h8M8 16h5', supplies: 'm3 7 9-4 9 4v11l-9 4-9-4zM3 7l9 4 9-4M12 11v11', print: 'M7 8V3h10v5M7 17H3V8h18v9h-4M7 14h10v7H7zM17 11h1', more: 'M4 6h16M4 12h16M4 18h16' };
    const root = el('section', null, 'mobile-workspace'); root.id = 'mobile-order-workspace'; root.hidden = true;
    root.setAttribute('aria-labelledby', 'mobile-workspace-title');
    root.innerHTML = `<header class="mw-heading"><div><h1 id="mobile-workspace-title">Orders</h1><p class="mw-count"></p><p class="mw-refresh-status" aria-hidden="true"></p></div><button type="button" class="mw-refresh" aria-label="Refresh orders">${icon('M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 13 3M18 18A8 8 0 0 1 5 15')}<span>Refresh</span></button></header>
      <div class="mw-subviews" role="group" aria-label="Work area views"></div>
      <label class="mw-delivery" hidden>Delivery<select aria-label="Filter Print orders by delivery"></select></label>
      <div class="mw-toolbar"><label class="mw-search"><span class="visually-hidden">Search this work area</span><input type="search" maxlength="120" placeholder="Search orders or customers" autocomplete="off"></label><button type="button" class="mw-select" aria-pressed="false">Select</button><button type="button" class="mw-filters" aria-haspopup="dialog">Filters</button></div>
      <div class="mw-tools"></div><div class="mw-selection" hidden></div>
      <div class="mw-feedback" role="status" aria-live="polite" hidden></div>
      <details class="mw-results" hidden><summary></summary><ul></ul></details>
      <div class="mw-scroll" tabindex="-1"><div class="mw-rows" role="list" aria-label="Orders"></div><div class="mw-empty" hidden></div><div class="mw-more" hidden></div></div>`;
    document.getElementById('orders-view').prepend(root);
    const $ = selector => root.querySelector(selector);
    const deliverySelect = $('.mw-delivery select');
    for (const [value, label] of board.DELIVERY_FILTERS) { const option = el('option', label); option.value = value; deliverySelect.append(option); }
    deliverySelect.addEventListener('change', () => changeView({ filters: { ...view().filters, delivery: deliverySelect.value } }));
    const scroll = $('.mw-scroll'), rows = $('.mw-rows'), search = $('.mw-search input'), feedback = $('.mw-feedback');
    const visibleRows = new Set();
    let visibilityFrame = 0, visibleSignature = '';
    function publishVisibleRows() {
      if (visibilityFrame) return;
      visibilityFrame = requestAnimationFrame(() => {
        visibilityFrame = 0;
        const keys = enabled() && area === 'orders' && !root.hidden
          ? currentRows.filter(row => !previewObserver || visibleRows.has(row.key)).slice(0, previewObserver ? undefined : 8).map(row => row.key) : [];
        const signature = JSON.stringify([area, view().stage, keys]);
        if (signature === visibleSignature) return;
        visibleSignature = signature;
        document.dispatchEvent(new CustomEvent('printmo:mobile-recognition-visible', { detail: { keys } }));
      });
    }
    const previewObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
      for (const entry of entries) entry.isIntersecting ? visibleRows.add(entry.target.dataset.orderKey) : visibleRows.delete(entry.target.dataset.orderKey);
      publishVisibleRows();
    }, { root: scroll, rootMargin: '160px 0px', threshold: 0 }) : null;
    const nav = el('nav', null, 'mw-navigation'); nav.hidden = true; nav.setAttribute('aria-label', 'Work areas');
    for (const name of model.AREAS) {
      const item = button('', () => navigation.navigateMobile(name)); item.dataset.mobileAreaTarget = name;
      item.innerHTML = icon(paths[name]) + `<span>${titles[name]}</span>`; nav.append(item);
    }
    document.getElementById('mobile-command-surface').append(nav);

    function sheet(title, className = '') {
      const dialog = el('dialog', null, `mw-sheet ${className}`);
      const id = `mw-sheet-${document.querySelectorAll('.mw-sheet').length}`;
      const heading = el('h2', title); heading.id = id; dialog.setAttribute('aria-labelledby', id);
      const header = el('header'); header.append(heading, button('Close', () => dialog.close()));
      const content = el('div', null, 'mw-sheet-content'); dialog.append(header, content); document.body.append(dialog);
      dialog.addEventListener('close', () => { if (returnFocus?.isConnected && returnFocus.getClientRects().length) returnFocus.focus({ preventScroll: true }); });
      return { dialog, content };
    }
    const filters = sheet('Filters and sort'), actions = sheet('Order actions'), discard = sheet('Discard quantity changes?');
    const discardCopy = el('p', 'Your printed quantity has not been saved.');
    discard.content.append(discardCopy, button('Stay here', () => { pendingLeave = null; discard.dialog.close(); }),
      button('Discard changes', () => { const proceed = pendingLeave; pendingLeave = null; editor = null; discard.dialog.close(); render(); proceed?.(); }));
    function announce(copy, error = false) { feedback.hidden = !copy; feedback.textContent = copy; feedback.classList.toggle('mw-error', error); }
    const dirty = () => editor && !editor.submitted && String(editor.value) !== String(editor.baseCount);
    function guard(proceed) {
      if (!enabled()) return true;
      if (busy || list.workflowState().busy || list.workflowState().reviewing) { announce('Finish the current action before leaving.'); return false; }
      if (dirty()) {
        pendingLeave = proceed; returnFocus = document.activeElement;
        if (!discard.dialog.open) discard.dialog.showModal();
        return false;
      }
      if (editor) { editor = null; render(); }
      return true;
    }
    navigation.setMobileGuard(guard);
    function guarded(proceed) { if (guard(proceed)) proceed(); }
    const orders = () => window.getOrderManagerBoardSnapshot?.() || [];
    const findOrder = key => orders().find(order => board.orderKey(order) === key);
    const view = () => state.get(area === 'more' ? 'orders' : area);
    function captureAnchor() {
      const top = scroll.getBoundingClientRect().top;
      const nodes = [...rows.children];
      const index = nodes.findIndex(node => node.getBoundingClientRect().bottom > top);
      return { key: nodes[index]?.dataset.orderKey, index: Math.max(0, index), offset: nodes[index] ? nodes[index].getBoundingClientRect().top - top : 0, scrollTop: scroll.scrollTop };
    }
    function restoreAnchor(saved) {
      if (!saved) return;
      const node = records.get(saved.key)?.node || rows.children[Math.min(saved.index, rows.children.length - 1)];
      if (node?.isConnected) scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top - saved.offset;
      else scroll.scrollTop = saved.scrollTop;
    }
    function remember() { if (area !== 'more') state.update(area, { scrollTop: scroll.scrollTop }); }
    function resetSelection() { selected.clear(); selectionMode = false; }
    function changeView(patch) {
      guarded(() => {
        state.update(area, { ...patch, scrollTop: 0 }); resetSelection();
        if (patch.stage) navigation.navigateMobile(area, { subview: patch.stage, guarded: true });
        render(false); scroll.scrollTop = 0;
        (patch.filters?.delivery ? deliverySelect : $('.mw-subviews select'))?.focus({ preventScroll: true });
      });
    }
    function syncArea() {
      const next = document.body.dataset.mobileArea || 'orders';
      if (next !== area) {
        remember(); area = next; resetSelection(); editor = null; lastResults = []; announce('');
        for (const item of [filters, actions]) if (item.dialog.open) item.dialog.close();
        restoredScroll = true;
      }
      if (area !== 'more' && document.body.dataset.mobileSubview) state.update(area, { stage: document.body.dataset.mobileSubview });
      render();
    }
    function updateEnabled() {
      const active = enabled();
      if (active === previousEnabled) { schedule(); return; }
      previousEnabled = active;
      document.body.dataset.mobileWorkspace = String(active);
      nav.hidden = !active; root.hidden = !active;
      if (active) {
        document.body.dataset.mobileArea = area;
        navigation.navigateMobile(area, { subview: view().stage, destination: document.body.dataset.activeView || 'orders', guarded: true });
      } else {
        for (const item of [filters, actions, discard]) if (item.dialog.open) item.dialog.close();
        if (document.body.dataset.orderSource !== 'shopify') editor = null;
        resetSelection(); root.inert = false;
      }
      render();
    }
    function openOrder(key) {
      guarded(() => {
        const order = findOrder(key); if (!order) return announce('This order is no longer available. Refresh the list.', true);
        origin = { area, key, index: currentRows.findIndex(row => row.key === key), anchor: captureAnchor() };
        records.get(key)?.open.focus({ preventScroll: true });
        window.openDetail?.(order);
      });
    }
    function restoreDetail() {
      if (!origin || document.body.classList.contains('detail-open')) return;
      const saved = origin; origin = null;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (!enabled() || area !== saved.area || document.body.classList.contains('detail-open')) return;
        render(); restoreAnchor(saved.anchor);
        const row = records.get(saved.key) || records.get(currentRows[Math.min(saved.index, currentRows.length - 1)]?.key);
        (row?.open || search).focus({ preventScroll: true });
        if (!records.has(saved.key)) announce('The opened order is no longer in this view.');
      }));
    }
    function makeRow(row) {
      const node = el('article', null, 'mw-row'); node.dataset.orderKey = row.key; node.setAttribute('role', 'listitem');
      const checkLabel = el('label', null, 'mw-row-selection'), check = document.createElement('input'); check.type = 'checkbox';
      checkLabel.append(check); check.addEventListener('change', () => { check.checked ? selected.add(row.key) : selected.delete(row.key); renderSelection(); });
      const open = button('', () => openOrder(row.key), 'mw-row-open');
      const preview = el('div', null, 'mw-row-preview'), previewButton = button('', () => openOrder(row.key), 'mw-preview-open');
      const previewMedia = el('span', null, 'mw-preview-media'), previewCaption = el('span', null, 'mw-preview-caption');
      previewButton.append(previewMedia); preview.append(previewButton, previewCaption); preview.hidden = true;
      const identity = el('div', null, 'mw-row-identity'), customer = el('strong'), number = el('span', null, 'mw-row-number'); identity.append(customer, number);
      const delivery = el('div', null, 'mw-row-delivery'); delivery.hidden = true;
      const meta = el('div', null, 'mw-row-meta'), detail = el('div', null, 'mw-row-detail'), attention = el('div', null, 'mw-row-attention');
      const stage = el('span', null, 'mw-row-stage'), date = el('span', null, 'mw-row-target');
      const age = el('div', null, 'mw-row-age'), ageValue = el('strong');
      age.append(el('span', 'Order age'), ageValue);
      const rail = el('div', null, 'mw-row-rail'); rail.hidden = true;
      const prints = el('div', null, 'mw-row-prints'), printValue = el('span', null, 'mw-print-value');
      const printLabel = el('span', null, 'mw-print-label');
      printLabel.innerHTML = icon('M6 3h8l4 4v14H6zM14 3v5h4M9 12h6M9 16h6'); printLabel.append(el('span', 'Prints')); prints.append(printLabel, printValue);
      meta.append(stage, date);
      open.append(identity, meta, detail, attention);
      const status = el('div', null, 'mw-row-status'); status.hidden = true;
      const action = button('Actions', () => openActions([row.key], action), 'mw-row-actions');
      const progress = button('', () => startProgress(row.key), 'mw-progress');
      node.append(checkLabel, preview, open, rail, action, progress, status);
      node.addEventListener('click', event => { if (!event.target.closest('button, input, label, form')) openOrder(row.key); });
      previewObserver?.observe(node);
      return { node, checkLabel, check, open, customer, number, meta, stage, date, age, ageValue, rail, detail, attention, action, progress, preview, previewButton, previewMedia, previewCaption, delivery, prints, printValue, status, signature: '', previewSignature: '' };
    }
    function renderPreview(row, record, recognition, order) {
      const preview = recognition?.preview || {};
      const signature = JSON.stringify([preview, window.OrderGarmentSummary?.models?.(order)?.[0]?.key]);
      record.previewButton.disabled = busy;
      record.previewButton.setAttribute('aria-label', `Open preview and order details for ${row.number}, ${row.customer}`);
      if (record.previewSignature === signature) return;
      record.previewSignature = signature;
      record.previewMedia.replaceChildren(); record.previewMedia.dataset.state = preview.state || 'unavailable';
      record.previewCaption.textContent = preview.kind === 'artwork' ? 'Order artwork' : preview.kind === 'catalog' ? 'Garment reference' : preview.kind === 'garment' ? 'Garment summary' : '';
      record.previewCaption.hidden = !record.previewCaption.textContent;
      if (preview.url && preview.state !== 'failed') {
        const image = document.createElement('img'); image.alt = '';
        image.loading = 'lazy'; image.decoding = 'async';
        image.addEventListener('load', () => {
          if (record.previewSignature === signature) record.previewMedia.dataset.state = 'ready';
        });
        image.addEventListener('error', () => {
          if (record.previewSignature !== signature) return;
          window.MobileOrderRecognition?.markPreviewFailed?.(order, preview.identity);
          record.previewSignature = ''; record.signature = ''; schedule();
        }, { once: true });
        record.previewMedia.append(image); image.src = preview.url;
      } else {
        const garment = window.OrderGarmentSummary?.models?.(order)?.[0];
        if (garment && window.OrderGarmentSummary?.diagram) {
          record.previewMedia.innerHTML = window.OrderGarmentSummary.diagram({ ...garment, locations: [] });
          record.previewCaption.textContent = 'Garment summary'; record.previewCaption.hidden = false;
        } else {
          const mark = document.createElement('img'); mark.alt = ''; mark.src = 'Assets/order-preview-mark.svg'; mark.width = 46; mark.height = 40;
          record.previewMedia.append(mark, el('span', preview.state === 'loading' ? 'Loading preview' : preview.state === 'failed' ? 'Preview unavailable' : 'No preview available', 'mw-preview-state'));
        }
      }
    }
    function renderRecognition(row, record, recognition, order) {
      const active = area === 'orders';
      record.node.classList.toggle('mw-row-recognition', active);
      record.preview.hidden = !active; record.status.hidden = !active || (!record.detail.textContent && !row.target); record.rail.hidden = !active; record.delivery.hidden = !active;
      record.meta.hidden = active;
      if (!active) {
        record.meta.append(record.stage, record.date);
        if (record.meta.parentNode !== record.open) record.open.append(record.meta, record.detail, record.attention);
        else record.open.append(record.detail, record.attention);
        record.delivery.remove(); record.prints.remove(); return;
      }
      record.number.append(record.delivery);
      record.rail.append(record.age, record.stage, record.prints);
      record.printValue.textContent = row.materials.prints.label; record.prints.dataset.state = row.materials.prints.value;
      record.status.append(record.detail, record.date); record.node.append(record.attention);
      const delivery = recognition?.delivery || { kind: 'unknown', label: 'Delivery method unknown' };
      record.delivery.dataset.kind = delivery.kind;
      const deliveryPaths = {
        pickup: 'M3 10h18M5 10v10h14V10M3 10l2-7h14l2 7M9 20v-6h6v6',
        'in-store': 'M3 10h18M5 10v10h14V10M3 10l2-7h14l2 7M9 20v-6h6v6',
        shipping: 'M3 6h11v12H3zM14 10h4l3 4v4h-7M5 18a2 2 0 1 0 4 0M15 18a2 2 0 1 0 4 0',
        'pickup-point': 'M3 6h11v12H3zM14 10h4l3 4v4h-7M5 18a2 2 0 1 0 4 0M15 18a2 2 0 1 0 4 0',
        'local-delivery': 'M12 3a7 7 0 0 0-7 7c0 5 7 11 7 11s7-6 7-11a7 7 0 0 0-7-7M9 10h6M12 7v6',
        mixed: 'M3 4h8v8H3zM13 12h8v8h-8zM7 12v5h6M17 12V7h-6',
        none: 'M3 3l18 18M6 3h12v15M3 6v15h15',
        unknown: 'M9 9a3 3 0 1 1 4 3c-1 .5-1 1-1 2M12 18h.01M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20'
      };
      const deliveryPath = deliveryPaths[delivery.kind] || deliveryPaths.unknown;
      record.delivery.innerHTML = icon(deliveryPath); record.delivery.append(el('span', delivery.label));
      record.open.setAttribute('aria-label', `Open ${row.number}, ${row.customer}. ${row.stageLabel}. ${record.age.getAttribute('aria-label')}. ${delivery.label}.`);
      renderPreview(row, record, recognition, order);
    }
    function renderRow(row, record) {
      record.checkLabel.hidden = !selectionMode; record.check.checked = selected.has(row.key);
      record.check.setAttribute('aria-label', `Select ${row.number}, ${row.customer}`); record.check.disabled = busy;
      record.node.classList.toggle('is-selected', selected.has(row.key)); record.action.hidden = selectionMode;
      record.node.classList.toggle('mw-row-selecting', selectionMode);
      const order = area === 'orders' || area === 'print' ? findOrder(row.key) : null;
      const recognition = area === 'orders' ? window.MobileOrderRecognition?.describe?.(order) : null;
      const age = area === 'orders' ? model.orderAge(row.receivedAt) : null;
      const signature = JSON.stringify([row, area, selectionMode, recognition, age]);
      if (record.signature !== signature) {
        record.signature = signature;
        record.customer.textContent = row.customer; record.number.textContent = `${row.number} · ${row.provider === 'etsy' ? 'Etsy' : 'PrintMO'}${row.synthetic ? ' · TEST' : ''}`;
        if (row.rush) record.number.append(el('span', 'Rush', 'order-rush-marker'));
        record.open.setAttribute('aria-label', `Open ${row.number}, ${row.customer}`);
        record.stage.textContent = row.stageLabel;
        record.date.textContent = area === 'orders' ? (row.target?.label || '').replace(/^Overdue/, 'Past target').replace(/^Due/, 'Target') : row.target?.label || 'No date set';
        record.date.className = `mw-row-target${row.target?.tone ? ` mw-date-${row.target.tone}` : ''}`;
        record.date.hidden = area === 'orders' && !row.target;
        record.date.setAttribute('aria-label', row.target?.accessible || record.date.textContent);
        if (age) {
          record.ageValue.textContent = age.label; record.age.setAttribute('aria-label', age.accessible);
          record.age.classList.toggle('mw-age-unavailable', age.label === 'Unavailable');
        }
        const incompleteItems = area === 'print' ? order?.canonical?.commerce?.lineItemsComplete === false : row.partial;
        const facts = [
          ...(area === 'supplies' ? [`${row.quantities.garments} garments`] : []),
          ...(area !== 'orders' && incompleteItems ? ['Item quantities unavailable'] : []),
          ...(area === 'orders' && row.stage === 'blanks_cart' && row.materials.blanks.value === 'cart' ? [] : [`Blanks: ${row.materials.blanks.label}`]),
          ...(area === 'orders' ? [] : [`Prints: ${row.materials.prints.label}`]),
          ...(area === 'supplies' && row.accounting ? [`${row.accounting.accountedGarments}/${row.accounting.expectedGarments} received`] : [])
        ];
        record.detail.textContent = facts.join(' · '); record.detail.hidden = !facts.length;
        record.action.textContent = area === 'orders' ? '' : 'Actions';
        if (area === 'orders') record.action.innerHTML = icon('M5 12h.01M12 12h.01M19 12h.01');
        record.action.setAttribute('aria-label', 'Order actions for ' + row.number + ', ' + row.customer);
        record.action.setAttribute('aria-haspopup', 'dialog');
        const warnings = board.indicators(row).filter(item => item.label !== 'Materials marked ready'
          && (area !== 'orders' || !['Needs blanks', 'No mockup', 'Cached data'].includes(item.label)));
        if (row.bundle) warnings.push({ label: `Bundle: ${row.bundle}`, tone: 'neutral' });
        if (area === 'supplies' && row.supplier?.label) warnings.push({ label: `${row.supplier.label}${row.supplier.stale ? ' · check overdue' : ''}`, tone: row.supplier.stale ? 'warning' : 'neutral' });
        record.attention.replaceChildren(...warnings.map(item => el('span', item.label, `mw-indicator-${item.tone}`))); record.attention.hidden = !warnings.length;
        record.progress.textContent = `${row.progress.printed}/${row.progress.printable} printed · Update`;
        record.progress.setAttribute('aria-label', `Update printed quantity for ${row.number}, ${row.progress.printed} of ${row.progress.printable}`);
        renderRecognition(row, record, recognition, order);
      }
      record.progress.hidden = area !== 'print' || selectionMode;
      record.action.disabled = busy; record.progress.disabled = busy;
      record.open.disabled = busy;
      record.previewButton.disabled = busy;
    }
    function renderProgress(row, record) {
      if (record.progress.hidden) { record.progressEditor?.form.remove(); record.progressEditor = null; return; }
      const order = findOrder(row.key);
      const state = window.getPrintProgressSaveState?.(order);
      const pending = state?.saving || progressDrafts.get(row.key)?.pending;
      const shownCount = state?.saving ? state.confirmedProgress : row.progress.printed;
      const draft = progressDrafts.get(row.key);
      const total = draft?.confirmedTotal ?? row.progress.printable;
      const label = pending ? 'Saving…' : draft ? 'Review quantity' : 'Update';
      record.progress.textContent = `${shownCount}/${total} printed · ${label}`;
      record.progress.setAttribute('aria-label', `${label} for ${row.number}, ${shownCount} of ${total} printed`);
      record.progress.disabled = busy || Boolean(pending) || editor?.key === row.key;
      renderEditor(row, record);
    }

    function renderEditor(row, record) {
      const draft = editor?.key === row.key ? editor : null;
      if (!draft) { record.progressEditor?.form.remove(); record.progressEditor = null; return; }
      if (record.progressEditor?.draft !== draft) {
        record.progressEditor?.form.remove();
        const form = el('form', null, 'mw-progress-editor');
        const label = el('label', 'Printed quantity'), input = document.createElement('input');
        input.type = 'number'; input.inputMode = 'numeric'; input.min = '0'; input.step = '1'; input.value = draft.value;
        input.id = 'mw-progress-input'; label.htmlFor = input.id;
        const message = el('p', '', 'mw-error'); message.id = 'mw-progress-error'; message.setAttribute('role', 'alert');
        input.setAttribute('aria-describedby', message.id);
        const save = button('Save quantity', () => {}, 'mw-primary'); save.type = 'submit';
        const cancel = button('Cancel', () => {
          progressDrafts.delete(draft.key); editor = null; render(); record.progress.focus({ preventScroll: true });
        });
        form.append(label, input, message, save, cancel); form.noValidate = true;
        input.addEventListener('input', () => {
          draft.value = input.value;
          if (draft.validationError) { draft.error = ''; draft.validationError = false; }
          const latest = list.getSnapshot().rows.find(item => item.key === draft.key);
          updateProgressEditor(draft, record.progressEditor, draft.confirmedTotal ?? latest?.progress.printable);
          search.disabled = busy || dirty();
          deliverySelect.disabled = busy || dirty();
        });
        form.addEventListener('submit', event => { event.preventDefault(); void saveProgress(draft, record); });
        record.progressEditor = { draft, form, input, message, save, cancel };
        record.node.append(form);
        requestAnimationFrame(() => {
          if (editor !== draft || !input.isConnected) return;
          input.focus({ preventScroll: true }); revealEditorInput();
        });
      }
      updateProgressEditor(draft, record.progressEditor, draft.confirmedTotal ?? row.progress.printable);
    }

    function updateProgressEditor(draft, { input, message, save, cancel }, total) {
      input.max = Number.isInteger(total) && total > 0 ? String(total) : '';
      message.hidden = !draft.error;
      if (message.textContent !== draft.error) message.textContent = draft.error;
      const result = model.progressInput(findOrder(draft.key), draft.value, total);
      const retrying = draft.retry && result.count === draft.attemptedCount;
      save.textContent = draft.pending ? 'Saving…' : retrying ? 'Retry save' : result.label || 'Save quantity';
      input.disabled = save.disabled = cancel.disabled = Boolean(draft.pending);
    }

    function startProgress(key) {
      guarded(() => {
        const row = currentRows.find(item => item.key === key), order = findOrder(key);
        if (!row || !order || window.getPrintProgressSaveState?.(order)?.saving) return;
        const { printed, printable } = row.progress;
        editor = progressDrafts.get(key) || {
          key, baseCount: printed, baseTotal: printable, value: String(printed), error: '',
        };
        announce('');
        render();
      });
    }

    async function saveProgress(draft, record) {
      if (busy || draft.pending || editor !== draft) return;
      const { key } = draft;
      const order = findOrder(key), row = list.getSnapshot().rows.find(item => item.key === key);
      const total = draft.confirmedTotal ?? row?.progress.printable;
      const result = model.progressInput(order, draft.value, total);
      const shared = window.getPrintProgressSaveState?.(order);
      const retry = draft.retry && draft.attemptedCount === result.count && shared?.error
        && shared.desiredProgress === result.count && typeof window.retryPrintProgress === 'function';
      if (result.error || !row) {
        draft.error = result.error || 'This order is unavailable. Refresh and review the order.';
        draft.validationError = true;
        updateProgressEditor(draft, record.progressEditor, total);
        return;
      }
      if (!retry && (row.progress.printed !== draft.baseCount || total !== draft.baseTotal)) {
        draft.baseCount = row.progress.printed;
        draft.baseTotal = total;
        draft.error = `Currently saved: ${draft.baseCount} of ${total}. Compare it with your entry before saving.`;
        draft.validationError = false;
        draft.retry = false;
        updateProgressEditor(draft, record.progressEditor, total);
        return;
      }

      draft.pending = true;
      draft.submitted = true;
      draft.attemptedCount = result.count;
      draft.error = '';
      draft.validationError = false;
      progressDrafts.set(key, draft);
      render();
      let saved = false;
      try {
        const options = {
          mode: 'absolute', baseCount: draft.baseCount, baseTotal: draft.baseTotal, total,
          replacePending: shared?.error?.requiresReview,
        };
        saved = retry ? await window.retryPrintProgress(order, schedule)
          : await window.saveProductionProgress(order, result.count, schedule, options);
        if (!saved) throw window.getPrintProgressSaveState?.(order)?.error
          || new Error('The printed quantity could not be confirmed. Try saving again.');
      } catch (error) {
        const settled = window.getPrintProgressSaveState?.(order);
        draft.error = window.productionProgressErrorMessage?.(error, settled) || error.message;
        const review = ['PRINT_PROGRESS_CONFLICT', 'VERSION_CONFLICT', 'INVALID_PRINTED_COUNT'].includes(error.code);
        draft.retry = !review && error.status !== 403 && error.code !== 'PRINT_PROGRESS_READ_ONLY';
        if (review) {
          const current = list.getSnapshot().rows.find(item => item.key === key)?.progress;
          draft.baseCount = error.details?.current?.printedCount ?? settled?.confirmedProgress ?? current?.printed ?? draft.baseCount;
          draft.confirmedTotal = error.details?.current?.garmentCount ?? settled?.confirmedTotal;
          draft.baseTotal = draft.confirmedTotal ?? current?.printable ?? settled?.total ?? draft.baseTotal;
        }
      } finally {
        draft.pending = false;
      }
      if (saved) {
        progressDrafts.delete(key);
        if (editor === draft) {
          const anchor = captureAnchor();
          const shown = record.progressEditor?.form;
          const returnFocus = shown?.contains(document.activeElement) || document.activeElement === document.body;
          editor = null;
          render();
          if (returnFocus) {
            const target = records.get(key)?.progress || records.get(currentRows[Math.min(anchor.index, currentRows.length - 1)]?.key)?.open || search;
            target.focus({ preventScroll: true });
          }
          const latest = findOrder(key) || order;
          const stage = board.stageForOrder(latest);
          announce(`${row.number}: ${latest.progress}/${total} saved${stage !== row.stage ? ` · ${stage === 'completed' ? 'Moved to Printed' : 'Returned to To Print'}` : ''}.`);
          return;
        }
      }
      render();
    }
    function openActions(keys, opener, compact = true) {
      guarded(() => {
        if (compact && keys.length === 1 && window.OrderActions) {
          window.OrderActions.open(keys[0], opener);
          return;
        }
        actions.content.replaceChildren(); returnFocus = opener;
        actions.dialog.querySelector('h2').textContent = keys.length === 1 ? 'Order actions' : `${keys.length} selected orders`;
        const jobs = keys.map(findOrder).filter(Boolean), stages = jobs.map(board.stageForOrder);
        const relevant = item => !item.hidden
          && (item.value !== 'supplier' || stages.every(stage => stage === 'to_order'))
          && (item.value !== 'ordered' || stages.every(stage => stage === 'blanks_cart'))
          && (item.value !== 'bundle' || keys.length > 1)
          && (item.value !== 'unbundle' || jobs.some(order => order.bundle));
        for (const item of list.actions(keys).filter(relevant)) {
          const control = button(item.label, () => { actions.dialog.close(); void runAction(keys, item.value, opener); });
          control.disabled = !item.enabled;
          actions.content.append(control);
          if (!item.enabled) actions.content.append(el('p', item.reason, 'mw-action-reason'));
        }
        actions.dialog.showModal();
      });
    }
    async function runAction(keys, value, opener, retry = false) {
      if (busy) return;
      const savedAnchor = captureAnchor(), savedArea = area, savedStage = view().stage;
      busy = true;
      render();
      try {
        const result = retry ? await list.retryMobile(opener) : await list.reviewMobile(keys, value, opener);
        if (result) {
          lastResults = result.results || [];
          const successes = new Set(lastResults.filter(item => item.outcome === 'saved').map(item => item.key));
          successes.forEach(key => selected.delete(key));
          const label = board.STAGES.find(stage => stage.id === value.split(':')[1])?.label;
          announce(result.notice || `${successes.size} of ${lastResults.length} orders saved${label ? ` · Moved to ${label}` : ''}.`, lastResults.some(item => item.outcome !== 'saved'));
        }
      } catch (error) { announce(error.message, true); }
      finally {
        busy = false;
        if (enabled()) navigation.navigateMobile(savedArea, { subview: savedStage, guarded: true });
        render(); restoreAnchor(savedAnchor);
        const target = opener?.isConnected && opener.getClientRects().length ? opener : rows.querySelector('button') || search;
        target.focus({ preventScroll: true });
      }
    }
    function renderSelection() {
      const host = $('.mw-selection'); host.hidden = !selectionMode;
      $('.mw-select').setAttribute('aria-pressed', String(selectionMode)); $('.mw-select').textContent = selectionMode ? 'Done' : 'Select';
      if (!selectionMode) return;
      host.replaceChildren(el('strong', `${selected.size} selected`));
      host.append(button('Select matching', () => { selected = new Set(currentRows.map(row => row.key)); render(); }),
        button('Clear', () => { selected.clear(); render(); }));
      const action = button('Actions', () => openActions([...selected], action, false), 'mw-primary'); action.disabled = !selected.size || busy; host.append(action);
      for (const [key, record] of records) { record.check.checked = selected.has(key); record.node.classList.toggle('is-selected', selected.has(key)); }
    }
    function openFilters() {
      guarded(() => {
        filters.content.replaceChildren(); returnFocus = $('.mw-filters');
        const form = el('form'), current = view();
        const sortLabel = el('label', 'Sort orders'), sort = document.getElementById('order-list-sort').cloneNode(true); sort.removeAttribute('id'); sort.value = current.sort; sortLabel.append(sort); form.append(sortLabel);
        for (const original of document.querySelectorAll('#order-list-filters > label')) {
          const label = original.cloneNode(true), select = label.querySelector('select'), key = select.dataset.listFilter;
          if (key === 'payment') {
            const values = new Set(list.getSnapshot().rows.map(row => String(row.financialStatus || 'UNKNOWN').toUpperCase().replace(/\s+/g, '_'))); values.add(current.filters.payment);
            select.replaceChildren(...['all', ...[...values].filter(value => value !== 'all').sort()].map(value => { const option = el('option', value === 'all' ? 'All statuses' : value.replace(/_/g, ' ').toLowerCase()); option.value = value; return option; }));
          }
          select.value = current.filters[key]; form.append(label);
        }
        const apply = button('Apply filters', () => {}, 'mw-primary'); apply.type = 'submit';
        form.append(apply, button('Clear filters', () => { state.clear(area); filters.dialog.close(); resetSelection(); navigation.navigateMobile(area, { subview: view().stage, guarded: true }); render(false); scroll.scrollTop = 0; }), button('Cancel', () => filters.dialog.close()));
        form.addEventListener('submit', event => {
          event.preventDefault(); const values = Object.fromEntries([...form.querySelectorAll('[data-list-filter]')].map(select => [select.dataset.listFilter, select.value]));
          state.update(area, { sort: sort.value, filters: values, scrollTop: 0 }); resetSelection(); filters.dialog.close(); render(false); scroll.scrollTop = 0;
        });
        filters.content.append(form); filters.dialog.showModal();
      });
    }
    function renderSubviews(snapshot) {
      const host = $('.mw-subviews'), current = view();
      const signature = JSON.stringify([area, current.stage, snapshot.counts, snapshot.total]);
      if (host.dataset.signature === signature) return;
      host.dataset.signature = signature; host.replaceChildren(); host.hidden = area === 'more';
      if (area === 'orders') {
        const label = el('label', 'Stage'), select = document.createElement('select'); select.setAttribute('aria-label', 'Filter orders by stage');
        const stages = [{ id: 'all', label: 'All stages' }, ...board.STAGES, ...(snapshot.counts.unknown ? [{ id: 'unknown', label: 'Unknown stage' }] : [])];
        for (const stage of stages) { const option = el('option', `${stage.label} (${stage.id === 'all' ? snapshot.total : snapshot.counts[stage.id] || 0})`); option.value = stage.id; select.append(option); }
        select.value = current.stage; select.addEventListener('change', () => changeView({ stage: select.value })); label.append(select); host.append(label);
      } else if (area !== 'more') {
        for (const id of model.LOCAL_STAGES[area]) {
          const label = { to_order: 'To order', blanks_cart: 'In cart', blanks_ordered: 'Ordered', print: 'To Print', completed: 'Printed' }[id];
          const control = button(`${label} (${snapshot.counts[id] || 0})`, () => guarded(() => {
            state.update(area, { stage: id, scrollTop: 0 }); resetSelection();
            navigation.navigateMobile(area, { subview: id, guarded: true }); render(false); scroll.scrollTop = 0;
            $('.mw-subviews [aria-pressed="true"]')?.focus({ preventScroll: true });
          }));
          control.setAttribute('aria-pressed', String(current.stage === id)); host.append(control);
        }
      }
    }
    function renderTools() {
      const host = $('.mw-tools');
      const signature = JSON.stringify([area, view().stage, window.productionPlanner?.filterLabel?.(), document.getElementById('ss-last-result')?.classList.contains('hidden')]);
      if (host.dataset.signature === signature) return;
      host.dataset.signature = signature; host.replaceChildren(); host.hidden = !['supplies', 'print'].includes(area);
      if (area === 'supplies') {
        host.append(button('Receive Batches', () => guarded(() => { returnFocus = document.activeElement; void window.blanksBatchFoundation?.openReceiveOverlay(); })),
          button('Supplies tools', () => guarded(() => {
            actions.content.replaceChildren(); actions.dialog.querySelector('h2').textContent = 'Supplies tools'; returnFocus = document.activeElement;
            const entries = [['Manual add checklist', () => document.getElementById('manual-add-checklist-btn')?.click()],
              ['View last S&S result', () => document.getElementById('ss-last-result')?.click()],
              ['Cart garment requirements', () => window.cartGarmentView?.openMobile?.()]];
            for (const [label, act] of entries) {
              const control = button(label, () => { actions.dialog.close(); act(); });
              if (label === 'View last S&S result' && document.getElementById('ss-last-result')?.classList.contains('hidden')) {
                control.disabled = true; control.textContent = 'No saved S&S result';
              }
              actions.content.append(control);
            }
            actions.content.append(el('p', 'Open an order to manage its blank allocations and item details.', 'mw-action-reason'));
            actions.dialog.showModal();
          })));
      } else if (area === 'print') {
        host.append(button('Plan production', () => guarded(() => window.productionPlanner?.open('queue'))),
          button('Today’s run', () => guarded(() => window.productionPlanner?.open('run'))));
        const filter = window.productionPlanner?.filterLabel?.();
        if (filter && view().stage === 'print') host.append(el('span', filter, 'mw-action-reason'), button('Show all', () => window.productionPlanner.clearFilter()));
      }
    }
    function render(preserve = true) {
      if (!enabled()) { publishVisibleRows(); return; }
      const activeView = document.body.dataset.activeView || 'orders';
      root.hidden = activeView !== 'orders';
      for (const control of nav.querySelectorAll('button')) {
        const active = control.dataset.mobileAreaTarget === area;
        control.setAttribute('aria-current', active ? 'page' : 'false');
      }
      if (root.hidden) { publishVisibleRows(); return; }
      const anchor = preserve ? captureAnchor() : null;
      const snapshot = list.getSnapshot();
      $('#mobile-workspace-title').textContent = titles[area];
      const more = area === 'more';
      $('.mw-toolbar').hidden = more; $('.mw-rows').hidden = more; $('.mw-more').hidden = !more;
      $('.mw-count').textContent = more ? 'Other work areas' : '';
      const result = more ? null : state.browse(area, snapshot);
      renderSubviews(result ? { ...snapshot, counts: result.counts, total: result.matched } : snapshot); renderTools();
      $('.mw-delivery').hidden = area !== 'print';
      deliverySelect.value = more ? 'all' : view().filters.delivery;
      deliverySelect.disabled = busy || dirty();
      if (more) {
        $('.mw-selection').hidden = true; $('.mw-empty').hidden = true;
        const host = $('.mw-more');
        if (!host.children.length) for (const [destination, label] of [['storefronts', 'Storefronts'], ['browseTemplates', 'Browse Templates'], ['reports', 'Storefront Reports'], ['prepared', 'Prepared Orders'], ['drafts', 'Draft Orders'], ['inventory', 'Inventory'], ['previous', 'History'], ['storage', 'Studio activity']]) host.append(button(label, () => navigation.navigateMobile('more', { destination })));
        publishVisibleRows(); return;
      }
      if (area === 'print' && view().stage === 'print' && window.productionPlanner?.matchesOrder) {
        result.rows = result.rows.filter(row => window.productionPlanner.matchesOrder(findOrder(row.key)));
        result.shown = result.rows.length;
      }
      currentRows = result.rows;
      search.disabled = busy || dirty();
      const refreshing = Boolean(window.OrderManagerLoadUi?.busy);
      $('.mw-refresh').disabled = busy || refreshing || document.body.dataset.boardLoadState === 'loading';
      $('.mw-refresh').setAttribute('aria-busy', String(refreshing));
      const refreshMessage = window.OrderManagerLoadUi?.message || '';
      $('.mw-refresh-status').textContent = refreshMessage || (area === 'orders' && currentRows.some(row => row.stale) ? 'Some order data may be out of date.' : '');
      // Refresh messages already have a shared live announcement; the aggregate
      // freshness note is ordinary readable context, never a repeated card row.
      $('.mw-refresh-status').setAttribute('aria-hidden', String(Boolean(refreshMessage)));
      $('.mw-refresh span').textContent = refreshing ? (document.body.dataset.orderRefreshState === 'queued' ? 'Queued' : 'Refreshing…') : document.body.dataset.boardLoadState === 'loading' ? 'Loading' : 'Refresh';
      const keys = new Set(currentRows.map(row => row.key)); selected = new Set([...selected].filter(key => keys.has(key)));
      const filtersCount = Object.values(view().filters).filter(value => value !== 'all').length;
      $('.mw-filters').textContent = filtersCount ? `Filters (${filtersCount})` : 'Filters'; search.value = view().query;
      const loadState = document.body.dataset.boardLoadState;
      $('.mw-count').textContent = document.body.dataset.orderQueueState === 'incomplete' ? 'Order list incomplete' : document.body.dataset.orderQueueState === 'partial' ? 'Order list is still loading…' : !snapshot.total && loadState === 'loading' ? 'Loading orders…'
        : !snapshot.total && loadState === 'error' ? 'Orders unavailable'
          : `${result.shown} ${result.shown === 1 ? 'order' : 'orders'}${view().query || filtersCount ? ' matching' : ''}${snapshot.identityErrors ? ` · ${snapshot.identityErrors} unavailable` : ''}`;
      for (const [key, record] of records) if (!keys.has(key) && editor?.key !== key) { previewObserver?.unobserve(record.node); visibleRows.delete(key); record.node.remove(); records.delete(key); }
      let cursor = rows.firstChild;
      for (const row of currentRows) {
        let record = records.get(row.key); if (!record) { record = makeRow(row); records.set(row.key, record); }
        renderRow(row, record); renderProgress(row, record); if (record.node !== cursor) rows.insertBefore(record.node, cursor); cursor = record.node.nextSibling;
      }
      if (editor && !keys.has(editor.key)) {
        const record = records.get(editor.key);
        if (record) {
          rows.append(record.node);
          const latest = snapshot.rows.find(row => row.key === editor.key);
          if (latest) renderProgress(latest, record);
        }
      }
      renderSelection();
      const load = document.body.dataset.boardLoadState, empty = $('.mw-empty'); empty.hidden = result.shown > 0 || Boolean(editor);
        if (!empty.hidden) {
        empty.replaceChildren(el('p', ['loading', 'partial'].includes(load) ? 'Loading orders…' : load === 'error' ? (snapshot.total ? 'No cached orders match. Refresh failed.' : 'Orders could not be loaded.') : snapshot.total ? 'No orders match this view.' : 'No active orders.'));
        if (load === 'error') empty.append(button('Try again', refresh));
        else if (load === 'ready' && (view().query || filtersCount || (area === 'orders' && view().stage !== 'all'))) empty.append(button('Clear filters', () => { state.clear(area); navigation.navigateMobile(area, { subview: view().stage, guarded: true }); render(false); }));
      }
      if (load === 'error' && snapshot.total) announce('Refresh failed. Showing cached orders; use Refresh to try again.', true);
      const results = $('.mw-results'); results.hidden = !lastResults.length;
      if (lastResults.length) {
        results.querySelector('summary').textContent = `${lastResults.filter(item => item.outcome === 'saved').length} of ${lastResults.length} orders saved`;
        results.querySelector('ul').replaceChildren(...lastResults.map(item => el('li', `${item.number}: ${item.message}`)));
        const old = results.querySelector('button'); old?.remove();
        if (list.workflowState().remaining.length) {
          const retry = button('Retry remaining steps', () => void runAction([], '', retry, true)); results.append(retry); results.open = true;
        } else if (lastResults.some(item => item.outcome !== 'saved')) results.open = true;
      }
      root.setAttribute('aria-busy', String(busy));
      if (restoredScroll) { scroll.scrollTop = view().scrollTop; restoredScroll = false; }
      else if (preserve) restoreAnchor(anchor);
      publishVisibleRows();
    }
    function schedule() { if (!frame) frame = requestAnimationFrame(() => { frame = 0; render(); }); }
    function revealEditorInput() {
      if (!enabled() || !editor || root.hidden) return;
      const input = root.querySelector('#mw-progress-input');
      if (!input || document.activeElement !== input) return;
      const bounds = scroll.getBoundingClientRect(), rect = input.getBoundingClientRect();
      if (rect.bottom > bounds.bottom - 12) scroll.scrollTop += rect.bottom - bounds.bottom + 12;
      else if (rect.top < bounds.top + 12) scroll.scrollTop += rect.top - bounds.top - 12;
    }
    const resizeEditor = () => requestAnimationFrame(() => requestAnimationFrame(revealEditorInput));
    window.addEventListener('resize', resizeEditor);
    window.visualViewport?.addEventListener('resize', resizeEditor);
    function refresh() { guarded(() => document.getElementById('order-manager-refresh-btn')?.click()); }
    $('.mw-refresh').addEventListener('click', refresh);
    board.sourceFilter.subscribe(schedule);
    $('.mw-filters').addEventListener('click', openFilters);
    $('.mw-select').addEventListener('click', () => guarded(() => { selectionMode = !selectionMode; selected.clear(); render(); }));
    search.addEventListener('input', () => { editor = null; state.update(area, { query: search.value, scrollTop: 0 }); selected.clear(); render(false); scroll.scrollTop = 0; });
    scroll.addEventListener('scroll', remember, { passive: true });
    document.addEventListener('printmo:mobile-area-changed', syncArea);
    document.addEventListener('printmo:workspace-changed', syncArea);
    document.addEventListener('printmo:detail-closed', restoreDetail);
    document.addEventListener('printmo:production-planning-filter', () => {
      if (enabled() && area === 'print' && window.productionPlanner?.filterLabel?.()) navigation.navigateMobile('print', { subview: 'print', guarded: true });
      schedule();
    });
    for (const name of ['printmo:refresh-status', 'printmo:board-updated', 'printmo:blanks-accounting-updated', 'printmo:progress-save', 'printmo:mobile-recognition-updated']) document.addEventListener(name, schedule);
    const detail = document.getElementById('detail-overlay');
    if (detail) new MutationObserver(restoreDetail).observe(detail, { attributes: true, attributeFilter: ['class', 'aria-hidden'] });
    new MutationObserver(updateEnabled).observe(document.body, { attributes: true, attributeFilter: ['data-order-source', 'data-board-load-state'] });
    media.addEventListener('change', updateEnabled);
    window.MobileOrderWorkspace = Object.freeze({ refresh: schedule, getState: () => ({ area, ...view(), selected: [...selected], busy }) });
    updateEnabled();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setup, { once: true }); else setup();
})();
