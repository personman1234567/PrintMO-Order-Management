import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, createHmac } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { MAX_ARTWORK_BYTES, agentDraftVersion, createDraftOrderService, matchDraftAssignments, draftUploadMetadata, validDraftTargetDate } from './draft-orders.mjs';

const line = (id, sku = 'BLACK-M', attrs = []) => ({ id, sku, title: 'Cotton tee', variantTitle: 'Black / M', quantity: 3, customAttributes: attrs });
const proofPng = () => new File([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0i0AAAAASUVORK5CYII=', 'base64')], 'proof.png', { type: 'image/png' });
function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('./migrations/', import.meta.url)).filter(file => file.endsWith('.sql')).sort())
    sqlite.exec(readFileSync(new URL(`./migrations/${file}`, import.meta.url), 'utf8'));
  sqlite.prepare(`INSERT INTO shops (id, shop_domain, installed_at, created_at, updated_at) VALUES (1, 'test.myshopify.com', 'now', 'now', 'now')`).run();
  const wrap = (sql, values = []) => ({ bind(...next) { return wrap(sql, next); },
    async run() { return { meta: { changes: sqlite.prepare(sql).run(...values).changes } }; },
    async first() { return sqlite.prepare(sql).get(...values); },
    async all() { return { results: sqlite.prepare(sql).all(...values) }; } });
  const db = { prepare: sql => wrap(sql), async batch(statements) {
    sqlite.exec('BEGIN'); try { const result = []; for (const s of statements) result.push(await s.run()); sqlite.exec('COMMIT'); return result; }
    catch (e) { sqlite.exec('ROLLBACK'); throw e; }
  } };
  const draft = { id: 'gid://shopify/DraftOrder/42', name: '#D42', status: 'OPEN', createdAt: '2026-09-01T00:00:00Z',
    updatedAt: '2026-09-30T00:00:00Z', email: 'fixture@example.test', totalQuantityOfLineItems: 6,
    totalPriceSet: { presentmentMoney: { amount: '80', currencyCode: 'USD' } },
    lineItems: { nodes: [line('draft-m'), { ...line('draft-l', 'BLACK-L'), variantTitle: 'Black / L' }], pageInfo: { hasNextPage: false } }, order: null };
  const objects = new Map();
  const calls = [];
  const env = { ORDER_DB: db, DRAFT_ORDERS_ENABLED: '1', R2_BUCKET: {
    async put(key, bytes, options) { objects.set(key, { bytes: new Uint8Array(bytes), options }); },
    async get(key) { const value = objects.get(key); return value ? { body: value.bytes, size: value.bytes.length, httpEtag: 'fixture-etag', writeHttpMetadata: headers => headers.set('Content-Type', value.options.httpMetadata.contentType), arrayBuffer: async () => value.bytes.buffer } : null; }
  } };
  const standaloneOrders = new Map();
  let currentOrderItems = [];
  const deps = { shop: async () => ({ id: 1 }), isAgentGarmentLine: item => item.title !== 'DTF printing charge' && Boolean(item.sku),
    graphql: async (_env, query, variables, operation) => {
      calls.push({ query, variables, operation });
      if (operation === 'PrintMOAgentDraftCreation') {
        return { data: { draftOrder: variables.id === draft.id ? {
          id: draft.id, status: draft.status, createdAt: draft.createdAt, order: draft.order,
          events: { nodes: draft.creationEvents || [], pageInfo: { hasNextPage: false } },
        } : null } };
      }
      if (['PrintMODraft', 'PrintMOAgentAttachDraft', 'PrintMOAgentDraftStatus', 'PrintMOAgentDraftGarments'].includes(operation)) {
        return { data: { draftOrder: variables.id === draft.id ? structuredClone(draft) : null } };
      }
      const standalone = standaloneOrders.get(variables.id);
      if (standalone && ['PrintMOAgentOrderStatus', 'PrintMOAgentOrderGarments', 'PrintMOAgentOrderAssetReference',
        'PrintMOOrderDetail', 'PrintMOProductionState'].includes(operation)) {
        return { data: { order: { ...structuredClone(standalone), metafield: null, displayFulfillmentStatus: 'UNFULFILLED' } } };
      }
      if (operation === 'PrintMOAgentOrderStatus') {
        return { data: { order: draft.order?.id === variables.id
          ? { ...structuredClone(draft.order), metafield: null, displayFulfillmentStatus: 'UNFULFILLED' } : null } };
      }
      if (['PrintMOAgentOrderGarments', 'PrintMOAgentOrderAssetReference'].includes(operation)) {
        return { data: { order: draft.order?.id === variables.id ? {
          ...structuredClone(draft.order), updatedAt: draft.updatedAt, cancelledAt: null,
          lineItems: { nodes: currentOrderItems, pageInfo: { hasNextPage: false } },
        } : null } };
      }
      if (operation === 'PrintMODrafts') return { data: { draftOrders: { nodes: [structuredClone(draft)], pageInfo: { hasNextPage: true, endCursor: 'next-page' } } } };
      if (operation === 'PrintMODraftOrderLines') return { data: { order: { id: draft.order.id,
        lineItems: { nodes: currentOrderItems, pageInfo: { hasNextPage: false } } } } };
      throw Error(`Unexpected operation ${operation}`);
    } };
  const service = createDraftOrderService(env, deps);
  const path = `/order-manager/v1/drafts/${encodeURIComponent(draft.id)}`;
  const request = (suffix = '', method = 'GET', body, actor = 'fixture:operator') => service.handle(new Request(`https://worker.test${path}${suffix}`, {
    method, ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {})
  }), actor);
  const upload = (ids = ['draft-m', 'draft-l'], role = 'design', key = 'fixture_upload_12345', actor) => {
    const form = new FormData();
    const file = role === 'mockup' ? proofPng()
      : new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'front.svg', { type: 'image/svg+xml' });
    form.set('file', file);
    form.set('role', role); form.set('placement', 'front'); form.set('lineItemIds', JSON.stringify(ids)); form.set('uploadId', key);
    return request('/assets', 'POST', form, actor);
  };
  const convert = (items = draft.lineItems.nodes.map((item, i) => ({ ...item, id: `order-${i}` }))) => {
    draft.order = { id: 'gid://shopify/Order/84', name: '#1084', displayFinancialStatus: 'PENDING' };
    draft.status = 'COMPLETED'; currentOrderItems = items;
  };
  return { db, deps, sqlite, draft, objects, calls, env, service, request, upload, convert,
    addOrder: order => standaloneOrders.set(order.id, order), setOrderItems: items => { currentOrderItems = items; } };
}

async function agentInput(draft, overrides = {}) {
  return {
    file: proofPng(), lineItemIds: ['draft-m'], placement: 'other', idempotencyKey: 'proof_test_12345678',
    expectedVersion: await agentDraftVersion({ ...draft, items: draft.lineItems.nodes }),
    ...overrides,
  };
}

test('a surviving Shopify line ID cannot silently cover only part of a split garment proof', () => {
  const original = { ...line('old'), quantity: 2, agentSelection: true };
  const first = { ...line('old'), quantity: 1 };
  const second = { ...line('split'), quantity: 1 };
  assert.equal(matchDraftAssignments([original], [first, second], { sameKind: true }).needsReview, true);
  assert.equal(matchDraftAssignments([original], [{ ...first, quantity: 3 }], { sameKind: true }).needsReview, false);
});

test('agent mockups preserve exact garment associations and an immutable receipt across conversion', async () => {
  const f = fixture(), actor = 'agent:operator';
  f.draft.status = 'INVOICE_SENT';
  f.draft.invoiceSentAt = f.draft.updatedAt;
  f.draft.lineItems.nodes = [
    { ...line('draft-m', 'ROYAL-XL'), title: 'Royal hoodie', variantTitle: 'Royal / XL' },
    { ...line('draft-l', 'HAT-BLACK'), title: 'Black trucker hat', variantTitle: 'Black' },
    { ...line('print-charge', 'DTF'), title: 'DTF printing charge' },
  ];
  const input = await agentInput(f.draft);
  await assert.rejects(f.service.attachAgentMockup(f.draft.id, { ...input, lineItemIds: ['print-charge'] }, actor),
    { code: 'INVALID_MOCKUP_ASSIGNMENT' });
  const first = await f.service.attachAgentMockup(f.draft.id, input, actor);
  const retry = await f.service.attachAgentMockup(f.draft.id, input, actor);
  assert.equal(retry.assetId, first.assetId);
  assert.equal(retry.replayed, true);
  assert.deepEqual(first.lineItemIds, ['draft-m']);
  assert.equal(first.placement, 'other');
  assert.equal(first.availability, 'draft');
  const contrary = { ...input, lineItemIds: ['draft-l'] };
  await assert.rejects(f.service.attachAgentMockup(f.draft.id, contrary, actor), { code: 'IDEMPOTENCY_CONFLICT' });
  const capOne = await f.service.attachAgentMockup(f.draft.id, {
    ...contrary, placement: 'front', idempotencyKey: 'hat_proof_one_12345',
  }, actor);
  const alternatePng = new File([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64')], 'alt.png', { type: 'image/png' });
  const capTwo = await f.service.attachAgentMockup(f.draft.id, {
    ...contrary, file: alternatePng, placement: 'front', idempotencyKey: 'hat_proof_two_12345',
  }, actor);
  assert.notEqual(capOne.assetId, capTwo.assetId);
  assert.notEqual(capOne.sha256, capTwo.sha256);
  assert.equal(f.objects.size, 3);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM draft_artwork_events').get().n, 3);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM draft_order_projection').get().n, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM order_projection').get().n, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM draft_preparation').get().n, 0);

  f.convert();
  // A never-opened draft still enters normal reconciliation after the agent attach.
  await f.service.reconcile();
  const links = f.sqlite.prepare('SELECT asset_id, line_item_id, placement FROM asset_manifest_links').all();
  assert.deepEqual(Object.fromEntries(links.map(row => [row.asset_id, [row.line_item_id, row.placement]])), {
    [first.assetId]: ['order-0', 'other'],
    [capOne.assetId]: ['order-1', 'front'],
    [capTwo.assetId]: ['order-1', 'front'],
  });
  assert.equal(f.objects.size, 3);
  const convertedRetry = await f.service.attachAgentMockup(f.draft.id, input, actor);
  assert.equal(convertedRetry.assetId, first.assetId);
  assert.equal(convertedRetry.availability, 'order');
  assert.equal(convertedRetry.draft.financialStatus, 'PENDING');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM order_projection').get().n, 0);
});

test('agent swaps only the selected print artwork and preserves its private bytes and garment links', async () => {
  const f = fixture(), actor = 'agent:operator';
  f.draft.status = 'INVOICE_SENT';
  f.draft.invoiceSentAt = f.draft.updatedAt;
  const input = await agentInput(f.draft, { placement: 'left-chest', role: 'design' });
  const original = await f.service.attachAgentMockup(f.draft.id, input, actor);
  const otherPrint = await f.service.attachAgentMockup(f.draft.id, {
    ...input, lineItemIds: ['draft-l'], idempotencyKey: 'other_print_file_123456',
  }, actor);
  const mockup = await f.service.attachAgentMockup(f.draft.id, {
    ...input, role: 'mockup', idempotencyKey: 'unchanged_mockup_123456',
  }, actor);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="6" cy="6" r="4"/></svg>';
  const replacement = {
    ...input, file: new File([svg], 'official.svg', { type: 'image/svg+xml' }), idempotencyKey: 'official_print_12345678',
    replacement: { assetId: original.assetId, revision: 1 },
  };
  const swap = args => f.service.attachAgentMockup(f.draft.id, args, actor);
  await assert.rejects(swap({ ...replacement, replacement: { assetId: mockup.assetId, revision: 1 } }), { code: 'ASSET_NOT_FOUND' });
  await assert.rejects(swap({ ...replacement, role: 'mockup' }), { code: 'ASSET_NOT_FOUND' });
  await assert.rejects(swap({ ...replacement, replacement: { assetId: original.assetId, revision: 2 } }), { code: 'VERSION_CONFLICT' });
  await assert.rejects(swap({ ...replacement, placement: 'front' }), { code: 'INVALID_MOCKUP_ASSIGNMENT' });
  await assert.rejects(swap({ ...replacement, lineItemIds: ['draft-l'] }), { code: 'INVALID_MOCKUP_ASSIGNMENT' });
  assert.equal(f.objects.size, 3);

  const loadObject = f.env.R2_BUCKET.get;
  f.env.R2_BUCKET.get = async () => null;
  await assert.rejects(swap(replacement), { code: 'UPLOAD_UNVERIFIED' });
  f.env.R2_BUCKET.get = loadObject;
  const rows = () => f.sqlite.prepare('SELECT id, role, state, revision FROM draft_artwork').all().map(row => ({ ...row }));
  assert.equal(rows().find(row => row.id === original.assetId).state, 'active');
  assert.equal(rows().length, 3);

  const saved = await swap(replacement);
  assert.equal(saved.role, 'design');
  assert.equal(saved.replacedAssetId, original.assetId);
  assert.equal(saved.placement, 'left-chest');
  assert.equal(saved.contentType, 'image/svg+xml');
  assert.equal(saved.sha256, createHash('sha256').update(svg).digest('hex'));
  assert.deepEqual(saved.lineItemIds, ['draft-m']);
  assert.equal(f.objects.size, 4);
  const object = f.sqlite.prepare('SELECT object_key FROM draft_artwork WHERE id = ?').get(saved.assetId);
  assert.equal(new TextDecoder().decode(f.objects.get(object.object_key).bytes), svg);
  assert.deepEqual(rows().find(row => row.id === original.assetId), { id: original.assetId, role: 'design', state: 'removed', revision: 2 });
  assert.deepEqual(rows().filter(row => row.state === 'active').map(row => row.id).sort(), [saved.assetId, otherPrint.assetId, mockup.assetId].sort());
  assert.equal(f.sqlite.prepare('SELECT asset_id FROM draft_artwork_events WHERE action = ?').get('remove').asset_id, original.assetId);
  const replay = await swap(replacement);
  assert.equal(replay.assetId, saved.assetId);
  assert.equal(replay.replayed, true);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM agent_mockup_receipts').get().n, 4);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM draft_preparation').get().n, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM order_projection').get().n, 0);

  f.convert();
  await f.service.reconcile();
  const links = f.sqlite.prepare('SELECT asset_id, line_item_id, role, placement FROM asset_manifest_links').all();
  assert.equal(links.some(link => link.asset_id === original.assetId), false);
  assert.deepEqual({ ...links.find(link => link.asset_id === saved.assetId) },
    { asset_id: saved.assetId, line_item_id: 'order-0', role: 'design', placement: 'left-chest' });
  const convertedReplay = await swap(replacement);
  assert.equal(convertedReplay.availability, 'order');
  assert.equal(convertedReplay.replacedAssetId, original.assetId);
});

for (const role of ['mockup', 'design']) {
  test('a conversion during an agent ' + role + ' swap retains the original uploaded file', async () => {
    const f = fixture(), actor = 'agent:operator';
    const original = await f.service.attachAgentMockup(f.draft.id, await agentInput(f.draft, { role }), actor);
    const swap = await agentInput(f.draft, {
      role, idempotencyKey: 'replacement_race_12345', replacement: { assetId: original.assetId, revision: 1 },
    });
    const put = f.env.R2_BUCKET.put;
    f.env.R2_BUCKET.put = async (...args) => { await put(...args); f.convert(); };
    await assert.rejects(f.service.attachAgentMockup(f.draft.id, swap, actor), { code: 'DRAFT_CONVERTED' });
    await f.service.reconcile();
    const artwork = f.sqlite.prepare('SELECT id, state FROM draft_artwork').all();
    assert.deepEqual(artwork.map(row => ({ ...row })), [{ id: original.assetId, state: 'active' }]);
    assert.equal(f.sqlite.prepare('SELECT asset_id FROM asset_manifest_links').get().asset_id, original.assetId);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM agent_mockup_receipts').get().n, 1);
  });
}

test('agent attach rejects a stale draft and a mid-upload conversion without making an asset visible', async () => {
  const f = fixture(), actor = 'agent:operator';
  const input = await agentInput(f.draft);
  // A quantity edit invalidates the selection even when Shopify returns the same updatedAt.
  f.draft.lineItems.nodes[0].quantity++;
  await assert.rejects(f.service.attachAgentMockup(f.draft.id, input, actor), { code: 'DRAFT_CHANGED' });
  assert.equal(f.objects.size, 0);
  const refreshed = await agentInput(f.draft);
  const put = f.env.R2_BUCKET.put;
  f.env.R2_BUCKET.put = async (...args) => { await put(...args); f.convert(); };
  await assert.rejects(f.service.attachAgentMockup(f.draft.id, refreshed, actor),
    error => error.code === 'DRAFT_CONVERTED' && error.details.draft.orderId === f.draft.order.id);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM draft_artwork').get().n, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM agent_mockup_receipts').get().n, 0);
});

test('agent retry after verified storage and uncertain completion returns the same proof', async () => {
  const f = fixture(), actor = 'agent:operator';
  const input = await agentInput(f.draft);
  const batch = f.db.batch;
  f.db.batch = async () => { throw new Error('fixture database timeout after storage'); };
  await assert.rejects(f.service.attachAgentMockup(f.draft.id, input, actor), /fixture database timeout/);
  assert.equal(f.objects.size, 1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM draft_artwork').get().n, 0);
  f.db.batch = async statements => {
    f.db.batch = batch;
    await batch(statements);
    throw new Error('fixture response lost after commit');
  };
  await assert.rejects(f.service.attachAgentMockup(f.draft.id, input, actor), /fixture response lost/);
  f.deps.graphql = async () => { throw new Error('fixture Shopify lookup unavailable'); };
  const receipt = await f.service.attachAgentMockup(f.draft.id, input, actor);
  assert.equal(receipt.replayed, true);
  assert.equal(receipt.availability, 'unknown');
  assert.deepEqual(receipt.lineItemIds, ['draft-m']);
  assert.equal(f.objects.size, 1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM draft_artwork_events').get().n, 1);
});

test('a duplicate-looking source garment stays in review if only one candidate survives conversion', async () => {
  const f = fixture(), actor = 'agent:operator';
  f.draft.lineItems.nodes = [line('draft-m'), line('draft-duplicate')];
  const input = await agentInput(f.draft);
  await f.service.attachAgentMockup(f.draft.id, input, actor);
  f.convert([line('only-order-line')]);
  await f.service.reconcile();
  const link = f.sqlite.prepare('SELECT line_item_id, assignment_status FROM asset_manifest_links').get();
  assert.equal(link.line_item_id, '');
  assert.equal(link.assignment_status, 'needs_review');
});

test('list batches 25 guarded projections, resolves one shop and reads artwork once without changing pagination', async () => {
  const f = fixture(), calls = { shop: 0, batch: 0, reads: 0, writes: 0 };
  const nodes = Array.from({ length: 25 }, (_, i) => ({ ...structuredClone(f.draft), id: `gid://shopify/DraftOrder/${42 + i}`, name: `#D${42 + i}` }));
  f.deps.shop = async () => { ++calls.shop; return { id: 1 }; };
  f.deps.graphql = async (_env, query, variables) => {
    assert.match(query, /first: 25/); assert.match(query, /sortKey: UPDATED_AT, reverse: true/);
    assert.equal(variables.after, 'incoming-cursor');
    return { data: { draftOrders: { nodes, pageInfo: { hasNextPage: true, endCursor: 'unchanged-cursor' } } } };
  };
  const prepare = f.db.prepare, batch = f.db.batch;
  f.db.prepare = sql => {
    if (/SELECT/.test(sql)) ++calls.reads; else ++calls.writes;
    return prepare(sql);
  };
  f.db.batch = async statements => { ++calls.batch; assert.equal(statements.length, 25); return batch(statements); };
  const page = await f.service.list({ after: 'incoming-cursor' });
  assert.deepEqual(calls, { shop: 1, batch: 1, reads: 2, writes: 25 });
  assert.equal(page.drafts.length, 25); assert.equal(page.nextCursor, 'unchanged-cursor');
  assert.deepEqual(page.drafts.map(d => d.id), nodes.map(d => d.id));
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM draft_order_projection').get().count, 25);
});
test('bulk artwork summaries are shop scoped, active only, deterministic and retain sync-pending semantics', async () => {
  const f = fixture();
  f.sqlite.prepare(`INSERT INTO shops (id, shop_domain, installed_at, created_at, updated_at) VALUES (2, 'other.myshopify.com', 'now', 'now', 'now')`).run();
  const insert = f.sqlite.prepare(`INSERT INTO draft_artwork
    (id, shop_id, draft_gid, object_key, filename, content_type, byte_size, sha256, role, placement, items_json, item_kind, revision, state, created_by, created_at, updated_at, converted_revision)
    VALUES (?, ?, ?, ?, 'fixture.png', 'image/png', 1, 'hash', ?, 'front', '[]', 'draft', 2, ?, 'fixture', ?, 'now', ?)`);
  const seed = (id, role, owner = 1, state = 'active', stamp = '2026-09-30', revision = 2, draft = f.draft.id) =>
    insert.run(id, owner, draft, `private/${id}`, role, state, stamp, revision);
  seed('mockup-z', 'mockup'); seed('mockup-a', 'mockup'); seed('design', 'design');
  seed('foreign', 'mockup', 2); seed('removed', 'mockup', 1, 'removed', '2026-01-01');
  seed('other-draft', 'mockup', 1, 'active', '2026-01-01', 1, 'gid://shopify/DraftOrder/99');
  f.convert();
  let [draft] = (await f.service.list()).drafts;
  assert.equal(draft.artworkCount, 3); assert.equal(draft.mockupCount, 2); assert.equal(draft.designCount, 1);
  assert.deepEqual(draft.preview, { assetId: 'mockup-a' }); assert.equal(draft.syncPending, false);
  assert.equal(JSON.stringify(draft).includes('private/'), false);
  f.sqlite.prepare("UPDATE draft_artwork SET converted_revision = 1 WHERE id = 'design'").run();
  [draft] = (await f.service.list()).drafts; assert.equal(draft.syncPending, true);
  f.draft.order = null;
  [draft] = (await f.service.list()).drafts; assert.equal(draft.syncPending, false);
});
test('bulk projection upserts cannot overwrite a newer snapshot and empty pages skip database work', async () => {
  const f = fixture(); await f.service.list();
  f.sqlite.prepare("UPDATE draft_order_projection SET summary_json = ?, shopify_updated_at = ?, deleted_at = ? WHERE shop_id = 1")
    .run('{"displayName":"newer"}', '2026-10-01T00:00:00Z', 'retained');
  await f.service.list();
  const projection = f.sqlite.prepare('SELECT * FROM draft_order_projection').get();
  assert.equal(projection.summary_json, '{"displayName":"newer"}'); assert.equal(projection.deleted_at, 'retained');
  f.deps.graphql = async () => ({ data: { draftOrders: { nodes: [], pageInfo: { hasNextPage: false } } } });
  f.deps.shop = async () => { assert.fail('Empty pages need no shop database lookup'); };
  assert.deepEqual(await f.service.list(), { drafts: [], nextCursor: null });
});
test('draft dates are optional, revisioned, idempotent on retry, clearable and independent of artwork or enrollment', async () => {
  const f = fixture();
  assert.equal((await f.request()).targetDate, null);
  let saved = await f.request('/target-date', 'PATCH', { targetDate: '2026-11-02', expectedVersion: 0 });
  assert.equal(saved.targetDate, '2026-11-02'); assert.equal(saved.targetDateRevision, 1);
  saved = await f.request('/target-date', 'PATCH', { targetDate: '2026-11-02', expectedVersion: 0 });
  assert.equal(saved.targetDateRevision, 1);
  assert.equal((await f.service.list()).drafts[0].targetDate, '2026-11-02');
  await assert.rejects(f.request('/target-date', 'PATCH', { targetDate: '2026-11-03', expectedVersion: 0 }), e => e.code === 'VERSION_CONFLICT');
  await assert.rejects(f.request('/target-date', 'PATCH', { targetDate: '2026-02-30', expectedVersion: 1 }), e => e.code === 'INVALID_TARGET_DATE');
  saved = await f.request('/target-date', 'PATCH', { targetDate: null, expectedVersion: 1 });
  assert.equal(saved.targetDate, null); assert.equal(saved.targetDateRevision, 2);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM order_projection').get().n, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM draft_artwork').get().n, 0);
  assert.equal(validDraftTargetDate('2028-02-29'), true); assert.equal(validDraftTargetDate('2027-02-29'), false);
  assert.equal(validDraftTargetDate('0000-01-01'), false); assert.equal(validDraftTargetDate('2026-1-1'), false);
});
test('date-only drafts transfer after conversion, retry transient failures, and leave existing order dates alone', async () => {
  const f = fixture(), calls = [];
  await f.request('/target-date', 'PATCH', { targetDate: '2026-11-02', expectedVersion: 0 });
  f.convert();
  f.deps.promoteTargetDate = async (...args) => { calls.push(args); throw new Error('Temporary Shopify failure'); };
  let detail = await f.service.detail(f.draft.id);
  assert.equal(detail.targetDateSyncPending, true); assert.equal(detail.editable, false);
  f.deps.promoteTargetDate = async (...args) => { calls.push(args); return 'applied'; };
  await f.service.reconcile();
  detail = await f.service.detail(f.draft.id);
  assert.equal(detail.targetDateSyncPending, false); assert.equal(detail.targetDatePromotion, 'applied');
  assert.equal(calls.length, 2); assert.equal(calls[0][0], f.draft.order.id); assert.equal(calls[0][1], '2026-11-02');
  assert.equal(calls[0][2], calls[1][2], 'retry reuses the same canonical mutation identity');
  await assert.rejects(f.request('/target-date', 'PATCH', { targetDate: '2026-11-03', expectedVersion: 1 }), e => e.code === 'DRAFT_CONVERTED');
  const other = fixture();
  await other.request('/target-date', 'PATCH', { targetDate: '2026-11-02', expectedVersion: 0 });
  other.convert(); other.deps.promoteTargetDate = async () => 'kept-existing';
  await other.service.reconcile({ orderId: other.draft.order.id });
  assert.equal((await other.service.detail(other.draft.id)).targetDatePromotion, 'kept-existing');
});
test('matching preserves explicit garment identity and refuses duplicate or different artwork', () => {
  const saved = line('draft');
  assert.deepEqual(matchDraftAssignments([saved], [line('order')]).matched.map(item => item.id), ['order']);
  assert.equal(matchDraftAssignments([saved], [line('a'), line('b')]).needsReview, true);
  assert.equal(matchDraftAssignments([saved], [line('order', 'BLACK-M', [{ key: '_designref', value: 'different' }])]).needsReview, true);
  assert.equal(matchDraftAssignments([saved], [{ ...saved, quantity: 20 }], { sameKind: true }).needsReview, false);
});
test('both artwork roles accept original image formats and opaque files up to 50 MB', () => {
  for (const role of ['design', 'mockup']) {
    const cases = [
      ['print.svg', '', 'image/svg+xml'],
      ['photo.jpg', 'image/jpeg', 'image/jpeg'],
      ['scan.TIFF', 'application/octet-stream', 'image/tiff'],
      ['original.rare', 'image/vnd.example-raster', 'image/vnd.example-raster'],
      ['unknown.rare', '', 'application/octet-stream'],
    ];
    for (const [filename, type, contentType] of cases) {
      const file = new File(['original'], filename, { type });
      assert.deepEqual(draftUploadMetadata(file, role, 'other'), {
        filename, contentType, role, placement: 'other', previewKind: '',
      });
    }
  }
  const atLimit = { name: 'image.avif', type: 'image/avif', size: MAX_ARTWORK_BYTES, arrayBuffer() {} };
  assert.equal(draftUploadMetadata(atLimit, 'design', 'left-chest').contentType, 'image/avif');
  assert.throws(() => draftUploadMetadata({ ...atLimit, size: MAX_ARTWORK_BYTES + 1 }, 'mockup', 'front'), /50 MB/);
  assert.throws(() => draftUploadMetadata(new File([], 'print.svg'), 'design', 'front'), /50 MB/);
  assert.throws(() => draftUploadMetadata(new File(['x'], 'print.png'), 'design', 'bottom'), /placement/);
});
test('uploads remain private, retries reuse bytes, and assignment revisions prevent stale writes', async () => {
  const f = fixture();
  const first = await f.upload(); const asset = first.artwork[0];
  assert.equal(f.objects.size, 1);
  assert.deepEqual(asset.lineItemIds, ['draft-m', 'draft-l']);
  assert.equal(JSON.stringify(first).includes('object_key'), false);
  assert.equal(JSON.stringify(first).includes('drafts/42/'), false);
  const retry = await f.upload(); assert.equal(retry.artwork[0].assetId, asset.assetId); assert.equal(f.objects.size, 1);
  const updated = await f.request(`/assets/${asset.assetId}`, 'PATCH', { revision: 1, placement: 'left-chest', lineItemIds: ['draft-m'] });
  assert.equal(updated.artwork[0].revision, 2);
  await assert.rejects(f.request(`/assets/${asset.assetId}`, 'PATCH', { revision: 1, placement: 'back', lineItemIds: ['draft-l'] }), /another device/);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM order_projection').get().count, 0, 'draft preparation cannot enroll production');
});
test('conversion reuses private blobs and preserves selected items exactly once without production enrollment', async () => {
  const f = fixture(); const first = await f.upload(); f.convert();
  const result = await f.request(); await f.request();
  assert.equal(result.editable, false); assert.equal(result.financialStatus, 'PENDING');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM asset_manifests').get().count, 1);
  const links = f.sqlite.prepare('SELECT * FROM asset_manifest_links ORDER BY line_item_id').all();
  assert.deepEqual(links.map(link => link.line_item_id), ['order-0', 'order-1']);
  assert.equal(links[0].origin_draft_gid, f.draft.id);
  assert.equal(links[0].assignment_status, 'assigned');
  assert.equal(f.objects.size, 1); assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM order_projection').get().count, 0);
  await assert.rejects(f.upload(['order-0']), /became an order/);
  assert.equal(first.artwork[0].assetId, f.sqlite.prepare('SELECT id FROM asset_manifests').get().id);
});
test('changed or ambiguous order items retain files with a visible review state; reassignment repairs links', async () => {
  const f = fixture(); const first = await f.upload(['draft-m']);
  f.convert([line('order-a'), line('order-b')]);
  let result = await f.request(); assert.equal(result.assignmentReview, true);
  assert.equal(f.sqlite.prepare('SELECT line_item_id FROM asset_manifest_links').get().line_item_id, '');
  result = await f.request(`/assets/${first.artwork[0].assetId}`, 'PATCH', { revision: 1, placement: 'left-sleeve', lineItemIds: ['order-b'] });
  assert.equal(result.assignmentReview, false);
  const link = f.sqlite.prepare('SELECT * FROM asset_manifest_links').get();
  assert.equal(link.line_item_id, 'order-b'); assert.equal(link.placement, 'left-sleeve');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM asset_manifest_links').get().count, 1);
});
test('Shopify item edits surface reassignment, deleted drafts retain private bytes, removed assets do not revive', async () => {
  const f = fixture(); const first = await f.upload(['draft-m']);
  f.draft.lineItems.nodes[0].sku = 'NEW-SKU';
  assert.equal((await f.request()).assignmentReview, true);
  await f.request(`/assets/${first.artwork[0].assetId}`, 'DELETE', { revision: 1 });
  const retry = await f.upload(['draft-l']); assert.equal(retry.artwork.length, 0);
  f.convert(); await f.request();
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM asset_manifests').get().count, 0);
  await f.service.deleted(f.draft.id); assert.equal(f.objects.size, 1);
});
test('conversion during the R2 upload is recovered before returning; reconciliation repairs missed webhooks', async () => {
  const f = fixture(); const put = f.env.R2_BUCKET.put;
  f.env.R2_BUCKET.put = async (...args) => { await put(...args); f.convert(); };
  const result = await f.upload(); assert.equal(result.orderId, 'gid://shopify/Order/84');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM asset_manifest_links').get().count, 2);
  const g = fixture(); await g.upload(); g.convert(); await g.service.reconcile();
  assert.equal(g.sqlite.prepare('SELECT converted_order_gid FROM draft_artwork').get().converted_order_gid, 'gid://shopify/Order/84');
});
test('pagination/filter state uses Shopify and scope-disabled service fails explicitly', async () => {
  const f = fixture(); const list = await f.service.list({ status: 'invoice', after: 'page-1', query: 'D42' });
  assert.equal(list.nextCursor, 'next-page');
  assert.equal(f.calls[0].variables.after, 'page-1'); assert.match(f.calls[0].variables.query, /status:invoice_sent/);
  f.env.DRAFT_ORDERS_ENABLED = '0';
  await assert.rejects(f.request(), /approve Shopify draft order access/);
});

test('a conversion that wins the removal race retains purchased artwork', async () => {
  const f = fixture(); const asset = (await f.upload()).artwork[0];
  const prepare = f.db.prepare;
  f.db.prepare = sql => {
    const statement = prepare(sql);
    if (!sql.startsWith('UPDATE draft_artwork SET items_json')) return statement;
    const bind = statement.bind;
    statement.bind = (...values) => {
      const bound = bind(...values), run = bound.run;
      bound.run = async () => {
        f.db.prepare = prepare; f.convert(); await f.service.detail(f.draft.id);
        return run();
      };
      return bound;
    };
    return statement;
  };
  await assert.rejects(f.request(`/assets/${asset.assetId}`, 'DELETE', { revision: 1 }), /changed/);
  assert.equal(f.sqlite.prepare('SELECT state FROM draft_artwork').get().state, 'active');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM asset_manifest_links').get().count, 2);
});
test('paid-order-first reconciliation finds a prepared recent conversion', async () => {
  const f = fixture(); await f.upload(); f.convert();
  await f.service.reconcile({ orderId: f.draft.order.id });
  assert.equal(f.sqlite.prepare('SELECT converted_order_gid FROM draft_artwork').get().converted_order_gid, f.draft.order.id);
  assert.equal(f.calls.filter(call => call.operation === 'PrintMODrafts').length, 1);
});
test('Worker authenticates draft routes, verifies draft webhooks, retries failures and keeps private SVG tickets isolated', async () => {
  const source = readFileSync(new URL('./worker.js', import.meta.url), 'utf8').replace(/from '(\.\/[^']+\.mjs)'/g, (_, file) => 'from ' + JSON.stringify(new URL(file, import.meta.url).href))
    .replace("'./studio-checkout.mjs'", JSON.stringify(new URL('./studio-checkout.mjs', import.meta.url).href))
    .replace("'./storefront-reports.mjs'", JSON.stringify(new URL('./storefront-reports.mjs', import.meta.url).href))
    .replace("'./draft-orders.mjs'", JSON.stringify(new URL('./draft-orders.mjs', import.meta.url).href))
    .replace("'./garment-costs.mjs'", JSON.stringify(new URL('./garment-costs.mjs', import.meta.url).href))
    .replace("'./production-run.mjs'", JSON.stringify(new URL('./production-run.mjs', import.meta.url).href))
    .replace("'./prepared-order-drafts.mjs'", JSON.stringify(new URL('./prepared-order-drafts.mjs', import.meta.url).href))
    .replace("'./supplier-submission.mjs'", JSON.stringify(new URL('./supplier-submission.mjs', import.meta.url).href));
  const { default: worker } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const f = fixture(); const secret = 'draft-fixture-secret';
  Object.assign(f.env, { SHOPIFY_API_KEY: 'draft-fixture-app', SHOPIFY_API_SECRET: secret,
    SHOPIFY_SHOP_DOMAIN: 'test.myshopify.com', PARTNER_USER_IDS: 'operator', ORDER_SYNC_COORDINATOR: {
      idFromName: shop => shop, get: () => ({ fetch: async request => {
        const input = await request.json(); return Response.json(await f.deps.graphql(f.env, input.query, input.variables, input.operationName));
      } })
    } });
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const signingInput = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ aud: f.env.SHOPIFY_API_KEY, sub: 'operator',
    dest: 'https://test.myshopify.com', iss: 'https://test.myshopify.com/admin', exp: Math.floor(Date.now() / 1000) + 60 })}`;
  const token = `${signingInput}.${createHmac('sha256', secret).update(signingInput).digest('base64url')}`;
  const path = `https://worker.test/order-manager/v1/drafts/${encodeURIComponent(f.draft.id)}`;
  const headers = { Authorization: `Bearer ${token}` };
  assert.equal((await worker.fetch(new Request(path), f.env)).status, 401);
  assert.equal((await worker.fetch(new Request(path, { headers }), f.env)).status, 200);
  const activity = 'https://worker.test/order-manager/storage/checkout-exports?after=2026-11-18T00%3A00%3A00.000Z&before=2026-11-22T00%3A00%3A00.000Z';
  assert.equal((await worker.fetch(new Request(activity), f.env)).status, 401);
  const activityResponse = await worker.fetch(new Request(activity, { headers }), f.env);
  assert.equal(activityResponse.status, 200);
  assert.deepEqual(await activityResponse.json(), { items: [], hasMore: false, cursor: null });
  const asset = (await f.upload()).artwork[0];
  const ticketPath = `https://worker.test/order-manager/v1/assets/${asset.assetId}/read-ticket`;
  assert.equal((await worker.fetch(new Request(ticketPath, { method: 'POST' }), f.env)).status, 401);
  const ticket = await (await worker.fetch(new Request(ticketPath, { method: 'POST', headers }), f.env)).json();
  const namedUrl = new URL(ticket.url, 'https://worker.test');
  assert.equal(namedUrl.pathname, '/order-manager/v1/assets/' + encodeURIComponent(asset.assetId) + '/read/' + encodeURIComponent(asset.name));
  const legacyUrl = new URL(namedUrl);
  legacyUrl.pathname = legacyUrl.pathname.slice(0, legacyUrl.pathname.lastIndexOf('/'));
  const read = await worker.fetch(new Request(legacyUrl), f.env);
  assert.equal(read.status, 200); assert.match(read.headers.get('Content-Security-Policy'), /sandbox/);
  assert.equal(read.headers.get('X-Content-Type-Options'), 'nosniff');
  const named = await worker.fetch(new Request(namedUrl), f.env);
  assert.equal(named.status, 200);
  assert.equal(named.headers.get('Content-Disposition'), 'inline; filename="' + asset.name + '"; filename*=UTF-8\'\'' + encodeURIComponent(asset.name));
  assert.match(named.headers.get('Content-Security-Policy'), /sandbox/);
  assert.deepEqual(await named.arrayBuffer(), await read.arrayBuffer());
  const wrongName = new URL(namedUrl);
  wrongName.pathname = wrongName.pathname.replace(/[^/]+$/, 'other.svg');
  assert.equal((await worker.fetch(new Request(wrongName), f.env)).status, 404);
  const wrongAsset = new URL(namedUrl);
  wrongAsset.pathname = wrongAsset.pathname.replace(asset.assetId, 'another-asset');
  assert.equal((await worker.fetch(new Request(wrongAsset), f.env)).status, 401);
  const expiredUrl = new URL(namedUrl);
  const expiredPayload = encode({ assetId: asset.assetId, exp: Math.floor(Date.now() / 1000) - 1 });
  expiredUrl.searchParams.set('ticket', expiredPayload + '.' + createHmac('sha256', secret).update(expiredPayload).digest('base64url'));
  assert.equal((await worker.fetch(new Request(expiredUrl), f.env)).status, 401);
  namedUrl.search = '';
  assert.equal((await worker.fetch(new Request(namedUrl), f.env)).status, 401);
  assert.equal((await worker.fetch(new Request(`https://worker.test/order-manager/v1/assets/${asset.assetId}/read`), f.env)).status, 401);
  const body = JSON.stringify({ id: 42, admin_graphql_api_id: f.draft.id, updated_at: f.draft.updatedAt });
  const webhook = (id, signature = createHmac('sha256', secret).update(body).digest('base64')) => new Request('https://worker.test/order-manager/v1/webhooks/shopify', {
    method: 'POST', body, headers: { 'X-Shopify-Hmac-Sha256': signature, 'X-Shopify-Shop-Domain': 'test.myshopify.com',
      'X-Shopify-Topic': 'draft_orders/update', 'X-Shopify-Webhook-Id': id }
  });
  assert.equal((await worker.fetch(webhook('invalid', 'bad'), f.env)).status, 401);
  const graph = f.deps.graphql;
  f.deps.graphql = async () => ({ errors: [{ extensions: { code: 'ACCESS_DENIED' } }] });
  assert.equal((await worker.fetch(webhook('retry'), f.env)).status, 403);
  f.deps.graphql = graph;
  assert.equal((await worker.fetch(webhook('retry'), f.env)).status, 200);
  const calls = f.calls.length;
  assert.equal((await (await worker.fetch(webhook('retry'), f.env)).json()).duplicate, true);
  assert.equal(f.calls.length, calls);
  assert.equal(f.sqlite.prepare("SELECT order_gid, state FROM webhook_receipts WHERE webhook_id = 'retry'").get().order_gid, null);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM order_projection').get().count, 0);
});

test('Worker MCP and binary upload keep original artwork and links through draft conversion', async t => {
  const { default: worker } = await import('./worker.js');
  const f = fixture();
  const origin = 'https://worker.test', shop = 'test.myshopify.com', secret = 'agent-fixture-secret';
  f.draft.status = 'INVOICE_SENT';
  f.draft.invoiceSentAt = f.draft.updatedAt;
  f.draft.lineItems.nodes = [
    { ...line('draft-m', 'ROYAL-XL'), title: 'Royal hoodie', variantTitle: 'Royal / XL' },
    { ...line('draft-l', 'HAT-BLACK'), title: 'Black trucker hat', variantTitle: 'Black' },
    { ...line('print-charge', 'DTF'), title: 'DTF Print' },
  ];
  const draft = { shop, kind: 'draft', gid: f.draft.id };
  const order = { shop, kind: 'order', gid: 'gid://shopify/Order/84' };
  const paidLine = 'gid://shopify/LineItem/99';
  const ownerToken = 'pmo_' + Buffer.alloc(32, 38).toString('base64url');
  const ownerRole = { grantId: 'shop-artwork-owner', shop, paidMockupWrite: true };
  const mockupOnlyToken = 'pmo_' + Buffer.alloc(32, 19).toString('base64url');
  const automaticToken = 'pmo_' + Buffer.alloc(32, 25).toString('base64url');
  const adminSource = { appId: '1830279', appTitle: 'Shopify Web', author: 'Fixture Staff', attributeToUser: true };
  f.draft.creationEvents = [{ __typename: 'BasicEvent', action: 'create', subjectId: f.draft.id,
    attributeToApp: true, attributeToUser: true, createdAt: f.draft.createdAt, author: adminSource.author,
    appTitle: adminSource.appTitle, arguments: ['api_client_id', 1830279] }];
  const token = `pmo_${Buffer.alloc(32, 7).toString('base64url')}`;
  const readerToken = `pmo_${Buffer.alloc(32, 12).toString('base64url')}`;
  const grant = (id, value, records) => ({
    id, shop, records, tokenSha256: createHash('sha256').update(value).digest('hex'),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  Object.assign(f.env, {
    SHOPIFY_API_KEY: 'draft-fixture-app', SHOPIFY_API_SECRET: secret, SHOPIFY_SHOP_DOMAIN: shop,
    PARTNER_USER_IDS: 'operator', ORDER_AGENT_ORIGIN: origin,
    ORDER_AGENT_SHOP_ARTWORK_ROLE: JSON.stringify(ownerRole),
    ORDER_AGENT_GRANTS: JSON.stringify([
      grant(ownerRole.grantId, ownerToken, []),
      grant('operator', token, [
        { ...draft, scopes: ['status:read', 'assets:read', 'mockup:write', 'printfile:read', 'printfile:write'] },
        { ...order, scopes: ['status:read', 'assets:read', 'printfile:read', 'order_mockup:write'], mockupLineItemIds: [paidLine] },
      ]),
      grant('reader', readerToken, [{ ...draft, scopes: ['status:read'] }]),
      grant('mockup-only', mockupOnlyToken, [{ ...draft, scopes: ['mockup:write'] }]),
      { ...grant('automatic', automaticToken, []), automaticDrafts: {
        createdAtOrAfter: f.draft.createdAt, sources: [adminSource],
      } },
    ]),
    ORDER_SYNC_COORDINATOR: {
      idFromName: key => key, get: () => ({ fetch: async request => {
        const input = await request.json();
        return Response.json(await f.deps.graphql(f.env, input.query, input.variables, input.operationName));
      } }),
    },
  });
  const route = origin + '/order-manager/agent/v1/mcp';
  const rpc = (method, params = {}, access = token) => worker.fetch(new Request(route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      ...(access ? { Authorization: `Bearer ${access}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), f.env, {});
  async function mcp(name, args, access = token) {
    const response = await rpc('tools/call', { name, arguments: args }, access);
    assert.equal(response.status, 200);
    const { result, error } = await response.json();
    assert.ifError(error);
    return result;
  }
  async function tool(name, args) {
    const result = await mcp(name, args, ownerToken);
    assert(!result.isError, JSON.stringify(result.structuredContent));
    return result.structuredContent;
  }
  assert.equal((await rpc('tools/list', {}, null)).status, 401);
  const readerTools = await (await rpc('tools/list', {}, readerToken)).json();
  assert.deepEqual(readerTools.result.tools.map(entry => entry.name), ['read_status']);
  assert.equal((await mcp('read_status', { record: { ...draft, gid: order.gid } })).structuredContent.code, 'INVALID_REFERENCE');
  assert.equal((await mcp('read_status', { record: { ...draft, shop: 'other.myshopify.com' } })).structuredContent.code, 'RECORD_NOT_AVAILABLE');
  assert.equal((await mcp('list_assets', { record: { ...draft, gid: 'gid://shopify/DraftOrder/43' } })).structuredContent.code, 'RECORD_NOT_AVAILABLE');
  assert.equal(f.calls.length, 0);
  const automaticTools = await (await rpc('tools/list', {}, automaticToken)).json();
  assert.deepEqual(automaticTools.result.tools.map(entry => entry.name), ['read_status', 'list_assets', 'attach_mockup', 'replace_mockup']);
  const automaticStatus = await mcp('read_status', { record: draft, includeGarments: true }, automaticToken);
  assert.equal(automaticStatus.structuredContent.state, 'INVOICE_SENT');
  assert.deepEqual((await mcp('list_assets', { record: draft }, automaticToken)).structuredContent.assets, []);
  assert.equal((await mcp('list_assets', { record: draft, includePrintFiles: true }, automaticToken)).structuredContent.code, 'RECORD_NOT_AVAILABLE');
  const currentEvent = f.draft.creationEvents[0];
  f.draft.creationEvents = [{ ...currentEvent, arguments: ['api_client_id', 7] }];
  assert.equal((await mcp('read_status', { record: draft }, automaticToken)).structuredContent.code, 'RECORD_NOT_AVAILABLE');
  f.draft.creationEvents = [currentEvent];
  const ownerTools = async () => (await (await rpc('tools/list', {}, ownerToken)).json()).result.tools.map(entry => entry.name);
  assert.deepEqual(await ownerTools(), ['read_status', 'list_assets', 'preview_mockup', 'attach_order_mockup',
    'attach_mockup', 'replace_mockup', 'attach_print_file', 'replace_print_file', 'reassign_artwork']);
  f.env.ORDER_AGENT_SHOP_ARTWORK_ROLE = JSON.stringify({ ...ownerRole, paidMockupWrite: false });
  assert(!((await ownerTools()).includes('attach_order_mockup')));
  f.env.ORDER_AGENT_SHOP_ARTWORK_ROLE = JSON.stringify({ ...ownerRole, shop: 'other.myshopify.com' });
  const wrongRole = await (await rpc('tools/list', {}, ownerToken)).json();
  assert.equal(wrongRole.error.code, -32601);
  f.env.ORDER_AGENT_SHOP_ARTWORK_ROLE = JSON.stringify(ownerRole);
  const policyCalls = f.calls.length;
  assert.equal((await mcp('read_status', { record: { ...draft, shop: 'other.myshopify.com' } }, ownerToken)).structuredContent.code, 'RECORD_NOT_AVAILABLE');
  assert.equal((await mcp('preview_mockup', { record: draft, assetId: 'unused' }, ownerToken)).structuredContent.code, 'INVALID_REFERENCE');
  assert.equal(f.calls.length, policyCalls);

  const sentDraft = { ...f.draft };
  Object.assign(f.draft, { id: 'gid://shopify/DraftOrder/91', status: 'OPEN',
    createdAt: '2026-11-10T00:00:00Z', invoiceSentAt: null, creationEvents: [] });
  const newDraft = { ...draft, gid: f.draft.id };
  assert.equal((await tool('read_status', { record: newDraft })).state, 'OPEN');
  assert.deepEqual((await tool('list_assets', { record: newDraft, includePrintFiles: true })).assets, []);
  Object.assign(f.draft, sentDraft, { createdAt: '2026-07-20T00:00:00Z', creationEvents: [] });
  assert(!f.calls.slice(policyCalls).some(call => call.operation === 'PrintMOAgentDraftCreation'));
  assert.equal((await mcp('read_status', { record: draft }, automaticToken)).structuredContent.code, 'RECORD_NOT_AVAILABLE');
  const count = table => f.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const observed = await tool('read_status', { record: draft, includeGarments: true });
  assert.equal(observed.state, 'INVOICE_SENT');
  assert.equal(observed.productionStatus, 'not_recorded');
  const quote = await tool('read_status', { record: draft, includeGarments: true, includePrintCharges: true });
  assert.equal(quote.invoiceEditEligible, false);
  assert.equal(quote.printCharges[0].id, 'print-charge');
  assert.deepEqual(quote.printCharges[0].linkedGarmentIds, []);
  assert.deepEqual(observed.garments.map(line => line.id), ['draft-m', 'draft-l']);
  assert.equal((await tool('list_assets', { record: draft })).assets.length, 0);
  assert.equal(count('draft_order_projection'), 0);
  assert.equal(f.sqlite.prepare('SELECT updated_at FROM shops').get().updated_at, 'now');

  // Distinct, complete 1 × 1 still PNGs made for the fixture.
  const pngs = [
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQ9LkEAAHRAUD9GJb1AAAAAElFTkSuQmCC',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQEuUCAACeAEK+5Cc4AAAAAElFTkSuQmCC',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPgFFUCAABrAEE6nEEDAAAAAElFTkSuQmCC',
  ];
  const payload = (index, lineItemId, placement) => ({
    record: draft, lineItemIds: [lineItemId], placement, selectionVersion: observed.selectionVersion,
    idempotencyKey: `mockup_fixture_${index}_12345`,
    localPng: { filename: `proof-${index}.png`, dataBase64: pngs[index] },
  });
  const hood = payload(0, 'draft-m', 'other');
  assert.equal((await mcp('attach_mockup', { ...hood, lineItemIds: ['print-charge'] })).structuredContent.code, 'INVALID_MOCKUP_ASSIGNMENT');
  const invalidFile = { ...hood, localPng: { filename: 'fixture.png', dataBase64: 'notpng=' } };
  const invalidUpload = await mcp('attach_mockup', invalidFile, ownerToken);
  assert(invalidUpload.isError && invalidUpload.structuredContent.code !== 'RECORD_NOT_AVAILABLE');
  assert.equal(count('draft_artwork'), 0);
  const hoodie = await tool('attach_mockup', hood);
  const { assetId, replayed } = await tool('attach_mockup', hood);
  assert.equal(assetId, hoodie.assetId);
  assert.equal(replayed, true);
  const tiff = Buffer.from('49492a0008000000090000010300010000000100000001010300010000000100000002010300010000000800000003010300010000000100000006010300010000000100000011010400010000007a000000150103000100000001000000160104000100000001000000170104000100000001000000000000007f', 'hex');
  const { localPng: ignored, ...hatArgs } = payload(2, 'draft-l', 'front');
  const rawRequest = (bytes, access = ownerToken, length = bytes.length) => worker.fetch(new Request(
    origin + '/order-manager/agent/v1/upload', { method: 'POST', body: bytes, headers: {
      'Content-Type': 'application/octet-stream', 'Content-Length': String(length),
      'X-Order-Agent-Request': Buffer.from(JSON.stringify({
        name: 'attach_mockup', args: hatArgs, filename: 'hat-proof.tiff',
      })).toString('base64url'),
      ...(access ? { Authorization: 'Bearer ' + access } : {}),
    } }), f.env, {});
  assert.equal((await rawRequest(tiff, null)).status, 401);
  assert.equal((await rawRequest(tiff, ownerToken, MAX_ARTWORK_BYTES + 1)).status, 413);
  const raw = await rawRequest(tiff);
  assert.equal(raw.status, 200);
  const originalHat = await raw.json();
  assert.equal(originalHat.contentType, 'image/tiff');
  assert.equal(originalHat.sha256, createHash('sha256').update(tiff).digest('hex'));
  assert.equal((await (await rawRequest(tiff)).json()).assetId, originalHat.assetId);
  const hats = [await tool('attach_mockup', payload(1, 'draft-l', 'front')), originalHat];
  assert.notEqual(hats[0].assetId, hats[1].assetId);
  assert.equal(count('draft_artwork_events'), 3);
  assert.equal(count('draft_order_projection'), 0);
  assert.equal(count('order_projection'), 0);
  assert.equal(count('draft_preparation'), 0);
  assert.equal(count('production_events'), 0);
  const before = await tool('list_assets', { record: draft });
  assert.equal(before.assets.length, 3);
  assert(!JSON.stringify(before).includes('/read?ticket='));

  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const signingInput = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    aud: f.env.SHOPIFY_API_KEY, sub: 'operator', dest: `https://${shop}`,
    iss: `https://${shop}/admin`, exp: Math.floor(Date.now() / 1000) + 60,
  })}`;
  const headers = { Authorization: `Bearer ${signingInput}.${createHmac('sha256', secret).update(signingInput).digest('base64url')}` };
  const displayUrl = origin + '/order-manager/v1/drafts/' + encodeURIComponent(draft.gid);
  const display = await (await worker.fetch(new Request(displayUrl, { headers }), f.env)).json();
  assert.equal(display.artwork.length, 3);
  assert.equal(display.artwork.find(asset => asset.assetId === hoodie.assetId).placement, 'other');
  const ticketUrl = `${origin}/order-manager/v1/assets/${hoodie.assetId}/read-ticket`;
  assert.equal((await worker.fetch(new Request(ticketUrl, { method: 'POST' }), f.env)).status, 401);
  const ticket = await (await worker.fetch(new Request(ticketUrl, { headers, method: 'POST' }), f.env)).json();
  const preview = await worker.fetch(new Request(new URL(ticket.url, origin)), f.env);
  assert.equal(preview.headers.get('Content-Type'), 'image/png');
  assert.equal(Buffer.from(await preview.arrayBuffer()).toString('base64'), pngs[0]);

  const discovered = await (await rpc('tools/list')).json();
  const swapTool = discovered.result.tools.find(entry => entry.name === 'replace_mockup');
  assert.equal(swapTool.annotations.destructiveHint, true);
  assert.deepEqual(swapTool._meta['openai/fileParams'], ['file']);
  const oldHat = before.assets.find(asset => asset.assetId === hats[0].assetId);
  const swap = { ...payload(1, 'draft-l', 'front'), assetId: oldHat.assetId, assetRevision: oldHat.revision,
    idempotencyKey: 'hat_revision_fixture_12345', localPng: { filename: 'hat-revised.png', dataBase64: pngs[0] } };
  assert.equal((await mcp('replace_mockup', { ...swap, assetRevision: oldHat.revision + 1 }, ownerToken)).structuredContent.code, 'VERSION_CONFLICT');
  assert.equal((await tool('list_assets', { record: draft })).assets.length, 3);
  const revised = await tool('replace_mockup', swap);
  assert.equal(revised.replacedAssetId, oldHat.assetId);
  assert.notEqual(revised.assetId, oldHat.assetId);
  assert.deepEqual(revised.lineItemIds, ['draft-l']);
  assert.equal((await mcp('replace_mockup', swap, ownerToken)).structuredContent.replayed, true);
  const conflict = await mcp('replace_mockup', { ...swap, assetId: hats[1].assetId }, ownerToken);
  assert.equal(conflict.structuredContent.code, 'IDEMPOTENCY_CONFLICT');
  const gallery = await (await worker.fetch(new Request(displayUrl, { headers }), f.env)).json();
  assert.deepEqual(new Set(gallery.artwork.map(asset => asset.assetId)), new Set([hoodie.assetId, revised.assetId, hats[1].assetId]));
  const revisedTicket = await (await worker.fetch(new Request(
    origin + '/order-manager/v1/assets/' + revised.assetId + '/read-ticket', { headers, method: 'POST' }), f.env)).json();
  const revisedPreview = await worker.fetch(new Request(new URL(revisedTicket.url, origin)), f.env);
  assert.equal(Buffer.from(await revisedPreview.arrayBuffer()).toString('base64'), pngs[0]);

  f.draft.lineItems.nodes[0].id = 'draft-m-rekeyed';
  f.draft.updatedAt = '2026-09-30T12:00:00Z';
  const edited = await tool('read_status', { record: draft, includeGarments: true });
  const orphan = (await tool('list_assets', { record: draft })).assets.find(asset => asset.assetId === hoodie.assetId);
  assert.equal(orphan.needsReassignment, true);
  assert.equal(orphan.priorAssignment.garments[0].id, 'draft-m');
  const repair = { record: draft, assetId: hoodie.assetId, assetRevision: orphan.revision, role: 'mockup',
    lineItemIds: ['draft-m-rekeyed'], selectionVersion: edited.selectionVersion };
  const fixed = await tool('reassign_artwork', repair);
  assert.deepEqual(fixed.lineItemIds, ['draft-m-rekeyed']);
  assert.equal(fixed.placement, 'other');
  assert.equal((await tool('reassign_artwork', repair)).revision, fixed.revision);
  const checked = (await tool('list_assets', { record: draft })).assets.find(asset => asset.assetId === hoodie.assetId);
  assert.equal(checked.sha256, hoodie.sha256);
  assert.equal(checked.needsReassignment, false);
  assert.deepEqual(checked.links, [{ lineItemId: 'draft-m-rekeyed', placement: 'other' }]);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2"/></svg>';
  const privateFileUrl = 'https://sdmntprsouthcentralus.oaiusercontent.com/fixture/print-back.svg';
  const rawSigned = 'https://oaisdmntprcentralus.blob.core.windows.net/fixture/print-back.svg';
  const params = new URLSearchParams({ sp: 'r', sr: 'b', sig: 'fixture-signature',
    se: new Date(Date.now() + 60_000).toISOString() });
  const signedUrl = rawSigned + '?' + params;
  const originalPrint = { ...payload(2, 'draft-m-rekeyed', 'back'), selectionVersion: edited.selectionVersion,
    idempotencyKey: 'back_print_fixture_12345', localPng: { filename: 'print-back.png', dataBase64: pngs[2] } };
  const oldPrint = await tool('attach_print_file', originalPrint);
  const secondPrint = await tool('attach_print_file', { ...originalPrint, placement: 'front',
    idempotencyKey: 'front_print_fixture_12345' });
  const originalAssets = (await tool('list_assets', { record: draft, includePrintFiles: true })).assets;
  const originalRevision = originalAssets.find(asset => asset.assetId === oldPrint.assetId).revision;
  const { localPng: unused, ...printArgs } = originalPrint;
  const replacement = { ...printArgs, idempotencyKey: 'replace_print_fixture_12345', assetId: oldPrint.assetId,
    assetRevision: originalRevision, file: { file_id: 'fixture-svg', file_name: 'print-back.svg',
      mime_type: 'application/octet-stream', download_url: privateFileUrl } };
  const restrictedTools = await (await rpc('tools/list', {}, mockupOnlyToken)).json();
  assert(!restrictedTools.result.tools.some(entry => ['attach_print_file', 'replace_print_file'].includes(entry.name)));
  const rejectedSource = await mcp('replace_print_file', { ...replacement,
    file: { ...replacement.file, download_url: rawSigned } }, ownerToken);
  assert.equal(rejectedSource.structuredContent.code, 'UNSUPPORTED_FILE_SOURCE');
  assert.equal(rejectedSource.structuredContent.details.host, 'oaisdmntprcentralus.blob.core.windows.net');
  assert(!JSON.stringify(rejectedSource).includes('print-back.svg'));
  assert.deepEqual((await tool('list_assets', { record: draft, includePrintFiles: true })).assets, originalAssets);
  const mockDownload = t.mock.method(globalThis, 'fetch', async url => {
    if (String(url) === privateFileUrl) return new Response(null, { status: 302, headers: { Location: signedUrl } });
    assert.equal(String(url), signedUrl);
    return new Response(svg, { headers: { 'Content-Type': 'application/octet-stream' } });
  });
  const printFile = await tool('replace_print_file', replacement);
  assert.equal(printFile.replacedAssetId, oldPrint.assetId);
  assert.equal(printFile.role, 'design');
  assert.equal(printFile.contentType, 'image/svg+xml');
  assert.equal(printFile.sha256, createHash('sha256').update(svg).digest('hex'));
  assert.equal((await tool('replace_print_file', replacement)).assetId, printFile.assetId);
  assert.equal((await tool('replace_print_file', replacement)).replayed, true);
  mockDownload.mock.restore();
  const updatedAssets = (await tool('list_assets', { record: draft, includePrintFiles: true })).assets;
  assert.deepEqual(new Set(updatedAssets.map(asset => asset.assetId)),
    new Set([...originalAssets.map(asset => asset.assetId).filter(id => id !== oldPrint.assetId), printFile.assetId]));
  assert.deepEqual(updatedAssets.find(asset => asset.assetId === secondPrint.assetId),
    originalAssets.find(asset => asset.assetId === secondPrint.assetId));
  assert.equal((await tool('list_assets', { record: draft })).assets.length, 3);
  const withPrint = await tool('list_assets', { record: draft, includePrintFiles: true });
  const listed = withPrint.assets.find(asset => asset.assetId === printFile.assetId);
  assert.equal(listed.role, 'design');
  assert.deepEqual(listed.links, [{ lineItemId: 'draft-m-rekeyed', placement: 'back' }]);
  assert.equal((await mcp('reassign_artwork', { ...repair, assetRevision: listed.revision, role: 'design',
    assetId: printFile.assetId }, mockupOnlyToken)).structuredContent.code, 'RECORD_NOT_AVAILABLE');

  const purchasedLines = f.draft.lineItems.nodes.map((item, index) => ({ ...item, id: 'gid://shopify/LineItem/' + (10 + index) }));
  f.convert(purchasedLines);
  f.draft.updatedAt = '2026-10-01T00:00:00Z';
  const body = JSON.stringify({ id: 42, admin_graphql_api_id: draft.gid, updated_at: f.draft.updatedAt });
  const webhook = await worker.fetch(new Request(origin + '/order-manager/v1/webhooks/shopify', {
    method: 'POST', body, headers: {
      'X-Shopify-Hmac-Sha256': createHmac('sha256', secret).update(body).digest('base64'),
      'X-Shopify-Shop-Domain': shop, 'X-Shopify-Topic': 'draft_orders/update', 'X-Shopify-Webhook-Id': 'agent-conversion',
    },
  }), f.env);
  assert.equal(webhook.status, 200);
  assert.equal((await mcp('read_status', { record: draft }, automaticToken)).structuredContent.code, 'RECORD_NOT_AVAILABLE');
  assert.equal((await mcp('replace_mockup', swap, automaticToken)).structuredContent.code, 'RECORD_NOT_AVAILABLE');
  assert.equal((await mcp('list_assets', { record: order }, automaticToken)).structuredContent.code, 'RECORD_NOT_AVAILABLE');
  const converted = await tool('read_status', { record: draft, includeGarments: true });
  assert.equal(converted.orderId, order.gid);
  assert.equal(converted.attachable, false);
  const convertedAssets = await tool('list_assets', { record: draft, includePrintFiles: true });
  assert.deepEqual(convertedAssets.assets.find(asset => asset.assetId === printFile.assetId).links,
    [{ lineItemId: purchasedLines[0].id, placement: 'back' }]);
  const pending = await tool('read_status', { record: order });
  assert.equal(pending.financialStatus, 'PENDING');
  assert.equal(pending.productionStatus, 'not_recorded');
  const transferred = await tool('list_assets', { record: order });
  assert.deepEqual(Object.fromEntries(transferred.assets.map(asset => [asset.assetId, asset.links[0]?.lineItemId])), {
    [hoodie.assetId]: 'gid://shopify/LineItem/10', [revised.assetId]: 'gid://shopify/LineItem/11', [hats[1].assetId]: 'gid://shopify/LineItem/11',
  });
  const closed = await mcp('attach_mockup', { ...hood, idempotencyKey: 'other_attachment_12345' }, ownerToken);
  assert.equal(closed.structuredContent.code, 'DRAFT_CONVERTED');
  assert.equal(closed.structuredContent.details.draft.orderId, order.gid);
  const orderWithPrint = await tool('list_assets', { record: order, includePrintFiles: true });
  assert.equal(orderWithPrint.assets.find(asset => asset.assetId === printFile.assetId).links[0].lineItemId, 'gid://shopify/LineItem/10');

  const pendingLine = line('gid://shopify/LineItem/98', 'ROYAL-L');
  f.setOrderItems([...purchasedLines, pendingLine]);
  const pendingSelection = await tool('list_assets', { record: order });
  const pendingUpload = { record: order, lineItemIds: [pendingLine.id], placement: 'front',
    selectionVersion: pendingSelection.selectionVersion, idempotencyKey: 'pending_mockup_fixture', localPng: hood.localPng };
  const pendingProof = await tool('attach_order_mockup', pendingUpload);
  assert.equal(pendingProof.order.financialStatus, 'PENDING');
  assert.deepEqual((await tool('list_assets', { record: order })).assets.find(asset => asset.assetId === pendingProof.assetId).links,
    [{ lineItemId: pendingLine.id, placement: 'front' }]);
  f.draft.order.displayFinancialStatus = 'PAID';
  f.setOrderItems([...purchasedLines, pendingLine, { ...line(paidLine, 'LODEN-112FPC'), title: 'Trucker cap', variantTitle: 'Loden' }]);
  const manualKey = 'manual-order-assets/orders/1084/mockups/manual-proof.png';
  const manualPng = Buffer.from(pngs[1], 'base64');
  f.env.PREVIEWS = { async get(key) {
    if (key === manualKey) return { size: manualPng.length, arrayBuffer: async () => manualPng };
    if (key !== 'manual-order-assets/orders/1084/manifest.json') return null;
    return { text: async () => JSON.stringify({ orderNumber: '1084', assets: [
      { id: 'manual-proof', key: manualKey, role: 'mockup', filename: 'image.png', contentType: 'image/png' },
    ] }) };
  } };
  const withGallery = await tool('list_assets', { record: order });
  assert.deepEqual(withGallery.assets.find(asset => asset.assetId === 'manual-proof').links, []);
  assert.equal(withGallery.garments.find(garment => garment.id === paidLine).coverage, 'unverified');
  assert.equal((await mcp('preview_mockup', { record: order, assetId: 'manual-proof' })).content[1].data, pngs[1]);
  const paidUpload = { record: order, lineItemIds: [paidLine], placement: 'front', selectionVersion: withGallery.selectionVersion,
    idempotencyKey: 'paid_loden_mockup_1234', localPng: { filename: 'loden-proof.png', dataBase64: pngs[2] } };
  assert.equal((await mcp('attach_order_mockup', { ...paidUpload, lineItemIds: [purchasedLines[0].id] })).structuredContent.code, 'RECORD_NOT_AVAILABLE');
  const paidProof = await tool('attach_order_mockup', paidUpload);
  assert.equal((await tool('attach_order_mockup', paidUpload)).assetId, paidProof.assetId);
  const verified = await tool('list_assets', { record: order });
  assert.equal(verified.garments.find(garment => garment.id === paidLine).coverage, 'linked');
  assert.deepEqual(verified.assets.find(asset => asset.assetId === paidProof.assetId).links, [{lineItemId: paidLine, placement: 'front'}]);
  assert.equal((await mcp('preview_mockup', { record: order, assetId: paidProof.assetId })).content[1].data, pngs[2]);
  assert.equal(count('order_projection'), 0);
  assert.equal(count('production_events'), 0);
  await t.test('staff and MCP share independent Shopify order artwork originals and exact links', async () => {
    const standaloneOrder = { shop, kind: 'order', gid: 'gid://shopify/Order/85' };
    const firstLine = 'gid://shopify/LineItem/51';
    const secondLine = 'gid://shopify/LineItem/52';
    f.addOrder({
      id: standaloneOrder.gid, name: '#1085', updatedAt: f.draft.updatedAt,
      displayFinancialStatus: 'PAID', cancelledAt: null,
      lineItems: { nodes: [line(firstLine, 'ROYAL-XL'), line(secondLine, 'BLACK-L')], pageInfo: { hasNextPage: false } },
    });
    const list = () => tool('list_assets', { record: standaloneOrder, includePrintFiles: true });
    const empty = await list();
    assert.deepEqual(empty.assets, []);
    assert.deepEqual(empty.garments.map(item => item.id), [firstLine, secondLine]);

    const firstSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="3" height="3"><rect width="3" height="3"/></svg>';
    const secondSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><circle cx="2" cy="2" r="2"/></svg>';
    const file = (filename, bytes) => ({ filename, contentType: 'image/svg+xml', dataBase64: Buffer.from(bytes).toString('base64') });
    const forOrder = { record: standaloneOrder, selectionVersion: empty.selectionVersion };
    const front = { ...forOrder, lineItemIds: [firstLine], placement: 'front',
      idempotencyKey: 'standalone_front_svg_fixture', localImage: file('front.svg', firstSvg) };
    const back = { ...forOrder, lineItemIds: [secondLine], placement: 'back',
      idempotencyKey: 'standalone_back_svg_fixture', localImage: file('back.svg', secondSvg) };
    f.env.ORDER_AGENT_SHOP_ARTWORK_ROLE = JSON.stringify({ ...ownerRole, paidMockupWrite: false });
    assert.equal((await mcp('attach_print_file', front, ownerToken)).structuredContent.code, 'RECORD_NOT_AVAILABLE');
    assert.deepEqual((await list()).assets, []);
    f.env.ORDER_AGENT_SHOP_ARTWORK_ROLE = JSON.stringify(ownerRole);
    const first = await tool('attach_print_file', front);
    const second = await tool('attach_print_file', back);
    const firstRetry = await tool('attach_print_file', front);
    assert.equal(firstRetry.assetId, first.assetId);
    assert.equal(firstRetry.replayed, true);

    const mockupInput = { ...forOrder, lineItemIds: [firstLine], placement: 'left-chest',
      idempotencyKey: 'standalone_mockup_png_fixture', localPng: hood.localPng };
    const originalMockup = await tool('attach_mockup', mockupInput);
    const before = await list();
    const original = before.assets.find(asset => asset.assetId === first.assetId);
    const unrelated = before.assets.find(asset => asset.assetId === second.assetId);
    assert.deepEqual(original.links, [{ lineItemId: firstLine, placement: 'front' }]);
    assert.deepEqual(unrelated.links, [{ lineItemId: secondLine, placement: 'back' }]);

    const replace = { ...front, assetId: first.assetId, assetRevision: original.revision,
      idempotencyKey: 'standalone_replace_svg_fixture', localImage: file('revised-front.svg', secondSvg) };
    const wrongOrder = { ...replace, record: order, lineItemIds: [paidLine], selectionVersion: withGallery.selectionVersion,
      idempotencyKey: 'standalone_wrong_order_fixture' };
    assert.equal((await mcp('replace_print_file', wrongOrder, ownerToken)).structuredContent.code, 'ASSET_NOT_FOUND');
    const replaced = await tool('replace_print_file', replace);
    assert.equal(replaced.replacedAssetId, first.assetId);
    assert.equal(replaced.sha256, createHash('sha256').update(secondSvg).digest('hex'));
    const replaceRetry = await tool('replace_print_file', replace);
    assert.equal(replaceRetry.assetId, replaced.assetId);
    assert.equal(replaceRetry.replayed, true);

    const afterReplace = await list();
    const revised = afterReplace.assets.find(asset => asset.assetId === replaced.assetId);
    assert.deepEqual(revised.links, original.links);
    const repair = { ...forOrder, assetId: revised.assetId, assetRevision: revised.revision,
      role: 'design', lineItemIds: [secondLine], idempotencyKey: 'standalone_reassign_svg_fixture' };
    const wrongRole = { ...repair, role: 'mockup', idempotencyKey: 'standalone_wrong_role_fixture' };
    assert.equal((await mcp('reassign_artwork', wrongRole, ownerToken)).structuredContent.code, 'ASSET_NOT_FOUND');
    const reassigned = await tool('reassign_artwork', repair);
    assert.equal(reassigned.assetId, revised.assetId);
    assert.equal(reassigned.placement, 'front');
    const repairRetry = await tool('reassign_artwork', repair);
    assert.equal(repairRetry.replayed, true);
    assert.equal(repairRetry.revision, reassigned.revision);
    const moved = await tool('reassign_artwork', {
      ...repair, assetRevision: reassigned.revision, placement: 'right-sleeve', idempotencyKey: 'standalone_move_svg_fixture',
    });
    assert.equal(moved.assetId, revised.assetId);
    assert.equal(moved.placement, 'right-sleeve');

    const revisedMockup = await tool('replace_mockup', { ...mockupInput, assetId: originalMockup.assetId,
      assetRevision: before.assets.find(asset => asset.assetId === originalMockup.assetId).revision,
      idempotencyKey: 'standalone_replace_png_fixture', localPng: { filename: 'changed-proof.png', dataBase64: pngs[1] } });
    const finalAssets = (await list()).assets;
    assert.deepEqual(new Set(finalAssets.map(asset => asset.assetId)), new Set([second.assetId, revised.assetId, revisedMockup.assetId]));
    assert.deepEqual(finalAssets.find(asset => asset.assetId === second.assetId), unrelated);
    const savedSvg = finalAssets.find(asset => asset.assetId === revised.assetId);
    assert.deepEqual(savedSvg.links, [{ lineItemId: secondLine, placement: 'right-sleeve' }]);
    assert.equal(savedSvg.sha256, createHash('sha256').update(secondSvg).digest('hex'));
    assert.equal(savedSvg.contentType, 'image/svg+xml');
    assert.deepEqual(finalAssets.find(asset => asset.assetId === revisedMockup.assetId).links,
      [{ lineItemId: firstLine, placement: 'left-chest' }]);
    assert.equal((await mcp('preview_mockup', { record: standaloneOrder, assetId: revisedMockup.assetId }, ownerToken)).content[1].data, pngs[1]);

    const originalTicket = await worker.fetch(new Request(
      origin + '/order-manager/v1/assets/' + revised.assetId + '/read-ticket', { headers, method: 'POST' }), f.env);
    assert.equal(originalTicket.status, 200);
    const originalFile = await worker.fetch(new Request(new URL((await originalTicket.json()).url, origin)), f.env);
    assert.equal(originalFile.status, 200);
    assert.equal(originalFile.headers.get('Content-Type'), 'image/svg+xml');
    assert.equal(await originalFile.text(), secondSvg);

    assert.equal(count('order_projection'), 0);
    const callsBeforeStaffDetail = f.calls.length;
    const staffUrl = origin + '/order-manager/v1/orders/' + encodeURIComponent(standaloneOrder.gid);
    const staffResponse = await worker.fetch(new Request(staffUrl, { headers }), f.env);
    const staffDetail = await staffResponse.json();
    assert.equal(staffResponse.status, 200, JSON.stringify(staffDetail));
    assert.equal(staffDetail.id, standaloneOrder.gid);
    assert.deepEqual(f.calls.slice(callsBeforeStaffDetail).map(call => call.operation).sort(),
      ['PrintMOOrderDetail', 'PrintMOProductionState']);
    const comparable = rows => rows.map(({ assetId, name, role, lineItemId, placement, byteSize, contentType, sha256 }) =>
      ({ assetId, name, role, lineItemId, placement, byteSize, contentType, sha256 }))
      .sort((left, right) => left.assetId.localeCompare(right.assetId));
    const mcpLinks = finalAssets.flatMap(asset => asset.links.map(link => ({ ...asset, ...link })));
    assert.deepEqual(comparable(staffDetail.production.assets), comparable(mcpLinks));
    assert.equal(count('order_projection'), 1);
    assert.equal(f.sqlite.prepare('SELECT order_gid FROM order_projection').get().order_gid, standaloneOrder.gid);
  });
  assert.equal(count('production_events'), 0);
  const grants = JSON.parse(f.env.ORDER_AGENT_GRANTS);
  grants.find(entry => entry.id === ownerRole.grantId).expiresAt = '2000-01-01T00:00:00Z';
  f.env.ORDER_AGENT_GRANTS = JSON.stringify(grants);
  assert.equal((await rpc('tools/list', {}, ownerToken)).status, 401);
  assert(f.calls.every(call => call.query.startsWith('query ')));
});

test('purchased-order renderer retains every selected garment when deduplicating a shared draft mockup', () => {
  const source = readFileSync(new URL('../renderer.js', import.meta.url), 'utf8');
  const split = source.slice(source.indexOf('function splitOrderAssets(order)'), source.indexOf('function getFirstMockupUrl(order)'));
  const asset = { assetId: 'draft-shared', originDraftId: 'gid://shopify/DraftOrder/42', role: 'mockup', placement: 'front', name: 'mockup.png', url: '' };
  const order = { items: [
    { id: 'order-m', assets: [{ ...asset, lineItemId: 'order-m' }] },
    { id: 'order-l', assets: [{ ...asset, lineItemId: 'order-l' }] },
    { id: 'order-xl', assets: [{ ...asset, assetId: 'draft-chest', role: 'design', placement: 'left-chest', name: 'front.svg', contentType: 'image/svg+xml', lineItemId: 'order-xl' }] },
    { id: 'order-back', assets: [{ ...asset, assetId: 'draft-back', placement: 'back', lineItemId: 'order-back' }] }
  ] };
  const result = runInNewContext(`${split}; splitOrderAssets(order)`, {
    order, getAssetUrlValue: asset => asset.url || '', getAssetDimensionsIn: () => null
  });
  assert.equal(result.mockups.length, 2);
  assert.equal(result.front.length, 0); assert.equal(result.extras[0].placement, 'left-chest');
  assert.deepEqual(Array.from(result.mockups[0].lineItemIds), ['order-m', 'order-l']);
  assert.deepEqual(Array.from(result.mockups[1].lineItemIds), ['order-back']);
});

test('checkout activity indexes only ready Studio files, expires unpaid visibility, and retains the same assets after late payment', async () => {
  const f = fixture(), ready = '2026-11-18T12:00:00.000Z';
  const params = new URLSearchParams({ after: '2026-11-18T00:00:00.000Z', before: '2026-11-22T00:00:00.000Z' });
  const view = (at, search = params) => f.service.studioCheckoutActivity(search, Date.parse(at));
  const first = '2026-11-18T13:00:00.000Z', afterTimer = '2026-11-19T13:00:00.000Z';
  f.draft.lineItems.nodes[0].customAttributes = [{ key: '_preparedItemId', value: 'workspace-1' }];
  await f.upload(['draft-m'], 'design', 'staff_file_123456789');
  await f.upload(['draft-m'], 'design', 'studio_print_123456789', 'studio-checkout');
  await f.upload(['draft-m'], 'mockup', 'studio_proof_123456789', 'studio-checkout');
  assert.equal((await view(first)).items.length, 0);
  await f.service.markStudioCheckoutReady(f.draft.id, ready);
  await f.service.markStudioCheckoutReady(f.draft.id, first);
  const page = await view(first);
  assert.deepEqual(page.items.map(item => item.metadata.role).sort(), ['design', 'mockup']);
  assert(page.items.every(item => item.uploadedAt === ready && item.metadata.workspaceid === 'workspace-1' && !item.metadata.ordergid));
  assert(!JSON.stringify(page).includes('object_key') && !JSON.stringify(page).includes('fixture@example.test'));
  const pagination = new URLSearchParams(params);
  pagination.set('limit', '1');
  const one = await view(first, pagination);
  assert(one.hasMore);
  pagination.set('cursor', one.cursor);
  const two = await view(first, pagination);
  assert.equal(two.hasMore, false);
  assert.deepEqual([one.items[0].id, two.items[0].id], page.items.map(item => item.id));
  assert.equal((await view(afterTimer)).items.length, 0);
  f.env.RETAIN_PREVIEW_HOURS = '48';
  assert.equal((await view(afterTimer)).items.length, 2);
  delete f.env.RETAIN_PREVIEW_HOURS;
  assert.equal(f.objects.size, 3, 'the feed expiry preserves private files for late payment');
  f.convert();
  await f.request();
  assert.equal((await view(afterTimer)).items.length, 0, 'conversion with payment pending does not mark the export purchased');
  f.draft.order.displayFinancialStatus = 'PAID';
  await f.service.reconcile({ orderId: f.draft.order.id });
  const purchased = await view(afterTimer);
  assert.deepEqual(purchased.items.map(item => item.id), page.items.map(item => item.id));
  assert(purchased.items.every(item => item.metadata.ordername === '#1084'));
  for (const item of purchased.items) {
    const manifest = f.sqlite.prepare('SELECT object_key FROM asset_manifests WHERE id = ?').get(item.id);
    assert.equal(manifest.object_key, (await f.service.findAsset(item.id)).object_key);
  }
  await f.service.deleted(f.draft.id);
  assert.equal((await view(afterTimer)).items.length, 2);
  assert.equal(f.objects.size, 3);
});
