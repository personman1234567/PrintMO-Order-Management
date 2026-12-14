(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.OrderDetailState = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function orderDraftKey(order) {
    if (!order) return '';
    const provider = String(order._provider || order.source?.provider || 'legacy').trim().toLowerCase();
    const immutableId = order._gid || order._orderKey || order.id || order.orderNumber || order.name;
    return immutableId ? `${provider}:${String(immutableId)}` : '';
  }

  function createNoteDraftStore() {
    const drafts = new Map();
    return {
      keyFor: orderDraftKey,
      read(key) {
        return key ? drafts.get(key) : undefined;
      },
      remember(key, text, baseText) {
        if (!key) return;
        if (text === baseText) drafts.delete(key);
        else drafts.set(key, { text, baseText });
      },
      discard(key) {
        if (key) drafts.delete(key);
      }
    };
  }

  // Use the shop's calendar day even for devices in a different time zone.
  const shopCalendar = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit'
  });
  function shopToday(now = new Date()) {
    const parts = shopCalendar.formatToParts(now);
    const part = type => parts.find(entry => entry.type === type).value;
    return `${part('year')}-${part('month')}-${part('day')}`;
  }

  // UTC arithmetic on literal dates keeps weekdays fixed across DST changes.
  function targetDateWeek(anchor, offset = 0) {
    const day = new Date(`${anchor}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() - day.getUTCDay() + offset * 7);
    return Array.from({ length: 7 }, () => {
      const iso = day.getUTCFullYear() >= 1 && day.getUTCFullYear() <= 9999
        ? day.toISOString().slice(0, 10) : null;
      day.setUTCDate(day.getUTCDate() + 1);
      return iso;
    });
  }

  function targetDatePresentation(order, now = new Date()) {
    const value = order?.targetDate;
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '0001-01-01') return null;
    const date = new Date(`${value}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
    const today = shopToday(now);
    const dayDifference = Math.round((date.getTime() - Date.parse(`${today}T00:00:00Z`)) / 86400000);
    const full = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
    }).format(date);
    const short = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC', month: 'short', day: 'numeric',
      ...(value.slice(0, 4) !== today.slice(0, 4) ? { year: 'numeric' } : {})
    }).format(date);
    const neutral = order.productionStage === 'completed' || order._historyReadOnly
      || String(order.displayFulfillmentStatus || '').toUpperCase() === 'FULFILLED';
    let label = `${neutral ? 'Target' : 'Due'} ${short}`;
    let tone = 'neutral';
    let state = 'scheduled';
    if (!neutral) {
      if (dayDifference < 0) { label = `Overdue · ${short}`; tone = 'late'; state = 'late'; }
      else if (dayDifference === 0) { label = `Due today · ${short}`; tone = 'soon'; state = 'today'; }
      else if (dayDifference === 1) { label = `Due tomorrow · ${short}`; tone = 'soon'; state = 'tomorrow'; }
    }
    return { label, tone, state, complete: Boolean(neutral), full, accessible: `Internal finish-by date: ${full}${tone === 'late' ? ', overdue' : ''}` };
  }

  // Verified Print-MO rush-service catalog, 2026-10-12. Read the existing
  // commerce lines; never infer priority from dates, price, notes or shipping.
  const rushSkus = new Set(['PM-RUSH-20', 'PM-RUSH-25', 'PM-RUSH-30']);
  function isRushOrder(order) {
    if (!order?._candidate) return false;
    return (order.items || []).some(item => {
      if (!(Number(item.qty ?? item.currentQuantity ?? item.quantity ?? 0) > 0)) return false;
      const sku = String(item.sourceSku || item.sku || '').trim().toUpperCase();
      const title = String(item.title || '').trim().replace(/\s+/g, ' ').toLowerCase();
      // The official title also covers a new price variant or renamed SKU.
      // Legacy custom charges must explicitly name a rush production/order fee.
      return rushSkus.has(sku) || title === 'rush order fee'
        || (!sku && /^(?:rush fee|rush production fee|rush order)$/.test(title));
    });
  }

  function mergeCanonicalProductionState(order, production) {
    if (!order || !production) return order;
    const hasVersion = Object.prototype.hasOwnProperty.call(production, 'version')
      || Object.prototype.hasOwnProperty.call(production, 'revision');
    const currentVersion = Number(order._version ?? 0);
    const incomingVersion = hasVersion
      ? Number(production.version ?? production.revision ?? currentVersion)
      : currentVersion;
    const incomingIsOlder = hasVersion && incomingVersion < currentVersion;
    const progressMutationPending = Boolean(order._progressMutationPending);
    const adoptNumber = (canonicalKey, localKey = canonicalKey) => {
      if (Object.prototype.hasOwnProperty.call(production, canonicalKey)) {
        order[localKey] = Number(production[canonicalKey] || 0);
      }
    };

    if (incomingIsOlder) return order;
    if (hasVersion) order._version = incomingVersion;
    if (Object.prototype.hasOwnProperty.call(production, 'targetDate')) {
      order.targetDate = production.targetDate || null;
    }
    if (Object.prototype.hasOwnProperty.call(production, 'printEligibility')) {
      order.printEligibility = { ...production.printEligibility };
    }
    if (Object.prototype.hasOwnProperty.call(production, 'printPlacements')) {
      order.printPlacements = JSON.parse(JSON.stringify(production.printPlacements || {}));
    }
    if (!progressMutationPending) {
      adoptNumber('printedCount', 'progress');
      if (production.stage) order.productionStage = production.stage;
    }
    adoptNumber('blanksStatus');
    adoptNumber('printsStatus');
    adoptNumber('blanksOrdered');
    adoptNumber('printsOrdered');
    if (Object.prototype.hasOwnProperty.call(production, 'printsOnSavedSheet')) {
      order.printsOnSavedSheet = Boolean(production.printsOnSavedSheet);
    }
    if (Object.hasOwn(production, 'artworkNote')) order.artworkNote = production.artworkNote;
    if (Object.prototype.hasOwnProperty.call(production, 'artworkReferences')) {
      order.artworkReferences = { ...production.artworkReferences };
    }
    return order;
  }

  function createProgressSaveCoordinator({ commit, notify = () => {} } = {}) {
    if (typeof commit !== 'function') throw new TypeError('A progress commit function is required.');
    const states = new Map();
    const keyFor = order => orderDraftKey(order) || order;

    function intendedStage(order, total, progress) {
      const stage = order.productionStage;
      if (!order._candidate || !['print', 'completed'].includes(stage)) return null;
      return total > 0 && progress === total ? 'completed' : 'print';
    }

    function updateOrder(state, pending) {
      for (const view of state.views) {
        if (!pending && Number(view._version) > state.confirmedVersion) {
          view._progressMutationPending = false;
          delete view._progressDesired;
          continue;
        }
        view._progressMutationPending = pending;
        view.progress = pending ? state.desiredProgress : state.confirmedProgress;
        if (pending) view._progressDesired = state.desiredProgress;
        else {
          delete view._progressDesired;
          view._version = state.confirmedVersion;
        }
        if (state.confirmedStage) view.productionStage = state.confirmedStage;
      }
      state.update?.();
    }

    function adoptProduction(order, state, production, fallbackCount, fallbackStage) {
      const count = production.printedCount ?? fallbackCount;
      state.confirmedProgress = Math.max(0, Number(count) || 0);
      state.confirmedStage = production.stage || fallbackStage || state.confirmedStage;
      state.confirmedVersion = Number(production.version ?? production.revision ?? order._version ?? state.confirmedVersion);
      if (Number.isInteger(production.garmentCount) && production.garmentCount >= 0) {
        state.total = production.garmentCount;
        for (const view of state.views) view.totalApparel = state.total;
      }
    }

    async function flush(order, state) {
      state.saving = true;
      state.error = null;
      updateOrder(state, true);
      notify({ phase: 'saving', order, state });
      const startingStage = state.confirmedStage;
      let attempt;
      try {
        while (state.retryAttempt || state.desiredProgress !== state.confirmedProgress) {
          attempt = state.retryAttempt || {
            target: state.desiredProgress,
            stage: intendedStage(order, state.total, state.desiredProgress),
            mode: state.mode,
            baseCount: state.mode === 'absolute' ? state.baseCount : state.confirmedProgress,
            baseTotal: state.baseTotal,
            change: state.change,
          };
          const previousProgress = state.confirmedProgress;
          const result = await commit(order, attempt.target, attempt.stage, attempt);
          adoptProduction(order, state, result?.production || {}, attempt.target, attempt.stage);
          state.retryAttempt = null;
          if (state.change === attempt.change) {
            state.desiredProgress = state.confirmedProgress;
          } else if (state.mode === 'increment') {
            state.desiredProgress = state.confirmedProgress + Math.max(0, state.desiredProgress - attempt.target);
          } else if (state.baseCount === previousProgress && state.confirmedProgress === attempt.target) {
            // Advance past our own save while preserving conflicts with external count changes.
            state.baseCount = state.confirmedProgress;
          }
          updateOrder(state, true);
        }
      } catch (error) {
        const current = error?.details?.current;
        if (current?.printedCount !== undefined) {
          adoptProduction(order, state, current, state.confirmedProgress);
        } else if (Number(order._version) > state.confirmedVersion) {
          adoptProduction(order, state, {}, order.progress, order.productionStage);
        }
        state.retryAttempt = error?.retryRequest && attempt
          ? { ...attempt, retryRequest: error.retryRequest }
          : null;
        state.error = error;
        state.saving = false;
        state.promise = null;
        updateOrder(state, false);
        notify({ phase: 'error', order, state, error });
        return false;
      }

      state.saving = false;
      state.promise = null;
      updateOrder(state, false);
      notify({
        phase: 'saved', order, state,
        stageChanged: Boolean(startingStage && state.confirmedStage && startingStage !== state.confirmedStage),
      });
      if (!state.saving) states.delete(keyFor(order));
      return true;
    }

    function request(order, nextProgress, options = {}) {
      if (!order) return Promise.resolve(false);
      const total = Number(options.total ?? order.totalApparel);
      const target = Number(nextProgress);
      if (!Number.isInteger(total) || !Number.isInteger(target) || target < 0 || target > total) return Promise.resolve(false);
      const key = keyFor(order);
      const saved = Math.max(0, Number(order.progress) || 0);
      const state = states.get(key) || {
        confirmedProgress: saved,
        confirmedStage: order.productionStage || '',
        confirmedVersion: Number(order._version) || 0,
        change: 0,
        views: new Set(),
      };
      states.set(key, state);
      state.views.add(order);
      if (options.replacePending && options.mode === 'absolute' && state.error?.requiresReview) state.retryAttempt = null;
      state.desiredProgress = target;
      state.total = total;
      state.mode = options.mode || 'absolute';
      state.baseCount = options.baseCount ?? state.confirmedProgress;
      state.baseTotal = options.baseTotal ?? total;
      if (options.update) state.update = options.update;
      state.change += 1;
      if (!state.saving) state.promise = flush(order, state);
      else {
        updateOrder(state, true);
        notify({ phase: 'saving', order, state });
      }
      return state.promise;
    }

    return {
      request,
      retry(order, update) {
        const state = order && states.get(keyFor(order));
        if (!state?.error || state.saving) return Promise.resolve(false);
        state.views.add(order);
        if (update) state.update = update;
        state.promise = flush(order, state);
        return state.promise;
      },
      stateFor(order) {
        return order ? states.get(keyFor(order)) || null : null;
      },
    };
  }

  return {
    shopToday,
    targetDateWeek,
    targetDatePresentation,
    isRushOrder,
    createProgressSaveCoordinator,
    createNoteDraftStore,
    mergeCanonicalProductionState,
    orderDraftKey
  };
});
