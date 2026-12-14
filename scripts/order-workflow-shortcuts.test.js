const test = require('node:test');
const assert = require('node:assert/strict');
const receiving = require('../order-manager-web/receiving-review-model');
const checklist = require('../order-manager-web/production-run-checklist');

test('only complete exact S&S purchases suggest customers and a confirmed PO can prefill its own members', () => {
  const purchase = { state: 'in_transit', linesComplete: true, invoices: [
    { linesComplete: true, lines: [{ sku:'TEE', qtyOrdered:1 }] },
    { linesComplete: true, lines: [{ sku:'TEE', qtyOrdered:2 }, { sku:'CREW', qtyOrdered:1 }] }
  ] };
  const customer = (orderId, sku, qty) => ({ orderId, items:[{ sku, qty }] });
  const orders = [customer('a','TEE',3), customer('b','CREW',1), customer('c','OTHER',4)];
  assert.deepEqual(receiving.suggestedMembers(purchase, orders), ['a','b']);
  for (const extra of [{ testOrder:true }, { linesComplete:false }, { linesTruncated:true }, { state:'canceled' }, { state:'unknown' }, { state:'exception' }])
    assert.deepEqual(receiving.suggestedMembers({ ...purchase, ...extra }, orders), []);
  assert.deepEqual(receiving.suggestedMembers(purchase, [customer('a','TEE',1),customer('b','TEE',2),orders[1]]), []);
  assert.deepEqual(receiving.suggestedMembers(purchase, [customer('a','TEE',2), orders[1]]), []);
  assert.deepEqual(receiving.suggestedMembers(purchase, [orders[0]]), []);
  const report = { testOrder:false, operation:'order_placement', outcome:'confirmed', poNumber:'PM-1',
    supplierOrderNumbers:['123456'], orderResults:[{ orderId:'a', outcome:'confirmed' }] };
  const members = [{ _gid:'a', blanksPo:['PM-1'] }];
  assert.equal(receiving.confirmedPurchase(report, members), '123456');
  for (const extra of [{ testOrder:true }, { testOrder:null }, { outcome:'partial' }, { poNumber:'PM-2' }, { operation:'cart' }])
    assert.equal(receiving.confirmedPurchase({ ...report, ...extra }, members), '');
  assert.equal(receiving.confirmedPurchase(report, [{ ...members[0], _gid:'b' }]), '');
  assert.equal(receiving.trackableReference('#123456, #654321'), '123456,654321');
  assert.equal(receiving.trackableReference('123456,123456'), '');
  assert.equal(receiving.trackableReference('123456,abc'), '');
});

test('cartons follow shipped SKU quantities across warehouses and exclude unrelated delivered boxes', () => {
  const garment = (sku, qty, orderId = 'A') => ({
    sku, title: 'Sample ' + sku, lineId: 'line:gid://shopify/LineItem/' + sku, variantTitle: 'Red / XL',
    expectedQty: qty, orderId
  });
  const carton = (warehouse, deliveredAt, lines) => ({
    warehouse, boxNumber: '1', invoiceNumber: 'inv-' + warehouse, trackingNumber:'track-' + warehouse,
    deliveredAt, checkpoint: deliveredAt ? 'Delivered' : 'Departed facility',
    lines: Object.entries(lines).map(([sku, qtyShipped]) => ({sku, qtyShipped}))
  });
  const item = { orderNumber: '123456', totalBoxes: 3, boxLinesComplete: true, boxes: [
    carton('IL', '2026-12-10', {RED: 2, CAP: 1}),
    carton('CN', null, {RED: 3, BLUE: 1}),
    carton('KS', '2026-12-10', {OTHER: 1})
  ] };
  const entry = { supplierOrderNumber: '#123456', supplierStatus: { items: [item] } };
  const batch = { supplierOrderNumber:'123456', manifest: [
    {orderLines:[garment('RED',5)]}, {orderLines:[garment('CAP',1)]},
    {orderLines:[garment('BLUE',1,'B')]}, {orderLines:[garment('OTHER',1,'C')]}
  ] };
  const read = id => receiving.garmentShipments(entry, batch, id);
  const a = read('A');
  assert.equal(a.total, 6);
  assert.equal(a.state, 'partially_delivered');
  assert.deepEqual(a.boxes.map(b => [b.warehouse,b.qty,b.garments.map(l => l.qty)]), [['IL',3,[2,1]], ['CN',3,[3]]]);
  assert.equal(a.boxes[0].garments[0].lineItemId, 'gid://shopify/LineItem/RED');
  assert.equal(read('B').state, 'in_transit');
  assert.equal(read('C').state, 'delivered');
  assert.equal(read('unknown'), null);
  assert.equal(item.boxes[0].lines[0].qtyShipped, 2);
  batch.manifest[0].orderLines = [garment('RED',3), garment('RED',2,'B')];
  assert.equal(read('A').state, 'unconfirmed');
  assert.deepEqual(read('A').boxes.map(b => b.warehouse), ['IL']);
  assert.equal(read('A').unassigned[0].qty, 3);
  assert.equal(read('B').unassigned[0].qty, 2);
  batch.manifest[0].orderLines = [garment('RED',4)];
  assert.equal(read('A').unassigned[0].qty, 4, 'extra units prevent guessing between cartons');
  batch.manifest[0].orderLines = [garment('RED',6)];
  assert.equal(read('A').unassigned[0].qty, 6, 'short shipment stays unresolved');
  batch.manifest[0].orderLines = [garment('RED',5)];
  item.boxLinesComplete = false;
  assert.equal(read('A'), null);
  item.boxLinesComplete = true;
  item.testOrder = true;
  assert.equal(read('A'), null);
  item.testOrder = false;
  entry.supplierOrderNumber = batch.supplierOrderNumber = '123456,654321';
  assert.equal(read('A'), null, 'partial status set cannot prove exclusivity');
  entry.supplierStatus.items.push({orderNumber:'654321', totalBoxes:1, boxLinesComplete:true,
    boxes:[carton('TX', null, {RED:1})]});
  batch.manifest[0].orderLines = [garment('RED',6)];
  assert.equal(read('A').boxes.length, 3);
  batch.supplierOrderNumber = '123456';
  assert.equal(read('A'), null, 'references changed mid-refresh');
});

test('shipment details follow stable order IDs, show only confirmed allocations and refresh without a receipt', async () => {
  const vm = require('node:vm'), fs = require('node:fs');
  const order = { _candidate: true, _gid: 'gid://shopify/Order/1', name: '#1' };
  const batch = {
    id: 'purchase', orderIds: [order._gid], orderNames: ['old name'], updatedAt: 'one',
    supplierOrderNumber: '123456', supplierStatus: { state: 'pending' },
    orders: [{ orderId: order._gid, name: order.name, garmentCount: 2 }],
    manifest: [{ allocationConfirmed: false, orderLines: [{ orderId: order._gid, orderName: order.name, expectedQty: 2, accountedQty: 2 }] }]
  };
  let checks = 0;
  const context = { allOrders:[order], console, CustomEvent: class {}, window: {
    api: {
      listBlanksBatches: async () => ({ batches: [structuredClone(batch)] }),
      getBlanksBatch: async () => ({ batch: structuredClone(batch) }),
      refreshBlanksBatchSupplierStatus: async () => { checks++; return { supplierStatus: { state:'delivered', observedAt:new Date().toISOString() } }; }
    }
  }, document: { addEventListener() {}, dispatchEvent() {}, getElementById: () => null, querySelectorAll: () => [], body: { dataset: { orderSource:'shopify' } } } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../order-manager-web/blanks-batches.js'), 'utf8'), context);
  const ui = context.window.blanksBatchFoundation;
  await ui.hydrateAccounting();
  const shipment = () => ui.supplierShipmentsForOrder(order)[0];
  assert.equal(ui.supplierShipmentsForOrder({ ...order, _gid:'different', name:'old name' }).length, 0);
  assert.equal(shipment().receivedForOrder.received, 0);
  await Promise.all([ui.checkSupplierBatch(batch.id), ui.checkSupplierBatch(batch.id)]);
  assert.equal(checks, 1);
  assert.equal(shipment().supplierStatus.state, 'delivered');
  assert.equal(shipment().receivedForOrder.received, 0);
  batch.manifest[0].allocationConfirmed = true;
  batch.updatedAt = 'two';
  await ui.hydrateAccounting();
  assert.equal(shipment().receivedForOrder.received, 2);
  context.document.body.dataset.orderSource = 'legacy';
  assert.equal(ui.supplierShipmentsForOrder(order).length, 0);
});

const line = (key, extra = {}) => ({ itemKey: key, expectedQty: 5, receivedQty: 5,
  orderLines: [{ orderName: 'A', expectedQty: 2 }, { orderName: 'B', expectedQty: 3 }], ...extra });

test('only complete, unconfirmed, consistent shared lines get full allocation proposals', () => {
  const manifest = [line('full'), line('short', { receivedQty: 4 }), line('saved', { allocationConfirmed: true }),
    line('unknown', { receivedQty: null }), line('fraction', { receivedQty: 5.5 }),
    line('mismatch', { expectedQty: 6, receivedQty: 6 }),
    line('single', { orderLines: [{ orderName: 'A', expectedQty: 5 }] })];
  const proposals = receiving.fullAllocations({ manifest });
  assert.deepEqual(proposals.map(value => value.itemKey), ['full']);
  assert.deepEqual(proposals[0].allocations, { A: 2, B: 3 });
  assert.deepEqual(receiving.fullAllocations({ manifest: [line('excess', { receivedQty: 7 })] })[0].allocations, { A: 2, B: 3 });
});

test('proposal signatures detect changed receipts or order membership before any bulk write', () => {
  const first = receiving.fullAllocations({ manifest: [line('a')] })[0];
  const changed = receiving.fullAllocations({ manifest: [line('a', { receivedQty: 6 })] })[0];
  const moved = receiving.fullAllocations({ manifest: [line('a', { orderLines: [{ orderName: 'A', expectedQty: 2 }, { orderName: 'C', expectedQty: 3 }] })] })[0];
  assert.notEqual(first.signature, changed.signature);
  assert.notEqual(first.signature, moved.signature);
});

test('duplicate source lines aggregate per order and unusual order names remain exact data', () => {
  const proposal = receiving.fullAllocations({ manifest: [line('a', { orderLines: [
    { orderName: '__proto__', expectedQty: 2 }, { orderName: 'B', expectedQty: 1 }, { orderName: 'B', expectedQty: 2 }
  ] })] })[0];
  assert.equal(proposal.allocations.__proto__, 2);
  assert.equal(proposal.allocations.B, 3);
  assert.equal(Object.getPrototypeOf(proposal.allocations), Object.prototype);
});

test('receiving attention derives from missing garments, allocation and supplier exceptions', () => {
  assert.deepEqual(receiving.attentionReasons({ missingGarments: 2, supplierStatus: { state: 'delivered' } }), ['Delivered · 2 still to check in']);
  assert.equal(receiving.attentionReasons({ missingGarments: 0, pendingAllocationLines: 1 }).length, 1);
  assert.deepEqual(receiving.attentionReasons({ missingGarments: 0, pendingAllocationLines: 0, supplierStatus: { state: 'delivered' } }), []);
  assert.equal(receiving.attentionReasons({ supplierStatus: { state: 'exception' } })[0], 'Delivery exception');
  assert.equal(receiving.attentionReasons({ missingGarments: 4, supplierStatus: { state: 'in_transit' } }).length, 1);
});

test('checklist keeps exact quantities, instructions and unknowns, and escapes all order content', () => {
  const jobs = [{ name: '<script>alert(1)</script>', identity: { provider: 'etsy' }, quantity: 2, printsReady: false,
    targetDate: '2026-11-07', order: { notes: 'Handle <carefully>', items: [{ id: 'one', customAttributes: [
      { key: '_designer_item_instructions', value: 'Front & back\nKeep centered' }
    ] }] }, lines: [{ itemId: 'one', title: '<img onerror=alert(1)>', color: 'Blue', size: 'L', quantity: 2, ready: 1, setupLabel: 'Placement not recorded' }] }];
  const before = JSON.stringify(jobs);
  const html = checklist.render(jobs, { revision: 7, generatedAt: '2026-11-06T18:00:00Z', excluded: 1 });
  assert.match(html, /1 order · 2 garments/);
  assert.match(html, /1\/2 blanks ready/);
  assert.match(html, /Prints not marked in hand/);
  assert.match(html, /Front &amp; back\nKeep centered/);
  assert.match(html, /Placement not recorded/);
  assert.match(html, /Run revision 7/);
  assert.match(html, /1 saved run member/);
  assert.doesNotMatch(html, /<script|<img/);
  assert.match(html, /Handle &lt;carefully&gt;/);
  assert.equal(JSON.stringify(jobs), before);
});
