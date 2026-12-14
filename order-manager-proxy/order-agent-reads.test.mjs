import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrderAgentReads } from './order-agent-reads.mjs';

const draft = { shop: 'fixture.myshopify.com', kind: 'draft', gid: 'gid://shopify/DraftOrder/10' };
const order = { shop: draft.shop, kind: 'order', gid: 'gid://shopify/Order/11' };
const hoodie = { id: 'gid://shopify/DraftOrderLineItem/10', title: 'Royal hoodie', variantTitle: 'XL', sku: 'hoodie-royal-xl', quantity: 1, variant: { id: 'gid://shopify/ProductVariant/400' }, customAttributes: [] };
const charge = { ...hoodie, id: 'gid://shopify/DraftOrderLineItem/11', title: 'DTF print', sku: 'dtf-charge', quantity: 2, variant: { id: 'gid://shopify/ProductVariant/500' } };
const hoodieOnOrder = 'gid://shopify/LineItem/12';
const hatOnOrder = 'gid://shopify/LineItem/13';
const hoodiePaid = { ...hoodie, id: hoodieOnOrder, currentQuantity: 1 };
const hatPaid = { ...hoodie, id: hatOnOrder, title: 'Five-panel cap', variantTitle: 'Loden / One Size',
  sku: 'cap-loden', quantity: 3, currentQuantity: 2 };
const chargePaid = { ...charge, id: 'gid://shopify/LineItem/14', currentQuantity: 2 };
const removedHat = { ...hatPaid, id: 'gid://shopify/LineItem/15', variantTitle: 'Black / One Size', currentQuantity: 0 };
const manual = { id: 'manual-loden', filename: 'private\\Loden.png', contentType: 'image/png', uploadedAt: '2026-12-06T00:00:00Z',
  orderNumber: '11', key: 'private-asset-key', url: 'private-asset-url', lineItemId: hatOnOrder };
const row = { id: 'proof-a', filename: 'hoodie.png', content_type: 'image/png', byte_size: 42, sha256: 'digest', placement: 'other',
  items_json: JSON.stringify([hoodie]), item_kind: 'draft', role: 'mockup', revision: 3 };
const linked = { assetId: row.id, name: row.filename, contentType: row.content_type, byteSize: row.byte_size, sha256: row.sha256,
  role: 'mockup', assignmentStatus: 'assigned', lineItemId: hoodieOnOrder, placement: 'other', originDraftId: draft.gid,
  objectKey: 'not exposed', url: 'not exposed' };

function fixture() {
  const calls = [];
  const state = {
    draft: { id: draft.gid, name: '#D10', status: 'INVOICE_SENT', updatedAt: '2026-12-06T00:00:00Z',
      invoiceSentAt: '2026-12-05T00:00:00Z', order: null,
      lineItems: { nodes: [hoodie, charge], pageInfo: { hasNextPage: false } } },
    order: { id: order.gid, name: '#11', displayFinancialStatus: 'PENDING', displayFulfillmentStatus: 'UNFULFILLED', metafield: null },
    orderAssets: [linked], draftAssets: [row], manualAssets: [],
    orderAssetRevisions: new Map([[linked.assetId + ':mockup', 17]]),
    manualGalleryUnavailable: false,
    orderPages: [{ nodes: [hoodiePaid, hatPaid, chargePaid, removedHat], pageInfo: { hasNextPage: false } }],
    previews: [],
    previewBytes: new Uint8Array([1, 2, 3]),
  };
  const env = { SHOPIFY_SHOP_DOMAIN: draft.shop, DRAFT_ORDERS_ENABLED: '1', ORDER_DB: {
    prepare(sql) {
      assert.match(sql, /^SELECT/);
      assert.match(sql, /shop_id = \? AND draft_gid = \?/);
      const includePrintFiles = sql.includes("role IN ('mockup', 'design')");
      assert.match(sql, /preview_kind = ''/);
      if (!includePrintFiles) assert.match(sql, /role = 'mockup'/);
      return { bind(shopId, gid) {
        assert.equal(shopId, 7);
        assert.equal(gid, draft.gid);
        return { all() {
          return { results: state.draftAssets.filter(asset => !asset.preview_kind &&
            (asset.role === 'mockup' || (includePrintFiles && asset.role === 'design'))) };
        } };
      } };
    },
  } };
  const reads = createOrderAgentReads(env, {
    async graphql(_env, query, variables, operationName) {
      assert.match(query, /^query/);
      assert.doesNotMatch(query, /\b(customer|email|shippingAddress|billingAddress)\b/);
      calls.push(operationName);
      if (variables.id === draft.gid) return { data: { draftOrder: state.draft } };
      if (variables.id === order.gid) {
        if (operationName === 'PrintMOAgentOrderGarments') {
          assert.doesNotMatch(query, /metafield/);
          const page = state.orderPages[variables.after === null ? 0 : Number(variables.after)];
          return { data: { order: { ...state.order, updatedAt: '2026-12-06T00:00:00Z', lineItems: page,
            ...page?.orderChanges } } };
        }
        return { data: { order: state.order } };
      }
      throw new Error('Unexpected record');
    },
    shop() { return { id: 7 }; },
    paidArtworkSnapshot(shopId, gid) {
      assert.equal(shopId, 7);
      assert.equal(gid, order.gid);
      calls.push('order-assets');
      return { rows: state.orderAssets, revisions: state.orderAssetRevisions };
    },
    manualMockups(orderNumber) {
      assert.equal(orderNumber, '11');
      calls.push('manual-assets');
      if (state.manualGalleryUnavailable) throw new Error('Gallery storage unavailable');
      return state.manualAssets;
    },
    readManualMockup(orderNumber, assetId) {
      assert.equal(orderNumber, '11');
      state.previews.push(['manual', assetId]);
      return { contentType: 'image/png', bytes: state.previewBytes, key: 'private-asset-key' };
    },
    readCanonicalMockup(shopId, record, assetId) {
      assert.equal(shopId, 7);
      assert.deepEqual(record, order);
      state.previews.push(['canonical', assetId]);
      return { contentType: 'image/png', bytes: state.previewBytes, key: 'private-asset-key' };
    },
    paidOrderVersion(node) {
      assert.equal(node.id, order.gid);
      assert.ok(node.updatedAt);
      return node.displayFinancialStatus === 'PAID' ? 'a'.repeat(64) : null;
    },
    isGarmentLine: line => line.sku !== charge.sku,
    isPrintLine: line => line.sku === charge.sku,
  });
  return { reads, calls, state };
}

test('status preserves Shopify payment and missing production separately', async () => {
  const { reads, state } = fixture();
  const status = await reads.readStatus(order);
  assert.equal(status.financialStatus, 'PENDING');
  assert.equal(status.productionStatus, 'not_recorded');
  assert.equal(status.converted, null);
  state.order.metafield = { value: '{corrupt' };
  assert.equal((await reads.readStatus(order)).productionStatus, 'unknown');
  state.order.metafield = { value: '{"stage":"print","revision":3}' };
  const recorded = await reads.readStatus(order);
  assert.equal(recorded.financialStatus, 'PENDING');
  assert.equal(recorded.productionStatus, 'print');
  assert.equal(recorded.productionRevision, 3);
});

test('status fingerprints the draft but returns only garment line choices', async () => {
  const { reads } = fixture();
  const summary = await reads.readStatus(draft, { includeGarments: true });
  assert.equal(summary.attachable, true);
  assert.equal(summary.converted, false);
  assert.equal(summary.financialStatus, 'unknown');
  assert.equal(summary.productionStatus, 'not_recorded');
  assert.match(summary.selectionVersion, /^[a-f0-9]{64}$/);
  assert.deepEqual(summary.garments, [{ id: hoodie.id, title: hoodie.title, variantTitle: hoodie.variantTitle, sku: hoodie.sku, quantity: hoodie.quantity, variantId: hoodie.variant.id }]);
});

test('converted draft only follows and exposes the exact order with a separate grant', async () => {
  const { reads, state, calls } = fixture();
  state.draft.status = 'COMPLETED';
  state.draft.order = { id: order.gid, displayFinancialStatus: 'PENDING' };
  const draftOnly = await reads.readStatus(draft, { canSeeOrder: () => false });
  assert.equal(draftOnly.converted, true);
  assert.equal(draftOnly.orderId, null);
  assert.equal(draftOnly.financialStatus, 'unknown');
  const hiddenList = await reads.listAssets(draft);
  assert.equal(hiddenList.orderRecord, undefined);
  const hidden = hiddenList.assets[0];
  assert.equal(hidden.assignmentStatus, 'not_visible');
  assert.deepEqual(hidden.links, []);
  assert.deepEqual(calls, ['PrintMOAgentDraftStatus', 'PrintMOAgentDraftGarments']);

  const canSeeOrder = gid => gid === order.gid;
  const visible = await reads.readStatus(draft, { canSeeOrder });
  assert.equal(visible.orderId, order.gid);
  assert.equal(visible.financialStatus, 'PENDING');
  state.orderAssets.push({ ...linked, assetId: 'unrelated-proof', originDraftId: 'gid://shopify/DraftOrder/99' });
  const result = await reads.listAssets(draft, { canSeeOrder });
  assert.deepEqual(result.orderRecord, order);
  assert.equal(result.assets[0].revision, 17);
  assert.deepEqual(result.assets.map(x => x.assetId), [row.id]);
  assert.deepEqual(result.assets[0].links, [{ lineItemId: hoodieOnOrder, placement: 'other' }]);
  assert.doesNotMatch(JSON.stringify(result), /not exposed|originDraftId/);
});

test('converted drafts show active paid successors and genuinely pending transfers', async () => {
  const { reads, state } = fixture();
  state.draft.status = 'COMPLETED';
  state.draft.order = { id: order.gid, displayFinancialStatus: 'PAID' };
  const replaced = { ...row, id: 'replaced-print-file', role: 'design', converted_order_gid: order.gid, converted_revision: row.revision };
  const removed = { ...row, id: 'removed-proof', converted_order_gid: order.gid, converted_revision: row.revision };
  const pending = { ...row, id: 'pending-proof' };
  const changed = { ...row, id: 'changed-proof', converted_order_gid: order.gid, converted_revision: row.revision - 1 };
  state.draftAssets = [replaced, removed, pending, changed];
  const successor = { ...linked, assetId: 'current-print-file', role: 'design', name: 'back.svg', placement: 'back' };
  state.orderAssets = [successor,
    { ...linked, assetId: removed.id, originDraftId: 'gid://shopify/DraftOrder/99' },
    { ...linked, assetId: 'paid-only-proof', originDraftId: null },
  ];
  state.orderAssetRevisions.set(successor.assetId + ':design', 47);
  const canSeeOrder = gid => gid === order.gid;
  const mockupsOnly = await reads.listAssets(draft, { canSeeOrder });
  assert.deepEqual(mockupsOnly.assets.map(asset => asset.assetId), [pending.id, changed.id]);

  const visible = await reads.listAssets(draft, { canSeeOrder, includePrintFiles: true });
  assert.deepEqual(visible.orderRecord, order);
  assert.deepEqual(visible.assets.map(asset => [asset.assetId, asset.assignmentStatus, asset.revision]), [
    [pending.id, 'transfer_pending', row.revision],
    [changed.id, 'transfer_pending', row.revision],
    [successor.assetId, 'assigned', 47],
  ]);
  assert.deepEqual(visible.assets[2].links, [{ lineItemId: hoodieOnOrder, placement: 'back' }]);
  assert.doesNotMatch(JSON.stringify(visible), /originDraftId|not exposed/);

  const hidden = await reads.listAssets(draft, { includePrintFiles: true });
  assert.equal(hidden.orderRecord, undefined);
  assert.deepEqual(hidden.assets.map(asset => asset.assetId), [replaced.id, removed.id, pending.id, changed.id]);
  assert.ok(hidden.assets.every(asset => asset.assignmentStatus === 'not_visible'));

  state.draft.order = null;
  const transition = await reads.listAssets(draft, { canSeeOrder, includePrintFiles: true });
  assert.equal(transition.orderRecord, undefined);
  assert.deepEqual(transition.assets.map(asset => asset.assetId), [replaced.id, removed.id, pending.id, changed.id]);
  assert.ok(transition.assets.every(asset => asset.assignmentStatus === 'transfer_pending'));
});

test('mockup alternatives remain distinct and stale line snapshots require review', async () => {
  const { reads, state } = fixture();
  state.draftAssets.push({ ...row, id: 'proof-b', filename: 'alternative.png', sha256: 'different' });
  const assets = (await reads.listAssets(draft)).assets;
  assert.deepEqual(assets.map(x => x.assetId), [row.id, 'proof-b']);
  assert.deepEqual(assets[0].links, [{ lineItemId: hoodie.id, placement: 'other' }]);
  state.draft.lineItems.nodes = [charge];
  const stale = (await reads.listAssets(draft)).assets;
  assert.ok(stale.every(asset => asset.needsReassignment && asset.links.length === 0));
});

test('wrong shop or record type is rejected before any Shopify query', async () => {
  const { reads, calls } = fixture();
  await assert.rejects(reads.readStatus({ ...draft, shop: 'wrong.myshopify.com' }), { code: 'RECORD_NOT_AVAILABLE' });
  await assert.rejects(reads.listAssets({ ...draft, kind: 'order' }), { code: 'INVALID_REFERENCE' });
  assert.deepEqual(calls, []);
});

test('print-charge evidence links only an explicit scoped parent and otherwise reports quantity unassigned', async () => {
  const { reads, state } = fixture();
  const requested = { includeGarments: true, includePrintCharges: true };
  const aggregate = await reads.readStatus(draft, requested);
  assert.equal(aggregate.invoiceEditEligible, false);
  assert.deepEqual(aggregate.printCharges, [{
    id: charge.id, title: charge.title, sku: charge.sku, variantTitle: charge.variantTitle, variantId: charge.variant.id,
    quantity: 2, assignmentStatus: 'unassigned', linkedGarmentIds: [],
  }]);

  const scope = { key: '_batch_id', value: 'same-batch' };
  const parent = { key: '_parent_id', value: '400' };
  state.draft.lineItems.nodes = [{ ...hoodie, customAttributes: [scope] }, { ...charge, customAttributes: [scope, parent] }];
  state.draft.status = 'OPEN';
  state.draft.invoiceSentAt = null;
  const linked = await reads.readStatus(draft, requested);
  assert.equal(linked.invoiceEditEligible, true);
  assert.deepEqual(linked.printCharges[0].linkedGarmentIds, [hoodie.id]);
  assert.equal(linked.printCharges[0].assignmentStatus, 'linked');
  assert.doesNotMatch(JSON.stringify(linked), /same-batch|_parent_id/);
  state.draft.lineItems.nodes.push({ ...hoodie, id: 'gid://shopify/DraftOrderLineItem/15', customAttributes: [scope] });
  assert.equal((await reads.readStatus(draft, requested)).printCharges[0].assignmentStatus, 'unassigned');

  state.draft.invoiceSentAt = '2026-12-06T00:00:00Z';
  assert.equal((await reads.readStatus(draft)).invoiceEditEligible, false);
});

test('print files are opt-in, exclude mobile previews, and provide only safe prior assignment evidence', async () => {
  const { reads, state } = fixture();
  const prior = { ...hoodie, customAttributes: [{ key: '_protected', value: 'private-marker' }] };
  state.draftAssets.push({ ...row, id: 'design-file', filename: 'print.png', role: 'design', placement: 'back', items_json: JSON.stringify([prior]) });
  state.draftAssets.push({ ...row, id: 'mobile-version', preview_kind: 'mobile-front' });
  state.orderAssets.push({ ...linked, assetId: 'design-file', role: 'design', lineItemId: null, assignmentStatus: 'needs_review' });
  assert.deepEqual((await reads.listAssets(draft)).assets.map(asset => asset.assetId), [row.id]);
  const visibleOrder = await reads.listAssets(order, { includePrintFiles: true });
  assert.deepEqual(visibleOrder.assets.map(asset => asset.role), ['mockup', 'design']);
  assert.equal(visibleOrder.assets[1].priorAssignment, undefined);

  state.draft.lineItems.nodes = [charge];
  const { assets } = await reads.listAssets(draft, { includePrintFiles: true });
  assert.deepEqual(assets.map(asset => asset.assetId), [row.id, 'design-file']);
  assert.equal(assets[1].assignmentStatus, 'needs_review');
  assert.deepEqual(assets[1].links, []);
  assert.deepEqual(assets[1].priorAssignment, { placement: 'back', garments: [{
    id: hoodie.id, sku: hoodie.sku, variantTitle: hoodie.variantTitle, variantId: hoodie.variant.id, quantity: hoodie.quantity,
  }] });
  assert.doesNotMatch(JSON.stringify(assets), /private-marker|_protected/);
});

test('exact order asset read shows the manual gallery separately from current garment coverage', async () => {
  const { reads, state } = fixture();
  state.order.displayFinancialStatus = 'PAID';
  state.manualAssets = [manual, { ...manual, id: linked.assetId }, { ...manual, id: '../bad' }];
  state.orderAssets.push({ ...linked, assetId: 'black-removed-proof', lineItemId: removedHat.id });
  const result = await reads.listAssets(order);
  assert.equal(result.displayName, '#11');
  assert.equal(result.selectionVersion, 'a'.repeat(64));
  const selection = await reads.readOrderSelection(order);
  assert.equal(selection.displayFinancialStatus, 'PAID');
  assert.equal(selection.updatedAt, '2026-12-06T00:00:00Z');
  assert.deepEqual(selection.items.map(item => item.id), [hoodiePaid.id, hatPaid.id, chargePaid.id, removedHat.id]);
  assert.equal(result.manualGalleryStatus, 'checked');
  assert.equal(result.unassignedMockupCount, 2);
  assert.deepEqual(result.assets.map(asset => asset.assetId), [linked.assetId, 'black-removed-proof', manual.id]);
  assert.deepEqual(result.assets[2], {
    assetId: manual.id, name: 'Loden.png', contentType: 'image/png', byteSize: null, sha256: null,
    role: 'mockup', source: 'manual-order-gallery', links: [], assignmentStatus: 'unassigned',
    needsReassignment: false, previewEligible: true,
  });
  assert.deepEqual(result.garments, [
    { id: hoodieOnOrder, title: hoodiePaid.title, sku: hoodiePaid.sku, variantTitle: hoodiePaid.variantTitle,
      quantity: 1, variantId: hoodiePaid.variant.id, mockupAssetIds: [linked.assetId], coverage: 'linked' },
    { id: hatOnOrder, title: hatPaid.title, sku: hatPaid.sku, variantTitle: hatPaid.variantTitle,
      quantity: 2, variantId: hatPaid.variant.id, mockupAssetIds: [], coverage: 'unverified' },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /private-asset-|financialStatus|originDraftId/);
});

test('paid readback identifies each editable role and the placement of an unassigned print file', async () => {
  const { reads, state } = fixture();
  state.order.displayFinancialStatus = 'PAID';
  state.orderAssets.push(
    { ...linked, role: 'design', lineItemId: null, placement: 'back', assignmentStatus: null },
    { ...linked, lineItemId: null, placement: 'front', assignmentStatus: 'needs_review' },
  );
  state.orderAssetRevisions.set(linked.assetId + ':design', 29);

  const base = await reads.listAssets(order);
  assert.deepEqual(base.assets.map(asset => asset.role), ['mockup']);
  const { assets } = await reads.listAssets(order, { includePrintFiles: true });
  assert.deepEqual(assets.map(asset => ({ id: asset.assetId, role: asset.role, revision: asset.revision,
    placement: asset.placement, status: asset.assignmentStatus, links: asset.links, previewEligible: asset.previewEligible })), [
    { id: linked.assetId, role: 'mockup', revision: 17, placement: null, status: 'needs_review',
      links: [{ lineItemId: hoodieOnOrder, placement: 'other' }], previewEligible: true },
    { id: linked.assetId, role: 'design', revision: 29, placement: 'back', status: 'unassigned',
      links: [], previewEligible: false },
  ]);
});

test('an unavailable legacy gallery leaves canonical artwork readable and unresolved coverage unverified', async () => {
  const { reads, state } = fixture();
  state.manualGalleryUnavailable = true;
  const listed = await reads.listAssets(order);
  assert.equal(listed.manualGalleryStatus, 'unavailable');
  assert.equal(listed.assets[0].revision, 17);
  assert.deepEqual(listed.garments.map(line => line.coverage), ['linked', 'unverified']);
  assert.deepEqual((await reads.readMockup(order, linked.assetId)).bytes, state.previewBytes);
});

test('a complete paginated order with no remaining proof reports missing coverage by exact ID', async () => {
  const { reads, state, calls } = fixture();
  state.orderPages = [
    { nodes: [hoodiePaid], pageInfo: { hasNextPage: true, endCursor: '1' } },
    { nodes: [hatPaid, chargePaid], pageInfo: { hasNextPage: false } },
  ];
  const result = await reads.listAssets(order);
  assert.deepEqual(result.garments.map(line => [line.id, line.coverage]), [
    [hoodieOnOrder, 'linked'], [hatOnOrder, 'missing'],
  ]);
  assert.deepEqual(calls.slice(0, 2), ['PrintMOAgentOrderGarments', 'PrintMOAgentOrderGarments']);
  state.orderPages[1].orderChanges = { updatedAt: '2026-12-06T00:00:01Z' };
  await assert.rejects(reads.listAssets(order), { code: 'LINE_CHANGED' });
  delete state.orderPages[1].orderChanges;
  state.orderPages[1].pageInfo = { hasNextPage: true, endCursor: '1' };
  await assert.rejects(reads.listAssets(order), { code: 'SOURCE_UNAVAILABLE' });
});

test('mockup preview dispatches only to the source for an exact available raster asset', async () => {
  const { reads, state } = fixture();
  state.manualAssets = [manual, { ...manual, id: linked.assetId }];
  state.orderAssets.push(
    { ...linked, assetId: 'order-design', role: 'design' },
    { ...linked, assetId: 'mobile-derivative', previewKind: 'mobile-front' },
    { ...linked, assetId: 'svg-mockup', contentType: 'image/svg+xml' },
    { ...linked, assetId: 'large-mockup', byteSize: 5 * 1024 * 1024 + 1 },
  );
  const listed = await reads.listAssets(order, { includePrintFiles: true });
  const svg = listed.assets.find(asset => asset.assetId === 'svg-mockup');
  assert.equal(svg.contentType, 'image/svg+xml');
  assert.equal(svg.previewEligible, false);
  assert.equal(svg.previewUnavailableReason, 'unsupported_format');
  const large = listed.assets.find(asset => asset.assetId === 'large-mockup');
  assert.equal(large.previewEligible, false);
  assert.equal(large.previewUnavailableReason, 'too_large');
  await assert.rejects(reads.readMockup(order, large.assetId), { code: 'PREVIEW_TOO_LARGE' });
  assert.equal(listed.assets.find(asset => asset.assetId === 'order-design').previewEligible, false);
  assert.equal(listed.assets.some(asset => asset.assetId === 'mobile-derivative'), false);
  assert.deepEqual(await reads.readMockup(order, manual.id), {
    assetId: manual.id, name: 'Loden.png', contentType: 'image/png', bytes: state.previewBytes,
  });
  await reads.readMockup(order, linked.assetId);
  for (const id of ['../bad', 'other-order-proof', 'order-design', 'mobile-derivative', 'svg-mockup']) {
    await assert.rejects(reads.readMockup(order, id), { code: 'ASSET_NOT_AVAILABLE' });
  }
  await assert.rejects(reads.readMockup(draft, linked.assetId), { code: 'ASSET_NOT_AVAILABLE' });
  assert.deepEqual(state.previews, [['manual', manual.id], ['canonical', linked.assetId]]);
});
