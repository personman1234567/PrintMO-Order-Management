(function () {
  const checkboxIds = [
    'chk-blanks',
    'chk-prints',
    'chk-blanks-ordered',
    'chk-prints-ordered'
  ];
  const readinessSequences = [
    {
      key: 'blanks',
      orderedId: 'chk-blanks-ordered',
      readyId: 'chk-blanks',
      orderedLabel: 'Blanks ordered',
      readyLabel: 'Blanks ready'
    },
    {
      key: 'prints',
      orderedId: 'chk-prints-ordered',
      readyId: 'chk-prints',
      orderedLabel: 'Prints ordered',
      readyLabel: 'Prints ready'
    }
  ];
  let mockupObserver = null;
  let mockupFrameResizeObserver = null;
  let mockupFrameResizeScheduled = false;
  let itemTableObserver = null;
  let designFilesObserver = null;
  let readyApplyObserver = null;
  let designFilesEnhanceScheduled = false;
  let currentDetailOrder = null;
  let savedNotesText = '';
  const noteDraftStore = window.OrderDetailState.createNoteDraftStore();
  let activeNotesOrderKey = '';
  let notesSavedFlashTimer = null;
  let selectedMockupIndex = 0;
  let assetViewerCloseTimer = null;
  let detailTabControllerWired = false;
  let detailHydrationGeneration = 0;
  let detailHydrationController = null;
  let overviewProgressObserver = null;
  let targetDateContext = null;
  let placementContext = null;
  let materialMenu = null;
  let materialSavePending = false;
  let materialUndo = null;
  let materialContextOrder = null;
  const materialOptions = window.OrderBoardModel.MATERIAL_OPTIONS;

  function materialSnapshot(order) {
    return {
      stage: order?.productionStage || order?.canonical?.production?.stage || 'received',
      blanksStatus: Number(Boolean(Number(order?.blanksStatus || 0))),
      blanksOrdered: Number(Boolean(Number(order?.blanksOrdered || 0))),
      printsStatus: Number(Boolean(Number(order?.printsStatus || 0))),
      printsOrdered: Number(Boolean(Number(order?.printsOrdered || 0))),
      printsOnSavedSheet: Boolean(order?.printsOnSavedSheet)
    };
  }

  function materialValue(kind, state) {
    return window.OrderBoardModel.materialForOrder(state, kind).value;
  }

  function materialPatch(kind, value, state) {
    return window.OrderBoardModel.materialPatch(kind, value, state);
  }

  function materialReference(order) {
    return order?._provider && (order._orderKey || order._gid)
      ? { provider: order._provider, orderKey: order._orderKey || order._gid } : order?.name;
  }

  function closeMaterialMenu({ focus = false } = {}) {
    const context = materialMenu;
    materialMenu = null;
    const menu = document.getElementById('material-status-menu');
    if (menu) {
      if (menu.matches(':popover-open')) menu.hidePopover();
      menu.hidden = true;
    }
    context?.button?.setAttribute('aria-expanded', 'false');
    if (focus) context?.button?.focus({ preventScroll: true });
    return context?.button || null;
  }

  function syncMaterialStatuses() {
    const tracking = document.getElementById('material-status-tracking');
    if (!tracking) return;
    const order = currentDetailOrder;
    const active = Boolean(order?._candidate && document.body.dataset.orderSource === 'shopify');
    tracking.hidden = !active;
    if (!active) { closeMaterialMenu(); return; }
    if (materialContextOrder !== order) {
      closeMaterialMenu();
      materialContextOrder = order;
      materialUndo = null;
      const feedback = document.getElementById('material-status-feedback');
      if (feedback) feedback.textContent = '';
    }
    const state = materialSnapshot(order);
    for (const kind of ['prints', 'blanks']) {
      const button = document.getElementById(`material-${kind}-button`);
      if (!button) continue;
      const value = materialValue(kind, state), label = materialOptions[kind].find(option => option[0] === value)[1];
      button.dataset.state = value;
      button.disabled = materialSavePending || Boolean(order._historyReadOnly) || order._capabilities?.productionWrite === false;
      button.setAttribute('aria-label', `${kind === 'prints' ? 'Print' : 'Blanks'} status: ${label}`);
      button.querySelector('.material-status-value').textContent = label;
    }
    const undo = document.getElementById('material-status-undo');
    if (undo) { undo.hidden = !materialUndo; undo.disabled = materialSavePending; }
  }

  function materialFeedback(copy, error = false) {
    const node = document.getElementById('material-status-feedback');
    if (node) {
      node.textContent = copy;
      node.parentElement.classList.toggle('is-error', error);
    }
  }

  async function saveMaterialStatus(kind, value, undoPatch) {
    const order = currentDetailOrder;
    if (!order || materialSavePending || order._historyReadOnly || order._capabilities?.productionWrite === false) return;
    const before = materialSnapshot(order);
    if (!undoPatch && materialValue(kind, before) === value) { closeMaterialMenu({ focus: true }); return; }
    const patch = undoPatch || materialPatch(kind, value, before);
    const reference = materialReference(order);
    const button = document.getElementById(`material-${kind}-button`);
    closeMaterialMenu({ focus: true });
    materialSavePending = true;
    materialUndo = null;
    syncMaterialStatuses();
    materialFeedback('Saving status…');
    try {
      await window.api.updateReady(reference, patch);
      const localPatch = { ...patch };
      if (patch.stage) {
        localPatch.productionStage = patch.stage;
        localPatch.status = ['blanks_cart', 'blanks_ordered'].includes(patch.stage) ? 'blanks'
          : patch.stage === 'to_order' ? 'toOrder' : patch.stage === 'received' ? 'received'
          : patch.stage === 'completed' ? 'print' : patch.stage;
        delete localPatch.stage;
      }
      Object.assign(order, localPatch);
      const touched = typeof patchLocalOrders === 'function' ? patchLocalOrders([reference], localPatch) : null;
      if (touched && typeof renderBoardFromLocalState === 'function') await renderBoardFromLocalState(touched);
      if (currentDetailOrder !== order) return;
      syncCanonicalProductionControls(order);
      const saved = materialSnapshot(order);
      if (!undoPatch) {
        const previous = Object.fromEntries(Object.keys(patch).map(key => [key, before[key]]));
        // Ordering retires the saved-sheet mark; reversing it does not revive stale preparation.
        if (kind === 'prints' && ['ordered', 'hand'].includes(value)) previous.printsOnSavedSheet = false;
        materialUndo = { order, kind, patch: previous, saved: JSON.stringify(saved) };
      }
      const label = materialOptions[kind].find(option => option[0] === materialValue(kind, saved))[1];
      materialFeedback(undoPatch ? 'Status change undone.' : `${kind === 'prints' ? 'Prints' : 'Blanks'}: ${label}.`);
    } catch (error) {
      if (currentDetailOrder === order) materialFeedback(`Status was not saved. ${error?.message || 'Try again.'}`, true);
    } finally {
      materialSavePending = false;
      syncMaterialStatuses();
      if (currentDetailOrder === order) button?.focus();
    }
  }

  function openMaterialMenu(kind, button) {
    const order = currentDetailOrder;
    if (!order || button.disabled) return;
    if (materialMenu?.kind === kind) { closeMaterialMenu({ focus: true }); return; }
    closeMaterialMenu();
    const menu = document.getElementById('material-status-menu'), options = document.getElementById('material-status-options');
    if (!menu || !options) return;
    const current = materialValue(kind, materialSnapshot(order));
    document.getElementById('material-status-menu-title').textContent = kind === 'prints' ? 'Print status' : 'Blanks status';
    options.replaceChildren(...materialOptions[kind].map(([value, label]) => {
      const option = document.createElement('button');
      option.type = 'button'; option.setAttribute('role', 'menuitemradio'); option.setAttribute('aria-checked', String(value === current));
      const copy = document.createElement('span'); copy.textContent = label;
      option.append(copy);
      if (value === current) {
        // Official Material Symbols Outlined, optical size 20 / weight 400:
        // https://raw.githubusercontent.com/google/material-design-icons/master/symbols/web/check/materialsymbolsoutlined/check_20px.svg
        const check = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        check.setAttribute('viewBox', '0 -960 960 960'); check.setAttribute('height', '20'); check.setAttribute('width', '20');
        check.classList.add('material-option-check'); check.setAttribute('aria-hidden', 'true'); check.setAttribute('focusable', 'false');
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', 'M389-267 195-460l51-52 143 143 325-324 51 51-376 375Z');
        check.append(path); option.append(check);
      }
      option.addEventListener('click', () => saveMaterialStatus(kind, value));
      return option;
    }));
    menu.hidden = false;
    materialMenu = { kind, button, order };
    button.setAttribute('aria-expanded', 'true');
    menu.showPopover();
    positionMaterialMenu(button, menu);
    options.querySelector('[aria-checked="true"]')?.focus();
  }

  function positionMaterialMenu(button, menu) {
    const viewport = window.visualViewport;
    const bounds = { left: viewport?.offsetLeft || 0, top: viewport?.offsetTop || 0,
      width: viewport?.width || window.innerWidth, height: viewport?.height || window.innerHeight };
    const margin = 12, gap = 6, anchor = button.getBoundingClientRect();
    const width = Math.min(216, Math.max(0, bounds.width - margin * 2));
    menu.style.width = `${width}px`;
    menu.style.maxHeight = 'none';
    const naturalHeight = menu.getBoundingClientRect().height;
    const above = Math.max(0, anchor.top - bounds.top - margin - gap);
    const below = Math.max(0, bounds.top + bounds.height - margin - anchor.bottom - gap);
    const useBelow = naturalHeight <= below || below >= above;
    const available = useBelow ? below : above;
    menu.style.maxHeight = `${Math.min(naturalHeight, available)}px`;
    const height = menu.getBoundingClientRect().height;
    const left = Math.max(bounds.left + margin, Math.min(anchor.right - width, bounds.left + bounds.width - margin - width));
    const top = useBelow ? anchor.bottom + gap : anchor.top - gap - height;
    menu.style.left = `${left}px`;
    menu.style.top = `${Math.max(bounds.top + margin, Math.min(top, bounds.top + bounds.height - margin - height))}px`;
  }

  function wireMaterialStatuses() {
    const tracking = document.getElementById('material-status-tracking');
    if (!tracking || tracking.dataset.wired) return;
    tracking.dataset.wired = 'true';
    for (const kind of ['prints', 'blanks']) {
      const button = document.getElementById(`material-${kind}-button`);
      button?.addEventListener('click', () => openMaterialMenu(kind, button));
      button?.addEventListener('keydown', event => {
        if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); openMaterialMenu(kind, button); }
      });
    }
    tracking.addEventListener('keydown', event => {
      if (!materialMenu) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMaterialMenu({ focus: true }); return; }
      if (event.key === 'Tab') { closeMaterialMenu(); return; }
      const options = [...document.querySelectorAll('#material-status-options button')];
      const index = options.indexOf(event.target);
      if (index < 0) return;
      const next = event.key === 'ArrowDown' ? (index + 1) % options.length : event.key === 'ArrowUp' ? (index + options.length - 1) % options.length : event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : null;
      if (next !== null) { event.preventDefault(); options[next]?.focus(); }
    });
    document.addEventListener('pointerdown', event => {
      if (materialMenu && !document.getElementById('material-status-menu')?.contains(event.target)
          && !materialMenu.button.contains(event.target)) closeMaterialMenu();
    });
    const dismissMovedMenu = event => {
      const menu = document.getElementById('material-status-menu');
      const withinMenu = event?.target instanceof Node && menu?.contains(event.target);
      if (materialMenu && !withinMenu) closeMaterialMenu({ focus: Boolean(menu?.contains(document.activeElement)) });
    };
    window.addEventListener('resize', dismissMovedMenu);
    document.addEventListener('scroll', dismissMovedMenu, true);
    window.visualViewport?.addEventListener('resize', dismissMovedMenu);
    window.visualViewport?.addEventListener('scroll', dismissMovedMenu);
    document.getElementById('material-status-undo')?.addEventListener('click', () => {
      const undo = materialUndo;
      if (!undo || undo.order !== currentDetailOrder) return;
      if (JSON.stringify(materialSnapshot(currentDetailOrder)) !== undo.saved) {
        materialUndo = null; syncMaterialStatuses(); materialFeedback('The status changed again. Review its current value before changing it.', true); return;
      }
      void saveMaterialStatus(undo.kind, null, undo.patch);
    });
  }
  // The menu stays in the detail DOM while its native popover paints above clipping ancestors.
  window.OrderDetailMaterialMenu = Object.freeze({ isOpen: () => Boolean(materialMenu), close: closeMaterialMenu });

  function syncPrintPlacements(order) {
    const placeholder = document.getElementById('detail-mockups-placeholder');
    if (!placeholder) return;
    let section = document.getElementById('detail-print-placements');
    if (!section) {
      section = document.createElement('details');
      section.id = 'detail-print-placements';
      section.className = 'detail-print-placements';
      const summary = document.createElement('summary');
      summary.textContent = 'Print placements';
      section.append(summary);
      placeholder.after(section);
      section.addEventListener('toggle', () => {
        if (section.open && placementContext && !section.querySelector('form')) buildPlacementEditor(section, placementContext);
      });
    }
    const eligible = order?._candidate && (order._provider || 'shopify') === 'shopify'
      && !order._historyReadOnly && order._capabilities?.productionWrite !== false;
    section.hidden = !eligible || !window.OrderGarmentSummary?.models(order).length;
    const key = window.OrderDetailState.orderDraftKey(order);
    if (!eligible || placementContext?.key !== key) {
      section.open = false;
      section.querySelector('form')?.remove();
      placementContext = eligible ? { key, order, busy: false } : null;
    } else {
      placementContext.order = order;
      if (!section.open) section.querySelector('form')?.remove();
    }
  }

  function buildPlacementEditor(section, context) {
    section.querySelector('summary').textContent = 'Print placements';
    const order = context.order, api = window.OrderGarmentSummary;
    const garments = api.models(order);
    const baseline = JSON.parse(JSON.stringify(order.printPlacements || {}));
    const form = document.createElement('form');
    const make = (tag, copy, className) => {
      const node = document.createElement(tag);
      if (copy !== undefined) node.textContent = copy;
      if (className) node.className = className;
      return node;
    };
    form.append(make('p', 'Match each print to its garments and location. For products with printing included, add a placement. Sizes of the same garment and color are selected together.'));
    const rows = make('div');
    const controls = [];
    const prints = (order.items || []).filter(item => api.isPrint(item) && Number(item.qty ?? item.quantity) > 0);
    const addRow = (id, entry, print) => {
      const row = make('fieldset');
      row.append(make('legend', print ? `${print.title} · ${print.qty ?? print.quantity}` : 'Included / custom print'));
      const locationLabel = make('label', 'Print location');
      const location = make('select');
      location.required = true;
      location.append(new Option('Choose location', ''));
      Object.entries(api.placementLabels).forEach(([key, label]) => location.append(new Option(label, key)));
      location.value = entry?.placement || api.locationOf(print?.title) || '';
      locationLabel.append(location);
      row.append(locationLabel, make('span', 'Applies to', 'placement-applies-label'));
      const choices = [];
      for (const garment of garments) {
        const label = make('label', undefined, 'placement-garment-choice');
        const input = make('input'); input.type = 'checkbox';
        const ids = garment.lines.map(line => line.id).filter(Boolean);
        const recordedIds = ids.filter(id => entry?.garmentLineIds.includes(id));
        input.checked = recordedIds.length === ids.length && ids.length > 0;
        input.indeterminate = recordedIds.length > 0 && recordedIds.length < ids.length;
        input.onchange = () => { input.indeterminate = false; };
        label.append(input, make('span', `${garment.label} · ${garment.qty}`));
        row.append(label);
        choices.push({ input, ids, recordedIds });
      }
      const reset = make('button', 'Clear assignment', 'fullscreen-btn'); reset.type = 'button';
      reset.onclick = () => { choices.forEach(choice => { choice.input.checked = false; choice.input.indeterminate = false; }); };
      row.append(reset);
      rows.append(row);
      controls.push({ id, printItemId: print?.id || entry?.printItemId || null, location, choices });
    };
    Object.entries(baseline).forEach(([id, entry]) => addRow(id, entry, prints.find(item => item.id === entry.printItemId)));
    prints.filter(print => !Object.values(baseline).some(entry => entry.printItemId === print.id))
      .forEach(print => addRow(print.id, null, print));
    form.append(rows);
    const add = make('button', 'Add included / custom print', 'fullscreen-btn'); add.type = 'button';
    add.onclick = () => { addRow(`manual:${crypto.randomUUID()}`, null, null); controls.at(-1).location.focus(); };
    const save = make('button', 'Save placements', 'fullscreen-btn'); save.type = 'submit';
    const cancel = make('button', 'Close', 'fullscreen-btn'); cancel.type = 'button';
    cancel.onclick = () => { section.open = false; form.remove(); };
    const status = make('p', '', 'placement-save-status'); status.setAttribute('role', 'status');
    const actions = make('div', undefined, 'placement-editor-actions'); actions.append(add, save, cancel);
    form.append(actions, status);
    form.noValidate = true;
    form.onsubmit = async event => {
      event.preventDefault();
      if (context.busy || placementContext !== context) return;
      const changes = {};
      for (const control of controls) {
        const garmentLineIds = [...new Set(control.choices.flatMap(choice => choice.input.indeterminate
          ? choice.recordedIds : choice.input.checked ? choice.ids : []))];
        if (garmentLineIds.length && !control.location.value) {
          status.textContent = 'Choose a print location for each selected garment.'; control.location.focus(); return;
        }
        const value = garmentLineIds.length ? { printItemId: control.printItemId, placement: control.location.value, garmentLineIds } : null;
        if (JSON.stringify(value) !== JSON.stringify(baseline[control.id] || null)) changes[control.id] = value;
      }
      if (!Object.keys(changes).length) { status.textContent = 'No assignment changes to save.'; return; }
      context.busy = true;
      Array.from(form.elements).forEach(input => { input.disabled = true; });
      status.textContent = 'Saving placements…';
      try {
        const result = await window.api.updatePrintPlacements(order._gid, changes, baseline);
        if (placementContext !== context) return;
        window.OrderDetailState.mergeCanonicalProductionState(order, result.production);
        status.textContent = 'Print placements saved.';
        syncSelectedMockup();
        section.open = false;
        form.remove();
        section.querySelector('summary').textContent = 'Print placements · Saved';
        section.querySelector('summary').focus({ preventScroll: true });
        document.getElementById('detail-mockups-placeholder')?.scrollIntoView({ block: 'nearest' });
      } catch (error) {
        if (placementContext === context) status.textContent = error.message || 'Placements could not save. Try again.';
      } finally {
        context.busy = false;
        Array.from(form.elements).forEach(input => { input.disabled = false; });
      }
    };
    section.append(form);
  }

  function renderTargetDate(order) {
    const section = document.getElementById('target-date-section');
    if (!section) return;
    section.hidden = !order?._candidate;
    if (section.hidden) return;
    const form = document.getElementById('target-date-form');
    const input = document.getElementById('target-date-input');
    const edit = document.getElementById('target-date-edit');
    const status = document.getElementById('target-date-status');
    const clear = document.getElementById('target-date-clear');
    const cancel = document.getElementById('target-date-cancel');
    const week = document.getElementById('target-date-week');
    const previous = document.getElementById('target-date-prev');
    const next = document.getElementById('target-date-next');
    const preview = document.getElementById('target-date-preview');
    const saved = document.getElementById('target-date-value');
    const model = window.OrderDetailState;
    const readOnly = Boolean(order._historyReadOnly) || order._capabilities?.productionWrite === false
      || typeof window.api?.updateTargetDate !== 'function';
    if (targetDateContext?.order !== order) {
      targetDateContext = { order, saving: false };
      status.textContent = '';
    }
    const context = targetDateContext;
    const stillActive = () => targetDateContext === context && currentDetailOrder === order
      && document.getElementById('detail-overlay')?.classList.contains('visible');
    const today = model.shopToday();
    const current = order.targetDate || null;
    form.hidden = readOnly;
    saved.hidden = !readOnly;
    if (readOnly) {
      saved.textContent = model.targetDatePresentation(order)?.full || 'No target date';
      targetDateContext = null;
      return;
    }

    // Hydration can update this same order. Preserve an unsaved choice and
    // its original conflict baseline, and keep week browsing separate.
    if (!context.editing && (context.baseline !== current || !context.anchor)) {
      context.baseline = current;
      input.value = current || '';
      context.anchor = current || today;
    }
    for (const control of form.elements) control.disabled = context.saving;
    const refresh = () => {
      const draft = model.targetDatePresentation({ ...order, targetDate: input.value });
      preview.textContent = draft?.label || 'No date set';
      preview.title = draft?.accessible || '';
      clear.hidden = !current;
      cancel.hidden = !context.editing;
      edit.hidden = Boolean(context.direct);
      input.hidden = !context.direct;
      document.getElementById('target-date-save').disabled = context.saving || !draft || input.value === current;
      drawTargetWeek(context.anchor, input.value, today, context.saving);
    };
    const browse = offset => {
      const dates = model.targetDateWeek(context.anchor, offset);
      if (!dates.some(Boolean)) return;
      context.anchor = dates.find(Boolean);
      context.direct = false;
      refresh();
    };
    previous.onclick = () => browse(-1);
    next.onclick = () => browse(1);
    const choose = () => {
      context.editing = context.direct || input.value !== (current || '');
      if (input.value && input.validity.valid) context.anchor = input.value;
      status.textContent = '';
      refresh();
    };
    week.onclick = event => {
      const button = event.target.closest('button[data-date]');
      if (!button || button.disabled) return;
      context.direct = false;
      input.value = button.dataset.date;
      choose();
    };
    edit.onclick = event => {
      context.direct = context.editing = true;
      refresh();
      input.focus();
      // Embedded browsers can disallow showPicker. The field stays usable.
      if (event.isTrusted) {
        try { input.showPicker?.(); } catch { /* Native input fallback. */ }
      }
    };
    input.oninput = input.onchange = choose;
    cancel.onclick = () => {
      context.direct = context.editing = false;
      context.anchor = null;
      status.textContent = '';
      renderTargetDate(order);
      edit.focus({ preventScroll: true });
    };
    refresh();
    const save = async value => {
      if (context.saving || readOnly || !stillActive() || value === (order.targetDate || null)) return;
      context.saving = true;
      status.textContent = 'Saving target date…';
      renderTargetDate(order);
      try {
        const result = await window.api.updateTargetDate(order.name, value, context.baseline);
        window.OrderDetailState.mergeCanonicalProductionState(order, result.production);
        context.baseline = order.targetDate || null;
        // Polling can replace the board object while this detail remains open.
        let touchedStatuses = [order.status || 'received'];
        if (typeof patchLocalOrders === 'function') {
          touchedStatuses = patchLocalOrders([order.name], cached => {
            window.OrderDetailState.mergeCanonicalProductionState(cached, {
              targetDate: result.production.targetDate, version: result.production.version ?? result.production.revision
            });
          });
        }
        context.direct = context.editing = false;
        context.anchor = null;
        if (stillActive()) {
          status.textContent = result.syncPending
            ? 'Target date saved. The board is syncing.'
            : value ? 'Target date saved.' : 'Target date cleared.';
        }
        if (typeof renderBoardFromLocalState === 'function') {
          try { await renderBoardFromLocalState(touchedStatuses); }
          catch (_) {
            if (stillActive()) status.textContent = 'Target date saved. Refresh the board to see it.';
          }
        }
      } catch (error) {
        const latest = error.production || error.details?.current;
        if (latest) window.OrderDetailState.mergeCanonicalProductionState(order, latest);
        if (stillActive()) {
          context.baseline = order.targetDate || null;
          status.textContent = error.code === 'TARGET_DATE_CONFLICT' || error.code === 'VERSION_CONFLICT'
            ? `Another device changed the date to ${model.targetDatePresentation(order)?.full || 'no date'}. Review your choice before saving again.`
            : error.message || 'Target date could not be saved. Try again.';
        }
      } finally {
        context.saving = false;
        if (stillActive()) {
          renderTargetDate(order);
          const focus = context.direct ? input : week.querySelector('[aria-pressed="true"]') || edit;
          focus.focus({ preventScroll: true });
        }
      }
    };
    form.onsubmit = event => {
      event.preventDefault();
      if (form.reportValidity()) void save(input.value);
    };
    clear.onclick = () => void save(null);
  }

  function drawTargetWeek(anchor, selected, today, saving) {
    const dates = window.OrderDetailState.targetDateWeek(anchor);
    const first = dates.find(Boolean);
    const last = dates.filter(Boolean).at(-1);
    const month = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC', month: first.slice(0, 7) === last.slice(0, 7) ? 'long' : 'short', year: 'numeric'
    }).formatRange(new Date(first), new Date(last));
    const dayLabel = new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeZone: 'UTC' });
    document.getElementById('target-date-month').textContent = month;
    document.getElementById('target-date-edit').setAttribute('aria-label', month + ', pick any date');
    document.getElementById('target-date-prev').disabled = saving || first === '0001-01-01';
    document.getElementById('target-date-next').disabled = saving || last === '9999-12-31';
    const week = document.getElementById('target-date-week');
    if (!week.childElementCount) {
      for (const day of ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']) {
        const button = document.createElement('button');
        button.type = 'button';
        button.append(day, document.createElement('strong'));
        week.append(button);
      }
    }
    dates.forEach((iso, i) => {
      const button = week.children[i];
      button.disabled = saving || !iso;
      button.dataset.date = iso || '';
      button.lastElementChild.textContent = iso ? Number(iso.slice(-2)) : '';
      button.setAttribute('aria-pressed', String(iso === selected));
      button.setAttribute('aria-current', iso === today ? 'date' : 'false');
      button.setAttribute('aria-label', iso ? dayLabel.format(new Date(iso)) : 'Unavailable');
    });
  }

  function normalizedStatusClass(value) {
    return `is-${String(value || 'unknown')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')}`;
  }

  function setStatusBadge(element, value, fallback) {
    if (!element) return;
    const label = String(value || fallback || 'Unknown').trim();
    element.textContent = label;
    element.className = `status-badge ${normalizedStatusClass(label)}`;
  }

  function money(value, currencyCode = 'USD') {
    const amount = value && typeof value === 'object' ? value.amount : value;
    const currency = (value && typeof value === 'object' && value.currencyCode)
      || currencyCode
      || 'USD';
    return (Number(amount) || 0).toLocaleString(undefined, {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  }

  function setText(id, value, fallback = '—') {
    const element = document.getElementById(id);
    if (element) element.textContent = value === undefined || value === null || value === '' ? fallback : String(value);
  }

  function formatDetailDate(value, fallback = '—') {
    const date = new Date(value);
    if (!value || Number.isNaN(date.getTime())) return fallback;
    return date.toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit'
    });
  }

  function normalizedStageLabel(value) {
    const stage = String(value || '').trim();
    if (!stage) return 'Received';
    return stage
      .replace(/_/g, ' ')
      .replace(/\b\w/g, character => character.toUpperCase());
  }

  function detailResponseData(result) {
    return result?.data || result?.detail?.data || null;
  }

  function canonicalLineItems(result) {
    const detailItems = result?.detail?.lineItems;
    if (Array.isArray(detailItems)) return detailItems;
    const richItems = detailResponseData(result)?.lineItems;
    if (Array.isArray(richItems)) return richItems;
    const summaryItems = result?.commerce?.lineItems;
    return Array.isArray(summaryItems) ? summaryItems : [];
  }

  function mergeCatalogPreview(existingPreview, incomingPreview) {
    if (!incomingPreview?.previewId) return existingPreview || null;
    const samePreview = String(existingPreview?.previewId || '') === String(incomingPreview.previewId);
    return {
      ...(samePreview ? existingPreview : {}),
      ...incomingPreview,
      // Detail reads intentionally return only opaque preview identities. Keep
      // the still-valid signed URL already loaded for this exact card preview
      // until the client refreshes it, so canonical detail hydration cannot
      // make a visible catalog thumbnail flash away.
      url: incomingPreview.url || (samePreview ? existingPreview?.url : '') || '',
      _previewState: incomingPreview._previewState || (samePreview ? existingPreview?._previewState : '') || undefined,
    };
  }

  function isInternalItemAttribute(attribute) {
    const key = String(attribute?.key || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    return key === 'group_id' || key === 'batch_id' || key === 'role';
  }

  function isOptionalPermissionError(error) {
    const code = String(error?.code || error?.extensions?.code || '').toUpperCase();
    const message = String(error?.message || error || '').toUpperCase();
    return code === 'ACCESS_DENIED' || message.includes('ACCESS_DENIED');
  }

  function dedupeDetailErrors(errors) {
    const seen = new Set();
    return errors.filter(error => {
      const key = `${error?.code || error?.extensions?.code || ''}|${error?.message || String(error)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function mergeCanonicalDetail(order, result) {
    if (!order || !result) return order;
    const detail = result.detail || {};
    const rich = detailResponseData(result) || {};
    const commerce = rich.commerce || result.commerce || {};
    const delivery = rich.delivery || {};
    const production = result.production || {};
    const customer = rich.customer || detail.customer || result.customer || {};
    const existingItems = new Map((order.items || []).map(item => [item.id, item]));
    const lineItems = canonicalLineItems(result);
    const canonicalAssets = Array.isArray(production.assets) ? production.assets : [];
    const assetsByLine = new Map();
    const unassignedAssets = [];
    canonicalAssets.forEach(asset => {
      if (!asset?.lineItemId) {
        unassignedAssets.push(asset);
        return;
      }
      const linked = assetsByLine.get(asset.lineItemId) || [];
      linked.push(asset);
      assetsByLine.set(asset.lineItemId, linked);
    });

    order.displayFinancialStatus = commerce.financialStatus || result.commerce?.financialStatus || order.displayFinancialStatus;
    order.displayFulfillmentStatus = commerce.fulfillmentStatus || result.commerce?.fulfillmentStatus || order.displayFulfillmentStatus;
    order.financialStatus = order.displayFinancialStatus;
    order.fulfillmentStatus = order.displayFulfillmentStatus;
    order.currencyCode = commerce.currencyCode || result.commerce?.currencyCode || order.currencyCode || 'USD';
    order.subtotal = commerce.subtotal?.amount ?? commerce.subtotal ?? result.commerce?.subtotal ?? order.subtotal;
    order.discount = commerce.discounts?.amount ?? commerce.discount ?? result.commerce?.discount ?? order.discount;
    order.total = commerce.total?.amount ?? commerce.total ?? result.commerce?.total ?? order.total;
    order.shopifyUpdatedAt = rich.shopifyUpdatedAt || result.shopifyUpdatedAt || order.shopifyUpdatedAt;
    order.shopifyNote = rich.note ?? detail.orderNote ?? order.shopifyNote ?? '';
    order.shippingAddress = delivery.shippingAddress || detail.shippingAddress || order.shippingAddress || null;
    order.billingAddress = delivery.billingAddress || detail.billingAddress || order.billingAddress || null;
    order.fulfillments = delivery.fulfillments || detail.fulfillments || order.fulfillments || [];
    order.email = customer.email || order.email || '';
    order.phone = customer.phone || order.phone || '';
    order.customer = customer;
    order.attention = result.attention || production.attention || order.attention || { required: false, reasons: [] };
    window.OrderDetailState.mergeCanonicalProductionState(order, production);
    order.productionStage = order.productionStage || order.status || 'received';
    if (Object.prototype.hasOwnProperty.call(production, 'internalNotes')) {
      order.notes = cleanNoteValue(production.internalNotes);
    }
    order.sync = result.sync || order.sync || {};
    order.canonicalDetail = result;
    window.OrderActions?.rememberDetail(order, result);

    if (lineItems.length) {
      order.items = lineItems.map(item => {
        const existing = existingItems.get(item.id) || {};
        const unitPrice = item.unitPrice?.amount ?? item.unitPrice ?? existing.unitPrice ?? existing.price ?? 0;
        const customAttributes = Array.isArray(item.customAttributes)
          ? item.customAttributes
          : existing.customAttributes || [];
        return {
          ...existing,
          id: item.id || existing.id,
          productId: item.productId || existing.productId || '',
          title: item.title || existing.title || '',
          variantTitle: item.variantTitle || existing.variantTitle || '',
          sku: item.sku || existing.sku || '',
          qty: Number(item.currentQuantity ?? item.quantity ?? existing.qty ?? 0),
          price: Number(unitPrice) || 0,
          unitPrice: Number(unitPrice) || 0,
          customAttributes,
          catalogPreview: mergeCatalogPreview(existing.catalogPreview, item.catalogPreview),
          assets: assetsByLine.get(item.id) || existing.assets || [],
          discountAllocations: item.discountAllocations || [],
          originalQuantity: Number(item.quantity ?? existing.originalQuantity ?? 0),
          currentQuantity: Number(item.currentQuantity ?? item.quantity ?? existing.qty ?? 0),
          originalTotal: item.originalTotal || null,
          currentTotal: item.currentTotal || null,
          totalDiscount: item.totalDiscount || null,
          vendor: item.vendor || null,
          unfulfilledQuantity: Number(item.unfulfilledQuantity || 0),
          requiresShipping: Boolean(item.requiresShipping)
        };
      });
      if (order.items.length && unassignedAssets.length) {
        order.items[0].assets = [...(order.items[0].assets || []), ...unassignedAssets];
      }
    }
    order.assets = canonicalAssets;

    const firstTracking = (order.fulfillments || [])
      .flatMap(fulfillment => fulfillment.tracking || fulfillment.trackingInfo || [])
      .find(tracking => tracking?.number || tracking?.url);
    if (firstTracking) {
      order.tracking = firstTracking;
      order.trackingNumber = firstTracking.number || '';
      order.trackingUrl = firstTracking.url || '';
    }
    return order;
  }

  function appendAddressLines(container, address, fallbackName) {
    if (!container) return;
    container.replaceChildren();
    const lines = addressLines(address, fallbackName);
    if (lines.length) {
      lines.forEach((line, index) => {
        const element = document.createElement(index === 0 ? 'strong' : 'span');
        element.textContent = line;
        container.appendChild(element);
      });
      return;
    }
    const unavailable = document.createElement('span');
    unavailable.className = 'redacted-info-badge';
    unavailable.textContent = 'Unavailable or restricted';
    container.appendChild(unavailable);
  }

  function createRichListItem(title, details = [], options = {}) {
    const item = document.createElement('article');
    item.className = `detail-rich-list-item${options.warning ? ' is-warning' : ''}`;
    const heading = document.createElement('strong');
    heading.textContent = title;
    item.appendChild(heading);
    const usableDetails = details.filter(Boolean);
    if (usableDetails.length) {
      const meta = document.createElement('div');
      meta.className = 'detail-rich-list-meta';
      usableDetails.forEach(value => {
        const span = document.createElement('span');
        span.textContent = value;
        meta.appendChild(span);
      });
      item.appendChild(meta);
    }
    return item;
  }

  function setDetailDataState(state, message = '', options = {}) {
    const container = document.getElementById('detail-data-status');
    const copy = document.getElementById('detail-data-status-copy');
    const retry = document.getElementById('detail-data-retry');
    if (!container || !copy || !retry) return;
    container.classList.remove('is-loading', 'is-warning', 'is-error', 'is-success');
    container.classList.toggle('hidden', state === 'ready' && !message);
    if (state !== 'ready') container.classList.add(`is-${state}`);
    copy.textContent = message;
    retry.classList.toggle('hidden', !options.retry);
    retry.disabled = Boolean(options.loading);
    if (!mockupThumbs().length) syncSelectedMockup();
  }

  function renderCanonicalItems(order, result) {
    const rawLineItems = canonicalLineItems(result);
    const lineItems = typeof consolidateLineItemsForDisplay === 'function'
      ? consolidateLineItemsForDisplay(rawLineItems, order.assets)
      : rawLineItems;
    const tbody = document.querySelector('#detail-items tbody');
    if (!tbody || !lineItems.length) return;
    const detailData = detailResponseData(result) || {};
    const commerce = detailData.commerce || result?.commerce || {};
    const delivery = detailData.delivery || result?.delivery || {};
    const currency = commerce.currencyCode || order.currencyCode || 'USD';
    const moneyOrUnavailable = value => value == null || (typeof value === 'object' && value.amount == null)
      ? 'Not returned'
      : money(value, currency);
    const fragment = document.createDocumentFragment();

    lineItems.forEach(item => {
      const row = document.createElement('tr');
      row.dataset.instructionKey = item._displayInstructionKey || '';
      if (item._displayMockupId) row.dataset.itemMockupId = item._displayMockupId;
      const quantity = Number(item.currentQuantity ?? item.quantity ?? 0);
      const unitPrice = item.unitPrice?.amount ?? item.unitPrice ?? 0;
      const allocatedDiscount = (item.discountAllocations || []).reduce((total, allocation) => {
        const allocationMoney = allocation?.allocatedAmountSet?.shopMoney || allocation;
        return total + (Number(allocationMoney?.amount) || 0);
      }, 0);
      const currentTotal = Number.isFinite(item._displayCurrentTotal)
        ? item._displayCurrentTotal
        : item.currentTotal?.amount
        ?? Math.max(0, (Number(unitPrice) * quantity) - allocatedDiscount);
      [
        String(quantity),
        item.title || 'Untitled item',
        item.sku || '—',
        item.variantTitle || '—',
        money(currentTotal, item.currentTotal?.currencyCode || currency)
      ].forEach((value, index) => {
        const cell = document.createElement('td');
        cell.textContent = value;
        cell.dataset.label = ['Qty', 'Item', 'SKU', 'Variant', 'Current total'][index];
        if (index === 4) cell.className = 'detail-money-cell';
        row.appendChild(cell);
      });
      fragment.appendChild(row);

    });
    tbody.replaceChildren(fragment);
    if (typeof renderCustomerItemInstructions === 'function') renderCustomerItemInstructions(order, rawLineItems);

    const shippingLine = Array.isArray(delivery.shippingLines) ? delivery.shippingLines[0] : null;
    const fulfillmentOrder = Array.isArray(delivery.fulfillmentOrders) ? delivery.fulfillmentOrders[0] : null;
    const shippingName = shippingLine?.title || fulfillmentOrder?.method?.presentedName || '';
    const deliveryType = String(shippingLine?.deliveryCategory || fulfillmentOrder?.method?.type || '').toUpperCase();
    const isPickup = /PICK|LOCAL/.test(deliveryType) || /PICKUP|LOCAL PICKUP/i.test(shippingName);
    const shippingLabel = isPickup
      ? `Local pickup · ${moneyOrUnavailable(commerce.shipping)}`
      : shippingName ? `${shippingName} · ${moneyOrUnavailable(commerce.shipping)}` : moneyOrUnavailable(commerce.shipping);
    const discount = commerce.discounts ?? commerce.discount ?? order.discount;
    const discountAmount = Number(discount?.amount ?? discount ?? 0);

    setText('detail-subtotal', moneyOrUnavailable(commerce.subtotal), money(order.subtotal, currency));
    setText('detail-shipping', shippingLabel, 'Not returned');
    setText('detail-discount', `-${money(discount, currency)}`, `-${money(order.discount, currency)}`);
    setText('detail-tax', moneyOrUnavailable(commerce.tax), 'Not returned');
    setText('detail-total', moneyOrUnavailable(commerce.total), money(order.total, currency));
    document.getElementById('detail-discount-row')?.classList.toggle('hidden', discountAmount === 0);

    const discountSection = document.getElementById('detail-item-discounts');
    const discountList = document.getElementById('detail-item-discounts-list');
    const discounts = Array.isArray(detailData.discounts) ? detailData.discounts : [];
    discountSection?.classList.toggle('hidden', discounts.length === 0);
    setText('detail-item-discounts-count', discounts.length, '0');
    if (discountList) {
      const items = discounts.map(discount => {
        const value = discount?.value?.type === 'percentage'
          ? `${Math.abs(Number(discount.value.percentage || 0))}% off`
          : discount?.value ? `${money(discount.value, currency)} off` : null;
        return createRichListItem(
          discount.label || discount.code || 'Discount',
          [value, normalizedStageLabel(discount.type), discount.description].filter(Boolean)
        );
      });
      discountList.replaceChildren(...items);
    }

    const taxSection = document.getElementById('detail-tax-details');
    const taxList = document.getElementById('detail-tax-details-list');
    const taxLines = rawLineItems.flatMap(item => item.taxLines || []);
    const taxGroups = Array.from(taxLines.reduce((groups, taxLine) => {
      const rate = Number(taxLine.rate || 0);
      const key = `${taxLine.title || 'Tax'}|${rate}`;
      const current = groups.get(key) || { title: taxLine.title || 'Tax', rate, amount: 0 };
      current.amount += Number(taxLine.amount?.amount ?? taxLine.amount ?? 0);
      groups.set(key, current);
      return groups;
    }, new Map()).values());
    taxSection?.classList.toggle('hidden', taxGroups.length === 0);
    setText('detail-tax-details-count', taxGroups.length, '0');
    if (taxList) taxList.replaceChildren(...taxGroups.map(taxLine =>
      createRichListItem(taxLine.title, [
        taxLine.rate ? `${(Number(taxLine.rate) * 100).toLocaleString(undefined, { maximumFractionDigits: 3 })}%` : null,
        money(taxLine.amount, currency)
      ].filter(Boolean))
    ));
  }

  function renderProductionContext(result) {
    const production = result?.production || {};
    const attention = result?.attention || production.attention || {};
    setText('production-stage-val', normalizedStageLabel(production.stage), 'Received');
    setText('production-bundle-val', production.bundleId || 'None', 'None');
    setText('production-revision-val', production.revision ?? production.version, '—');
    setText('production-updated-val', formatDetailDate(production.updatedAt), '—');
    const attentionBadge = document.getElementById('production-attention-badge');
    attentionBadge?.classList.toggle('hidden', !attention.required);
  }

  function canonicalDesignAssets(result) {
    const assets = Array.isArray(result?.production?.assets) ? result.production.assets : [];
    return assets.filter(asset => asset?.role !== 'mockup');
  }

  function applyCanonicalDesignMetadata(result) {
    if (document.getElementById('detail-design-panel')?.classList.contains('production-artwork-active')) return;
    const lineItemSizes = new Map(canonicalLineItems(result).map(item => {
      const size = (item.customAttributes || []).find(attribute => String(attribute?.key || '').trim().toLowerCase() === 'size_inches')?.value;
      return [item.id, String(size || '').trim()];
    }));
    const bySide = {
      front: canonicalDesignAssets(result).filter(asset => asset.side === 'front'),
      back: canonicalDesignAssets(result).filter(asset => asset.side === 'back'),
      extras: canonicalDesignAssets(result).filter(asset => !['front', 'back'].includes(asset.side))
    };
    [
      ['front', 'design-front-list', 'Front'],
      ['back', 'design-back-list', 'Back'],
      ['extras', 'design-extras-list', 'Extra']
    ].forEach(([side, listId, fallback]) => {
      const rows = Array.from(document.getElementById(listId)?.querySelectorAll('.design-tile, .design-file-row') || []);
      rows.forEach((row, index) => {
        const asset = bySide[side][index];
        if (!asset) return;
        const filename = String(asset.name || `${fallback} design ${index + 1}`).trim();
        const label = row.querySelector('.design-label');
        if (label) {
          label.textContent = filename;
          label.title = filename;
        }
        let meta = row.querySelector('.design-file-meta');
        if (!meta) {
          meta = document.createElement('div');
          meta.className = 'design-file-meta';
          row.appendChild(meta);
        }
        const dimensions = lineItemSizes.get(asset.lineItemId)
          || asset.dimensionsIn
          || asset.metadata?.dimensionsIn
          || asset.meta?.dimensionsIn
          || '';
        meta.textContent = [fallback, dimensions].filter(Boolean).join(' · ');
        meta.title = meta.textContent;
      });
    });
  }

  function fulfillmentTracking(fulfillment) {
    return fulfillment?.tracking || fulfillment?.trackingInfo || [];
  }

  function renderFulfillmentDetail(order, result) {
    const rich = detailResponseData(result) || {};
    const delivery = rich.delivery || {};
    const detail = result?.detail || {};
    const customerName = result?.customer?.displayName || orderContextParts(order.name).customer;
    appendAddressLines(
      document.getElementById('logistics-address-text'),
      delivery.shippingAddress || detail.shippingAddress || order.shippingAddress,
      customerName
    );
    appendAddressLines(
      document.getElementById('logistics-billing-text'),
      delivery.billingAddress || detail.billingAddress || order.billingAddress,
      customerName
    );

    const fulfillments = delivery.fulfillments || detail.fulfillments || [];
    const trackingContainer = document.getElementById('logistics-tracking-link');
    if (trackingContainer) {
      trackingContainer.replaceChildren();
      const tracking = fulfillments.flatMap(fulfillment => fulfillmentTracking(fulfillment));
      if (!tracking.length) {
        trackingContainer.textContent = 'No tracking number';
      } else {
        tracking.forEach((entry, index) => {
          const label = [entry.company, entry.number].filter(Boolean).join(' · ') || `Tracking ${index + 1}`;
          if (entry.url && /^https?:\/\//i.test(entry.url)) {
            const link = document.createElement('a');
            link.href = entry.url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = label;
            trackingContainer.appendChild(link);
          } else {
            const text = document.createElement('span');
            text.textContent = label;
            trackingContainer.appendChild(text);
          }
        });
      }
    }

    const list = document.getElementById('logistics-fulfillments-list');
    setText('logistics-fulfillments-count', fulfillments.length, '0');
    if (list) {
      if (!fulfillments.length) {
        const empty = document.createElement('p');
        empty.className = 'detail-inline-empty';
        empty.textContent = 'No fulfillments have been created.';
        list.replaceChildren(empty);
      } else {
        list.replaceChildren(...fulfillments.map((fulfillment, index) => {
          const trackingCount = fulfillmentTracking(fulfillment).length;
          return createRichListItem(
            fulfillment.name || `Fulfillment ${index + 1}`,
            [
              normalizedStageLabel(fulfillment.displayStatus || fulfillment.status),
              trackingCount ? `${trackingCount} tracking ${trackingCount === 1 ? 'entry' : 'entries'}` : 'No tracking',
              fulfillment.updatedAt ? `Updated ${formatDetailDate(fulfillment.updatedAt)}` : null
            ]
          );
        }));
      }
    }

    const serviceList = document.getElementById('logistics-service-list');
    if (serviceList) {
      const services = [
        ...(delivery.fulfillmentOrders || []).map(fulfillmentOrder => {
          const method = fulfillmentOrder.method || {};
          const window = method.maxDeliveryAt
            ? `Deliver by ${formatDetailDate(method.maxDeliveryAt)}`
            : method.minDeliveryAt ? `Delivery starts ${formatDetailDate(method.minDeliveryAt)}` : null;
          return createRichListItem(
            method.presentedName || normalizedStageLabel(method.type) || 'Delivery method',
            [method.serviceCode, normalizedStageLabel(method.type), window].filter(Boolean)
          );
        }),
        ...(delivery.shippingLines || []).map(line =>
          createRichListItem(
            line.title || 'Checkout shipping service',
            [line.code, normalizedStageLabel(line.deliveryCategory), line.currentPrice ? money(line.currentPrice) : null].filter(Boolean)
          )
        )
      ];
      if (!services.length) {
        const empty = document.createElement('p');
        empty.className = 'detail-inline-empty';
        empty.textContent = 'No shipping service was returned.';
        serviceList.replaceChildren(empty);
      } else {
        serviceList.replaceChildren(...services);
      }
    }
  }

  function renderCustomerAndOrder(order, result) {
    const rich = detailResponseData(result) || {};
    const customer = rich.customer || result?.detail?.customer || result?.customer || {};
    const detail = result?.detail || {};
    setText('customer-name-val', operationalDetailCustomerName(order), 'Unavailable');
    setText('customer-email-val', customer.email || order.email, 'Unavailable or restricted');
    setText('customer-phone-val', customer.phone || order.phone, 'Unavailable or restricted');
    setText('customer-locale-val', customer.locale, 'Not available');
    setText('customer-order-created-val', formatDetailDate(rich.createdAt || result?.createdAt || order.receivedAt), '—');
    setText('customer-order-updated-val', formatDetailDate(rich.shopifyUpdatedAt || result?.shopifyUpdatedAt), '—');
    setText('customer-order-note-val', rich.note ?? detail.orderNote, 'No customer checkout note');
    const conversion = rich.conversion;
    const conversionContainer = document.getElementById('customer-conversion-summary');
    if (conversionContainer) {
      if (!conversion) {
        const empty = document.createElement('p');
        empty.className = 'detail-inline-empty';
        empty.textContent = 'No conversion summary was returned for this order.';
        conversionContainer.replaceChildren(empty);
      } else {
        const visitDetails = visit => visit
          ? [
              visit.sourceDescription || visit.source,
              visit.sourceType ? normalizedStageLabel(visit.sourceType) : null,
              visit.occurredAt ? formatDetailDate(visit.occurredAt) : null
            ].filter(Boolean).join(' · ')
          : 'Not returned';
        conversionContainer.replaceChildren(
          createRichListItem('Conversion', [
            conversion.ready ? 'Attribution ready' : 'Attribution still processing',
            conversion.customerOrderIndex ? `Customer order #${conversion.customerOrderIndex}` : null,
            conversion.daysToConversion !== null && conversion.daysToConversion !== undefined ? `${conversion.daysToConversion} days to conversion` : null
          ].filter(Boolean)),
          createRichListItem('First attributed visit', [visitDetails(conversion.firstVisit)]),
          createRichListItem('Last attributed visit', [visitDetails(conversion.lastVisit)])
        );
      }
    }
  }

  function renderActivityAndExceptions(order, result) {
    const provider = String(result?.source?.provider || order?._provider || 'shopify').toLowerCase();
    const sourceLabel = provider === 'etsy' ? 'Etsy' : 'Shopify';
    const attention = result?.attention || result?.production?.attention || {};
    const sync = result?.sync || {};
    const detail = result?.detail || {};
    const reasons = Array.isArray(attention.reasons) ? attention.reasons.filter(Boolean) : [];
    const errors = dedupeDetailErrors([
      ...(Array.isArray(sync.errors) ? sync.errors : []),
      ...(Array.isArray(detail.errors) ? detail.errors : [])
    ]);
    const actionableErrors = errors.filter(error => !isOptionalPermissionError(error));
    const cancelledAt = result?.commerce?.cancelledAt || null;
    const attentionCount = reasons.length + actionableErrors.length + (cancelledAt ? 1 : 0);
    const badge = document.getElementById('tab-badge-attention');
    if (badge) {
      badge.textContent = String(attentionCount);
      badge.classList.toggle('hidden', attentionCount === 0);
    }
    const attentionState = document.getElementById('detail-attention-state');
    if (attentionState) {
      attentionState.textContent = attentionCount ? `${attentionCount} open` : 'Clear';
      attentionState.dataset.state = attentionCount ? 'attention' : 'clear';
    }

    const list = document.getElementById('detail-attention-list');
    if (list) {
      const entries = [
        ...(cancelledAt
          ? [createRichListItem(
              `${sourceLabel} order canceled`,
              [`Canceled ${formatDetailDate(cancelledAt)}`],
              { warning: true }
            )]
          : []),
        ...reasons.map(reason => createRichListItem('Production attention', [reason], { warning: true })),
        ...actionableErrors.map(error => createRichListItem(
          error.code || `${sourceLabel} detail warning`,
          [error.message || String(error)],
          { warning: true }
        ))
      ];
      if (!entries.length) {
        const empty = document.createElement('p');
        empty.className = 'detail-inline-empty';
        empty.textContent = 'No production exceptions require attention.';
        list.replaceChildren(empty);
      } else {
        list.replaceChildren(...entries);
      }
    }

    const timeline = document.getElementById('timeline-stream-container');
    if (timeline) {
      const events = [
        {
          title: 'Canonical detail loaded',
          meta: detail.fetchedAt || sync.fetchedAt,
          description: detail.partial || sync.partial
            ? `Available order data loaded with partial ${sourceLabel} results.`
            : `Current ${sourceLabel} commerce and PrintMO production data loaded.`
        },
        {
          title: `${sourceLabel} order updated`,
          meta: result?.shopifyUpdatedAt,
          description: `Latest ${sourceLabel} order modification time.`
        },
        {
          title: 'Production state updated',
          meta: result?.production?.updatedAt,
          description: result?.production?.updatedBy
            ? `Last changed by ${result.production.updatedBy}.`
            : 'Latest PrintMO production state.'
        }
      ].filter(event => event.meta);
      timeline.replaceChildren(...events.map(event => {
        const item = document.createElement('div');
        item.className = 'timeline-item';
        const dot = document.createElement('div');
        dot.className = 'timeline-icon-dot';
        dot.setAttribute('aria-hidden', 'true');
        const title = document.createElement('strong');
        title.textContent = event.title;
        const description = document.createElement('span');
        description.textContent = `${formatDetailDate(event.meta)} · ${event.description}`;
        item.append(dot, title, description);
        return item;
      }));
    }
    const liveTimeline = document.getElementById('timeline-stream-container');
    const sourceEvents = Array.isArray(detailResponseData(result)?.timeline) ? detailResponseData(result).timeline : [];
    if (liveTimeline) {
      if (!sourceEvents.length) {
        const empty = document.createElement('p');
        empty.className = 'detail-inline-empty';
        empty.textContent = `No ${sourceLabel} timeline events were returned.`;
        liveTimeline.replaceChildren(empty);
      } else liveTimeline.replaceChildren(...sourceEvents.map(event => {
        const item = document.createElement('div');
        item.className = 'timeline-item';
        const dot = document.createElement('div');
        dot.className = 'timeline-icon-dot';
        dot.setAttribute('aria-hidden', 'true');
        const title = document.createElement('strong');
        title.textContent = String(event.message || event.action || event.type || `${sourceLabel} order event`).replace(/<[^>]+>/g, '').trim();
        const description = document.createElement('span');
        description.textContent = [
          formatDetailDate(event.createdAt),
          event.author || event.appTitle,
          event.secondaryMessage ? String(event.secondaryMessage).replace(/<[^>]+>/g, '').trim() : null
        ].filter(Boolean).join(' · ');
        item.append(dot, title, description);
        return item;
      }));
    }

    const productionTimeline = document.getElementById('production-history-container');
    const productionEvents = Array.isArray(result?.productionEvents) ? result.productionEvents : [];
    if (productionTimeline) {
      if (!productionEvents.length) {
        const empty = document.createElement('p');
        empty.className = 'detail-inline-empty';
        empty.textContent = 'No PrintMO production changes have been recorded.';
        productionTimeline.replaceChildren(empty);
      } else productionTimeline.replaceChildren(...productionEvents.map(event => {
        const item = document.createElement('div');
        item.className = 'timeline-item';
        const dot = document.createElement('div');
        dot.className = 'timeline-icon-dot';
        dot.setAttribute('aria-hidden', 'true');
        const title = document.createElement('strong');
        title.textContent = 'Production status updated';
        const description = document.createElement('span');
        description.textContent = [
          formatDetailDate(event.createdAt),
          event.fields?.length ? `Changed ${event.fields.join(', ')}` : null,
          event.actor ? `by ${event.actor}` : null
        ].filter(Boolean).join(' · ');
        item.append(dot, title, description);
        return item;
      }));
    }

    setText(
      'detail-sync-state',
      detail.partial || sync.partial ? 'Partial' : sync.stale ? 'Stale' : 'Current',
      'Current'
    );
  }

  function renderCanonicalDetail(order, result) {
    mergeCanonicalDetail(order, result);
    syncCanonicalProductionControls(order);
    if (typeof renderOrderAssets === 'function') renderOrderAssets(order);
    syncDetailHeader(order);
    syncCommerceDetail(order);
    renderCanonicalItems(order, result);
    if (activeStagedBreakdown === order) renderStagedGarmentBreakdown(order);
    renderProductionContext(result);
    applyCanonicalDesignMetadata(result);
    renderFulfillmentDetail(order, result);
    renderCustomerAndOrder(order, result);
    renderActivityAndExceptions(order, result);
    renderOverview(order, result);
    enhanceItemsTable(order);
    window.MobileOrderDetail?.sync(order, result);
    document.dispatchEvent(new CustomEvent('printmo:detail-items-rendered', {
      detail: { orderName: order?.name || '' }
    }));
    enhanceDesignFilesPanel();
    const partial = Boolean(result?.detail?.partial || result?.sync?.partial);
    const hasOptionalPermissionGap = dedupeDetailErrors([
      ...(Array.isArray(result?.sync?.errors) ? result.sync.errors : []),
      ...(Array.isArray(result?.detail?.errors) ? result.detail.errors : [])
    ]).some(isOptionalPermissionError);
    if (partial) {
      const sourceLabel = String(result?.source?.provider || order?._provider || 'shopify').toLowerCase() === 'etsy'
        ? 'Etsy'
        : 'Shopify';
      setDetailDataState(
        'warning',
        hasOptionalPermissionGap
          ? `Some optional ${sourceLabel} details are unavailable. Available order and production data are shown.`
          : `Some ${sourceLabel} fields could not be loaded. Available order data is still shown.`
      );
    } else {
      setDetailDataState('ready');
    }
  }

  function canonicalDetailStillActive(order, generation) {
    const overlay = document.getElementById('detail-overlay');
    return generation === detailHydrationGeneration
      && Boolean(overlay?.classList.contains('visible'))
      && document.body?.dataset.orderSource === 'shopify'
      && currentDetailOrder === order
      && order?._gid
      && currentDetailOrder?._gid === order._gid;
  }

  async function hydrateCanonicalDetail(order, options = {}) {
    detailHydrationController?.abort();
    detailHydrationController = null;
    const generation = ++detailHydrationGeneration;
    const eligible = order?._candidate === true
      && order?._gid
      && typeof window.api?.getOrderDetail === 'function';

    if (!eligible) {
      setDetailDataState('ready');
      const localResult = { production: {
        stage: order?.status,
        version: order?._version,
        bundleId: order?.bundle
      } };
      renderProductionContext(localResult);
      renderOverview(order, localResult);
      return;
    }

    const controller = new AbortController();
    detailHydrationController = controller;
    setDetailDataState(
      'loading',
      options.retry ? 'Retrying current Shopify order detail…' : 'Loading current Shopify order detail…',
      { loading: true }
    );
    try {
      const result = await window.api.getOrderDetail(order._gid, { signal: controller.signal });
      if (!canonicalDetailStillActive(order, generation)) return;
      renderCanonicalDetail(order, result);
      return { ok: true };
    } catch (error) {
      if (error?.name === 'AbortError' || !canonicalDetailStillActive(order, generation)) return;
      setDetailDataState(
        'error',
        `Current Shopify detail could not load: ${error?.message || error}`,
        { retry: true }
      );
      const retry = document.getElementById('detail-data-retry');
      if (retry) retry.onclick = () => hydrateCanonicalDetail(order, { retry: true });
      return { ok: false, error };
    } finally {
      if (generation === detailHydrationGeneration) detailHydrationController = null;
    }
  }

  window.refreshCanonicalOrderDetail = async () => {
    const order = currentDetailOrder || (typeof detailOrder !== 'undefined' ? detailOrder : null);
    if (!order?._gid || order?._candidate !== true) return null;
    return hydrateCanonicalDetail(order, { retry: true });
  };

  function itemCounts(order) {
    return (order.items || []).reduce((totals, item) => {
      const qty = Number(item.qty) || 0;
      const printItem = typeof isPrintItem === 'function' && isPrintItem(item);
      const garmentItem = typeof isGarmentItem === 'function'
        ? isGarmentItem(item)
        : !printItem && Boolean(String(item?.sku || '').trim());
      if (printItem) totals.prints += qty;
      else if (garmentItem) totals.apparel += qty;
      else totals.other += qty;
      totals.all += qty;
      return totals;
    }, { all: 0, apparel: 0, prints: 0, other: 0 });
  }

  function overviewAttentionReasons(order, result) {
    const attention = result?.attention || result?.production?.attention || order?.attention || {};
    const reasons = Array.isArray(attention.reasons)
      ? attention.reasons.map(reason => String(reason || '').trim()).filter(Boolean)
      : [];
    if (attention.required && !reasons.length) reasons.push('This production order is marked as needing attention.');
    if (result?.commerce?.cancelledAt) reasons.unshift('The commerce order is canceled.');
    return [...new Set(reasons)];
  }

  function overviewMaterialCount() {
    if (currentDetailOrder?._candidate) {
      const state = materialSnapshot(currentDetailOrder);
      return Number(Boolean(state.blanksStatus)) + Number(Boolean(state.printsStatus));
    }
    return checkboxIds.filter(id => document.getElementById(id)?.checked).length;
  }

  function setOverviewMilestone(id, state) {
    const milestone = document.getElementById(id);
    if (milestone) milestone.dataset.state = state;
  }

  function overviewRecommendation(snapshot) {
    if (snapshot.reasons.length) {
      return {
        title: `Review ${snapshot.reasons.length} recorded ${snapshot.reasons.length === 1 ? 'exception' : 'exceptions'}`,
        description: 'Open Activity & exceptions to inspect the current reason before changing production state.',
        action: 'Open exceptions',
        target: 'tab-activity'
      };
    }
    if (snapshot.materialCount < snapshot.materialGoal) {
      return {
        title: 'Review material readiness',
        description: currentDetailOrder?._candidate ? 'Blanks and physical prints are not both recorded in hand.' : `${snapshot.materialCount} of ${checkboxIds.length} existing material milestones are marked.`,
        action: 'Open production',
        target: 'tab-production',
        mobileAnchor: 'ready-controls'
      };
    }
    if (snapshot.apparel > 0 && snapshot.progress < snapshot.apparel) {
      return {
        title: 'Update print progress',
        description: `${snapshot.progress} of ${snapshot.apparel} garment pieces are currently recorded as printed.`,
        action: 'Open production',
        target: 'tab-production',
        mobileAnchor: 'progress-section'
      };
    }
    if (snapshot.fulfillment !== 'FULFILLED') {
      return {
        title: 'Review fulfillment',
        description: 'Materials and print progress are recorded; fulfillment is not marked complete in commerce.',
        action: 'Open fulfillment',
        target: 'tab-logistics'
      };
    }
    return {
      title: 'Review completed order',
      description: 'Current material, print, and fulfillment fields show no remaining recorded work.',
      action: 'Open activity',
      target: 'tab-activity'
    };
  }

  function shipmentNode(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function shipmentIcon(name) {
    const paths = {
      delivered: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M7 12l3.5 3.5L17 9',
      truck: 'M2 17V5h12v12H7m7 0h2m-2-9h4l4 5v4h-2m-6-4h8M7 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0m13 0a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
      box: 'M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5m-9 5v10M7.5 4.5l9 5',
      warehouse: 'M2 21V8l10-5 10 5v13H2Zm4 0v-9h12v9M6 15h12M6 18h12',
      pin: 'M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0ZM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
      calendar: 'M3 5h18v16H3zM8 3v4m8-4v4M3 10h18M7 14h2m3 0h2m-7 3h2',
    };
    const node = shipmentNode('span', `shipment-icon shipment-${name}`);
    node.setAttribute('aria-hidden', 'true');
    node.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
    return node;
  }

  // Supplier calendar dates, including midnight UTC, describe a shipping day.
  function shipmentDay(value) {
    const day = String(value || '').slice(0, 10);
    if (!/^\d{4}-\d\d-\d\d$/.test(day)) return '';
    const date = new Date(`${day}T12:00:00`);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function shipmentProgress(state, checkedIn) {
    const position = { processing: 0, in_transit: 1, out_for_delivery: 1, delivered: checkedIn ? 3 : 2 }[state];
    if (!Number.isInteger(position)) return null;
    const list = shipmentNode('ol', 'shipment-steps');
    list.setAttribute('aria-label', 'Shipment progress');
    ['Ordered', 'In transit', 'Delivered', 'Checked in'].forEach((text, index) => {
      const step = shipmentNode('li', index < position ? 'done' : '', text);
      if (index === position) step.setAttribute('aria-current', 'step');
      list.append(step);
    });
    return list;
  }

  function shipmentFacts(box, invoice, delivered) {
    const facts = shipmentNode('dl', 'shipment-facts');
    function add(icon, label, text) {
      if (!text) return;
      const field = shipmentNode('div', '');
      const term = shipmentNode('dt', '', label);
      term.prepend(shipmentIcon(icon));
      field.append(term, shipmentNode('dd', '', text));
      facts.append(field);
    }
    add('warehouse', 'Shipping warehouse', box?.warehouse || invoice?.warehouse || box?.origin);
    const scan = [box?.checkpointLocation || box?.checkpoint, shipmentDay(box?.checkpointAt)].filter(Boolean).join(' · ');
    add('pin', `Latest ${box?.carrier || 'carrier'} scan`, scan);
    add('calendar', delivered ? 'Delivered' : 'Estimated delivery', shipmentDay(delivered ? box?.deliveredAt : box?.expectedDeliveryDate || invoice?.expectedDeliveryDate));
    return facts;
  }

  function shipmentRows(item) {
    const boxes = item.boxes || [], invoices = item.invoices || [];
    const rows = shipmentNode('div', 'shipment-rows');
    function add(row, invoice) {
      const line = shipmentNode('div', 'shipment-row');
      const info = shipmentNode('div', 'shipment-info');
      const origin = row.warehouse ? `Warehouse ${row.warehouse}` : row.origin;
      const title = [origin, row.invoiceNumber && `Invoice #${row.invoiceNumber}`, row.boxNumber && `Box ${row.boxNumber}`];
      info.append(shipmentNode('strong', '', title.filter(Boolean).join(' · ') || 'Shipment'));
      const tracking = [row.carrier, row.trackingNumber].filter(Boolean).join(' ');
      if (tracking) info.append(shipmentNode('span', '', tracking));
      const canceled = invoice?.state === 'canceled';
      const status = canceled ? 'S&S canceled' : row.deliveredAt ? 'Delivered'
        : row.checkpoint || (invoice && window.blanksBatchFoundation.supplierStatusLabel(invoice)) || 'Awaiting tracking';
      const eta = !canceled && !['delivered', 'pickup_ready', 'picked_up'].includes(invoice?.state) && shipmentDay(row.expectedDeliveryDate);
      const date = row.deliveredAt ? shipmentDay(row.deliveredAt) : eta && `Est. ${eta}`;
      const label = [status, !canceled && row.checkpointLocation, !canceled && date].filter(Boolean).join(' · ');
      line.append(info, shipmentNode('span', 'shipment-box-state', label));
      rows.append(line);
    }
    // Only use a matching invoice for a box. Missing or ambiguous invoice
    // associations must not hide another warehouse's untracked shipment.
    function sameInvoice(box, invoice) {
      return box.invoiceNumber && invoice.invoiceNumber
        ? box.invoiceNumber === invoice.invoiceNumber
        : Boolean(box.trackingNumber && box.trackingNumber === invoice.trackingNumber);
    }
    const represented = new Set();
    for (const box of boxes) {
      const matches = invoices.filter(invoice => sameInvoice(box, invoice));
      const invoice = matches.length === 1 ? matches[0] : null;
      if (invoice) represented.add(invoice);
      add(box, invoice?.totalBoxes > 1 && invoice.state !== 'canceled' ? null : invoice);
    }
    for (const invoice of invoices) {
      if (!represented.has(invoice)) add(invoice, invoice);
    }
    if (!rows.childElementCount && item.trackingNumber) add(item, item);
    return rows;
  }

  function shipmentButton(text, action) {
    const button = shipmentNode('button', 'overview-text-action', text);
    button.type = 'button';
    button.onclick = action;
    return button;
  }

  function shipmentSize(value) {
    const label = String(value || '').trim();
    return ({ 'extra small': 'XS', 'x-small': 'XS', small: 'S', medium: 'M', large: 'L',
      'x-large': 'XL', 'extra large': 'XL', '2x-large': '2XL', 'xx-large': '2XL' })[label.toLowerCase()] || label;
  }

  function shipmentGarments(garments, order) {
    const rows = shipmentNode('div', 'shipment-garments');
    const groups = new Map();
    for (const garment of garments) {
      const line = garment.lineItemId && order.items?.find(item => item.id === garment.lineItemId);
      const source = line?.variantTitle || line?.customAttributes?.length ? line : garment;
      const title = String(garment.title || line?.title || garment.sku || 'Garment').trim();
      const parts = title.split(/\s+[-–]\s+/);
      const styled = parts.length >= 3 && /\d/.test(parts.at(-1));
      const name = styled ? parts.slice(1, -1).join(' – ') : title;
      const style = styled ? `${parts[0]} ${parts.at(-1)}` : garment.style;
      const color = garment.color || mockupItemColor(source);
      const key = JSON.stringify([title, style, color]);
      if (!groups.has(key)) groups.set(key, { name, style, color, sizes: new Map(), qty: 0, ids: new Set() });
      const group = groups.get(key);
      const size = shipmentSize(garment.size || mockupItemSize(source));
      group.sizes.set(size, (group.sizes.get(size) || 0) + garment.qty);
      group.qty += garment.qty;
      if (line) group.ids.add(String(line.id));
    }
    const sizeOrder = ['XXS', 'XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL', '6XL'];
    for (const group of groups.values()) {
      const row = shipmentNode('div', 'shipment-garment');
      const photo = shipmentNode('span', 'shipment-photo');
      photo.dataset.lines = JSON.stringify([...group.ids]);
      const info = shipmentNode('div', 'shipment-info');
      info.append(shipmentNode('strong', '', group.name));
      const variant = [group.style, group.color].filter(Boolean).join(' · ');
      if (variant) info.append(shipmentNode('span', '', variant));
      const sizes = shipmentNode('div', 'shipment-sizes');
      const entries = [...group.sizes].sort(([left], [right]) => {
        const a = sizeOrder.indexOf(left), b = sizeOrder.indexOf(right);
        return a < 0 || b < 0 ? left.localeCompare(right, undefined, { numeric: true }) : a - b;
      });
      for (const [size, qty] of entries) sizes.append(shipmentNode('span', 'shipment-size', `${size} × ${qty}`));
      row.append(photo, info, sizes, shipmentNode('strong', 'shipment-pieces', `${group.qty} ${group.qty === 1 ? 'piece' : 'pieces'}`));
      rows.append(row);
    }
    return rows;
  }

  // Reuse the viewer's authenticated image. Never borrow a different garment,
  // an unassigned manual upload, or an order-level preview for a shipment.
  function syncShipmentPhotos() {
    const photos = document.querySelectorAll('#overview-shipments .shipment-photo');
    if (!photos.length) return;
    const byLine = new Map();
    for (const thumb of mockupThumbs()) {
      if (thumb.dataset.mockupScope !== 'linked-artwork') continue;
      const image = thumb.querySelector('img[src]');
      if (!image?.getAttribute('src')) continue;
      for (const id of (thumb.dataset.lineItemIds || '').split('|').filter(Boolean)) {
        if (!byLine.has(id) || thumb.dataset.artworkPlacement === 'front') byLine.set(id, image.src);
      }
    }
    for (const photo of photos) {
      const src = JSON.parse(photo.dataset.lines).map(id => byLine.get(id)).find(Boolean);
      if (!src) { photo.replaceChildren(); continue; }
      if (photo.firstElementChild?.src === src) continue;
      const img = new Image();
      img.alt = '';
      img.onerror = () => img.remove();
      img.src = src;
      photo.replaceChildren(img);
    }
  }

  function parcelState(box) {
    return box.state || (box.deliveredAt ? 'delivered' : 'unknown');
  }

  function shipmentParcel(box, order, batch, expanded) {
    const parcel = shipmentNode('section', 'shipment-parcel');
    const state = parcelState(box);
    parcel.dataset.state = state;
    const delivered = state === 'delivered';
    const day = shipmentDay(delivered ? box.deliveredAt : box.expectedDeliveryDate);
    const label = state === 'unassigned' ? 'Box unconfirmed' : window.blanksBatchFoundation.supplierStatusLabel({ state }) || 'Status unknown';
    const eta = day && ['processing', 'in_transit', 'out_for_delivery'].includes(state);
    const headline = delivered && day ? `Delivered ${day}` : eta ? `Estimated delivery ${day}` : label;
    const head = shipmentNode('div', 'shipment-parcel-head');
    const info = shipmentNode('div', 'shipment-info');
    const title = shipmentNode('div', 'shipment-title');
    title.append(shipmentNode('strong', '', headline));
    if (headline !== label) {
      const badge = shipmentNode('span', 'shipment-state', label);
      badge.dataset.state = state;
      title.append(badge);
    }
    const where = box.checkpointLocation;
    const scan = !delivered && box.checkpoint === 'Departed facility' && where ? `Departed ${where}` : where || box.checkpoint;
    const quantity = `${box.qty} ${box.qty === 1 ? 'garment' : 'garments'}`;
    info.append(title, shipmentNode('span', '', [quantity, scan].filter(Boolean).join(' · ')));
    head.append(shipmentIcon(delivered ? 'delivered' : state === 'unassigned' ? 'box' : 'truck'), info);
    parcel.append(head);
    const origin = [box.warehouse && `Warehouse ${box.warehouse}`, box.boxNumber && `Box ${box.boxNumber}`].filter(Boolean);
    const reference = shipmentNode('div', 'shipment-reference');
    if (origin.length) reference.append(shipmentNode('strong', '', origin.join(' · ')));
    if (box.trackingNumber || box.invoiceNumber) {
      const details = shipmentNode('div', 'shipment-scan');
      const tracking = box.trackingNumber && [box.carrier, box.trackingNumber].filter(Boolean).join(' ');
      const invoice = box.invoiceNumber && `Invoice #${box.invoiceNumber}`;
      const last = [box.checkpoint, box.checkpointLocation, shipmentDay(box.checkpointAt)].filter(Boolean).join(' · ');
      details.append(shipmentNode('span', '', [invoice, tracking].filter(Boolean).join(' · ')));
      if (last) details.append(shipmentNode('span', '', last));
      const text = tracking ? `${box.carrier || 'Tracking'} …${box.trackingNumber.slice(-4)}` : 'Invoice details';
      const toggle = shipmentButton(text, () => {
        details.hidden = !details.hidden;
        toggle.setAttribute('aria-expanded', String(!details.hidden));
      });
      toggle.setAttribute('aria-label', [text, ...origin, invoice].filter(Boolean).join(', '));
      toggle.dataset.key = JSON.stringify([order._gid, batch.id, box.invoiceNumber, box.trackingNumber, box.boxNumber]);
      details.hidden = !expanded.has(toggle.dataset.key);
      toggle.setAttribute('aria-expanded', String(!details.hidden));
      reference.append(toggle);
      parcel.append(details);
    }
    if (reference.childElementCount) head.append(reference);
    parcel.append(shipmentGarments(box.garments, order));
    return parcel;
  }

  function renderParcelBreakdown(card, header, batch, order, expanded) {
    const { boxes, unassigned, total } = batch.garmentShipments;
    const sorted = [...boxes].sort((a, b) => Number(parcelState(a) === 'delivered') - Number(parcelState(b) === 'delivered'));
    const delivered = sorted.filter(box => parcelState(box) === 'delivered');
    const moving = sorted.filter(box => ['in_transit', 'out_for_delivery'].includes(parcelState(box)));
    const quantity = list => list.reduce((sum, garment) => sum + garment.qty, 0);
    const pending = quantity(unassigned);
    const summary = shipmentNode('div', 'shipment-breakdown');
    const pieces = [];
    const deliveredQty = quantity(delivered);
    if (sorted.length > 1) summary.append(shipmentNode('strong', '', `${delivered.length} of ${sorted.length} boxes delivered`));
    if (delivered.length) pieces.push(`${deliveredQty} ${deliveredQty === 1 ? 'garment' : 'garments'} delivered`);
    if (moving.length) pieces.push(`${quantity(moving)} in transit`);
    if (pending) pieces.push(`${pending} unconfirmed`);
    if (pieces.length) summary.append(shipmentNode('span', '', pieces.join(' · ')));
    if (header) {
      header.querySelector('h3').append(shipmentNode('span', 'shipment-total', total));
      header.append(summary);
    } else card.append(summary);
    const meter = shipmentNode('div', 'shipment-meter');
    meter.setAttribute('aria-hidden', 'true');
    const add = state => {
      const segment = shipmentNode('span', '');
      segment.dataset.state = state;
      meter.append(segment);
    };
    for (const box of [...sorted].reverse()) add(parcelState(box));
    if (pending) add('unassigned');
    card.append(meter);
    for (const box of sorted) card.append(shipmentParcel(box, order, batch, expanded));
    if (pending) card.append(shipmentParcel({ state: 'unassigned', qty: pending, garments: unassigned }, order, batch, expanded));
    return delivered.length > 0;
  }

  function renderIncomingGarments(order) {
    const section = document.getElementById('overview-shipments');
    const foundation = window.blanksBatchFoundation;
    if (!section) return;
    const active = Boolean(order?._candidate && document.body.dataset.orderSource === 'shopify');
    document.getElementById('detail-overlay')?.classList.toggle('has-shipment-overview', active);
    if (!active) {
      section.hidden = true;
      section.replaceChildren();
      return;
    }
    const batches = foundation?.supplierShipmentsForOrder?.(order) || [];
    const material = window.OrderBoardModel.materialForOrder(order, 'blanks');
    const canOpen = Boolean(!order._historyReadOnly && order._capabilities?.supplierBatch !== false && foundation?.openShipmentBatch);
    const openBatch = (id, label) => shipmentButton(label, () => foundation.openShipmentBatch(id, order));
    const contents = document.createDocumentFragment();
    const header = shipmentNode('header', 'shipment-heading');
    header.append(shipmentNode('h3', '', 'Incoming garments'));
    contents.append(header);
    const expanded = new Set([...section.querySelectorAll('[aria-expanded="true"]')].map(button => button.dataset.key));
    const purchases = new Set([...section.querySelectorAll('.shipment-whole[open] summary')].map(summary => summary.dataset.key));
    const focused = section.contains(document.activeElement) && document.activeElement.dataset.key;
    section.hidden = !batches.length && material.value === 'none';
    if (!batches.length) {
      const card = shipmentNode('div', 'shipment-card shipment-row');
      const info = shipmentNode('div', 'shipment-info');
      info.append(shipmentNode('strong', '', material.ready ? 'Garments in hand' : material.label));
      if (!material.ready) info.append(shipmentNode('span', '', material.ordered
        ? 'No S&S order linked.' : 'Tracking will appear here once an S&S order is linked.'));
      card.append(shipmentIcon('box'), info);
      if (canOpen && material.ordered && !material.ready && ['received', 'to_order', 'blanks_ordered'].includes(window.OrderBoardModel.stageForOrder(order))) {
        card.append(openBatch('', 'Link S&S order'));
      }
      contents.append(card);
    }

    for (const batch of batches) {
      const card = shipmentNode('article', 'shipment-card');
      const status = batch.supplierStatus;
      const receipt = batch.receivedForOrder;
      const shared = (batch.orderIds?.length || batch.orderNames?.length || 0) > 1;
      const complete = receipt?.total > 0 && receipt.received === receipt.total;
      const checked = status?.observedAt;
      const stale = checked && Date.now() - Date.parse(checked) > 30 * 60 * 1000;
      const reference = batch.supplierOrderNumber;
      const time = checked && shipmentNode('span', 'shipment-checked', `Last checked ${formatDetailDate(checked)}`);
      const normalizedReference = window.ReceivingReviewModel.trackableReference(reference);
      const valid = Boolean(normalizedReference);
      const numbers = valid ? normalizedReference.split(',') : [''];
      const scoped = valid && batch.garmentShipments?.total > 0;
      const purchase = scoped ? shipmentNode('details', 'shipment-whole') : card;
      let receivedDelivery = ['delivered', 'partially_delivered', 'picked_up'].includes(status?.state);
      if (scoped) {
        card.classList.add('shipment-scoped');
        receivedDelivery = renderParcelBreakdown(card, batches.length === 1 ? header : null, batch, order, expanded);
        const summary = shipmentNode('summary', 'shipment-purchase-summary');
        summary.dataset.key = JSON.stringify([order._gid, batch.id, reference]);
        purchase.open = purchases.has(summary.dataset.key);
        const items = status?.items?.filter(Boolean) || [];
        const warehouses = new Set(items.flatMap(item => [...(item.boxes || []), ...(item.invoices || [])].map(row => row.warehouse)).filter(Boolean));
        const count = items.reduce((sum, item) => sum + Number(item.totalBoxes || item.boxes?.length || 0), 0);
        const meta = [warehouses.size && `${warehouses.size} ${warehouses.size === 1 ? 'warehouse' : 'warehouses'}`, count && `${count} ${count === 1 ? 'box' : 'boxes'}`];
        summary.append(shipmentNode('strong', '', `${shared ? 'Shared ' : ''}S&S ${numbers.length === 1 ? 'order' : 'orders'} #${numbers.join(', #')}`),
          shipmentNode('span', '', meta.filter(Boolean).join(' · ')));
        purchase.append(summary);
      } else if (time) (batches.length === 1 ? header : card).append(time);
      for (const number of numbers) {
        const item = status?.items?.find(entry => String(entry?.orderNumber) === number);
        const boxes = item?.boxes || [], invoices = item?.invoices || [];
        const total = Number(item?.totalBoxes || 0);
        const split = invoices.length > 1 || boxes.length > 1 || total > 1;
        const state = item?.state || (status?.state === 'unavailable' ? 'unavailable' : 'pending');
        const part = shipmentNode('section', 'shipment-purchase');
        const row = shipmentNode('div', 'shipment-row');
        const info = shipmentNode('div', 'shipment-info');
        const title = shipmentNode('div', 'shipment-title');
        title.append(shipmentNode('strong', '', number ? `S&S order #${number}` : reference ? 'Check the S&S order number' : 'S&S order not linked'));
        const label = state === 'partially_delivered' && total > 1 && item.deliveredBoxes > 0
          ? `${item.deliveredBoxes} of ${total} boxes delivered` : foundation.supplierStatusLabel({ state });
        if (number) {
          const badge = shipmentNode('span', 'shipment-state', label || 'Status unavailable');
          badge.dataset.state = state;
          title.append(badge);
        }
        info.append(title);
        const box = !split && boxes[0], invoice = !split && invoices[0];
        const tracking = box?.trackingNumber || invoice?.trackingNumber || (!split && item?.trackingNumber);
        const pieces = [shared && 'Shared purchase', total > 0 && `${total} ${total === 1 ? 'box' : 'boxes'}`,
          box?.carrier || invoice?.carrier, tracking && `Tracking ending in ${tracking.slice(-4)}`];
        if (pieces.some(Boolean)) info.append(shipmentNode('span', '', pieces.filter(Boolean).join(' · ')));
        row.append(shipmentIcon('truck'), info);
        part.append(row);
        if (item && !split && !scoped) {
          const steps = shipmentProgress(state, numbers.length === 1 && complete);
          if (steps) part.append(steps);
          const facts = shipmentFacts(box, invoice, state === 'delivered');
          if (facts.childElementCount && !['canceled', 'picked_up', 'pickup_ready', 'not_found'].includes(state)) part.append(facts);
        }
        if (item) {
          const details = shipmentRows(item);
          if (details.childElementCount) {
            if (!split && !scoped) {
              const toggle = shipmentButton('Tracking details', () => {
                details.hidden = !details.hidden;
                toggle.setAttribute('aria-expanded', String(!details.hidden));
              });
              toggle.dataset.key = JSON.stringify([order._gid, batch.id, number]);
              details.hidden = !expanded.has(toggle.dataset.key);
              toggle.setAttribute('aria-expanded', String(!details.hidden));
              row.append(toggle);
            }
            part.append(details);
          }
        }
        purchase.append(part);
      }
      const footer = shipmentNode('footer', 'shipment-row shipment-footer');
      if (receipt?.total > 0) {
        const count = shipmentNode('span', 'shipment-count');
        count.append(shipmentIcon('box'), shipmentNode('strong', '', `${receipt.received} of ${receipt.total}`),
          ` ${receipt.total === 1 ? 'garment' : 'garments'} checked in${shared && !scoped ? ' for this order' : ''}`);
        footer.append(count);
      }
      if (scoped && time) footer.append(time);
      const message = shipmentNode('span', 'shipment-message', status?.refreshFailed ? 'Update failed. Check again.' : stale ? 'Last update may be out of date.' : '');
      message.setAttribute('role', 'status');
      footer.append(message);
      if (valid && foundation?.checkSupplierBatch && !order._historyReadOnly) {
        const check = shipmentButton('Check S&S', async () => {
          check.disabled = true;
          message.textContent = 'Checking S&S…';
          try {
            await foundation.checkSupplierBatch(batch.id);
            message.textContent = '';
          } catch {
            message.textContent = 'Update failed. Check again.';
          } finally {
            check.disabled = false;
          }
        });
        check.dataset.key = `refresh-${batch.id}`;
        footer.append(check);
      }
      if (canOpen) {
        const receive = !complete && batch.missingGarments !== 0 && receivedDelivery;
        const action = openBatch(batch.id, !reference ? 'Link S&S order' : !valid ? 'Review number' : receive ? 'Review & check in' : 'View batch');
        if (receive) action.classList.add('shipment-receive');
        footer.append(action);
      }
      if (footer.childElementCount > 1 || message.textContent) card.append(footer);
      if (scoped) card.append(purchase);
      contents.append(card);
    }
    section.replaceChildren(contents);
    syncShipmentPhotos();
    if (focused) [...section.querySelectorAll('[data-key]')].find(button => button.dataset.key === focused)?.focus({ preventScroll: true });
  }

  document.addEventListener('printmo:supplier-status-changed', () => {
    if (currentDetailOrder && document.getElementById('detail-overlay')?.classList.contains('visible')) {
      renderIncomingGarments(currentDetailOrder);
    }
  });

  function renderOverview(order, result = null) {
    if (!order || !document.getElementById('tab-overview')) return;
    renderTargetDate(order);
    const counts = itemCounts(order);
    const printableTotal = typeof printablePieceTotal === 'function' ? printablePieceTotal(order) : counts.apparel;
    const progress = Math.max(0, Number(order.progress || 0));
    const materialCount = overviewMaterialCount();
    const materialGoal = order._candidate ? 2 : checkboxIds.length;
    const stage = String(result?.production?.stage || order.productionStage || order.status || 'received').toLowerCase();
    const fulfillment = String(
      result?.commerce?.fulfillmentStatus
        || order.displayFulfillmentStatus
        || order.fulfillmentStatus
        || 'UNFULFILLED'
    ).toUpperCase();
    const reasons = overviewAttentionReasons(order, result || order.canonicalDetail);
    document.querySelector('#detail-overlay .overview-detail-grid')?.classList.toggle('has-alerts', reasons.length > 0);
    renderIncomingGarments(order);
    const recommendation = overviewRecommendation({
      apparel: printableTotal,
      progress,
      materialCount,
      materialGoal,
      fulfillment,
      reasons
    });
    const stageLabel = normalizedStageLabel(stage);

    setText('overview-stage-label', stageLabel, 'Received');
    setText('overview-command-title', recommendation.title, 'Review current production details');
    setText('overview-command-description', recommendation.description, 'Open the current production workspace.');
    const primaryAction = document.getElementById('overview-primary-action');
    if (primaryAction) {
      primaryAction.textContent = recommendation.action;
      primaryAction.dataset.overviewTarget = recommendation.target;
      if (recommendation.mobileAnchor) primaryAction.dataset.overviewMobileAnchor = recommendation.mobileAnchor;
      else delete primaryAction.dataset.overviewMobileAnchor;
    }

    setText('overview-order-state', stageLabel, 'Received');
    setText('overview-materials-state', order._candidate ? materialCount === materialGoal ? 'In hand' : 'Not all in hand' : `${materialCount} of ${checkboxIds.length} marked`);
    setText('overview-printing-state', `${progress} of ${printableTotal} pieces`);
    setText('overview-fulfillment-state', normalizedStageLabel(fulfillment.toLowerCase()), 'Unfulfilled');
    setOverviewMilestone('overview-milestone-order', stage === 'completed' ? 'complete' : 'current');
    setOverviewMilestone(
      'overview-milestone-materials',
      materialCount === materialGoal ? 'complete' : materialCount > 0 ? 'current' : 'pending'
    );
    setOverviewMilestone(
      'overview-milestone-printing',
      printableTotal > 0 && progress >= printableTotal ? 'complete' : progress > 0 || stage === 'print' ? 'current' : 'pending'
    );
    setOverviewMilestone(
      'overview-milestone-fulfillment',
      fulfillment === 'FULFILLED' ? 'complete' : fulfillment.includes('PARTIAL') ? 'current' : 'pending'
    );

    const updatedAt = result?.production?.updatedAt
      || order.canonicalDetail?.production?.updatedAt
      || result?.commerce?.updatedAt
      || order.shopifyUpdatedAt;
    const receivedAt = order.receivedAt || order.createdAt;
    setText(
      'overview-freshness',
      updatedAt ? `Updated ${formatDetailDate(updatedAt)}` : receivedAt ? `Received ${formatDetailDate(receivedAt)}` : 'Current detail loaded'
    );
    setText('overview-garment-count', counts.apparel);
    setText('overview-print-count', counts.prints);
    setText('overview-order-total', money(order.total, order.currencyCode), '$0.00');
    setText('overview-received-at', formatDetailDate(order.receivedAt || order.createdAt), '—');

    const attentionCount = document.getElementById('overview-attention-count');
    if (attentionCount) {
      attentionCount.textContent = `${reasons.length} open`;
      attentionCount.dataset.state = reasons.length ? 'attention' : 'clear';
    }
    const attentionList = document.getElementById('overview-attention-list');
    if (attentionList) {
      if (!reasons.length) {
        const empty = document.createElement('p');
        empty.className = 'detail-inline-empty';
        empty.textContent = 'No production attention reasons are currently recorded.';
        attentionList.replaceChildren(empty);
      } else {
        attentionList.replaceChildren(...reasons.map(reason => {
          const item = document.createElement('p');
          item.className = 'overview-attention-item';
          item.textContent = reason;
          return item;
        }));
      }
    }
  }

  function syncCanonicalProductionControls(order) {
    if (!order) return;
    const counts = itemCounts(order);
    counts.apparel = typeof printablePieceTotal === 'function' ? printablePieceTotal(order) : counts.apparel;
    order.totalApparel = counts.apparel;

    const progress = Math.max(0, Number(order.progress || 0));
    const progressText = document.getElementById('progress-text');
    const progressBar = document.getElementById('progress-bar');
    if (progressText) progressText.textContent = `${progress} / ${counts.apparel} pieces printed`;
    if (progressBar) {
      const percentage = counts.apparel ? Math.min(100, (progress / counts.apparel) * 100) : 0;
      progressBar.style.width = `${percentage}%`;
    }

    const canonicalValues = {
      'chk-blanks': Boolean(Number(order.blanksStatus || 0)),
      'chk-prints': Boolean(Number(order.printsStatus || 0)),
      'chk-blanks-ordered': Boolean(Number(order.blanksOrdered || 0)),
      'chk-prints-ordered': Boolean(Number(order.printsOrdered || 0))
    };
    Object.entries(canonicalValues).forEach(([id, checked]) => {
      const input = document.getElementById(id);
      if (input) input.checked = checked;
    });
    document.getElementById('ready-apply')?.classList.add('hidden');
    setReadyBaselines();
    syncReadyPendingState();
    syncProductionTimeline();
    order._updateProgressUI?.();
    if (typeof renderPrintableItemControls === 'function') renderPrintableItemControls(order);
  }

  function orderContextParts(name) {
    const rawName = String(name || '').trim();
    if (typeof splitOrderName === 'function') {
      const [number = '', customer = ''] = splitOrderName(rawName);
      return {
        number: number || rawName || '-',
        customer: customer || ''
      };
    }
    const match = rawName.match(/^(.+?)\s+[–-]\s+(.+)$/);
    return {
      number: match ? match[1] : rawName || '-',
      customer: match ? match[2] : ''
    };
  }

  function operationalDetailCustomerName(order) {
    return String(
      order?.shippingAddress?.name
      || order?.billingAddress?.name
      || order?.customer?.displayName
      || orderContextParts(order?.name).customer
      || ''
    ).trim();
  }

  function formatContextDate(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '-';
    return date.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit'
    });
  }

  function cleanNoteValue(value) {
    const text = String(value || '').replace(/\r\n/g, '\n').trim();
    return text === 'No special instructions' ? '' : text;
  }

  function noteLineCount(text) {
    if (!text) return 0;
    return text.split('\n').filter(line => line.trim()).length || 1;
  }

  function syncCustomerContext(order) {
    if (!order) return;
    currentDetailOrder = order;
    syncPrintPlacements(order);
    const parts = orderContextParts(order.name);
    const counts = itemCounts(order);
    const orderNumber = document.getElementById('detail-context-order');
    const received = document.getElementById('detail-context-received');
    const items = document.getElementById('detail-context-items');

    if (orderNumber) {
      orderNumber.textContent = parts.number;
      orderNumber.title = String(order.name || parts.number);
    }
    if (received) {
      received.textContent = formatContextDate(order.receivedAt);
      received.title = order.receivedAt ? new Date(order.receivedAt).toLocaleString() : '';
    }
    if (items) {
      items.textContent = `${counts.apparel} garments / ${counts.prints} prints${counts.other ? ` / ${counts.other} other` : ''}`;
      items.title = `${counts.all} total line-item quantity`;
    }
  }

  function autoGrowNotesInput() {
    const input = document.getElementById('detail-notes-input');
    if (!input || input.classList.contains('hidden')) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
  }

  function updateNotesPreview(text) {
    const preview = document.getElementById('detail-notes');
    if (!preview) return;
    preview.textContent = text || 'No special instructions';
    preview.classList.toggle('is-empty-note', !text);
    preview.title = text || '';
  }

  function syncNotesSummary(text) {
    const card = document.getElementById('detail-notes-wrapper');
    const summary = document.getElementById('detail-notes-summary');
    const hasNotes = Boolean(text);
    const lines = noteLineCount(text);

    if (card) {
      card.classList.toggle('has-notes', hasNotes);
      card.classList.toggle('is-empty-note-card', !hasNotes);
    }
    if (summary) {
      summary.textContent = hasNotes
        ? `${lines} ${lines === 1 ? 'line' : 'lines'} of instructions`
        : 'No notes';
    }
  }

  function detailOrderDraftKey(order) {
    return noteDraftStore.keyFor(order);
  }

  function rememberCurrentNotesDraft() {
    const input = document.getElementById('detail-notes-input');
    if (!input || !activeNotesOrderKey) return;
    const text = cleanNoteValue(input.value);
    noteDraftStore.remember(activeNotesOrderKey, text, savedNotesText);
  }

  function discardCurrentNotesDraft() {
    const input = document.getElementById('detail-notes-input');
    noteDraftStore.discard(activeNotesOrderKey);
    if (input) input.value = savedNotesText;
  }

  function syncNotesEditState() {
    const card = document.getElementById('detail-notes-wrapper');
    const input = document.getElementById('detail-notes-input');
    const status = document.getElementById('detail-notes-edit-status');
    const save = document.getElementById('detail-notes-save-btn');
    if (!card || !input) return;

    const currentText = cleanNoteValue(input.value);
    const hasUnsaved = currentText !== savedNotesText;
    if (activeNotesOrderKey) {
      noteDraftStore.remember(activeNotesOrderKey, currentText, savedNotesText);
    }
    card.classList.toggle('has-unsaved-notes', hasUnsaved);
    if (save) save.disabled = !hasUnsaved;
    if (status) {
      if (hasUnsaved) {
        status.textContent = card.classList.contains('is-editing-notes')
          ? 'Unsaved changes'
          : 'Unsaved draft for this order';
      }
      else if (currentText) status.textContent = `${noteLineCount(currentText)} ${noteLineCount(currentText) === 1 ? 'line' : 'lines'}`;
      else status.textContent = 'No changes';
    }
    autoGrowNotesInput();
  }

  function setNotesEditing(editing) {
    const card = document.getElementById('detail-notes-wrapper');
    const preview = document.querySelector('.detail-notes-preview');
    const input = document.getElementById('detail-notes-input');
    const edit = document.getElementById('detail-edit-notes-btn');
    if (!card || !preview || !input) return;

    card.classList.toggle('is-editing-notes', editing);
    preview.classList.toggle('hidden', editing);
    input.classList.toggle('hidden', !editing);
    if (edit) {
      edit.textContent = editing ? 'Editing' : 'Edit';
      edit.setAttribute('aria-pressed', editing ? 'true' : 'false');
    }

    if (editing) {
      input.value = noteDraftStore.read(activeNotesOrderKey)?.text ?? savedNotesText;
      requestAnimationFrame(() => {
        autoGrowNotesInput();
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      });
    } else {
      card.classList.remove('has-unsaved-notes', 'is-saving-notes');
      input.classList.add('hidden');
      preview.classList.remove('hidden');
    }
    syncNotesEditState();
  }

  function syncNotesContext(order) {
    const nextOrder = order || currentDetailOrder || (typeof detailOrder !== 'undefined' ? detailOrder : null);
    const nextOrderKey = detailOrderDraftKey(nextOrder);
    if (activeNotesOrderKey && nextOrderKey !== activeNotesOrderKey) rememberCurrentNotesDraft();
    if (order) currentDetailOrder = order;
    const activeOrder = order || currentDetailOrder || (typeof detailOrder !== 'undefined' ? detailOrder : null);
    const text = cleanNoteValue(activeOrder?.notes);
    const card = document.getElementById('detail-notes-wrapper');
    const input = document.getElementById('detail-notes-input');

    if (nextOrderKey !== activeNotesOrderKey) {
      activeNotesOrderKey = nextOrderKey;
      card?.classList.remove('is-editing-notes', 'is-saving-notes');
      document.querySelector('.detail-notes-preview')?.classList.remove('hidden');
      input?.classList.add('hidden');
      const edit = document.getElementById('detail-edit-notes-btn');
      if (edit) {
        edit.textContent = 'Edit';
        edit.setAttribute('aria-pressed', 'false');
      }
    }
    savedNotesText = text;
    const draft = noteDraftStore.read(activeNotesOrderKey);
    if (draft?.text === savedNotesText) noteDraftStore.discard(activeNotesOrderKey);
    updateNotesPreview(text);
    if (input) input.value = noteDraftStore.read(activeNotesOrderKey)?.text ?? text;
    syncNotesSummary(text);
    syncNotesEditState();
  }

  function updateStoredOrderNotes(order, notes) {
    if (!order) return;
    order.notes = notes;
    if (typeof detailOrder !== 'undefined' && detailOrder) detailOrder.notes = notes;
    if (typeof allOrders !== 'undefined' && Array.isArray(allOrders)) {
      const stored = allOrders.find(item => item.name === order.name);
      if (stored) stored.notes = notes;
    }
  }

  async function saveInlineNotes() {
    const card = document.getElementById('detail-notes-wrapper');
    const input = document.getElementById('detail-notes-input');
    const save = document.getElementById('detail-notes-save-btn');
    const order = currentDetailOrder || (typeof detailOrder !== 'undefined' ? detailOrder : null);
    if (!card || !input || !order) return;

    const nextNotes = cleanNoteValue(input.value);
    card.classList.add('is-saving-notes');
    if (save) save.disabled = true;
    try {
      await window.api.updateNotes(order.name, nextNotes);
      updateStoredOrderNotes(order, nextNotes);
      savedNotesText = nextNotes;
      noteDraftStore.discard(activeNotesOrderKey);
      updateNotesPreview(nextNotes);
      syncNotesSummary(nextNotes);
      setNotesEditing(false);
      card.classList.add('is-saved-notes');
      clearTimeout(notesSavedFlashTimer);
      notesSavedFlashTimer = setTimeout(() => card.classList.remove('is-saved-notes'), 900);
    } catch (error) {
      const status = document.getElementById('detail-notes-edit-status');
      card.classList.add('has-unsaved-notes');
      syncNotesEditState();
      if (status) status.textContent = `Could not save: ${error?.message || error}`;
    } finally {
      card.classList.remove('is-saving-notes');
    }
  }

  function wireCustomerNotesControls() {
    const edit = document.getElementById('detail-edit-notes-btn');
    const cancel = document.getElementById('detail-notes-cancel-btn');
    const save = document.getElementById('detail-notes-save-btn');
    const input = document.getElementById('detail-notes-input');

    if (edit && !edit.dataset.detailInlineNotesWired) {
      edit.dataset.detailInlineNotesWired = 'true';
      edit.addEventListener('click', event => {
        if (window.matchMedia('(max-width: 900px)').matches) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        syncNotesContext();
        setNotesEditing(true);
      }, true);
    }
    if (cancel && !cancel.dataset.detailInlineNotesWired) {
      cancel.dataset.detailInlineNotesWired = 'true';
      cancel.addEventListener('click', event => {
        event.preventDefault();
        discardCurrentNotesDraft();
        setNotesEditing(false);
        updateNotesPreview(savedNotesText);
        syncNotesSummary(savedNotesText);
      });
    }
    if (save && !save.dataset.detailInlineNotesWired) {
      save.dataset.detailInlineNotesWired = 'true';
      save.addEventListener('click', event => {
        event.preventDefault();
        saveInlineNotes();
      });
    }
    if (input && !input.dataset.detailInlineNotesWired) {
      input.dataset.detailInlineNotesWired = 'true';
      input.addEventListener('input', syncNotesEditState);
      input.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          rememberCurrentNotesDraft();
          setNotesEditing(false);
        }
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
          event.preventDefault();
          saveInlineNotes();
        }
      });
    }
  }

  function readyStateFromInputs() {
    if (currentDetailOrder?._candidate) {
      const state = materialSnapshot(currentDetailOrder), ready = state.blanksStatus && state.printsStatus;
      return { label: ready ? 'Materials in hand' : 'Material status', state: ready ? 'ready' : 'missing' };
    }
    const checked = checkboxIds.filter(id => document.getElementById(id)?.checked).length;
    if (checked === checkboxIds.length) return { label: 'Materials marked ready', state: 'ready' };
    if (checked > 0) return { label: `${checked} of 4 material milestones`, state: 'partial' };
    return { label: 'Materials not marked ready', state: 'missing' };
  }

  function syncReadySummary() {
    const state = readyStateFromInputs();
    syncProductionTimeline(state);
    if (currentDetailOrder) renderOverview(currentDetailOrder);
  }

  function syncProductionTimeline(readyState = readyStateFromInputs()) {
    if (!readyState || typeof readyState.label !== 'string') readyState = readyStateFromInputs();
    const card = document.getElementById('detail-production-card');
    const pill = document.getElementById('production-status-pill');
    const apply = document.getElementById('ready-apply');
    const completed = checkboxIds.filter(id => document.getElementById(id)?.checked).length;

    if (card) {
      card.dataset.readyState = readyState.state;
      card.classList.toggle('has-pending-ready', Boolean(apply && !apply.classList.contains('hidden')));
    }
    if (pill) {
      pill.textContent = readyState.label;
      pill.dataset.state = readyState.state;
      pill.title = `${completed} of ${checkboxIds.length} material readiness milestones marked`;
    }

    if (currentDetailOrder?._candidate) {
      if (pill) pill.title = 'Tracks physical blanks and prints; artwork approval is separate.';
      checkboxIds.forEach(id => { const input = document.getElementById(id); if (input) input.disabled = false; });
      wireMaterialStatuses();
      syncMaterialStatuses();
      return;
    }

    readinessSequences.forEach(sequence => {
      const orderedInput = document.getElementById(sequence.orderedId);
      const readyInput = document.getElementById(sequence.readyId);
      if (!orderedInput || !readyInput) return;

      const orderedStep = orderedInput.closest('.production-step');
      const readyStep = readyInput.closest('.production-step');
      const orderedComplete = orderedInput.checked;
      const readyComplete = readyInput.checked;
      const readyBlocked = !orderedComplete && !readyComplete;

      readyInput.disabled = readyBlocked;
      readyStep?.setAttribute('aria-disabled', String(readyBlocked));

      [
        {
          input: orderedInput,
          step: orderedStep,
          complete: orderedComplete,
          next: !orderedComplete,
          blocked: false,
          label: sequence.orderedLabel,
          stateText: orderedComplete ? 'Done' : 'Next'
        },
        {
          input: readyInput,
          step: readyStep,
          complete: readyComplete,
          next: orderedComplete && !readyComplete,
          blocked: readyBlocked,
          label: sequence.readyLabel,
          stateText: readyComplete ? 'Done' : readyBlocked ? 'Order first' : 'Next'
        }
      ].forEach(stepState => {
        if (!stepState.step) return;
        stepState.step.classList.remove('is-complete', 'is-next', 'is-waiting', 'is-blocked');
        stepState.step.classList.add(
          stepState.complete
            ? 'is-complete'
            : stepState.blocked
              ? 'is-blocked'
              : stepState.next
                ? 'is-next'
                : 'is-waiting'
        );
        stepState.step.dataset.state = stepState.complete
          ? 'done'
          : stepState.blocked
            ? 'blocked'
            : stepState.next
              ? 'next'
              : 'waiting';
        stepState.step.title = `${stepState.label}: ${stepState.stateText}`;
        stepState.input.setAttribute('aria-label', `${stepState.label}, ${stepState.stateText}`);
        const stateLabel = stepState.step.querySelector('.production-step-state');
        if (stateLabel) stateLabel.textContent = stepState.stateText;
      });
    });
  }

  function setReadyBaselines() {
    checkboxIds.forEach(id => {
      const input = document.getElementById(id);
      if (input) input.dataset.persistedChecked = String(input.checked);
    });
  }

  function pendingReadyCount() {
    return checkboxIds.filter(id => {
      const input = document.getElementById(id);
      return input && String(input.checked) !== input.dataset.persistedChecked;
    }).length;
  }

  function syncReadyPendingState() {
    const apply = document.getElementById('ready-apply');
    const status = document.getElementById('detail-save-status');
    const pending = pendingReadyCount();
    if (apply && !apply.dataset.saving) {
      apply.classList.toggle('hidden', pending === 0);
      apply.textContent = apply.dataset.retry === 'true'
        ? 'Retry saving statuses'
        : pending
          ? `Save ${pending} status ${pending === 1 ? 'change' : 'changes'}`
        : 'Save status changes';
    }
    if (status && !status.classList.contains('is-success') && !status.classList.contains('is-error')) {
      status.textContent = pending ? `${pending} unsaved ${pending === 1 ? 'change' : 'changes'}` : '';
    }
    syncReadySummary();
  }

  function enforceReadinessSequence(changedInput) {
    if (currentDetailOrder?._candidate) return;
    const sequence = readinessSequences.find(candidate =>
      candidate.orderedId === changedInput?.id || candidate.readyId === changedInput?.id
    );
    if (!sequence) return;
    const orderedInput = document.getElementById(sequence.orderedId);
    const readyInput = document.getElementById(sequence.readyId);
    if (!orderedInput || !readyInput) return;
    if (changedInput.id === sequence.orderedId && !orderedInput.checked && readyInput.checked) {
      readyInput.checked = false;
      const status = document.getElementById('detail-save-status');
      if (status) status.textContent = `${sequence.readyLabel} was cleared because ordering is required first.`;
    }
  }

  function wireReadyApplyFeedback() {
    const apply = document.getElementById('ready-apply');
    const status = document.getElementById('detail-save-status');
    if (!apply || typeof apply.onclick !== 'function' || apply.onclick.__detailFeedbackWrapped) return;
    const originalApply = apply.onclick;
    const wrappedApply = async function wrappedReadyApply(event) {
      if (apply.dataset.saving === 'true') return;
      apply.dataset.saving = 'true';
      apply.disabled = true;
      apply.textContent = 'Saving statuses...';
      status?.classList.remove('is-success', 'is-error');
      if (status) status.textContent = 'Saving production statuses...';
      try {
        await originalApply.call(this, event);
        delete apply.dataset.retry;
        setReadyBaselines();
        status?.classList.add('is-success');
        if (status) status.textContent = 'Production statuses saved.';
      } catch (error) {
        apply.dataset.retry = 'true';
        status?.classList.add('is-error');
        if (status) status.textContent = `Could not save statuses: ${error?.message || error}`;
      } finally {
        delete apply.dataset.saving;
        apply.disabled = false;
        syncReadyPendingState();
      }
    };
    wrappedApply.__detailFeedbackWrapped = true;
    apply.onclick = wrappedApply;
  }

  function wireProgressFeedback() {
    const button = document.getElementById('progress-plus1');
    if (!button) return;
    delete button.dataset.saving;
    button.removeAttribute('aria-busy');
  }

  function wireReadyApplyObserver() {
    const apply = document.getElementById('ready-apply');
    if (!apply || readyApplyObserver) return;

    readyApplyObserver = new MutationObserver(syncProductionTimeline);
    readyApplyObserver.observe(apply, {
      attributes: true,
      attributeFilter: ['class']
    });
    apply.addEventListener('click', () => {
      requestAnimationFrame(syncProductionTimeline);
      setTimeout(syncProductionTimeline, 300);
      setTimeout(syncProductionTimeline, 1000);
    });
  }

  function syncDetailHeader(order) {
    if (!order) return;
    const counts = itemCounts(order);
    const customer = document.getElementById('detail-header-customer');
    const pieces = document.getElementById('detail-header-pieces');
    const total = document.getElementById('detail-header-total');

    const customerName = operationalDetailCustomerName(order);
    if (customer) customer.textContent = customerName || 'No customer name';
    const recipient = document.getElementById('detail-cust-name');
    if (recipient && customerName) recipient.textContent = customerName;
    if (pieces) {
      pieces.textContent = `${counts.apparel} garments / ${counts.prints} prints${counts.other ? ` / ${counts.other} other` : ''}`;
      pieces.title = `${counts.all} total line-item quantity`;
    }
    if (total) total.textContent = money(order.total, order.currencyCode);
    setStatusBadge(
      document.getElementById('badge-financial'),
      order.displayFinancialStatus || order.financialStatus,
      'Payment pending'
    );
    setStatusBadge(
      document.getElementById('badge-fulfillment'),
      order.displayFulfillmentStatus || order.fulfillmentStatus,
      'Unfulfilled'
    );
    const productionCompleteBadge = document.getElementById('badge-production-complete');
    productionCompleteBadge?.classList.toggle('hidden', order.productionStage !== 'completed');
    syncCustomerContext(order);
    syncNotesContext(order);
    syncCommerceDetail(order);
    syncReadySummary();
    renderOverview(order);
  }

  function addressLines(address, fallbackName) {
    if (!address) return [];
    return [
      address.name || fallbackName,
      [address.address1, address.address2].filter(Boolean).join(' '),
      [address.city, address.provinceCode || address.province, address.zip].filter(Boolean).join(', '),
      address.country || address.countryCode
    ].filter(Boolean);
  }

  function syncCommerceDetail(order) {
    const noteBanner = document.getElementById('customer-checkout-note-banner');
    const noteText = document.getElementById('customer-checkout-note-text');
    const checkoutNote = String(order?.shopifyNote || '').trim();
    if (noteText) noteText.textContent = checkoutNote;
    noteBanner?.classList.toggle('hidden', !checkoutNote);

    const displayItems = typeof consolidateLineItemsForDisplay === 'function'
      ? consolidateLineItemsForDisplay(order?.items || [])
      : order?.items || [];
    const itemCount = displayItems.length;
    const itemsBadge = document.getElementById('tab-badge-items');
    if (itemsBadge) {
      itemsBadge.textContent = String(itemCount);
      itemsBadge.setAttribute('aria-label', `${itemCount} displayed ${itemCount === 1 ? 'line item' : 'line items'}`);
    }

    const customerName = document.getElementById('detail-cust-name')?.textContent?.trim() || '';
    const address = document.getElementById('logistics-address-text');
    if (address) {
      address.replaceChildren();
      const lines = addressLines(order?.shippingAddress, customerName);
      if (lines.length) {
        lines.forEach((line, index) => {
          const lineElement = document.createElement(index === 0 ? 'strong' : 'span');
          lineElement.textContent = line;
          address.appendChild(lineElement);
        });
      } else {
        const unavailable = document.createElement('span');
        unavailable.className = 'redacted-info-badge';
        unavailable.textContent = 'Customer data unavailable or redacted by Shopify';
        address.appendChild(unavailable);
      }
    }

    const tracking = document.getElementById('logistics-tracking-link');
    if (tracking) {
      tracking.replaceChildren();
      const trackingNumber = String(order?.trackingNumber || order?.tracking?.number || '').trim();
      const trackingUrl = String(order?.trackingUrl || order?.tracking?.url || '').trim();
      if (trackingUrl && /^https?:\/\//i.test(trackingUrl)) {
        const link = document.createElement('a');
        link.href = trackingUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = trackingNumber || 'Open tracking';
        tracking.appendChild(link);
      } else {
        tracking.textContent = trackingNumber || 'No tracking number';
      }
    }

    const email = document.getElementById('customer-email-val');
    const phone = document.getElementById('customer-phone-val');
    if (email) email.textContent = order?.email || 'Redacted or unavailable';
    if (phone) phone.textContent = order?.phone || 'Redacted or unavailable';
  }

  function wireReadyInputs() {
    checkboxIds.forEach(id => {
      const input = document.getElementById(id);
      if (!input || input.dataset.detailSummaryWired) return;
      input.dataset.detailSummaryWired = 'true';
      input.addEventListener('change', () => {
        const status = document.getElementById('detail-save-status');
        const apply = document.getElementById('ready-apply');
        if (apply) delete apply.dataset.retry;
        status?.classList.remove('is-success', 'is-error');
        enforceReadinessSequence(input);
        syncReadyPendingState();
      });
    });
    wireReadyApplyObserver();
    syncProductionTimeline();
  }

  function activateDetailTab(panelId, options = {}) {
    panelId = window.MobileOrderDetail?.panelFor(panelId) || panelId;
    const tabs = Array.from(document.querySelectorAll('#detail-tabs-header .detail-tab-item'));
    const panels = Array.from(document.querySelectorAll('#detail-tab-panels .detail-tab-panel'));
    const targetTab = tabs.find(tab => tab.dataset.tab === panelId) || tabs[0];
    if (!targetTab) return;

    tabs.forEach(tab => {
      const active = tab === targetTab;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    });
    panels.forEach(panel => {
      const active = panel.id === targetTab.dataset.tab;
      panel.classList.toggle('active', active);
      panel.hidden = !active;
      panel.setAttribute('aria-hidden', String(!active));
    });
    window.MobileOrderDetail?.onTabChange(targetTab.dataset.tab);
    targetTab.scrollIntoView?.({
      block: 'nearest',
      inline: 'nearest',
      behavior: options.focus && !window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? 'smooth' : 'auto'
    });
    if (options.focus) targetTab.focus();
  }

  // Actions shortcuts enter the same editors and follow sections relocated on mobile.
  window.OrderDetailEditors = Object.freeze({
    edit(kind, order) {
      if (!['targetDate', 'notes'].includes(kind) || order !== currentDetailOrder
        || document.body.dataset.orderSource !== 'shopify' || !order?._candidate || order._historyReadOnly
        || order._capabilities?.productionWrite === false || order.displayFulfillmentStatus === 'FULFILLED'
        || !document.getElementById('detail-overlay')?.classList.contains('visible')) return false;
      const isDate = kind === 'targetDate';
      if (typeof window.api?.[isDate ? 'updateTargetDate' : 'updateNotes'] !== 'function') return false;
      const control = document.getElementById(isDate ? 'target-date-edit' : 'detail-edit-notes-btn');
      const section = document.getElementById(isDate ? 'target-date-section' : 'detail-notes-wrapper');
      if (!control || control.disabled || control.hidden || !section || section.hidden) return false;
      activateDetailTab(section.closest('.detail-tab-panel')?.id || 'tab-overview');
      const workflow = section.closest('#mobile-detail-workflow');
      if (workflow) workflow.open = true;
      section.scrollIntoView({ block: 'nearest', behavior: 'auto' });
      control.click();
      if (isDate) document.getElementById('target-date-input')?.focus();
      return true;
    }
  });

  function wireDetailTabs() {
    const tablist = document.getElementById('detail-tabs-header');
    if (!tablist || detailTabControllerWired) return;
    detailTabControllerWired = true;
    tablist.addEventListener('click', event => {
      const tab = event.target.closest('.detail-tab-item');
      if (!tab || !tablist.contains(tab)) return;
      event.preventDefault();
      activateDetailTab(tab.dataset.tab);
    });
    tablist.addEventListener('keydown', event => {
      const tabs = Array.from(tablist.querySelectorAll('.detail-tab-item'));
      const current = event.target.closest('.detail-tab-item');
      const index = tabs.indexOf(current);
      if (index < 0) return;
      let nextIndex = index;
      if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
      else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = tabs.length - 1;
      else return;
      event.preventDefault();
      activateDetailTab(tabs[nextIndex].dataset.tab, { focus: true });
    });
  }

  function wireOverview() {
    const overview = document.getElementById('tab-overview');
    if (overview && !overview.dataset.overviewWired) {
      overview.dataset.overviewWired = 'true';
      overview.addEventListener('click', event => {
        const action = event.target.closest('[data-overview-target]');
        if (!action || !overview.contains(action)) return;
        event.preventDefault();
        activateDetailTab(action.dataset.overviewTarget, { focus: true });
        const mobileAnchor = action.dataset.overviewMobileAnchor;
        if (mobileAnchor && window.matchMedia?.('(max-width: 900px)')?.matches) {
          requestAnimationFrame(() => {
            const target = document.getElementById(mobileAnchor);
            if (!target) return;
            target.scrollIntoView({
              block: 'start',
              behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? 'auto' : 'smooth'
            });
            const focusTarget = target.querySelector('button:not([disabled]), input:not([disabled])');
            focusTarget?.focus({ preventScroll: true });
          });
        }
      });
    }
    const progressText = document.getElementById('progress-text');
    if (progressText && !overviewProgressObserver) {
      overviewProgressObserver = new MutationObserver(() => {
        if (currentDetailOrder) renderOverview(currentDetailOrder);
      });
      overviewProgressObserver.observe(progressText, {
        childList: true,
        characterData: true,
        subtree: true
      });
    }
  }

  function mockupThumbs() {
    return Array.from(document.querySelectorAll('#detail-mockups-track .mockup-thumb'));
  }

  function setMainMockupMessage(message, state = 'unavailable') {
    const content = document.getElementById('detail-mockup-main-content');
    if (!content) return;
    if (document.body?.dataset.orderSource === 'shopify' && window.OrderCardPresentation?.renderStatus) {
      window.OrderCardPresentation.renderStatus(content, state);
      const hint = document.getElementById('detail-mockup-hint');
      if (hint) hint.textContent = state === 'loading' ? 'Loading selected preview'
        : state === 'failed' ? 'Preview could not load' : 'No preview available';
      return;
    }
    content.innerHTML = '';
    const text = document.createElement('span');
    text.textContent = message;
    content.appendChild(text);
  }

  function setAssetViewerCaption(text) {
    const caption = document.getElementById('asset-viewer-caption');
    if (!caption) return;
    caption.textContent = text || '';
  }

  function assetLabelFromTarget(target) {
    const thumb = target?.closest?.('.mockup-thumb');
    if (thumb) {
      const thumbs = mockupThumbs();
      const index = thumbs.indexOf(thumb);
      return index >= 0 ? `Mockup ${index + 1} of ${thumbs.length}` : 'Mockup preview';
    }
    const designRow = target?.closest?.('.design-file-row, .design-tile');
    if (designRow) {
      return designRow.querySelector('.design-label')?.textContent?.trim() || 'Design file preview';
    }
    return '';
  }

  function fileNameParts(name) {
    const clean = String(name || '').trim();
    const match = clean.match(/\.([a-z0-9]{2,6})(?:$|\?)/i);
    return {
      name: clean,
      extension: match ? match[1].toUpperCase() : 'FILE'
    };
  }

  function designRows() {
    return Array.from(document.querySelectorAll('#detail-design-panel .design-file-row, #detail-design-panel .design-tile'));
  }

  function setDesignEmptyState() {
    const placeholder = document.getElementById('detail-designs-placeholder');
    if (!placeholder || placeholder.dataset.detailPolished) return;
    placeholder.dataset.detailPolished = 'true';
    placeholder.innerHTML = `
      <span class="design-empty-icon" aria-hidden="true"></span>
      <span class="design-empty-copy">
        <strong>No design files found</strong>
        <span>Files will appear here when synced or attached.</span>
      </span>
    `;
  }

  function ensurePreviewButton(row, labelButton, thumb, previewUrl, filename) {
    const actions = row.querySelector('.design-actions');
    if (!actions) return;
    const existing = actions.querySelector('.detail-asset-preview');
    if (existing) {
      existing.setAttribute('aria-label', `Preview ${filename}`);
      existing.onclick = event => {
        event.preventDefault();
        event.stopPropagation();
        setAssetViewerCaption(filename);
        if (typeof openAssetViewer === 'function') openAssetViewer(previewUrl);
      };
      return;
    }

    const previewButton = document.createElement('button');
    previewButton.type = 'button';
    previewButton.className = 'detail-asset-preview';
    previewButton.textContent = 'Preview';
    previewButton.setAttribute('aria-label', `Preview ${filename}`);
    previewButton.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      setAssetViewerCaption(filename);
      if (typeof openAssetViewer === 'function') openAssetViewer(previewUrl);
    };
    actions.prepend(previewButton);

    [labelButton, thumb].filter(Boolean).forEach(target => {
      target.setAttribute('aria-label', `Preview ${filename}`);
    });
  }

  function enhanceDesignFileRow(row) {
    if (!row) return;
    const firstPass = !row.dataset.detailDesignPolished;
    row.dataset.detailDesignPolished = 'true';

    const labelButton = row.querySelector('.design-label');
    const thumb = row.querySelector('.design-thumb');
    const image = thumb?.querySelector('img');
    const meta = row.querySelector('.design-file-meta');
    const type = row.querySelector('.design-print-type');
    const download = row.querySelector('.detail-asset-download');
    const status = row.querySelector('.detail-asset-status');
    const filename = labelButton?.textContent?.trim() || image?.alt || 'Design file';
    const parts = fileNameParts(filename);

    row.title = filename;
    row.dataset.fileExtension = parts.extension;
    row.classList.toggle('has-preview', Boolean(image?.src));

    if (labelButton && firstPass) {
      labelButton.title = filename;
      labelButton.addEventListener('click', () => setAssetViewerCaption(filename), true);
    }
    if (thumb && firstPass) {
      thumb.setAttribute('title', `Preview ${filename}`);
      thumb.addEventListener('click', () => setAssetViewerCaption(filename), true);
    }
    if (image) image.alt = `${filename} preview`;
    if (meta) meta.title = meta.textContent.trim();
    if (type) type.title = type.textContent.trim();
    if (download) {
      download.setAttribute('aria-label', `Download ${filename}`);
      download.title = `Download ${filename}`;
    }
    if (status) status.setAttribute('role', 'status');

    let extBadge = row.querySelector('.design-file-extension');
    if (!extBadge) {
      extBadge = document.createElement('span');
      extBadge.className = 'design-file-extension';
      (row.querySelector('.design-file-info') || meta || labelButton)?.appendChild(extBadge);
    }
    if (extBadge.textContent !== parts.extension) extBadge.textContent = parts.extension;
    extBadge.title = `${parts.extension} file`;

    const previewUrl = image?.src || image?.getAttribute('src') || '';
    if (previewUrl) ensurePreviewButton(row, labelButton, thumb, previewUrl, filename);
  }

  function enhanceDesignGroups() {
    const groups = [
      ['design-group-front', 'Front Prints'],
      ['design-group-back', 'Back Prints'],
      ['design-group-extras', 'Extras']
    ];

    groups.forEach(([id, label]) => {
      const group = document.getElementById(id);
      if (!group) return;
      const title = group.querySelector('.design-group-title');
      const rows = Array.from(group.querySelectorAll('.design-file-row, .design-tile'));
      const count = rows.length;
      const countLabel = group.querySelector('.design-group-count');
      group.dataset.fileCount = String(count);
      group.classList.toggle('has-files', count > 0);
      group.classList.toggle('is-empty', count === 0);
      if (countLabel && countLabel.textContent !== String(count)) countLabel.textContent = String(count);
      if (title) {
        title.setAttribute('aria-label', `${label}, ${count} ${count === 1 ? 'file' : 'files'}`);
        title.title = `${label}: ${count} ${count === 1 ? 'file' : 'files'}`;
        if (title instanceof HTMLButtonElement && !title.dataset.detailGroupWired) {
          title.dataset.detailGroupWired = 'true';
          title.addEventListener('click', () => {
            const collapsed = group.classList.toggle('is-collapsed');
            title.setAttribute('aria-expanded', String(!collapsed));
          });
        }
      }
    });
  }

  function enhanceDesignFilesPanel() {
    if (document.getElementById('detail-design-panel')?.classList.contains('production-artwork-active')) return;
    setDesignEmptyState();
    const panel = document.getElementById('detail-design-panel');
    const rows = designRows();
    const count = document.getElementById('design-files-count');
    if (!panel) return;

    panel.classList.toggle('has-design-files', rows.length > 0);
    panel.classList.toggle('has-many-design-files', rows.length > 8);
    document.getElementById('detail-main-column')?.classList.toggle('has-many-design-files', rows.length > 8);
    if (count) {
      const copy = `${rows.length} ${rows.length === 1 ? 'file' : 'files'}`;
      if (count.textContent !== copy) count.textContent = copy;
      count.title = `${rows.length} design ${rows.length === 1 ? 'file' : 'files'}`;
    }

    rows.forEach(enhanceDesignFileRow);
    enhanceDesignGroups();
  }

  function scheduleDesignFilesEnhancement() {
    if (designFilesEnhanceScheduled) return;
    designFilesEnhanceScheduled = true;
    requestAnimationFrame(() => {
      designFilesEnhanceScheduled = false;
      enhanceDesignFilesPanel();
    });
  }

  function wireDesignFilesPanel() {
    enhanceDesignFilesPanel();
    const panel = document.getElementById('detail-design-panel');
    if (!panel || designFilesObserver) return;

    designFilesObserver = new MutationObserver(scheduleDesignFilesEnhancement);
    designFilesObserver.observe(panel, {
      childList: true,
      subtree: true
    });
    setTimeout(scheduleDesignFilesEnhancement, 250);
    setTimeout(scheduleDesignFilesEnhancement, 1000);
  }

  function mockupItemSize(item) {
    const explicitSize = (item?.customAttributes || []).find(attribute =>
      /^(size|garment size)$/i.test(String(attribute?.key || '').trim())
    )?.value;
    if (explicitSize) return String(explicitSize).trim();
    const options = String(item?.variantTitle || '')
      .split('/')
      .map(value => value.trim())
      .filter(Boolean);
    return options.at(-1) || 'Size not specified';
  }

  function mockupItemColor(item) {
    const explicitColor = (item?.customAttributes || []).find(attribute =>
      /^(color|colour|garment color|garment colour)$/i.test(String(attribute?.key || '').trim())
    )?.value;
    const variantParts = String(item?.variantTitle || '')
      .split('/')
      .map(value => value.trim())
      .filter(Boolean);
    return String(explicitColor || (variantParts.length > 1 ? variantParts[0] : '')).trim();
  }

  function mockupItemArtworkScopeKey(item) {
    const product = String(item?.title || '').trim().toLowerCase();
    const color = mockupItemColor(item).toLowerCase();
    return product && color ? `${product}\u0000${color}` : '';
  }

  function renderSelectedMockupContext(thumb) {
    const context = document.getElementById('detail-mockup-context');
    if (!context) return;
    context.replaceChildren();
    context.classList.add('hidden');

    const order = currentDetailOrder;
    if (!order?._candidate) return;

    const linkedIds = new Set(String(thumb?.dataset?.lineItemIds || '')
      .split('|')
      .map(value => value.trim())
      .filter(Boolean));
    if (!linkedIds.size) {
      const label = document.createElement('span');
      label.className = 'detail-mockup-context-order-level';
      label.textContent = thumb?.dataset?.exactArtworkAssignments === 'true'
        ? 'Draft artwork · garment assignment needs review'
        : 'Order-level artwork · not linked to a specific garment';
      context.appendChild(label);
      context.classList.remove('hidden');
      return;
    }

    const linkedItems = (order.items || [])
      .filter(item => linkedIds.has(String(item?.id || '')));
    const artworkScopes = new Set(linkedItems
      .map(mockupItemArtworkScopeKey)
      .filter(Boolean));
    const groups = new Map();
    (order.items || [])
      .filter(item => {
        if (linkedIds.has(String(item?.id || ''))) return true;
        return thumb?.dataset?.exactArtworkAssignments !== 'true' && artworkScopes.has(mockupItemArtworkScopeKey(item));
      })
      .forEach(item => {
        const product = String(item.title || 'Linked item').trim();
        const size = mockupItemSize(item);
        const key = `${product}\u0000${size}`;
        const current = groups.get(key) || { product, size, qty: 0, colors: new Set() };
        current.qty += Number(item.qty) || 0;
        current.colors.add(mockupItemColor(item));
        groups.set(key, current);
      });
    if (!groups.size) return;

    const heading = document.createElement('span');
    heading.className = 'detail-mockup-context-label';
    heading.textContent = thumb?.dataset?.artworkPlacement ? `${thumb.dataset.artworkPlacement} · Applies to` : 'Applies to';
    const list = document.createElement('div');
    list.className = 'detail-mockup-context-list';
    const productGroups = new Map();
    groups.forEach(group => {
      const entries = productGroups.get(group.product) || [];
      entries.push(group);
      productGroups.set(group.product, entries);
    });
    productGroups.forEach((entries, product) => {
      const group = document.createElement('div');
      group.className = 'detail-mockup-context-product';
      const productName = document.createElement('span');
      productName.className = 'detail-mockup-context-product-name';
      productName.textContent = product;
      const colors = new Set(entries.flatMap(entry => [...entry.colors]));
      if (colors.size === 1 && [...colors][0]) productName.dataset.linkedColor = [...colors][0];
      const quantities = document.createElement('span');
      quantities.className = 'detail-mockup-context-quantities';
      entries.forEach(entry => {
        const quantity = document.createElement('span');
        quantity.className = 'detail-mockup-quantity';
        quantity.textContent = `${entry.size} × ${entry.qty}`;
        quantities.appendChild(quantity);
      });
      group.append(productName, quantities);
      list.appendChild(group);
    });
    context.append(heading, list);
    context.classList.remove('hidden');
    window.MobileOrderDetail?.refreshCaption();
  }

  function resetMockupFrame(mainButton = document.getElementById('detail-mockup-main')) {
    if (!mainButton) return;
    mainButton.style.removeProperty('width');
    mainButton.style.removeProperty('height');
    mainButton.style.removeProperty('aspect-ratio');
  }

  function sizeMockupFrame(image, mainButton = document.getElementById('detail-mockup-main')) {
    const isDesktopShopifyBoard = document.body?.dataset.orderSource === 'shopify'
      && window.matchMedia?.('(min-width: 901px)').matches;
    const naturalWidth = Number(image?.naturalWidth);
    const naturalHeight = Number(image?.naturalHeight);
    if (!mainButton || !isDesktopShopifyBoard || !naturalWidth || !naturalHeight) {
      resetMockupFrame(mainButton);
      return;
    }

    const feature = mainButton.closest('.detail-mockup-feature');
    const availableWidth = feature?.clientWidth || mainButton.parentElement?.clientWidth || 0;
    if (!availableWidth) return;

    const ratio = naturalWidth / naturalHeight;
    const maximumWorkingHeight = Math.min(400, Math.max(260, Math.round(window.innerHeight * 0.38)));
    const frameWidth = Math.round(Math.min(availableWidth, maximumWorkingHeight * ratio));
    const ratioValue = `${naturalWidth} / ${naturalHeight}`;
    const widthValue = `${frameWidth}px`;
    if (mainButton.style.width !== widthValue) mainButton.style.width = widthValue;
    if (mainButton.style.aspectRatio !== ratioValue) mainButton.style.aspectRatio = ratioValue;
    if (mainButton.style.height) mainButton.style.removeProperty('height');
  }

  function scheduleMockupFrameSize() {
    if (mockupFrameResizeScheduled) return;
    mockupFrameResizeScheduled = true;
    requestAnimationFrame(() => {
      mockupFrameResizeScheduled = false;
      const image = mockupThumbs()[selectedMockupIndex]?.querySelector('img');
      sizeMockupFrame(image);
    });
  }

  function wireMockupFrameSize() {
    const browser = document.querySelector('.detail-mockups-browser');
    if (!browser || mockupFrameResizeObserver || typeof ResizeObserver !== 'function') return;
    mockupFrameResizeObserver = new ResizeObserver(scheduleMockupFrameSize);
    mockupFrameResizeObserver.observe(browser);
  }

  function syncSelectedMockup(index = selectedMockupIndex) {
    const strip = document.getElementById('detail-mockups-strip');
    const feature = document.getElementById('detail-mockup-feature');
    const mainButton = document.getElementById('detail-mockup-main');
    const content = document.getElementById('detail-mockup-main-content');
    const count = document.getElementById('detail-mockup-count');
    const hint = document.getElementById('detail-mockup-hint');
    const thumbs = mockupThumbs();
    if (!feature || !mainButton || !content || !count) return;

    if (!thumbs.length) {
      selectedMockupIndex = 0;
      strip?.classList.add('no-mockups');
      strip?.classList.remove('has-mockups');
      feature.classList.add('hidden');
      count.textContent = '0 mockups';
      resetMockupFrame(mainButton);
      const lookup = document.getElementById('detail-data-status');
      const state = lookup?.classList.contains('is-loading') ? 'loading'
        : lookup?.classList.contains('is-error') ? 'failed' : 'unavailable';
      setMainMockupMessage('No mockup previews available', state);
      const placeholder = document.getElementById('detail-mockups-placeholder');
      if (document.body?.dataset.orderSource === 'shopify' && placeholder && window.OrderCardPresentation?.renderStatus) {
        if (state !== 'unavailable' || !window.OrderCardPresentation.renderGarments?.(placeholder, currentDetailOrder)) {
          window.OrderCardPresentation.renderStatus(placeholder, state);
        }
      }
      mainButton.setAttribute('aria-disabled', 'true');
      return;
    }

    selectedMockupIndex = Math.max(0, Math.min(index, thumbs.length - 1));
    strip?.classList.add('has-mockups');
    strip?.classList.remove('no-mockups');
    feature.classList.remove('hidden');
    count.textContent = `${selectedMockupIndex + 1} of ${thumbs.length} mockup${thumbs.length === 1 ? '' : 's'}`;
    if (hint) hint.textContent = 'Open full-size preview';

    thumbs.forEach((thumb, thumbIndex) => {
      const selected = thumbIndex === selectedMockupIndex;
      thumb.classList.toggle('is-selected', selected);
      thumb.tabIndex = selected ? 0 : -1;
      thumb.setAttribute('aria-selected', String(selected));
      thumb.setAttribute('role', 'option');
      thumb.setAttribute('aria-label', `Select mockup ${thumbIndex + 1}`);
    });

    const activeThumb = thumbs[selectedMockupIndex];
    const activeImg = activeThumb.querySelector('img');
    const activeStatus = activeThumb.querySelector('.detail-asset-status');
    content.innerHTML = '';
    content.setAttribute('aria-busy', 'false');
    mainButton.setAttribute('aria-disabled', 'false');

    if (activeImg?.src) {
      const img = activeImg.cloneNode(false);
      img.classList.add('detail-selected-preview');
      // The featured image must load even while hidden behind its status mark.
      img.loading = 'eager';
      img.alt = activeImg.alt || `Mockup ${selectedMockupIndex + 1}`;
      const usesStatus = document.body?.dataset.orderSource === 'shopify' && window.OrderCardPresentation?.renderStatus;
      if (usesStatus) {
        setMainMockupMessage('Loading preview...', 'loading');
        mainButton.setAttribute('aria-disabled', 'true');
        img.hidden = true;
      }
      const reveal = () => {
        if (!content.contains(img) || !img.naturalWidth) return;
        img.hidden = false;
        content.querySelector('.preview-summary')?.remove();
        content.setAttribute('aria-busy', 'false');
        mainButton.setAttribute('aria-disabled', 'false');
        if (hint) hint.textContent = 'Open full-size preview';
        sizeMockupFrame(img, mainButton);
      };
      img.addEventListener('load', reveal, { once: true });
      img.addEventListener('error', () => {
        if (!content.contains(img) || !usesStatus) return;
        setMainMockupMessage('Preview could not load', 'failed');
        mainButton.setAttribute('aria-disabled', 'true');
      }, { once: true });
      content.appendChild(img);
      if (img.complete && img.naturalWidth) reveal();
      sizeMockupFrame(activeImg, mainButton);
      requestAnimationFrame(() => sizeMockupFrame(activeImg, mainButton));
    } else if (activeStatus) {
      resetMockupFrame(mainButton);
      setMainMockupMessage(activeStatus.textContent || 'Preview unavailable', 'failed');
      mainButton.setAttribute('aria-disabled', 'true');
    } else {
      resetMockupFrame(mainButton);
      setMainMockupMessage('Loading preview...', 'loading');
      mainButton.setAttribute('aria-disabled', 'true');
    }
    renderSelectedMockupContext(activeThumb);

    mainButton.onclick = () => {
      const currentThumb = mockupThumbs()[selectedMockupIndex];
      const currentImage = currentThumb?.querySelector('img');
      const preview = content.querySelector('.detail-selected-preview');
      if (currentThumb && currentImage?.src && preview?.complete && preview.naturalWidth) {
        setAssetViewerCaption(assetLabelFromTarget(currentThumb));
        if (typeof openAssetViewer === 'function') openAssetViewer(currentImage.src);
      }
    };
  }

  function wireMockupBrowser() {
    const track = document.getElementById('detail-mockups-track');
    if (!track) return;
    wireMockupFrameSize();
    track.setAttribute('role', 'listbox');
    track.setAttribute('aria-label', 'Available order mockups');

    if (!track.dataset.detailBrowserCaptureWired) {
      track.dataset.detailBrowserCaptureWired = 'true';
      track.addEventListener('click', event => {
        if (event.target?.closest?.('.manual-mockup-delete')) return;
        const thumb = event.target?.closest?.('.mockup-thumb');
        if (!thumb || !track.contains(thumb)) return;
        const index = mockupThumbs().indexOf(thumb);
        if (index < 0) return;
        event.preventDefault();
        event.stopPropagation();
        if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
        selectedMockupIndex = index;
        syncSelectedMockup(index);
      }, true);
    }

    track.querySelectorAll('.mockup-thumb').forEach((thumb, index) => {
      thumb.querySelectorAll('.manual-mockup-delete').forEach(button => {
        button.setAttribute('aria-label', 'Remove mockup');
        button.setAttribute('title', 'Remove mockup');
      });
      if (!thumb.dataset.detailBrowserWired) {
        thumb.dataset.detailBrowserWired = 'true';
        thumb.addEventListener('keydown', event => {
          const thumbs = mockupThumbs();
          const currentIndex = thumbs.indexOf(thumb);
          let nextIndex = currentIndex;
          if (event.key === 'ArrowRight') nextIndex = Math.min(thumbs.length - 1, currentIndex + 1);
          else if (event.key === 'ArrowLeft') nextIndex = Math.max(0, currentIndex - 1);
          else if (event.key === 'Home') nextIndex = 0;
          else if (event.key === 'End') nextIndex = thumbs.length - 1;
          else if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          selectedMockupIndex = nextIndex;
          syncSelectedMockup(nextIndex);
          if (nextIndex !== currentIndex) thumbs[nextIndex]?.focus();
        });
      }
    });

    if (!mockupObserver) {
      mockupObserver = new MutationObserver(() => {
        syncShipmentPhotos();
        syncItemPhotos();
        wireMockupBrowser();
        syncSelectedMockup();
      });
      mockupObserver.observe(track, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'class']
      });
    }

    syncSelectedMockup();
  }

  function cellText(cell) {
    if (!cell) return '';
    const copy = cell.querySelector('.detail-cell-copy');
    if (copy) return copy.textContent.replace(/\s+/g, ' ').trim();
    const text = cell.cloneNode(true);
    text.querySelectorAll('.detail-receipt-status').forEach(status => status.remove());
    return text.textContent.replace(/\s+/g, ' ').trim();
  }

  function wrapCellText(cell, className) {
    if (!cell) return;
    cell.classList.add(className);
    const text = cellText(cell);
    if (text) cell.title = text;
    if (cell.querySelector('.detail-cell-copy') || cell.querySelector('.inline-accounting-pill')) return;

    const receipt = cell.querySelector('.detail-receipt-status');
    cell.textContent = '';
    const copy = document.createElement('span');
    copy.className = 'detail-cell-copy';
    copy.textContent = text;
    cell.appendChild(copy);
    if (receipt) cell.appendChild(receipt);
  }

  function syncItemPhotos() {
    const rows = document.querySelectorAll('#detail-items .is-apparel-item[data-item-mockup-id]');
    if (!rows.length) return;
    // Reuse the gallery's resolved previews, including private SVG object URLs.
    const sources = new Map();
    for (const thumb of mockupThumbs()) {
      if (thumb.dataset.mockupScope !== 'linked-artwork') continue;
      const src = thumb.querySelector('img[src]')?.getAttribute('src');
      if (src) sources.set(thumb.dataset.mockupAssetId, src);
    }
    for (const row of rows) {
      const cell = row.cells[1];
      const old = cell.querySelector('.detail-item-photo');
      const src = sources.get(row.dataset.itemMockupId);
      if (!src || row.cells[2].classList.contains('is-placeholder')) {
        old?.remove();
        continue;
      }
      if (old?.getAttribute('src') === src) continue;
      const image = new Image();
      image.className = 'detail-item-photo';
      image.alt = '';
      image.draggable = false;
      image.loading = 'lazy';
      image.onerror = () => { image.hidden = true; };
      image.src = src;
      if (old) old.replaceWith(image);
      else cell.prepend(image);
    }
  }

  function enhanceItemsTable(order) {
    const table = document.getElementById('detail-items');
    const wrapper = document.getElementById('detail-items-wrapper');
    const count = document.getElementById('detail-items-count');
    const body = table?.querySelector('tbody');
    if (!table || !body) return;

    const rows = Array.from(body.rows);
    const itemRows = rows.filter(row => row.cells.length >= 4);
    const quantity = order?.items
      ? order.items.reduce((total, item) => total + (Number(item.qty) || 0), 0)
      : itemRows.reduce((total, row) => total + (Number(cellText(row.cells[0])) || 0), 0);

    if (count) {
      const itemLabel = itemRows.length === 1 ? 'grouped item' : 'grouped items';
      const pieceLabel = quantity === 1 ? 'piece' : 'pieces';
      const counts = order?._candidate ? itemCounts(order) : null;
      count.textContent = counts
        ? `${counts.apparel} garments · ${counts.prints} prints${counts.other ? ` · ${counts.other} other` : ''}`
        : `${itemRows.length} ${itemLabel} · ${quantity} ${pieceLabel}`;
      count.title = 'Sizes are combined within each designed item; separate designs stay separate';
    }

    wrapper?.classList.toggle('has-many-items', itemRows.length > 12);
    table.dataset.lineCount = String(itemRows.length);

    rows.forEach((row, index) => {
      const cells = row.cells;
      if (cells.length < 4) {
        row.classList.add('detail-item-attributes-row');
        return;
      }
      row.classList.add('detail-item-row');
      row.dataset.rowNumber = String(index + 1);
      ['Qty', 'Item', 'SKU', 'Variant', 'Current total'].forEach((label, cellIndex) => {
        if (!cells[cellIndex]) return;
        cells[cellIndex].dataset.label = label;
        cells[cellIndex].classList.add([
          'detail-item-qty-cell',
          'detail-item-description-cell',
          'detail-item-sku-cell',
          'detail-item-variant-cell',
          'detail-money-cell'
        ][cellIndex]);
      });
      wrapCellText(cells[1], 'detail-item-description-cell');
      wrapCellText(cells[2], 'detail-item-sku-cell');
      wrapCellText(cells[3], 'detail-item-variant-cell');

      const skuText = cellText(cells[2]);
      cells[2]?.classList.toggle('is-placeholder', !skuText || /^[–—-]$/.test(skuText));

      const description = cellText(cells[1]);
      const isPrint = typeof isPrintItem === 'function'
        ? isPrintItem({ title: description })
        : /print/i.test(description);
      const isGarment = typeof isGarmentItem === 'function'
        ? isGarmentItem({ title: description, sku: skuText })
        : !isPrint && Boolean(skuText && !/^[â€“â€”-]$/.test(skuText));
      row.classList.toggle('is-print-item', isPrint);
      row.classList.toggle('is-apparel-item', isGarment);
      row.classList.toggle('is-other-item', !isPrint && !isGarment);

      if (cells[0]) cells[0].title = `Quantity ${cellText(cells[0]) || '0'}`;
      if (cells[4]) cells[4].title = cellText(cells[4]);
    });
    syncItemPhotos();
  }

  function wireItemsTable(order) {
    enhanceItemsTable(order);
    const body = document.querySelector('#detail-items tbody');
    if (!body || itemTableObserver) return;

    itemTableObserver = new MutationObserver(() => {
      const activeOrder = typeof detailOrder !== 'undefined' && detailOrder ? detailOrder : order;
      enhanceItemsTable(activeOrder);
    });
    itemTableObserver.observe(body, {
      childList: true,
      subtree: true
    });
  }

  function wireAssetViewerCaptions() {
    if (document.body?.dataset.detailCaptionWired) return;
    document.body.dataset.detailCaptionWired = 'true';
    document.addEventListener('click', event => {
      const label = assetLabelFromTarget(event.target);
      if (label) setAssetViewerCaption(label);
    }, true);
  }

  function patchAssetViewerClose() {
    const currentOpenAssetViewer = typeof openAssetViewer === 'function' ? openAssetViewer : window.openAssetViewer;
    if (typeof currentOpenAssetViewer === 'function' && !currentOpenAssetViewer.__detailOpenPatched) {
      const originalOpenAssetViewer = currentOpenAssetViewer;
      const enhancedOpenAssetViewer = function enhancedOpenAssetViewer(...args) {
        clearTimeout(assetViewerCloseTimer);
        const overlay = document.getElementById('asset-viewer');
        overlay?.classList.remove('asset-viewer-closing');
        return originalOpenAssetViewer.apply(this, args);
      };
      enhancedOpenAssetViewer.__detailOpenPatched = true;
      openAssetViewer = enhancedOpenAssetViewer;
      window.openAssetViewer = enhancedOpenAssetViewer;
    }

    const currentCloseAssetViewer = typeof closeAssetViewer === 'function' ? closeAssetViewer : window.closeAssetViewer;
    if (typeof currentCloseAssetViewer !== 'function' || currentCloseAssetViewer.__detailAnimatedClosePatched) return;
    const originalCloseAssetViewer = currentCloseAssetViewer;
    const animatedCloseAssetViewer = function animatedCloseAssetViewer(...args) {
      const overlay = document.getElementById('asset-viewer');
      if (!overlay || overlay.classList.contains('hidden')) {
        return originalCloseAssetViewer.apply(this, args);
      }

      clearTimeout(assetViewerCloseTimer);
      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      if (reducedMotion) {
        return originalCloseAssetViewer.apply(this, args);
      }

      overlay.classList.add('asset-viewer-closing');
      assetViewerCloseTimer = setTimeout(() => {
        overlay.classList.remove('asset-viewer-closing');
        originalCloseAssetViewer.apply(this, args);
      }, 180);
      return undefined;
    };
    animatedCloseAssetViewer.__detailAnimatedClosePatched = true;
    closeAssetViewer = animatedCloseAssetViewer;
    window.closeAssetViewer = animatedCloseAssetViewer;
  }

  function invalidateCanonicalDetailLoad() {
    detailHydrationGeneration += 1;
    detailHydrationController?.abort();
    detailHydrationController = null;
  }

  function preserveNotesDraftForClose() {
    closeMaterialMenu();
    materialUndo = null;
    materialContextOrder = null;
    rememberCurrentNotesDraft();
    setNotesEditing(false);
    currentDetailOrder = null;
    activeNotesOrderKey = '';
  }

  function wireNotesCloseLifecycle() {
    const overlay = document.getElementById('detail-overlay');
    if (!overlay || overlay.dataset.notesCloseLifecycleWired) return;
    overlay.dataset.notesCloseLifecycleWired = 'true';
    overlay.addEventListener('click', event => {
      if (event.target === overlay || event.target.closest?.('#detail-close, #detail-close-btn')) {
        preserveNotesDraftForClose();
      }
    }, true);
  }

  function wireCanonicalDetailLifecycle() {
    const overlay = document.getElementById('detail-overlay');
    if (overlay && !overlay.dataset.canonicalLifecycleWired) {
      overlay.dataset.canonicalLifecycleWired = 'true';
      const observer = new MutationObserver(() => {
        const closed = !overlay.classList.contains('visible')
          || overlay.getAttribute('aria-hidden') === 'true';
        if (closed) {
          preserveNotesDraftForClose();
          invalidateCanonicalDetailLoad();
        }
      });
      observer.observe(overlay, {
        attributes: true,
        attributeFilter: ['class', 'aria-hidden']
      });
    }
    if (document.body && !document.body.dataset.canonicalSourceLifecycleWired) {
      document.body.dataset.canonicalSourceLifecycleWired = 'true';
      const sourceObserver = new MutationObserver(() => {
        if (document.body.dataset.orderSource !== 'shopify') invalidateCanonicalDetailLoad();
      });
      sourceObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ['data-order-source']
      });
    }
  }

  let activeStagedBreakdown = null;

  function renderStagedGarmentBreakdown(order) {
    const section = document.getElementById('staged-garment-breakdown');
    const host = document.getElementById('staged-garment-groups');
    const ledger = document.getElementById('staged-order-ledger');
    const header = document.querySelector('#detail-items-section .detail-items-header-row');
    const table = document.getElementById('detail-items-wrapper');
    if (!section || !host || !ledger || !header || !table) return;
    const styles = order && window.OrderGarmentSummary
      ? window.OrderGarmentSummary.catalogStyles(order.items, isGarmentItem).styles : [];
    section.hidden = ledger.hidden = !styles.length;
    if (styles.length && table.parentElement !== ledger) ledger.append(header, table);
    else if (!styles.length && table.parentElement === ledger) {
      ledger.after(header, table);
      ledger.open = false;
    }
    const open = new Set([...host.querySelectorAll('details[open]')].map(group => group.dataset.style));
    const focused = document.activeElement?.closest('details')?.dataset.style;
    const groups = styles.map(style => {
      const group = document.createElement('details');
      group.dataset.style = style.key;
      group.open = open.has(style.key);
      const summary = document.createElement('summary');
      const title = document.createElement('strong');
      const count = document.createElement('span');
      title.textContent = style.label;
      count.textContent = `${style.quantity} ${style.quantity === 1 ? 'garment' : 'garments'}`;
      summary.append(title, count);
      const lines = document.createElement('ul');
      for (const line of style.lines) {
        const row = document.createElement('li');
        const variant = document.createElement('span');
        variant.textContent = line.sku ? `${line.label} · ${line.sku}` : line.label;
        const quantity = document.createElement('strong');
        quantity.textContent = String(line.quantity);
        row.append(variant, quantity);
        lines.append(row);
      }
      group.append(summary, lines);
      return group;
    });
    host.replaceChildren(...groups);
    if (focused) groups.find(group => group.dataset.style === focused)?.firstElementChild.focus({ preventScroll: true });
  }

  function patchDetailOpen() {
    const currentOpenDetail = typeof openDetail === 'function' ? openDetail : window.openDetail;
    if (typeof currentOpenDetail !== 'function' || currentOpenDetail.__detailSummaryPatched) return;
    const originalOpenDetail = currentOpenDetail;
    const enhancedOpenDetail = function enhancedOpenDetail(order, ...args) {
      targetDateContext = null;
      const result = originalOpenDetail.call(this, order, ...args);
      if (result === false) return false;
      const overlay = document.getElementById('detail-overlay');
      overlay?.setAttribute('aria-hidden', 'false');
      if (activeStagedBreakdown) renderStagedGarmentBreakdown(null);
      activeStagedBreakdown = order?._candidate && args[0]?.fromBuildOrder ? order : null;
      renderStagedGarmentBreakdown(activeStagedBreakdown);
      if (activeStagedBreakdown) activateDetailTab('tab-items');
      else activateDetailTab('tab-overview');
      syncDetailHeader(order);
      window.MobileOrderDetail?.sync(order);
      wireCustomerNotesControls();
      wireReadyInputs();
      setReadyBaselines();
      syncReadyPendingState();
      wireReadyApplyFeedback();
      wireProgressFeedback();
      wireDetailTabs();
      wireOverview();
      wireAssetViewerCaptions();
      patchAssetViewerClose();
      wireItemsTable(order);
      wireDesignFilesPanel();
      wireCanonicalDetailLifecycle();
      wireNotesCloseLifecycle();
      requestAnimationFrame(wireMockupBrowser);
      requestAnimationFrame(() => enhanceItemsTable(order));
      requestAnimationFrame(scheduleDesignFilesEnhancement);
      setTimeout(scheduleDesignFilesEnhancement, 250);
      setTimeout(scheduleDesignFilesEnhancement, 1000);
      const hydration = hydrateCanonicalDetail(order);
      window.OrderActionsDetailReady = requested => requested === order ? hydration : Promise.resolve({ ok: false });
      window.renderShelfAllocationForOrder?.(order);
      return result;
    };
    enhancedOpenDetail.__detailSummaryPatched = true;
    openDetail = enhancedOpenDetail;
    window.openDetail = enhancedOpenDetail;
    window.openOrderManagerDetail = enhancedOpenDetail;
  }

  document.addEventListener('DOMContentLoaded', () => {
    patchDetailOpen();
    wireDetailTabs();
    wireOverview();
    wireCustomerNotesControls();
    wireReadyInputs();
    wireAssetViewerCaptions();
    patchAssetViewerClose();
    wireCanonicalDetailLifecycle();
    wireNotesCloseLifecycle();
    wireMockupBrowser();
    wireItemsTable();
    wireDesignFilesPanel();
  });

  patchDetailOpen();
  wireDetailTabs();
  wireOverview();
  wireCustomerNotesControls();
  wireAssetViewerCaptions();
  patchAssetViewerClose();
  wireCanonicalDetailLifecycle();
  wireNotesCloseLifecycle();
  wireItemsTable();
  wireDesignFilesPanel();
})();
