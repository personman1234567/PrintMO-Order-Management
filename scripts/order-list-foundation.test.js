const { test } = require('node:test');
const assert = require('node:assert/strict');
const model = require('../order-manager-web/order-board-model');
const detail = require('../order-manager-web/order-detail-state');
const mobile = require('../order-manager-web/mobile-order-model');

test('mobile work areas filter the same snapshot without changing canonical stages', () => {
  const jobs = model.STAGES.map((stage, index) => order(`mobile-${index}`, stage.id));
  jobs.push(order('mobile-unknown', 'future_stage'));
  const data = model.snapshot(jobs, classifiers), before = JSON.stringify(jobs), state = mobile.create();
  assert.equal(state.browse('orders', data).shown, 7);
  assert.deepEqual(state.browse('supplies', data).rows.map(row => row.stage), ['to_order']);
  state.update('supplies', { stage: 'blanks_ordered' });
  assert.deepEqual(state.browse('supplies', data).rows.map(row => row.stage), ['blanks_ordered']);
  state.update('print', { stage: 'completed' });
  assert.deepEqual(state.browse('print', data).rows.map(row => row.stage), ['completed']);
  state.update('supplies', { stage: 'received' });
  assert.equal(state.get('supplies').stage, 'blanks_ordered');
  assert.equal(JSON.stringify(jobs), before);
});

test('mobile query, filters and scroll are independent per area and only mobile sorts persist', () => {
  const values = new Map([['printmo:order-manager:list-preferences:v1', JSON.stringify({ layout: 'board', sort: 'oldest' })]]);
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  const state = mobile.create(storage);
  state.update('orders', { query: 'River\u0000City', sort: 'target', scrollTop: 220, stage: 'print', filters: { priority: 'rush' } });
  state.update('supplies', { query: 'School', stage: 'blanks_cart', scrollTop: 90 });
  assert.equal(state.get('orders').query, 'River City');
  assert.equal(state.get('orders').filters.priority, 'rush');
  assert.equal(state.get('orders').scrollTop, 220);
  assert.equal(state.get('print').query, '');
  assert.equal(state.get('print').stage, 'print');
  const next = mobile.create(storage);
  assert.equal(next.get('orders').sort, 'target');
  assert.equal(next.get('orders').query, '');
  assert.equal(next.get('orders').stage, 'all');
  assert.equal(next.get('supplies').stage, 'to_order');
  assert.equal(next.get('orders').filters.priority, 'all');
  assert.deepEqual(JSON.parse(values.get('printmo:order-manager:list-preferences:v1')), { layout: 'board', sort: 'oldest' });
  state.clear('supplies'); assert.equal(state.get('supplies').stage, 'blanks_cart');
});

test('mobile preferences tolerate denied storage, invalid values and mutation of returned state', () => {
  const state = mobile.create({ getItem() { throw new Error('Denied'); }, setItem() { throw new Error('Denied'); } });
  state.update('orders', { sort: 'rush', query: 'x'.repeat(200), filters: { source: 'invalid', attention: 'needed' } });
  const copy = state.get('orders'); copy.filters.attention = 'all';
  assert.equal(state.get('orders').filters.attention, 'needed');
  assert.equal(state.get('orders').filters.source, 'all');
  assert.equal(state.get('orders').query.length, 120);
  assert.equal(state.get('orders').sort, 'rush');
  assert.equal(mobile.create({ getItem: () => '{invalid' }).get('orders').sort, 'newest');
});

test('mobile progress validates integers without clamping and names stage-changing consequences', () => {
  const job = order('mobile-progress', 'print');
  for (const value of ['', ' ', '1.5', '-1', '25', 'no']) assert.match(mobile.progressInput(job, value, 24).error, /whole number/);
  assert.deepEqual(mobile.progressInput(job, '12', 24), { count: 12, label: 'Save quantity' });
  assert.deepEqual(mobile.progressInput(job, '24', 24), { count: 24, label: 'Save and move to Printed' });
  job.productionStage = 'completed';
  assert.equal(mobile.progressInput(job, '12', 24).label, 'Save and return to To Print');
  job._historyReadOnly = true; assert.match(mobile.progressInput(job, '12', 24).error, /read only/);
  delete job._historyReadOnly; job._capabilities = { productionWrite: false };
  assert.match(mobile.progressInput(job, '12', 24).error, /read only/);
});

test('mobile progress rejects unavailable totals, pending mutations and orders outside Print', () => {
  const job = order('mobile-progress', 'print');
  assert.match(mobile.progressInput(job, '0', 0).error, /unavailable/);
  job.canonical = { commerce: { lineItemsComplete: false } };
  assert.match(mobile.progressInput(job, '12', 24).error, /unavailable/);
  job.canonical.commerce.lineItemsComplete = true; job._eligibilityMutationPending = true;
  assert.match(mobile.progressInput(job, '12', 24).error, /finish/);
  delete job._eligibilityMutationPending; job.productionStage = 'received';
  assert.match(mobile.progressInput(job, '12', 24).error, /no longer in Print/);
});

test('mobile navigation owns area and subview, respects leave guards, and retains destination lifecycle', () => {
  const body = { dataset: { activeView: 'orders', mobileWorkspace: 'true' }, classList: { contains: () => false } };
  const seen = [], doc = { body, getElementById: () => ({ setAttribute() {}, querySelector: () => null }),
    querySelectorAll: () => [], addEventListener() {}, dispatchEvent: event => seen.push(event.type) };
  const context = vm.createContext({ document: doc, CustomEvent: class { constructor(type) { this.type = type; } },
    window: { matchMedia: () => ({ matches: true }), requestAnimationFrame: fn => fn(), setActiveMobileTab: (tab, opts) => { assert.equal(opts.workspaceReady, true); body.dataset.activeTab = tab; } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../order-manager-web/workspace-navigation.js'), 'utf8'), context);
  const nav = context.window.OrderManagerNavigation;
  assert.equal(nav.navigateMobile('supplies', { subview: 'blanks_ordered' }), true);
  assert.equal(body.dataset.mobileSubview, 'blanks_ordered');
  assert.equal(body.dataset.activeTab, 'blanksOrdered');
  nav.navigateMobile('orders'); nav.navigateMobile('supplies');
  assert.equal(body.dataset.mobileSubview, 'blanks_ordered');
  assert.equal(body.dataset.activeTab, 'blanksOrdered');
  let resume;
  nav.setMobileGuard(proceed => { resume = proceed; return false; });
  assert.equal(nav.navigateMobile('print'), false);
  assert.equal(body.dataset.mobileArea, 'supplies');
  resume(); assert.equal(body.dataset.mobileArea, 'print');
  nav.setMobileGuard(null);
  let enters = 0; nav.register('inventory', { onEnter() { enters++; } });
  nav.navigateMobile('more', { destination: 'inventory' });
  assert.equal(body.dataset.activeView, 'inventory'); assert.equal(enters, 1);
  assert.ok(seen.includes('printmo:mobile-area-changed'));
});

test('search is bounded plain text and treats query metacharacters literally', () => {
  const state = model.createViewState();
  assert.equal(state.setQuery('x'.repeat(1000)).query.length, 120);
  assert.equal(state.setQuery('Amanda\u0000\nCaffrey').query, 'Amanda  Caffrey');
  const query = '<script> OR .* [a-z]';
  state.setQuery(query);
  const data = model.snapshot([order('literal', 'received', { customerName: query, name: query })], classifiers);
  assert.equal(state.browse(data).shown, 1);
  state.setQuery('.*');
  assert.equal(state.browse(model.snapshot([order('ordinary')], classifiers)).shown, 0);
});

const classifiers = {
  isPrintItem: item => item.title === 'T-shirt Chest Print',
  isGarmentItem: item => item.title !== 'T-shirt Chest Print' && Boolean(item.sku),
  targetDatePresentation: detail.targetDatePresentation,
  isRushOrder: detail.isRushOrder
};
function order(id, stage = 'received', extra = {}) {
  return { _candidate: true, _gid: id, _provider: 'shopify', name: '#1812 – Fixture Customer',
    productionStage: stage, receivedAt: '2026-10-08T15:00:00Z', progress: 0,
    items: [{ id: 'shirt', title: 'Fixture shirt', sku: 'B102', qty: 24 },
      { id: 'print', title: 'T-shirt Chest Print', sku: '', qty: 48 },
      { id: 'fee', title: 'Setup fee', sku: '', qty: 1 }], ...extra };
}

test('view state starts on Board and keeps its list stage when switching layouts', () => {
  const state = model.createViewState();
  assert.deepEqual(state.get(), { layout: 'board', stage: 'all', query: '', sort: 'newest', filters: { ...model.FILTER_DEFAULTS } });
  state.setStage('blanks_cart'); state.setLayout('list'); state.setLayout('board');
  assert.deepEqual(state.get(), { layout: 'board', stage: 'blanks_cart', query: '', sort: 'newest', filters: { ...model.FILTER_DEFAULTS } });
  state.setLayout('invalid'); state.setStage('invalid');
  assert.deepEqual(state.get(), { layout: 'board', stage: 'blanks_cart', query: '', sort: 'newest', filters: { ...model.FILTER_DEFAULTS } });
  assert.equal(model.createViewState().get().layout, 'board');
});

test('immutable identity survives a customer rename and separates matching provider IDs', () => {
  const first = order('same-id');
  const renamed = { ...first, name: '#9999 – Renamed customer' };
  assert.equal(model.orderKey(first), model.orderKey(renamed));
  assert.notEqual(model.orderKey(first), model.orderKey({ ...first, _provider: 'etsy' }));
  assert.equal(model.orderKey({ _candidate: true, name: '#1812' }), null);
});

test('counts are individual orders, including bundled members, across all six stages', () => {
  const orders = model.STAGES.map((stage, index) => order(String(index), stage.id, { bundle: 'Team' }));
  orders.push(order('etsy', 'received', { _provider: 'etsy' }));
  const data = model.snapshot(orders, classifiers);
  assert.equal(data.total, 7);
  assert.equal(data.counts.received, 2);
  for (const stage of model.STAGES.slice(1)) assert.equal(data.counts[stage.id], 1);
  assert.equal(model.summarize(orders[2], classifiers).stageLabel, 'In S&S Cart');
  assert.equal(model.summarize(orders[3], classifiers).stageLabel, 'Ordered');
});

test('printed-but-unfulfilled work stays active; fulfilled, history, and legacy do not', () => {
  const data = model.snapshot([
    order('active', 'completed', { displayFulfillmentStatus: 'UNFULFILLED' }),
    order('partial', 'completed', { displayFulfillmentStatus: 'PARTIALLY_FULFILLED' }),
    order('fulfilled', 'completed', { displayFulfillmentStatus: 'FULFILLED' }),
    order('history', 'completed', { _historyReadOnly: true }),
    { name: 'Legacy fixture', status: 'received' }
  ], classifiers);
  assert.equal(data.total, 2);
  assert.equal(data.counts.completed, 2);
});

test('unknown stages and unusable identities cannot silently become Pipeline orders', () => {
  const data = model.snapshot([order('unknown', 'future_stage'), order('duplicate'),
    order('duplicate'), { _candidate: true, name: '#1812' }], classifiers);
  assert.equal(data.counts.unknown, 1);
  assert.equal(data.identityErrors, 2);
  assert.equal(data.rows[0].stageLabel, 'Unknown stage');
  const state = model.createViewState(); state.setStage('unknown');
  assert.equal(state.visibleRows(data).length, 1);
});

test('stage filtering is read-only and cart/ordered stay distinct', () => {
  const orders = [order('cart', 'blanks_cart'), order('ordered', 'blanks_ordered')];
  const before = JSON.stringify(orders);
  const data = model.snapshot(orders, classifiers);
  const state = model.createViewState(); state.setStage('blanks_ordered');
  assert.deepEqual(state.visibleRows(data).map(row => row.stage), ['blanks_ordered']);
  assert.equal(JSON.stringify(orders), before);
});

test('garments, print items, other charges, and printable eligibility remain distinct', () => {
  const fixture = order('quantities', 'print', { printEligibility: { shirt: false, fee: true } });
  const summary = model.summarize(fixture, classifiers);
  assert.deepEqual(summary.quantities, { garments: 24, prints: 48, other: 1, pieces: 73, lines: 3 });
  assert.equal(summary.progress.printable, 1);
  assert.equal(model.printableTotal({ ...fixture, _candidate: false }, classifiers), 24);
  assert.equal(model.quantities({ items: [{ qty: Infinity }, { qty: -4 }] }).pieces, 0);
});

test('material flags and printed progress never manufacture a stage transition or approval', () => {
  const summary = model.summarize(order('pending', 'print', { blanksOrdered: 1,
    blanksStatus: 1, printsOrdered: 1, printsStatus: 0, progress: 24 }), classifiers);
  assert.equal(summary.stage, 'print');
  assert.equal(summary.materials.blanks.label, 'In hand');
  assert.equal(summary.materials.prints.label, 'Ordered');
  assert.equal(summary.progress.percent, 100);
  assert.equal(model.progress({}, 0).percent, 0);
  const outOfSequence = model.materialState(0, 1);
  assert.equal(outOfSequence.ordered, false);
  assert.equal(outOfSequence.ready, true);
});

test('overview material states match Detail, preserve independent facts and update cached summaries', () => {
  const fixture = order('materials', 'blanks_cart', { printsOnSavedSheet: true });
  const expected = {
    prints: ['Not recorded', 'On saved sheet', 'Ordered', 'In hand'],
    blanks: ['Not recorded', 'In S&S cart', 'Ordered', 'In hand']
  };
  for (const kind of ['prints', 'blanks']) {
    assert.deepEqual(model.MATERIAL_OPTIONS[kind].map(option => option[1]), expected[kind]);
    for (const [value, label] of model.MATERIAL_OPTIONS[kind]) {
      const state = { productionStage: kind === 'blanks' && value === 'cart' ? 'blanks_cart' : 'print',
        printsOnSavedSheet: kind === 'prints' && value === 'sheet',
        [`${kind}Ordered`]: value === 'ordered' ? 1 : 0, [`${kind}Status`]: value === 'hand' ? 1 : 0 };
      const result = model.materialForOrder(state, kind);
      assert.equal(result.label, label);
      assert.equal(result.value, value);
      assert.equal(result.ready, value === 'hand');
      assert.equal(result.tone, value === 'hand' ? 'ready' : value === 'none' ? 'neutral' : 'warning');
    }
  }
  let row = model.summarize(fixture, classifiers);
  assert.equal(row.materials.blanks.label, 'In S&S cart');
  assert.equal(row.materials.prints.label, 'On saved sheet');
  assert.equal(row.materials.prints.ready, false);
  fixture.printsStatus = '1'; fixture.blanksStatus = 1;
  row = model.summarize(fixture, classifiers);
  assert.equal(row.materials.blanks.label, 'In hand');
  assert.equal(row.materials.prints.label, 'In hand');
  assert.equal(row.materials.prints.ordered, false, 'shelf materials need no purchase record');
  fixture.printsStatus = 0; fixture.printsOrdered = 1;
  assert.equal(model.summarize(fixture, classifiers).materials.prints.label, 'Ordered', 'purchase takes precedence over an obsolete sheet mark');
  fixture.printsOrdered = 0; fixture.printsOnSavedSheet = false;
  assert.equal(model.summarize(fixture, classifiers).materials.prints.label, 'Not recorded');
  assert.equal(model.summarize({ ...fixture, _candidate: false, blanksStatus: 1 }, classifiers).materials.blanks.label, 'Ready', 'Legacy keeps its existing presentation');
});

test('saved-sheet-only changes invalidate retained board cards', () => {
  const fs = require('node:fs'), vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../renderer.js'), 'utf8');
  const start = source.indexOf('function candidateOrderRenderFingerprint(');
  const end = source.indexOf('\nfunction changedCandidateBoardStatuses(', start);
  const context = vm.createContext({ candidateAssetRenderFingerprint: () => null });
  vm.runInContext(source.slice(start, end), context);
  const fixture = order('fingerprint');
  const before = context.candidateOrderRenderFingerprint(fixture);
  fixture.printsOnSavedSheet = true;
  assert.notEqual(context.candidateOrderRenderFingerprint(fixture), before);
  fixture.printsOnSavedSheet = false;
  assert.equal(context.candidateOrderRenderFingerprint(fixture), before);
});

test('delivery filtering uses complete source facts and stays local to the selected mobile work area', () => {
  const jobs = ['pickup', 'shipping', 'mixed', 'local-delivery', 'pickup-point', 'unknown'].map((kind, index) =>
    order(`delivery-${index}`, 'completed', { canonical: { commerce: { deliveryMethod: { kind, complete: true } } } }));
  jobs.push(order('incomplete', 'completed', { canonical: { commerce: { deliveryMethod: { kind: 'shipping', complete: false } } }, shippingAddress: { city: 'Example' } }));
  jobs.push(order('pipeline-pickup', 'received', { canonical: { commerce: { deliveryMethod: { kind: 'pickup', complete: true } } } }));
  const original = JSON.stringify(jobs), data = model.snapshot(jobs, classifiers), view = model.createViewState();
  view.setStage('completed'); view.setFilters({ delivery: 'pickup' });
  assert.deepEqual(view.browse(data).rows.map(row => row.key), [model.orderKey(jobs[0])]);
  view.setFilters({ delivery: 'shipping' });
  assert.deepEqual(view.browse(data).rows.map(row => row.key), [model.orderKey(jobs[1])]);
  view.setFilters({ delivery: 'other' });
  assert.equal(view.browse(data).shown, 5, 'mixed, local delivery, pickup-point and incomplete facts are not guessed as pickup or shipping');
  view.setFilters({ delivery: 'not-a-filter' }); assert.equal(view.get().filters.delivery, 'other');
  view.resetFilters(); assert.equal(view.browse(data).shown, jobs.length);
  const areas = mobile.create();
  areas.update('print', { stage: 'completed', filters: { delivery: 'pickup' } });
  assert.equal(areas.browse('print', data).shown, 1);
  assert.equal(areas.get('orders').filters.delivery, 'all');
  assert.equal(areas.get('supplies').filters.delivery, 'all');
  areas.clear('print'); assert.equal(areas.browse('print', data).shown, 7);
  assert.equal(JSON.stringify(jobs), original, 'browsing never changes orders or fulfillment');
});

test('delivery-only updates invalidate a retained card so its filter membership refreshes', () => {
  const fs = require('node:fs'), vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../renderer.js'), 'utf8');
  const start = source.indexOf('function candidateOrderRenderFingerprint(');
  const context = vm.createContext({ candidateAssetRenderFingerprint: () => null });
  vm.runInContext(source.slice(start, source.indexOf('\nfunction changedCandidateBoardStatuses(', start)), context);
  const fixture = order('delivery-refresh');
  const before = context.candidateOrderRenderFingerprint(fixture);
  fixture.canonical = { commerce: { deliveryMethod: { kind: 'pickup', complete: true } } };
  assert.notEqual(context.candidateOrderRenderFingerprint(fixture), before);
});

test('confirmed snapshot updates replace derived progress and stage without another store', () => {
  const fixture = order('progress', 'print', { progress: 6 });
  assert.equal(model.snapshot([fixture], classifiers).rows[0].progress.percent, 25);
  fixture.progress = 24; fixture.productionStage = 'completed';
  const current = model.snapshot([fixture], classifiers);
  assert.equal(current.counts.print, 0);
  assert.equal(current.counts.completed, 1);
  assert.equal(current.rows[0].progress.percent, 100);
});

test('target urgency uses the existing Chicago date contract and keeps completed dates neutral', () => {
  const options = { ...classifiers, now: Date.parse('2026-10-09T16:00:00Z') };
  assert.equal(model.summarize(order('today', 'print', { targetDate: '2026-10-09' }), options).target.label, 'Due today · Oct 9');
  assert.equal(model.summarize(order('done', 'completed', { targetDate: '2026-10-08' }), options).target.tone, 'neutral');
  assert.equal(model.summarize(order('none'), options).target, null);
});

test('rush comes from positive-quantity service lines, independently of date urgency', () => {
  const fee = (extra = {}) => ({ title: 'Rush order fee', qty: 1, ...extra });
  for (const sku of ['PM-RUSH-20', 'PM-RUSH-25', 'PM-RUSH-30']) {
    assert.equal(detail.isRushOrder(order(sku, 'received', { items: [fee({ sku, title: 'Renamed service' })] })), true);
  }
  assert.equal(detail.isRushOrder(order('new-variant', 'received', { items: [fee({ sku: 'PM-RUSH-40' })] })), true);
  for (const title of ['Rush fee', 'Rush production fee', 'Rush order']) {
    assert.equal(detail.isRushOrder(order('custom', 'received', { items: [fee({ title })] })), true);
  }
  for (const title of ['Rush band T-shirt', 'Rush shipping', 'Rush delivery fee', 'Rush print design', 'Setup fee']) {
    assert.equal(detail.isRushOrder(order('ordinary', 'received', { items: [fee({ title })] })), false);
  }
  assert.equal(detail.isRushOrder(order('removed', 'received', { items: [fee({ qty: 0 })] })), false);
  assert.equal(detail.isRushOrder(order('refunded', 'received', { items: [fee({ qty: 0, quantity: 1 })] })), false);
  assert.equal(detail.isRushOrder(order('legacy', 'received', { _candidate: false, items: [fee()] })), false);
  assert.equal(detail.isRushOrder(order('overdue', 'print', { targetDate: '2026-01-01' })), false);
  assert.equal(model.summarize(order('rush', 'print', { items: [fee()] }), classifiers).rush, true);
});

test('Rush only and Rush first use the shared signal and retain normal date sorting', () => {
  const orders = [order('normal', 'print', { targetDate: '2026-10-10' }),
    order('rush-later', 'print', { targetDate: '2026-10-15', items: [{ title: 'Rush order fee', qty: 1 }] }),
    order('rush-sooner', 'print', { targetDate: '2026-10-13', items: [{ title: 'Rush fee', qty: 1 }] })];
  const data = model.snapshot(orders, classifiers), state = model.createViewState();
  state.setFilters({ priority: 'rush' });
  assert.deepEqual(model.browse(data, state.get()).rows.map(row => JSON.parse(row.key)[1]).sort(), ['rush-later', 'rush-sooner']);
  state.resetFilters(); state.setSort('rush');
  assert.deepEqual(model.browse(data, state.get()).rows.map(row => JSON.parse(row.key)[1]), ['rush-sooner', 'rush-later', 'normal']);
  state.setSort('target');
  assert.deepEqual(model.browse(data, state.get()).rows.map(row => JSON.parse(row.key)[1]), ['normal', 'rush-sooner', 'rush-later']);
});

test('Pipeline triage retains its existing age and material heuristic', () => {
  const fixture = order('triage', 'received', { receivedAt: '2026-10-06T16:00:00Z' });
  const context = { totals: { apparel: 24, prints: 48 }, designCount: 0, hasMockup: false,
    now: Date.parse('2026-10-09T16:00:00Z') };
  const result = model.evaluateTriage(fixture, context);
  assert.equal(result.score, 127);
  assert.equal(result.label, 'Missing files');
  assert.ok(result.tags.includes('attention'));
  const ready = model.evaluateTriage({ ...fixture, blanksStatus: 1, printsStatus: 1 }, context);
  assert.equal(ready.label, 'Ready');
  assert.ok(!ready.tags.includes('attention'));
});

test('receiving accounting and recorded attention are separate from heuristic readiness', () => {
  const fixture = order('receiving', 'blanks_ordered', { canonical: {
    attention: { required: true, reasons: ['Allocation needs review'] }
  } });
  const accounting = { accountedGarments: 18, expectedGarments: 24, fullyAccounted: false };
  const summary = model.summarize(fixture, { ...classifiers, accountingForOrder: () => accounting,
    evaluateTriage: () => ({ label: 'Partly ready' }) });
  assert.equal(summary.accounting.accountedGarments, 18);
  assert.deepEqual(summary.attention.reasons, ['Allocation needs review']);
  assert.equal(summary.triage.label, 'Partly ready');
  assert.equal(summary.materials.blanks.ready, false);
});

test('search matches order/customer/bundle only, ignores case and normalizes spaces', () => {
  const data = model.snapshot([order('1', 'received', { name: '#10 – Alex Miller', bundle: 'Team Alpha' }),
    order('2', 'print', { name: '#11 – Sam Mills' })], classifiers);
  const state = model.createViewState();
  state.setQuery(' ALEX   MILLER '); assert.equal(state.browse(data).shown, 1);
  state.setQuery('alpha'); assert.equal(state.browse(data).rows[0].number, '#10');
  state.setQuery('B102'); assert.equal(state.browse(data).shown, 0);
  state.setQuery('#11'); assert.equal(state.browse(data).shown, 1);
});

test('combined filters AND together and counts are computed before selected stage', () => {
  const data = model.snapshot([order('1', 'received', { blanksStatus: 1, displayFinancialStatus: 'PAID' }),
    order('2', 'print', { blanksStatus: 1, displayFinancialStatus: 'PAID' }),
    order('3', 'print', { blanksStatus: 0, displayFinancialStatus: 'PAID' }),
    order('4', 'received', { _provider: 'etsy', blanksStatus: 1, displayFinancialStatus: 'PAID' })], classifiers);
  const state = model.createViewState(); state.setStage('received');
  state.setFilters({ source: 'shopify', blanks: 'ready', payment: 'PAID' });
  const result = state.browse(data);
  assert.equal(result.shown, 1); assert.equal(result.matched, 2); assert.equal(result.total, 4);
  assert.equal(result.counts.received, 1); assert.equal(result.counts.print, 1);
  assert.equal(data.rows.length, 4);
});

test('sorts are deterministic and put missing dates last', () => {
  const data = model.snapshot([order('b', 'received', { name: '#12 – Zed', receivedAt: '2026-10-08T10:00:00Z', targetDate: '2026-10-12' }),
    order('a', 'received', { name: '#11 – Alex', receivedAt: '2026-10-08T10:00:00Z', targetDate: '2026-10-10' }),
    order('c', 'received', { name: '#10 – Bea', receivedAt: '2026-10-07T10:00:00Z' })], classifiers);
  const state = model.createViewState();
  assert.deepEqual(state.browse(data).rows.map(row => row.number), ['#11', '#12', '#10']);
  state.setSort('oldest'); assert.equal(state.browse(data).rows[0].number, '#10');
  state.setSort('target'); assert.deepEqual(state.browse(data).rows.map(row => row.number), ['#11', '#12', '#10']);
  state.setSort('customer'); assert.deepEqual(state.browse(data).rows.map(row => row.customer), ['Alex', 'Bea', 'Zed']);
});

test('money preserves actual zero and currency and leaves missing/invalid values unknown', () => {
  for (const value of [null, undefined, '', 'broken', false, '   ', {}]) {
    const row = model.summarize(order('1', 'received', { canonical: { commerce: { total: value, currencyCode: 'USD' } } }), classifiers);
    assert.equal(row.money.amount, null);
  }
  const zero = model.summarize(order('1', 'received', { canonical: { commerce: { total: '0.00', currencyCode: 'USD' } } }), classifiers);
  assert.deepEqual(zero.money, { amount: 0, currency: 'USD' });
  assert.equal(zero.financialStatus, null);
  assert.equal(model.summarize(order('2', 'received', { canonical: { commerce: { total: 12 } } }), classifiers).money.currency, null);
});

test('Pipeline heuristics stay in Pipeline; formal attention, accounting, and handoff stay distinct', () => {
  const options = { ...classifiers, evaluateTriage: () => ({ label: 'Missing files', tone: 'danger', tags: ['attention'] }) };
  const pipeline = model.summarize(order('1'), options), printing = model.summarize(order('2', 'print', { printsStatus: 1 }), options);
  assert.equal(model.indicators(pipeline)[0].label, 'Missing files');
  assert.equal(model.indicators(printing).some(item => item.label === 'Missing files'), false);
  const pending = model.summarize(order('3', 'print', { printsStatus: 0 }), options);
  assert.equal(model.indicators(pending)[0].label, 'Prints pending · do not press');
  const printed = model.summarize(order('4', 'completed', { printsStatus: 1 }), options);
  assert.deepEqual(model.indicators(printed), [{ label: 'Awaiting handoff', tone: 'neutral', needsAttention: false }]);
  const allocation = model.summarize(order('5', 'blanks_ordered'), { ...classifiers,
    accountingForOrder: () => ({ missingGarments: 0, fullyAccounted: false, lines: [{ allocationPending: true }] }) });
  assert.equal(model.indicators(allocation)[0].label, 'Allocation needs review');
});

test('target filters use Chicago urgency and keep completed targets neutral', () => {
  const data = model.snapshot([order('1', 'received', { targetDate: '2026-10-08' }),
    order('2', 'received', { targetDate: '2026-10-09' }),
    order('3', 'received', { targetDate: '2026-10-10' }),
    order('4', 'completed', { targetDate: '2026-10-08' }), order('5')], { ...classifiers, now: Date.parse('2026-10-09T17:00:00Z') });
  const state = model.createViewState();
  for (const [value, id] of [['late', '1'], ['today', '2'], ['tomorrow', '3'], ['none', '5']]) {
    state.setFilters({ target: value }); assert.equal(state.browse(data).rows[0].key, model.orderKey(order(id)));
    assert.equal(state.browse(data).shown, value === 'late' ? 2 : 1);
  }
});

test('unknown payment and partial line data stay discoverable without fabricated values', () => {
  const data = model.snapshot([order('1', 'received', { canonical: { commerce: { lineItemsComplete: false }, sync: { partial: true } } }),
    order('2', 'received', { displayFinancialStatus: 'partially paid' })], classifiers);
  const state = model.createViewState(); state.setFilters({ payment: 'UNKNOWN' });
  assert.equal(state.browse(data).shown, 1); assert.equal(data.rows[0].partial, true);
  assert.equal(model.indicators(data.rows[0])[0].label, 'Some data unavailable');
  state.setFilters({ payment: 'PARTIALLY_PAID' }); assert.equal(state.browse(data).shown, 1);
});

test('browse state survives layout toggles and rejects invalid filter/sort choices', () => {
  const state = model.createViewState(); state.setQuery('Alex'); state.setSort('target'); state.setStage('print'); state.setFilters({ source: 'etsy' });
  const original = state.get(); state.setLayout('list'); state.setLayout('board');
  state.setFilters({ source: 'invalid', payment: '<script>' }); state.setSort('bad');
  assert.deepEqual(state.get(), original);
  assert.equal(Object.isFrozen(state.get().filters), true);
  state.resetFilters(); assert.equal(state.get().query, ''); assert.equal(state.get().stage, 'all'); assert.equal(state.get().sort, 'target');
});

test('supplier getter uses the existing batch cache, separates multiple states, and performs no reads', async () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  let reads = 0;
  const batches = [
    { id: 'a', orderNames: ['single', 'multiple'], missingGarments: 4, supplierStatus: { state: 'delivered', observedAt: '2020-01-01T00:00:00Z' } },
    { id: 'b', orderNames: ['multiple'], supplierStatus: { state: 'in_transit', observedAt: new Date().toISOString() } }
  ];
  const context = { console, CustomEvent: class {}, window: {
    api: { listBlanksBatches: async () => { reads++; return { batches }; }, getBlanksBatch: async () => ({}) },
    getOrderManagerBoardSnapshot: () => []
  }, document: { addEventListener() {}, dispatchEvent() {}, getElementById: () => null, querySelectorAll: () => [],
    body: { dataset: {} } } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../order-manager-web/blanks-batches.js'), 'utf8'), context);
  await context.window.blanksBatchFoundation.hydrateAccounting();
  const getter = context.window.blanksBatchFoundation.supplierSummaryForOrder;
  const before = reads;
  assert.equal(getter('unavailable'), null);
  assert.match(getter('single').label, /Delivered.*check in/);
  assert.equal(getter('single').stale, true);
  const multiple = getter('multiple');
  assert.equal(multiple.multiple, true);
  assert.match(multiple.label, /2 S&S batches.*Delivered.*In transit/);
  assert.equal(multiple.stale, true);
  assert.equal(reads, before);
});

const workflows = require('../order-manager-web/order-list-workflows');
function workflowFixture(jobs, overrides = {}) {
  const writes = [], manifests = [];
  const resolve = ref => jobs.find(job => job._provider === ref.provider && (job._orderKey || job._gid) === ref.orderKey);
  const deps = { getOrders: () => jobs,
    api: { setBundle: async ([ref], label) => { writes.push(['bundle', ref.orderKey, label]); resolve(ref).bundle = label; } },
    blanks: {
      prepareExplicitMove: async (_, status, opts) => ({ patch: { status, ...opts }, batchChoice: 'keep', batchRefs: [] }),
      moveExplicitOrder: async (ref, patch) => { writes.push(['move', ref.orderKey]); const job = resolve(ref); job.productionStage = patch.status === 'blanks' ? patch.blanksOrdered ? 'blanks_ordered' : 'blanks_cart' : patch.status === 'toOrder' ? 'to_order' : patch.status; },
      correctExplicitBatch: async job => { writes.push(['correction', job._gid]); },
      recordExplicitOrdered: async selected => { manifests.push(selected.map(job => job._gid)); return { batch: { id: 'saved' } }; }
    }, submit: async () => ({ result: { acceptedOrderKeys: jobs.map(model.orderKey) }, report: { outcome: 'confirmed' } }),
    ...overrides
  };
  return { controller: workflows.create(deps), writes, manifests, deps };
}

test('selection reconciles only visible identities; sorting and renames preserve selection', () => {
  const keys = ['a', 'b', 'c'];
  assert.deepEqual(model.reconcileSelection(keys, ['c', 'a']), { selected: ['a', 'c'], removed: ['b'] });
  assert.deepEqual(model.reconcileSelection(['a', 'a'], ['a']), { selected: ['a'], removed: [] });
  const first = order('1'), renamed = { ...first, name: 'Renamed' };
  assert.deepEqual(model.reconcileSelection([model.orderKey(first)], [model.orderKey(renamed)]).removed, []);
});

test('all selected orders must qualify, with provider authority and canonical destinations', () => {
  const jobs = [order('1', 'to_order'), order('2', 'received'), order('etsy', 'to_order', { _provider: 'etsy', _capabilities: { productionWrite: true, supplierBatch: false } })];
  assert.equal(model.actionEligibility('supplier', jobs.slice(0, 2).map(model.orderKey), jobs).enabled, false);
  assert.match(model.actionEligibility('supplier', [model.orderKey(jobs[2])], jobs).reason, /Shopify/);
  assert.match(model.actionEligibility('bundle', [model.orderKey(jobs[0]), model.orderKey(jobs[2])], jobs).reason, /one source/);
  assert.equal(model.actionEligibility('move', [model.orderKey(jobs[2])], jobs, 'print').enabled, true);
  assert.equal(model.actionEligibility('move', [model.orderKey(jobs[0])], jobs, 'completed').enabled, false);
  assert.equal(model.actionEligibility('move', [model.orderKey(jobs[0])], jobs, 'blanks_ordered').enabled, false);
  assert.equal(model.actionEligibility('move', [model.orderKey(order('unknown', 'unexpected'))], [order('unknown', 'unexpected')], 'received').enabled, false);
});

test('bundle and stage changes use exact identities despite colliding display names', async () => {
  const jobs = [order('1'), order('2'), order('hidden', 'received', { bundle: 'Keep' })];
  const fixture = workflowFixture(jobs);
  await fixture.controller.execute(fixture.controller.review('bundle', jobs.slice(0, 2).map(model.orderKey), { label: 'Team' }));
  assert.deepEqual(jobs.map(job => job.bundle), ['Team', 'Team', 'Keep']);
  await fixture.controller.execute(fixture.controller.review('unbundle', [model.orderKey(jobs[0])]));
  assert.equal(jobs[1].bundle, 'Team');
  assert.equal(jobs[2].bundle, 'Keep');
  assert.throws(() => fixture.controller.review('bundle', jobs.map(model.orderKey)), /unbundled/);
});

test('bundle label collision is rejected before writes', async () => {
  const jobs = [order('1'), order('2'), order('hidden', 'received', { bundle: 'Existing' })];
  const fixture = workflowFixture(jobs);
  await assert.rejects(fixture.controller.execute(fixture.controller.review('bundle', jobs.slice(0, 2).map(model.orderKey), { label: ' Existing ' })), /already in use/);
  assert.deepEqual(fixture.writes, []);
});

test('review rejects stage or garment changes before mutation', async () => {
  const jobs = [order('1')], fixture = workflowFixture(jobs);
  const review = fixture.controller.review('move', jobs.map(model.orderKey), { destination: 'print' });
  jobs[0].items = [{ sku: 'changed', qty: 2 }];
  await assert.rejects(fixture.controller.execute(review), /changed/);
  assert.deepEqual(fixture.writes, []);
});

test('metadata partial failure retains successful members without global rollback', async () => {
  const jobs = [order('1'), order('2')], fixture = workflowFixture(jobs);
  fixture.deps.api.setBundle = async ([ref], label) => { if (ref.orderKey === '2') throw new Error('Save failed'); jobs[0].bundle = label; };
  const result = await fixture.controller.execute(fixture.controller.review('bundle', jobs.map(model.orderKey), { label: 'Team' }));
  assert.deepEqual(result.results.map(item => item.outcome), ['saved', 'failed']);
  assert.equal(jobs[0].bundle, 'Team'); assert.equal(jobs[1].bundle, undefined);
});

test('manifest success plus stage failure retries only stage advancement', async () => {
  const jobs = [order('1', 'blanks_cart'), order('2', 'blanks_cart')], fixture = workflowFixture(jobs);
  const original = fixture.deps.blanks.moveExplicitOrder; let fail = true;
  fixture.deps.blanks.moveExplicitOrder = async (ref, patch) => { if (ref.orderKey === '2' && fail) throw new Error('Offline'); await original(ref, patch); };
  const result = await fixture.controller.execute(fixture.controller.review('ordered', jobs.map(model.orderKey), { supplierOrderNumber: '123456' }));
  assert.deepEqual(result.results.map(item => item.outcome), ['saved', 'remaining']);
  assert.equal(fixture.manifests.length, 1);
  assert.match(fixture.controller.eligibility('ordered', [model.orderKey(jobs[1])]).reason, /Retry remaining/);
  fail = false;
  const retry = await fixture.controller.retryRemaining(fixture.controller.remaining());
  assert.equal(retry.results[0].outcome, 'saved');
  assert.equal(fixture.manifests.length, 1);
  assert.equal(jobs[1].productionStage, 'blanks_ordered');
});

test('stage success plus membership failure retries only batch correction', async () => {
  const jobs = [order('1', 'blanks_ordered')], fixture = workflowFixture(jobs);
  fixture.deps.blanks.prepareExplicitMove = async () => ({ patch: { status: 'received' }, batchChoice: 'remove', batchRefs: [{ id: 'a' }, { id: 'b' }] });
  let fail = true;
  fixture.deps.blanks.correctExplicitBatch = async () => { if (fail) throw new Error('Batch save failed'); };
  const result = await fixture.controller.execute(fixture.controller.review('move', jobs.map(model.orderKey), { destination: 'received' }));
  assert.equal(result.results[0].outcome, 'remaining');
  assert.equal(jobs[0].productionStage, 'received');
  fail = false; await fixture.controller.retryRemaining(fixture.controller.remaining());
  assert.equal(fixture.writes.filter(item => item[0] === 'move').length, 1);
});

test('supplier partial, rejected and unknown results never mark rejected jobs saved or auto retry', async () => {
  for (const outcome of ['partial', 'rejected', 'unknown', 'confirmed']) {
    const jobs = [order('1', 'to_order'), order('2', 'to_order')]; let calls = 0;
    const fixture = workflowFixture(jobs, { submit: async () => { calls++; return { result: { acceptedOrderKeys: outcome === 'confirmed' ? jobs.map(model.orderKey) : outcome === 'partial' ? [model.orderKey(jobs[0])] : [] }, report: { outcome, summary: 'Review supplier result' } }; } });
    const result = await fixture.controller.execute(fixture.controller.review('supplier', jobs.map(model.orderKey)));
    assert.equal(result.results.filter(item => item.outcome === 'saved').length, outcome === 'confirmed' ? 2 : outcome === 'partial' ? 1 : 0);
    assert.equal(calls, 1);
    if (outcome === 'unknown') assert.match(fixture.controller.eligibility('supplier', jobs.map(model.orderKey)).reason, /reconcile/);
  }
});

test('duplicate submit is blocked while an operation is in flight', async () => {
  const jobs = [order('1', 'to_order')]; let release;
  const fixture = workflowFixture(jobs, { submit: () => new Promise(resolve => { release = resolve; }) });
  const reviewed = fixture.controller.review('supplier', jobs.map(model.orderKey));
  const running = fixture.controller.execute(reviewed);
  await assert.rejects(fixture.controller.execute(reviewed), /already running/);
  assert.equal(fixture.controller.eligibility('supplier', jobs.map(model.orderKey)).enabled, false);
  release({ result: { acceptedOrderKeys: jobs.map(model.orderKey) }, report: { outcome: 'confirmed' } }); await running;
});

const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
function adapterFixture() {
  const context = vm.createContext({ document: { body: { dataset: { orderSource: 'shopify' } } }, window: {}, console, URL, URLSearchParams, crypto: require('node:crypto').webcrypto, AbortController, setTimeout, clearTimeout });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../order-manager-web/web-shim.js'), 'utf8'), context);
  const jobs = ['1', '2'].map(id => context.candidateOrderToBoard({ id, displayName: '#Same', source: { provider: 'shopify' }, commerce: { customerName: 'Same' }, production: { stage: 'received', version: 1 } }));
  return { context, jobs };
}


test('print progress survives a failed later-page refresh', async () => {
  const { context, jobs } = adapterFixture();
  const order = jobs[1];
  const production = { version: 1, printedCount: 0, garmentCount: 3, stage: 'print' };
  context.applyCandidateProduction(order, production, { publish: false });
  context.hydrateCandidateAssets = async () => {};
  context.apiFetch = async path => {
    if (path.includes('cursor=')) throw new Error('Second page interrupted');
    return {
      data: [{ id: '1', source: { provider: 'shopify' }, production }],
      pageInfo: { nextCursor: 'later' },
    };
  };
  await assert.rejects(context.loadCandidateQueue(), /Second page interrupted/);
  context.window.api.updateProductionMetadata = async (id, { patch }) => {
    assert.equal(id, order._gid);
    return { production: { ...production, printedCount: patch.printed_count, version: 2 } };
  };
  const saved = await context.window.api.updateProgress({
    provider: 'shopify', orderKey: order._gid, mode: 'increment', baseCount: 0, baseTotal: 3, progress: 1,
  });
  assert.equal(saved.production.printedCount, 1);
  assert.equal(order.progress, 1);
});

test('print progress resends the exact write after a lost reply', async () => {
  const { context, jobs } = adapterFixture();
  const order = jobs[1];
  const production = { version: 1, printedCount: 0, garmentCount: 3, stage: 'print' };
  context.applyCandidateProduction(order, production, { publish: false });
  const writes = [];
  context.window.api.updateProductionMetadata = async (id, write) => {
    writes.push(write);
    if (writes.length === 1) throw new TypeError('Connection lost after request');
    return { production: { ...production, printedCount: write.patch.printed_count, version: 2 } };
  };
  const saved = await context.window.api.updateProgress({
    provider: 'shopify', orderKey: order._gid, mode: 'increment', baseCount: 0, baseTotal: 3, progress: 1,
  });
  assert.equal(saved.production.printedCount, 1);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0], writes[1], 'an uncertain request must keep its original version, patch, and idempotency key');
});

test('queued print taps survive an uncertain save and a replacement order object', async () => {
  const { createProgressSaveCoordinator } = require('../order-manager-web/order-detail-state.js');
  const order = { _gid: '2', _provider: 'shopify', _candidate: true, progress: 0, totalApparel: 3, productionStage: 'print' };
  const replacement = { ...order };
  const originalWrite = { payload: { patch: { printed_count: 1 }, idempotencyKey: 'first-print' } };
  let rejectFirst;
  const sends = [];
  const coordinator = createProgressSaveCoordinator({
    commit: async (_current, count, stage, attempt) => {
      sends.push({ count, attempt });
      if (sends.length === 1) return new Promise((_resolve, reject) => { rejectFirst = reject; });
      return { production: { printedCount: count, stage, version: sends.length, garmentCount: 3 } };
    },
  });
  const save = coordinator.request(order, 1, { mode: 'increment' });
  coordinator.request(replacement, 2, { mode: 'increment' });
  assert.equal(order.progress, 2);
  assert.equal(replacement.progress, 2);
  rejectFirst(Object.assign(new Error('Save not confirmed'), { retryRequest: originalWrite }));
  assert.equal(await save, false);
  assert.equal(replacement.progress, 0);
  assert.equal(coordinator.stateFor(replacement).desiredProgress, 2);

  assert.equal(await coordinator.retry(replacement), true);
  assert.deepEqual(sends.map(send => send.count), [1, 1, 2]);
  assert.equal(sends[1].attempt.retryRequest, originalWrite);
  assert.equal(replacement.progress, 2);
  assert.equal(order._progressMutationPending, false);
  assert.equal(replacement._progressMutationPending, false);
});


test('a custom print count queued behind +1 distinguishes our save from an external count change', async () => {
  const { createProgressSaveCoordinator } = require('../order-manager-web/order-detail-state.js');
  for (const externalChange of [false, true]) {
    const { context, jobs } = adapterFixture();
    const order = jobs[1];
    let production = { version: 1, printedCount: 0, garmentCount: 5, stage: 'print' };
    context.applyCandidateProduction(order, production, { publish: false });
    let releaseIncrement;
    const incrementPending = new Promise(resolve => { releaseIncrement = resolve; });
    const writes = [];
    context.window.api.updateProductionMetadata = async (_id, write) => {
      writes.push(write.patch.printed_count);
      if (writes.length === 1) {
        await incrementPending;
        if (externalChange) {
          production = { ...production, printedCount: 2, version: 2 };
          throw Object.assign(new Error('Version conflict'), {
            code: 'VERSION_CONFLICT', status: 409, details: { current: production },
          });
        }
      }
      assert.equal(write.expectedVersion, production.version);
      production = { ...production, printedCount: write.patch.printed_count, version: production.version + 1 };
      return { production };
    };
    const coordinator = createProgressSaveCoordinator({
      commit: (_order, progress, _stage, { mode, baseCount, baseTotal }) => context.window.api.updateProgress({
        provider: 'shopify', orderKey: order._gid, progress, mode, baseCount, baseTotal,
      }),
    });
    const increment = coordinator.request(order, 1, { mode: 'increment', total: 5 });
    const custom = coordinator.request(order, 4, { mode: 'absolute', baseCount: 0, total: 5 });
    releaseIncrement();
    assert.equal(await increment, !externalChange);
    assert.equal(await custom, !externalChange);
    assert.deepEqual(writes, externalChange ? [1, 3] : [1, 4]);
    assert.equal(order.progress, externalChange ? 3 : 4);
    if (externalChange) assert.equal(coordinator.stateFor(order).error.code, 'PRINT_PROGRESS_CONFLICT');
  }
});

test('reviewing an uncertain conflict lets the operator set an explicit count', async () => {
  const { createProgressSaveCoordinator } = require('../order-manager-web/order-detail-state.js');
  const order = { _gid: 'review', progress: 6, totalApparel: 10, productionStage: 'print' };
  const saved = { printedCount: 8, version: 3, garmentCount: 10, stage: 'print' };
  const writes = [];
  const coordinator = createProgressSaveCoordinator({
    commit: async (_order, count, _stage, attempt) => {
      writes.push(attempt);
      if (writes.length === 1) {
        throw Object.assign(new Error('Review the current count'), {
          code: 'PRINT_PROGRESS_CONFLICT',
          requiresReview: true,
          retryRequest: { idempotencyKey: 'unknown-write' },
          details: { current: saved },
        });
      }
      return { production: { ...saved, printedCount: count, version: 4 } };
    },
  });
  assert.equal(await coordinator.request(order, 7, { mode: 'absolute', baseCount: 6 }), false);
  assert.equal(order.progress, 8);
  assert.equal(coordinator.stateFor(order).desiredProgress, 7);
  assert.equal(await coordinator.request(order, 7, { mode: 'absolute', baseCount: 8, replacePending: true }), true);
  assert.equal(writes[1].retryRequest, undefined);
  assert.equal(writes[1].baseCount, 8);
  assert.equal(order.progress, 7);
});

function queueRendererFixture() {
  const { context } = adapterFixture();
  const renderer = fs.readFileSync(path.join(__dirname, '../renderer.js'), 'utf8').replace(/\r\n/g, '\n');
  context.published = 0; context.repaints = [];
  context.publishOrderManagerBoardSnapshot = () => { context.published++; };
  context.renderBoardFromLocalState = statuses => { context.repaints.push([...statuses]); };
  vm.runInContext('let allOrders = [];', context);
  context.pendingBoardMoves = new Map();
  context.boardOrderIdentity = model.orderKey;
  vm.runInContext(renderer.slice(renderer.indexOf('function patchLocalOrders('), renderer.indexOf('/**\n * Remove orders', renderer.indexOf('function patchLocalOrders('))), context);
  const start = renderer.indexOf('window.mergeOrderManagerProduction =');
  vm.runInContext(renderer.slice(start, renderer.indexOf('\n};', start) + 3), context);
  context.hydrateCandidateAssets = async () => {};
  context.applyCandidateCachedAssetUrls = () => {};
  const record = (id, stage = 'to_order', version = 1) => ({ id, displayName: '#Same', createdAt: '2026-10-01', source: { provider: 'shopify' }, commerce: { customerName: 'Same', lineItems: [] }, production: { stage, version, blanksOrdered: 1 } });
  let records = [record('1'), record('2')];
  context.apiFetch = async () => ({ data: records, pageInfo: {} });
  return { context, record, setRecords: value => { records = value; },
    async load(options) { context.loaded = await context.loadCandidateQueue(options); vm.runInContext('allOrders = loaded', context); return context.loaded; } };
}

test('real queue, adapter and renderer immediately agree on exact stage, bundle, filters and counts', async () => {
  const fixture = queueRendererFixture(), { context } = fixture;
  const jobs = await fixture.load();
  assert.equal(context.candidateByName({ provider: 'shopify', orderKey: '1' }), jobs[0]);
  context.window.api.updateProductionMetadata = async (id, payload) => ({ production: { stage: payload.patch.stage || 'print', bundleId: payload.patch.bundle_id || '', version: payload.expectedVersion + 1 } });
  await context.window.api.updateBoardMove({ provider: 'shopify', orderKey: '1' }, { status: 'print' });
  assert.equal(model.stageForOrder(jobs[0]), 'print'); assert.equal(model.stageForOrder(jobs[1]), 'to_order');
  assert.equal(model.snapshot(jobs).counts.print, 1);
  assert.equal(model.browse(model.snapshot(jobs), { stage: 'to_order' }).shown, 1);
  assert.ok(context.repaints.some(statuses => statuses.includes('toOrder') && statuses.includes('print')));
  await context.window.api.setBundle([{ provider: 'shopify', orderKey: '1' }], 'Immediate');
  assert.equal(jobs[0].bundle, 'Immediate'); assert.equal(jobs[1].bundle, '');
  assert.equal(jobs[0].blanksOrdered, 0); assert.ok(context.published >= 2);
});

test('refresh replacement and stale revisions cannot rewind an acknowledged production state', async () => {
  const fixture = queueRendererFixture(), { context } = fixture;
  await fixture.load(); let release;
  context.window.api.updateProductionMetadata = async () => new Promise(resolve => { release = resolve; });
  const save = context.window.api.updateBoardMove({ provider: 'shopify', orderKey: '1' }, { status: 'print' });
  await new Promise(resolve => setImmediate(resolve));
  const replacement = await fixture.load();
  release({ production: { stage: 'print', version: 3, bundleId: 'Saved', printedCount: 2, printsStatus: 1 } });
  await save;
  assert.equal(replacement[0].productionStage, 'print'); assert.equal(replacement[0].progress, 2);
  // A subsequent queue response is an independent, older server projection.
  fixture.setRecords([fixture.record('1'), fixture.record('2')]);
  const refreshed = await fixture.load();
  assert.equal(refreshed[0].productionStage, 'print'); assert.equal(refreshed[0].bundle, 'Saved');
  assert.equal(refreshed[0].printsStatus, 1);
  context.applyCandidateProduction(refreshed[0], { stage: 'received', version: 2 });
  assert.equal(refreshed[0].productionStage, 'print');
});

test('progressive queue pages retain a save made after the first visible page', async () => {
  const fixture = queueRendererFixture(), { context, record } = fixture;
  let page = 0;
  context.apiFetch = async () => ++page === 1
    ? { data: [record('1')], pageInfo: { nextCursor: 'next' } }
    : { data: [record('2')], pageInfo: {} };
  context.window.api.updateProductionMetadata = async () => ({ production: { stage: 'print', version: 2, printedCount: 4, blanksOrdered: 1 } });
  const jobs = await fixture.load({ onPage: async mapped => {
    if (page !== 1) return;
    context.loaded = mapped; vm.runInContext('allOrders = loaded', context);
    await context.window.api.updateBoardMove({ provider: 'shopify', orderKey: '1' }, { status: 'print' });
  } });
  assert.equal(jobs[0].productionStage, 'print'); assert.equal(jobs[0].progress, 4);
  context.applyCandidateProduction(jobs[0], { bundleId: 'Partial metadata', version: 3 });
  assert.equal(jobs[0].blanksOrdered, 1); assert.equal(jobs[0].progress, 4);
  assert.equal(jobs[0].productionStage, 'print');
});

test('conflict reconciliation updates the displayed replacement and rejects changed workflow prerequisites', async () => {
  const fixture = queueRendererFixture(), { context } = fixture;
  await fixture.load(); let release;
  context.window.api.updateProductionMetadata = async () => new Promise((_, reject) => { release = reject; });
  const save = context.window.api.updateBoardMove({ provider: 'shopify', orderKey: '1' }, { status: 'print' }, { workflowBaseline: { stage: 'to_order', bundle: '' } });
  await new Promise(resolve => setImmediate(resolve));
  const replacement = await fixture.load();
  release(Object.assign(new Error('Conflict'), { status: 409, code: 'VERSION_CONFLICT', details: { current: { stage: 'blanks_ordered', version: 2, bundleId: 'Other' } } }));
  await assert.rejects(save, error => error.code === 'WORKFLOW_CHANGED');
  assert.equal(model.stageForOrder(replacement[0]), 'blanks_ordered'); assert.equal(replacement[0].bundle, 'Other');
});

test('device preferences persist only layout and sort and validate fields independently', () => {
  let value;
  const storage = { getItem: () => value, setItem: (_, next) => { value = next; } };
  const state = model.createViewState(); state.setLayout('list'); state.setSort('target'); state.setStage('print'); state.setQuery('Secret'); state.setFilters({ source: 'etsy' });
  model.savePreferences(storage, state.get()); assert.deepEqual(JSON.parse(value), { layout: 'list', sort: 'target' });
  const fresh = model.createViewState(), saved = model.readPreferences(storage); fresh.setLayout(saved.layout); fresh.setSort(saved.sort);
  assert.equal(fresh.get().stage, 'all'); assert.equal(fresh.get().query, ''); assert.equal(fresh.get().filters.source, 'all');
  value = '{"layout":"list","sort":"bad"}'; assert.deepEqual(model.readPreferences(storage), { layout: 'list', sort: 'newest' });
  value = '{"layout":"bad","sort":"target"}'; assert.deepEqual(model.readPreferences(storage), { layout: 'board', sort: 'target' });
  value = '{'; assert.deepEqual(model.readPreferences(storage), { layout: 'board', sort: 'newest' });
  const blocked = { getItem() { throw Error('Blocked'); }, setItem() { throw Error('Blocked'); } };
  assert.deepEqual(model.readPreferences(blocked), { layout: 'board', sort: 'newest' }); assert.doesNotThrow(() => model.savePreferences(blocked, state.get()));
});

test('real adapter mutations address exact order and preserve name callers', async () => {
  const { context, jobs } = adapterFixture(), calls = [];
  context.window.api.updateProductionMetadata = async (id, payload) => { calls.push(id); return { production: { stage: payload.patch.stage || 'received', bundleId: payload.patch.bundle_id, version: 2 } }; };
  await context.window.api.setBundle([{ provider: 'shopify', orderKey: '1' }], 'Exact');
  assert.deepEqual(calls, ['1']); assert.equal(jobs[0].bundle, 'Exact'); assert.equal(jobs[1].bundle, '');
  await context.window.api.updateBoardMove(jobs[1].name, { status: 'print' });
  assert.deepEqual(calls, ['1', '2']);
  await assert.rejects(context.window.api.updateBoardMove({ provider: 'etsy', orderKey: '1' }, { status: 'print' }), /no longer/);
});

test('real adapter serializes exact identity through names and descriptors', async () => {
  const { context, jobs } = adapterFixture(); let release, concurrent = 0, peak = 0;
  context.window.api.updateProductionMetadata = async () => { concurrent++; peak = Math.max(peak, concurrent); if (!release) await new Promise(resolve => { release = resolve; }); concurrent--; return { production: { version: 2 } }; };
  const first = context.window.api.updateBoardMove({ provider: 'shopify', orderKey: '2' }, { status: 'print' });
  const second = context.window.api.setBundle([jobs[1].name], 'Name path');
  await new Promise(resolve => setImmediate(resolve)); release(); await Promise.all([first, second]);
  assert.equal(peak, 1);
});

test('real adapter never retries a workflow whose prerequisites changed during CAS reconciliation', async () => {
  const { context, jobs } = adapterFixture(); let calls = 0;
  context.window.api.updateProductionMetadata = async () => { calls++; throw Object.assign(new Error('Conflict'), { status: 409, code: 'VERSION_CONFLICT', details: { current: { stage: 'blanks_ordered', version: 2, bundleId: '' } } }); };
  await assert.rejects(context.window.api.updateBoardMove({ provider: 'shopify', orderKey: '1' }, { status: 'print' }, { workflowBaseline: { stage: 'received', bundle: '' } }), error => error.code === 'WORKFLOW_CHANGED');
  assert.equal(calls, 1); assert.equal(jobs[0].productionStage, 'blanks_ordered');
});

test('immutable mutation descriptors fail closed after switching to Legacy', async () => {
  const { context } = adapterFixture(); context.document.body.dataset.orderSource = 'legacy';
  const ref = { provider: 'shopify', orderKey: '1' };
  await assert.rejects(context.window.api.updateBoardMove(ref, { status: 'print' }), /source changed/);
  await assert.rejects(context.window.api.setBundle([ref], 'Team'), /source changed/);
  await assert.rejects(context.window.api.processBatch([ref]), /source changed/);
});

test('accepted supplier orders requiring metadata repair are retained for reconciliation without resubmission', async () => {
  const jobs = [order('1', 'to_order')];
  const fixture = workflowFixture(jobs, { submit: async () => ({ result: { acceptedOrderKeys: jobs.map(model.orderKey) }, report: { outcome: 'confirmed', metadataRepairRequired: ['1'] } }) });
  const result = await fixture.controller.execute(fixture.controller.review('supplier', jobs.map(model.orderKey)));
  assert.equal(result.results[0].outcome, 'unknown');
  assert.match(result.results[0].message, /accepted.*reconciliation/);
  assert.equal(fixture.controller.eligibility('supplier', jobs.map(model.orderKey)).enabled, false);
});

test('multiple batch correction retries skip already confirmed manifest removals', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../order-manager-web/blanks-batches.js'), 'utf8');
  const start = source.indexOf('  async function correctExplicitBatch('), end = source.indexOf('  async function recordExplicitOrdered(', start);
  const cache = new Map([['a', { orderNames: ['Exact'] }], ['b', { orderNames: ['Exact'] }]]), calls = [];
  let fail = true;
  const context = vm.createContext({ assertReceivingNames: () => {}, batchDetailsById: cache,
    removeOrderNamesFromBatchRefs: async (_, [ref]) => { calls.push(ref.id); if (ref.id === 'b' && fail) throw new Error('Offline'); cache.set(ref.id, { orderNames: [] }); }
  });
  vm.runInContext(source.slice(start, end), context);
  const refs = [{ id: 'a' }, { id: 'b' }];
  await assert.rejects(context.correctExplicitBatch({ name: 'Exact' }, refs), /Offline/);
  fail = false; await context.correctExplicitBatch({ name: 'Exact' }, refs);
  assert.deepEqual(calls, ['a', 'b', 'b']);
});

test('receiving manifest subtracts partial shelf claims and rejects fully shelf-covered selected jobs before saving', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../order-manager-web/blanks-batches.js'), 'utf8');
  const start = source.indexOf('  function buildBlanksBatchPayload('), end = source.indexOf('  function visibleOrderNames(', start);
  let claimed = 24, calls = 0, savedPayload;
  const context = vm.createContext({ Map, Number, cleanText: value => String(value || ''),
    orderPayload: order => ({ orderId: order._gid, name: order.name, items: order.items.map(item => ({ ...item })) }),
    window: { api: { getShelfOrder: async () => ({ lines: [{ lineItemId: 'shirt', claimed }] }), createBlanksBatch: async payload => { calls++; savedPayload = payload; return { batch: {} }; } } }
  });
  vm.runInContext(source.slice(start, end), context);
  const selected = [order('1', 'blanks_cart', { items: [{ id: 'shirt', sku: 'B102', qty: 24 }] })];
  await assert.rejects(context.saveBatchForOrders(selected, { requireAllOrders: true }), /supplier garments remaining/);
  assert.equal(calls, 0);
  claimed = 22; await context.saveBatchForOrders(selected, { requireAllOrders: true });
  assert.equal(savedPayload.expectedGarments, 2); assert.equal(calls, 1);
});

test('recovery remains available after a different selection finishes another action', async () => {
  const jobs = [order('1', 'blanks_cart'), order('2', 'received')], fixture = workflowFixture(jobs);
  const original = fixture.deps.blanks.moveExplicitOrder;
  fixture.deps.blanks.moveExplicitOrder = async (ref, patch, baseline) => { if (ref.orderKey === '1') throw new Error('Offline'); return original(ref, patch, baseline); };
  await fixture.controller.execute(fixture.controller.review('ordered', [model.orderKey(jobs[0])], { supplierOrderNumber: '123456' }));
  await fixture.controller.execute(fixture.controller.review('move', [model.orderKey(jobs[1])], { destination: 'print' }));
  assert.deepEqual(fixture.controller.remainingJobs().map(job => job.key), [model.orderKey(jobs[0])]);
});

function motionFixture() {
  class Node {
    constructor(tag) { this.tag = tag; this.dataset = {}; this.children = []; }
    setAttribute() {}
    append(...nodes) { this.children.push(...nodes); }
    querySelector(tag) { return this.children.find(node => node.tag === tag); }
  }
  const body = new Node('body'); body.dataset.orderSource = 'shopify';
  const reduced = { matches: false, addEventListener() {} };
  const document = { body, readyState: 'complete', createElement: tag => new Node(tag),
    addEventListener() {}, querySelectorAll: () => [] };
  const timers = new Map(); let timerId = 0;
  const context = vm.createContext({ document, clearTimeout: id => timers.delete(id),
    MutationObserver: class { observe() {} },
    window: { matchMedia: () => reduced, setTimeout: (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay }); return id; } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../order-manager-web/dashboard-motion.js'), 'utf8'), context);
  return { motion: context.window.dashboardMotion, body, reduced, feedback: body.children[0],
    showPending() { for (const [id, timer] of timers) if (timer.delay === 250) { timers.delete(id); timer.fn(); } } };
}

test('save feedback waits for the original task and preserves its result', async () => {
  const { motion, feedback, showPending } = motionFixture();
  let resolve;
  const response = { production: { version: 9 } };
  const pending = motion.trackSave(() => new Promise(done => { resolve = done; }));
  assert.equal(feedback.hidden, true, 'quick saves do not flash feedback');
  showPending();
  assert.equal(feedback.dataset.saveState, 'saving');
  assert.equal(feedback.querySelector('span').textContent, 'Saving changes…');
  resolve(response);
  assert.equal(await pending, response);
  assert.equal(feedback.dataset.saveState, 'saved');
});

test('mixed saves retain review feedback until every pending save settles', async () => {
  const { motion, feedback, showPending } = motionFixture();
  let reject, resolve;
  const error = new Error('Acknowledgment unavailable');
  const failure = motion.trackSave(() => new Promise((_done, fail) => { reject = fail; }));
  const success = motion.trackSave(() => new Promise(done => { resolve = done; }));
  showPending();
  reject(error);
  await assert.rejects(failure, value => value === error);
  assert.equal(feedback.dataset.saveState, 'saving');
  resolve(true); await success;
  assert.equal(feedback.dataset.saveState, 'review');
  await motion.trackSave(async () => true);
  assert.equal(feedback.hidden, true, 'a subsequent quick success stays quiet');
});

test('list workflows keep their own detailed result feedback without generic success notices', async () => {
  const { motion, body, feedback, showPending } = motionFixture();
  body.dataset.orderWorkflowSaving = 'true';
  await motion.trackSave(async () => true);
  assert.equal(feedback.hidden, true);
  delete body.dataset.orderWorkflowSaving;
  let resolve;
  const pending = motion.trackSave(() => new Promise(done => { resolve = done; }));
  showPending();
  assert.equal(feedback.hidden, false);
  resolve(true); await pending;
});

test('keyboard and reduced-motion menu opens are immediate; pointer entries cancel on interruption', () => {
  const { motion, reduced } = motionFixture();
  const calls = [];
  const panel = { style: {}, getBoundingClientRect: () => ({ left: 100, top: 80, width: 200, height: 180 }),
    animate: (_frames, options) => { const animation = { options, cancelled: false, cancel() { this.cancelled = true; } }; calls.push(animation); return animation; } };
  const trigger = { getBoundingClientRect: () => ({ left: 220, width: 80, bottom: 74 }) };
  motion.enterPopover(panel, trigger, { detail: 0 });
  reduced.matches = true; motion.enterPopover(panel, trigger, { detail: 1 });
  assert.equal(calls.length, 0);
  reduced.matches = false; motion.enterPopover(panel, trigger, { detail: 1 });
  assert.equal(calls[0].options.duration, 150);
  assert.equal(panel.style.transformOrigin, '160px 0px');
  motion.enterPopover(panel, trigger, { detail: 1 });
  assert.equal(calls[0].cancelled, true);
  motion.cancelPopover(panel);
  assert.equal(calls[1].cancelled, true);
});

test('motion feedback preserves real adapter serialization and stays pending through queued saves', async () => {
  const { context, jobs } = adapterFixture();
  const { motion, feedback, showPending } = motionFixture();
  context.window.dashboardMotion = motion;
  const releases = [];
  let active = 0, peak = 0;
  context.window.api.updateProductionMetadata = async () => {
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => releases.push(resolve));
    active--; return { production: { version: 2 } };
  };
  const first = context.window.api.updateBoardMove({ provider: 'shopify', orderKey: '2' }, { status: 'print' });
  const second = context.window.api.setBundle([jobs[1].name], 'Name path');
  showPending();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(releases.length, 1); releases[0](); await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(feedback.dataset.saveState, 'saving');
  assert.equal(releases.length, 2); releases[1](); await second;
  assert.equal(peak, 1);
  assert.equal(feedback.dataset.saveState, 'saved');
});
