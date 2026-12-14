import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { agentPaidOrderVersion, createOrderAgentPaidMockup, readPaidArtworkSnapshot } from './order-agent-paid-mockup.mjs';
import { agentDraftVersion, createDraftOrderService } from './draft-orders.mjs';

const SHOP_ID = 1;
const ORDER_ID = 'gid://shopify/Order/1918';
const GARMENT = 'gid://shopify/LineItem/80';
const PRINT = 'gid://shopify/LineItem/81';
const SECOND_GARMENT = 'gid://shopify/LineItem/82';
const ACTOR = 'agent:paid-test';
const png = name => new File([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0i0AAAAASUVORK5CYII=', 'base64')],
  name || 'loden.png', { type: 'image/png' });

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const migration of readdirSync(new URL('./migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL('./migrations/' + migration, import.meta.url), 'utf8'));
  }
  sqlite.exec("INSERT INTO shops (id, shop_domain, installed_at, created_at, updated_at) VALUES (1, 'shop.test', 'now', 'now', 'now')");
  function statement(sql, values = []) {
    return {
      bind: (...next) => statement(sql, next),
      first: () => sqlite.prepare(sql).get(...values),
      all: () => ({ results: sqlite.prepare(sql).all(...values) }),
      run: () => ({ meta: { changes: sqlite.prepare(sql).run(...values).changes } }),
    };
  }
  const ORDER_DB = { prepare: statement, batch(statements) {
    sqlite.exec('BEGIN');
    try {
      const results = statements.map(statement => statement.run());
      sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  } };
  const order = {
    id: ORDER_ID, updatedAt: '2026-12-06T10:00:00Z', displayFinancialStatus: 'PAID', cancelledAt: null,
    items: [
      { id: GARMENT, title: 'Loden trucker hat', sku: 'HAT', quantity: 1, currentQuantity: 1 },
      { id: PRINT, title: 'DTF printing', sku: 'DTF', quantity: 1, currentQuantity: 1 },
      { id: SECOND_GARMENT, title: 'Black cap', sku: 'HAT', variantTitle: 'Black', quantity: 1, currentQuantity: 1 },
    ],
  };
  const state = { reads: 0, objects: new Map(), afterPut: null, corruptRead: false, nativeChecksums: false, objectReads: 0 };
  const metadata = bytes => ({
    size: bytes.length, checksums: { sha256: Uint8Array.from(createHash('sha256').update(bytes).digest()).buffer },
  });
  const R2_BUCKET = {
    async put(key, bytes, options) {
      assert.equal(options.sha256, createHash('sha256').update(bytes).digest('hex'));
      state.objects.set(key, new Uint8Array(bytes));
      await state.afterPut?.();
      return state.nativeChecksums ? metadata(bytes) : undefined;
    },
    head(key) {
      const bytes = state.objects.get(key);
      return state.nativeChecksums && bytes ? metadata(bytes) : null;
    },
    get(key) {
      state.objectReads++;
      const bytes = state.objects.get(key);
      if (!bytes) return null;
      const saved = state.corruptRead ? bytes.map(byte => byte ^ 1) : bytes;
      return { size: saved.length, arrayBuffer: async () => saved.buffer };
    },
  };
  const service = createOrderAgentPaidMockup({ ORDER_DB, R2_BUCKET }, {
    shop: async () => ({ id: SHOP_ID }),
    readOrderSelection: async id => {
      state.reads++;
      return id === order.id ? structuredClone(order) : null;
    },
    isGarmentLine: line => line.sku === 'HAT',
    safeAssetName: value => String(value).replace(/[^A-Za-z0-9._-]+/g, '_'),
    stableAssetId: value => createHash('sha256').update(value).digest('hex').slice(0, 24),
  });
  async function input(overrides) {
    return { file: png(), lineItemIds: [GARMENT], placement: 'other', expectedVersion: await agentPaidOrderVersion(order),
      idempotencyKey: 'fixture-loden-proof-123456', ...overrides };
  }
  function addStaffAsset(lineId = '', role = 'mockup', side = '', source = '') {
    sqlite.prepare("INSERT INTO asset_manifests (id, shop_id, order_gid, object_key, filename, content_type, byte_size, sha256, state, created_by, created_at, updated_at, role) VALUES ('staff', ?, ?, 'staff-preview', 'staff.png', 'image/png', 1, 'staff-sha', 'active', 'staff', 'now', 'now', ?)")
      .run(SHOP_ID, ORDER_ID, role);
    addStaffLink(lineId, role, side, source);
  }
  function addStaffLink(lineId, role, side, source, placement = '') {
    sqlite.prepare("INSERT INTO asset_manifest_links (asset_id, line_item_id, role, side, source_key, placement, created_at) VALUES ('staff', ?, ?, ?, ?, ?, 'now')")
      .run(lineId, role, side, source, placement);
  }
  return { sqlite, order, state, input, addStaffAsset, addStaffLink, ORDER_DB, R2_BUCKET,
    attach: args => service.attachMockup(ORDER_ID, args, ACTOR),
    attachArtwork: args => service.attachArtwork(ORDER_ID, args, ACTOR),
    reassign: args => service.reassignArtwork(ORDER_ID, args, ACTOR),
    assets: () => readPaidArtworkSnapshot(ORDER_DB, SHOP_ID, ORDER_ID),
  };
}

test('paid mockup commits verified canonical bytes and one exact garment link with an immutable retry receipt', async () => {
  const f = fixture();
  f.addStaffAsset();
  const payload = await f.input();
  const saved = await f.attach(payload);
  assert.equal(f.state.reads, 2);
  assert.deepEqual(saved.lineItemIds, [GARMENT]);
  assert.equal(saved.order.financialStatus, 'PAID');
  assert.equal(saved.replayed, false);
  assert.equal(saved.role, 'mockup');
  assert.equal(saved.placement, 'other');
  assert.equal(saved.sha256, createHash('sha256').update(Buffer.from(await payload.file.arrayBuffer())).digest('hex'));
  const manifest = f.sqlite.prepare('SELECT * FROM asset_manifests WHERE id = ?').get(saved.assetId);
  assert.equal(manifest.created_by, ACTOR);
  assert.equal(manifest.side, null);
  assert.match(manifest.object_key, /\.png$/);
  assert.deepEqual(Array.from(f.state.objects.get(manifest.object_key)), Array.from(new Uint8Array(await payload.file.arrayBuffer())));
  const links = f.sqlite.prepare('SELECT line_item_id, role, side, placement, assignment_status FROM asset_manifest_links WHERE asset_id = ?').all(saved.assetId);
  assert.deepEqual(links.map(link => ({ ...link })), [{ line_item_id: GARMENT, role: 'mockup', side: '', placement: 'other', assignment_status: 'assigned' }]);
  assert.equal('objectKey' in saved, false);
  assert.equal('sourceKey' in saved, false);
  const retry = await f.attach({ ...payload, file: png('renamed.png') });
  assert.equal(retry.assetId, saved.assetId);
  assert.equal(retry.filename, 'loden.png');
  assert.equal(retry.replayed, true);
  assert.equal(f.state.objects.size, 1);
  await assert.rejects(f.attach({ ...payload, placement: 'front' }), { code: 'IDEMPOTENCY_CONFLICT' });
  const alternate = await f.attach({ ...payload, idempotencyKey: 'fixture-explicit-alternative' });
  assert.notEqual(alternate.assetId, saved.assetId);
  assert.deepEqual(alternate.lineItemIds, [GARMENT]);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM production_events').get().count, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM order_projection').get().count, 0);
});

test('paid mockup preserves a non-PNG larger than the old limit and refuses to read files above 50 MiB', async () => {
  const f = fixture();
  f.state.nativeChecksums = true;
  const file = new File([
    '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>',
    Buffer.alloc(10 * 1024 * 1024, 0x20),
  ], 'proof.svg', { type: 'image/svg+xml' });
  const oversized = {
    name: file.name, type: file.type, size: 50 * 1024 * 1024 + 1,
    arrayBuffer() { assert.fail('Oversized files must not be read.'); },
  };
  await assert.rejects(f.attach(await f.input({ file: oversized })), { code: 'INVALID_FILE_SIZE' });
  assert.equal(f.state.objects.size, 0);

  const payload = await f.input({ file });
  const saved = await f.attach(payload);
  const manifest = f.sqlite.prepare('SELECT * FROM asset_manifests WHERE id = ?').get(saved.assetId);
  const bytes = new Uint8Array(await file.arrayBuffer());
  assert.equal(saved.filename, file.name);
  assert.equal(saved.contentType, file.type);
  assert.equal(saved.byteSize, bytes.length);
  assert.equal(saved.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(manifest.content_type, file.type);
  assert.deepEqual(f.state.objects.get(manifest.object_key), bytes);
  const retry = await f.attach({ ...payload, file: new File([bytes], 'renamed.svg', { type: file.type }) });
  assert.equal(retry.assetId, saved.assetId);
  assert.equal(retry.filename, file.name);
  assert.equal(retry.replayed, true);
  assert.equal(f.state.objects.size, 1);
  assert.equal(f.state.objectReads, 0);
});

test('order artwork rejects stale, removed, and print charges and accepts current pending garments', async () => {
  const f = fixture();
  const payload = await f.input();
  await assert.rejects(f.attach({ ...payload, lineItemIds: [PRINT] }), { code: 'INVALID_MOCKUP_ASSIGNMENT' });
  f.order.items[0].currentQuantity = 0;
  await assert.rejects(f.attach(payload), { code: 'ORDER_CHANGED' });
  await assert.rejects(f.attach(await f.input()), { code: 'INVALID_MOCKUP_ASSIGNMENT' });
  assert.equal(f.state.objects.size, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM asset_manifests').get().count, 0);
  f.order.displayFinancialStatus = 'PENDING';
  f.order.items[0].currentQuantity = 1;
  assert.equal((await f.attach(await f.input())).order.financialStatus, 'PENDING');
});

test('changed orders and corrupt bytes cannot activate artwork, and simultaneous staff alternatives survive', async () => {
  const corrupt = fixture();
  corrupt.state.corruptRead = true;
  await assert.rejects(corrupt.attach(await corrupt.input()), { code: 'UPLOAD_UNVERIFIED' });
  assert.equal(corrupt.sqlite.prepare('SELECT COUNT(*) AS count FROM asset_manifests').get().count, 0);
  const edited = fixture();
  edited.state.afterPut = () => { edited.order.items[0].currentQuantity = 0; };
  await assert.rejects(edited.attach(await edited.input()), { code: 'ORDER_CHANGED' });
  assert.equal(edited.sqlite.prepare('SELECT COUNT(*) AS count FROM asset_manifests').get().count, 0);
  const raced = fixture();
  raced.state.afterPut = () => raced.addStaffAsset(GARMENT);
  const saved = await raced.attach(await raced.input());
  assert.deepEqual(raced.sqlite.prepare('SELECT id FROM asset_manifests').all().map(row => row.id).sort(), ['staff', saved.assetId].sort());
});

test('replacing a staff print file can assign standing access but restricted access cannot edit unknown source links', async () => {
  const f = fixture();
  f.addStaffAsset('', 'design', '', 'manual-upload:staff');
  const before = await f.assets();
  assert.equal(before.rows[0].placement, 'other');
  const request = await f.input({ role: 'design', replacement: { assetId: 'staff', revision: before.revisions.get('staff:design') } });
  await assert.rejects(f.attachArtwork({ ...request, allowedLineItemIds: [GARMENT] }), { code: 'RECORD_NOT_AVAILABLE' });
  const saved = await f.attachArtwork(request);
  assert.equal(saved.replacedAssetId, 'staff');
  assert.equal(saved.role, 'design');
  assert.deepEqual(saved.lineItemIds, [GARMENT]);
  assert.equal((await f.attachArtwork(request)).assetId, saved.assetId);
  assert.equal(f.sqlite.prepare("SELECT state FROM asset_manifests WHERE id = 'staff'").get().state, 'deleted');
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS count FROM order_artwork_mutations WHERE action = 'replace'").get().count, 1);
});

test('shared blob replacement changes only the selected role and placement, and reassign verifies the edited group', async () => {
  const f = fixture();
  f.addStaffAsset(GARMENT, 'design', 'front', 'previews/fixture-front');
  f.addStaffLink(SECOND_GARMENT, 'design', 'back', 'previews/fixture-back');
  f.addStaffLink(GARMENT, 'design', '', 'previews/fixture-sleeve', 'left-sleeve');
  f.addStaffLink(GARMENT, 'mockup', 'front', 'previews/fixture-proof');
  const revision = (await f.assets()).revisions.get('staff:design');
  const assign = await f.input({ assetId: 'staff', assetRevision: revision, role: 'design',
    lineItemIds: [GARMENT], placement: undefined, idempotencyKey: 'fixture-shared-reassign' });
  await assert.rejects(f.reassign(assign), { code: 'AMBIGUOUS_ARTWORK_ASSIGNMENT' });
  await assert.rejects(f.reassign({ ...assign, sourcePlacement: 'back', placement: 'right-sleeve' }),
    { code: 'ARTWORK_PLACEMENT_ALREADY_LINKED' });
  const scoped = { ...assign, sourcePlacement: 'back', placement: 'back', allowedLineItemIds: [GARMENT] };
  await assert.rejects(f.reassign(scoped), { code: 'RECORD_NOT_AVAILABLE' });
  const repaired = await f.reassign({ ...assign, sourcePlacement: 'back' });
  assert.equal(repaired.placement, 'back');
  assert.deepEqual(repaired.lineItemIds, [GARMENT]);
  assert.notEqual(repaired.revision, revision);
  assert.equal((await f.reassign({ ...assign, sourcePlacement: 'back' })).replayed, true);
  await assert.rejects(f.reassign({ ...assign, sourcePlacement: 'front', idempotencyKey: 'fixture-stale-reassign' }), { code: 'VERSION_CONFLICT' });

  const replacement = await f.input({
    role: 'design', placement: 'front', replacement: { assetId: 'staff', revision: repaired.revision },
    idempotencyKey: 'fixture-shared-replace',
  });
  const saved = await f.attachArtwork(replacement);
  assert.equal(saved.replacedAssetId, 'staff');
  const after = await f.assets();
  assert.deepEqual(after.rows.filter(row => row.assetId === 'staff').map(row => [row.role, row.placement || row.side, row.lineItemId]).sort(), [
    ['design', 'back', GARMENT], ['design', 'left-sleeve', GARMENT], ['mockup', 'front', GARMENT],
  ]);
  assert.deepEqual(f.sqlite.prepare('SELECT source_key, line_item_id FROM order_artwork_source_overrides ORDER BY source_key').all()
    .map(row => [row.source_key, row.line_item_id]), [['previews/fixture-back', SECOND_GARMENT], ['previews/fixture-front', GARMENT]]);
});

test('paid replacement of converted artwork survives subsequent draft detail reconciliation', async () => {
  const f = fixture();
  const draftLine = { ...f.order.items[0], id: 'draft-hat' };
  const draft = { id: 'gid://shopify/DraftOrder/731', status: 'INVOICE_SENT', createdAt: f.order.updatedAt, updatedAt: f.order.updatedAt,
    invoiceSentAt: f.order.updatedAt, order: null, lineItems: { nodes: [draftLine], pageInfo: { hasNextPage: false } } };
  const drafts = createDraftOrderService({ ORDER_DB: f.ORDER_DB, R2_BUCKET: f.R2_BUCKET, DRAFT_ORDERS_ENABLED: '1' }, {
    shop: async () => ({ id: SHOP_ID }),
    isAgentGarmentLine: line => line.sku === 'HAT',
    graphql: async (_env, _query, _variables, operation) => operation === 'PrintMODraftOrderLines'
      ? { data: { order: { id: ORDER_ID, lineItems: { nodes: f.order.items, pageInfo: { hasNextPage: false } } } } }
      : { data: { draftOrder: structuredClone(draft) } },
  });
  const version = await agentDraftVersion({ ...draft, items: [draftLine] });
  const original = await drafts.attachAgentMockup(draft.id, { file: png(), role: 'design', placement: 'back',
    expectedVersion: version, lineItemIds: [draftLine.id], idempotencyKey: 'fixture-draft-artwork' }, ACTOR);
  const draftAssignment = { assetId: original.assetId, assetRevision: 1, role: 'design', expectedVersion: version,
    lineItemIds: [draftLine.id], placement: 'front', sourcePlacement: 'back' };
  await assert.rejects(drafts.reassignAgentArtwork(draft.id, { ...draftAssignment, sourcePlacement: 'other' }, ACTOR), { code: 'INVALID_PLACEMENT' });
  assert.equal((await drafts.reassignAgentArtwork(draft.id, draftAssignment, ACTOR)).placement, 'front');
  assert.equal((await drafts.reassignAgentArtwork(draft.id, draftAssignment, ACTOR)).replayed, true);
  draft.status = 'COMPLETED';
  draft.order = { id: ORDER_ID, displayFinancialStatus: 'PENDING' };
  await drafts.detail(draft.id);
  const before = await f.assets();
  assert.equal(before.rows[0].originDraftId, draft.id);
  const saved = await f.attachArtwork(await f.input({ role: 'design', placement: 'front',
    replacement: { assetId: original.assetId, revision: before.revisions.get(original.assetId + ':design') } }));
  await drafts.detail(draft.id);
  await drafts.reconcile();
  const rows = (await f.assets()).rows;
  assert.deepEqual(rows.map(row => [row.assetId, row.lineItemId, row.originDraftId]), [[saved.assetId, GARMENT, draft.id]]);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM asset_manifest_links WHERE asset_id = ?').get(original.assetId).count, 0);
});

test('legacy paid receipts keep their saved identity and bytes with the expanded artwork service', async () => {
  const f = fixture();
  const input = await f.input();
  const bytes = new Uint8Array(await input.file.arrayBuffer());
  const hash = createHash('sha256').update(bytes).digest('hex');
  const fingerprint = createHash('sha256').update(JSON.stringify([ORDER_ID, [GARMENT], 'other', hash])).digest('hex');
  const assetId = createHash('sha256').update(JSON.stringify(['agent-paid-mockup', SHOP_ID, ACTOR, input.idempotencyKey])).digest('hex').slice(0, 24);
  const key = 'orders/1918/assets/' + assetId + '/' + hash + '.png';
  const source = 'agent-paid-mockup:' + fingerprint;
  f.state.objects.set(key, bytes);
  f.sqlite.prepare("INSERT INTO asset_manifests (id, shop_id, order_gid, object_key, filename, content_type, byte_size, sha256, state, source_key, created_by, created_at, updated_at, role) VALUES (?, ?, ?, ?, 'legacy-proof.png', 'image/png', ?, ?, 'active', ?, ?, 'now', 'now', 'mockup')")
    .run(assetId, SHOP_ID, ORDER_ID, key, bytes.length, hash, source, ACTOR);
  f.sqlite.prepare("INSERT INTO asset_manifest_links (asset_id, line_item_id, role, source_key, created_at, placement, assignment_status) VALUES (?, ?, 'mockup', ?, 'now', 'other', 'assigned')")
    .run(assetId, GARMENT, source);
  const replay = await f.attachArtwork({ ...input, role: 'mockup', file: png('renamed.png') });
  assert.equal(replay.assetId, assetId);
  assert.equal(replay.filename, 'legacy-proof.png');
  assert.equal(replay.replayed, true);
  assert.equal(f.state.objects.size, 1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM order_artwork_mutations').get().count, 0);
});

test('an in-flight same-key attachment cannot restore its old assignment after staff reassign it', async () => {
  const f = fixture();
  const request = await f.input();
  f.state.afterPut = async () => {
    f.state.afterPut = null;
    const saved = await f.attach(request);
    await f.reassign(await f.input({ assetId: saved.assetId, assetRevision: saved.revision, lineItemIds: [SECOND_GARMENT],
      role: 'mockup', placement: 'back', idempotencyKey: 'fixture-inflight-reassign' }));
  };
  const replay = await f.attach(request);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.lineItemIds, [SECOND_GARMENT]);
  assert.equal(replay.placement, 'back');
  assert.deepEqual((await f.assets()).rows.map(row => [row.assetId, row.placement, row.lineItemId]), [[replay.assetId, 'back', SECOND_GARMENT]]);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS count FROM order_artwork_mutations').get().count, 2);
});
