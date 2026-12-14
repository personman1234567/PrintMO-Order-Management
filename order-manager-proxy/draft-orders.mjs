// Shopify owns draft commerce; this service owns private preparation assets only.
const DRAFT_FIELDS = `id name status createdAt updatedAt invoiceSentAt email
  shippingAddress { name } billingAddress { name }
  totalPriceSet { presentmentMoney { amount currencyCode } }
  totalQuantityOfLineItems order { id name displayFinancialStatus }`;
const LINE_FIELDS = `id title variantTitle sku quantity customAttributes { key value }`;
const LIST_QUERY = `query PrintMODrafts($query: String!, $after: String) {
  draftOrders(first: 25, after: $after, query: $query, sortKey: UPDATED_AT, reverse: true) {
    nodes { ${DRAFT_FIELDS} } pageInfo { hasNextPage endCursor }
  }
}`;
const DETAIL_QUERY = `query PrintMODraft($id: ID!, $after: String) {
  draftOrder(id: $id) { ${DRAFT_FIELDS}
    lineItems(first: 100, after: $after) { nodes { ${LINE_FIELDS} } pageInfo { hasNextPage endCursor } }
  }
}`;
const AGENT_DETAIL_QUERY = `query PrintMOAgentAttachDraft($id: ID!, $after: String) {
  draftOrder(id: $id) { id status updatedAt invoiceSentAt order { id displayFinancialStatus }
    lineItems(first: 100, after: $after) { nodes { ${LINE_FIELDS} } pageInfo { hasNextPage endCursor } }
  }
}`;
const ORDER_LINES_QUERY = `query PrintMODraftOrderLines($id: ID!, $after: String) {
  order(id: $id) { id lineItems(first: 100, after: $after) {
    nodes { ${LINE_FIELDS} } pageInfo { hasNextPage endCursor }
  } }
}`;
export const DRAFT_PLACEMENTS = ['front', 'back', 'left-chest', 'right-chest', 'left-sleeve', 'right-sleeve', 'other'];
export const MAX_ARTWORK_BYTES = 50 * 1024 * 1024;
const knownImageTypes = new Map(Object.entries({
  avif: 'image/avif', bmp: 'image/bmp', dng: 'image/x-adobe-dng', gif: 'image/gif',
  heic: 'image/heic', heif: 'image/heif', ico: 'image/x-icon', jpeg: 'image/jpeg',
  jpg: 'image/jpeg', jxl: 'image/jxl', png: 'image/png', psd: 'image/vnd.adobe.photoshop',
  svg: 'image/svg+xml', tif: 'image/tiff', tiff: 'image/tiff', webp: 'image/webp',
}));
const hexBytes = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return hexBytes(digest);
}
const hashText = value => sha256Hex(new TextEncoder().encode(value));
export function draftGid(value) {
  return /^gid:\/\/shopify\/DraftOrder\/\d+$/.test(String(value)) ? String(value) : null;
}
export function validDraftTargetDate(value) {
  if (value === null) return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '0001-01-01') return false;
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
// Include all attributes: two identical SKUs carrying different designs must never merge.
export function draftLineIdentity(item) {
  const attrs = (item.customAttributes || []).map(a => [String(a.key), String(a.value)]);
  attrs.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return JSON.stringify([item.sku || '', item.title || '', item.variantTitle || '', attrs]);
}
export async function agentDraftVersion(node) {
  const lines = node.items.map(item => [item.id, item.quantity, draftLineIdentity(item)]);
  lines.sort(([a], [b]) => a.localeCompare(b));
  return hashText(JSON.stringify([node.id, node.status, node.updatedAt, node.invoiceSentAt || null,
    node.order?.id || null, node.order?.displayFinancialStatus || null, lines]));
}
function preparedBatchId(item) {
  const values = new Set((item.customAttributes || [])
    .filter(entry => ['batch_id', '_batch_id'].includes(entry.key)).map(entry => String(entry.value || '').trim()));
  return values.size === 1 ? values.values().next().value || null : null;
}
export function matchDraftAssignments(saved, current, { sameKind = false } = {}) {
  const used = new Set();
  const matched = [];
  let needsReview = false;
  for (const original of saved) {
    const identity = draftLineIdentity(original);
    const candidates = current.filter(item => draftLineIdentity(item) === identity);
    const exact = sameKind && candidates.find(item => item.id === original.id);
    if (exact && Number(exact.quantity) < Number(original.quantity)
      && candidates.some(item => item.id !== exact.id && Number(item.quantity) > 0)) {
      needsReview = true;
      continue;
    }
    const batchId = sameKind && original.agentSelection === true && preparedBatchId(original);
    const candidate = candidates[0];
    const markedRekey = batchId && !original.ambiguousAtAttachment && candidates.length === 1
      && preparedBatchId(candidate) === batchId && Number(candidate.quantity) === Number(original.quantity);
    const mayRemap = original.agentSelection !== true || (!sameKind && !original.ambiguousAtAttachment) || markedRekey;
    const target = exact || (mayRemap && candidates.length === 1 ? candidates[0] : null);
    if (!target || used.has(target.id)) { needsReview = true; continue; }
    used.add(target.id);
    matched.push(target);
  }
  return { matched, needsReview: needsReview || !saved.length };
}
function agentLineIds(lineItemIds) {
  if (!Array.isArray(lineItemIds) || !lineItemIds.length || lineItemIds.length > 500
    || lineItemIds.some(value => typeof value !== 'string' || !value || value.length > 160)) {
    fail('ITEMS_REQUIRED', 'Select the exact draft garment line IDs for this artwork.');
  }
  return [...new Set(lineItemIds)].sort();
}
function agentItemSnapshots(selected, current, tagged = () => true) {
  const lineCounts = new Map();
  for (const item of current) {
    const identity = draftLineIdentity(item);
    lineCounts.set(identity, (lineCounts.get(identity) || 0) + 1);
  }
  return selected.map(item => tagged(item) ? {
    ...item, agentSelection: true, ambiguousAtAttachment: lineCounts.get(draftLineIdentity(item)) > 1,
  } : item);
}
export function resolveArtworkContentType(name, suppliedType) {
  const type = typeof suppliedType === 'string' ? suppliedType.split(';', 1)[0].trim().toLowerCase() : '';
  if (/^image\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(type)) return type;
  const extension = /\.([a-z0-9]+)$/i.exec(String(name || ''))?.[1]?.toLowerCase();
  // Unrecognized originals remain downloadable as opaque bytes.
  return knownImageTypes.get(extension) || 'application/octet-stream';
}
export function draftUploadMetadata(file, role, placement) {
  if (!file || typeof file.arrayBuffer !== 'function') fail('FILE_REQUIRED', 'Choose a file to upload.');
  if (!['design', 'mockup', 'mobile-preview'].includes(role)) fail('INVALID_ARTWORK_ROLE', 'Choose a mockup or print artwork.');
  if (!Number.isInteger(file.size) || file.size < 1 || file.size > MAX_ARTWORK_BYTES) {
    fail('INVALID_FILE_SIZE', 'Choose a nonempty file up to 50 MB.', 413);
  }
  const name = String(file.name || '');
  const contentType = resolveArtworkContentType(name, file.type);
  if (role === 'mobile-preview' && !['image/png', 'image/webp'].includes(contentType)) {
    fail('UNSUPPORTED_FILE', 'Mobile preview derivatives must be PNG or WebP.', 415);
  }
  if (!DRAFT_PLACEMENTS.includes(placement)) fail('INVALID_PLACEMENT', 'Choose a print placement.');
  if (role === 'mobile-preview' && placement !== 'front') fail('INVALID_PLACEMENT', 'Mobile previews must show the front.');
  return { contentType, placement, role: role === 'mobile-preview' ? 'mockup' : role,
    previewKind: role === 'mobile-preview' ? 'mobile-front' : '',
    filename: name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'artwork' };
}
function parse(value, fallback) { try { return JSON.parse(value); } catch { return fallback; } }
function normalizeDraft(node) {
  const total = node.totalPriceSet?.presentmentMoney;
  return { id: node.id, displayName: node.name, status: node.status,
    customerName: node.shippingAddress?.name || node.billingAddress?.name || node.email || 'Customer not specified',
    createdAt: node.createdAt, updatedAt: node.updatedAt, invoiceSentAt: node.invoiceSentAt || null,
    total: total?.amount || '0', currencyCode: total?.currencyCode || 'USD',
    quantity: node.totalQuantityOfLineItems || 0, orderId: node.order?.id || null,
    orderName: node.order?.name || null, financialStatus: node.order?.displayFinancialStatus || null };
}
export function createDraftOrderService(env, deps) {
  const db = env.ORDER_DB;
  const enabled = () => env.DRAFT_ORDERS_ENABLED === '1';
  const now = () => new Date().toISOString();
  async function shop() { return deps.shop(); }
  async function graphql(query, variables, operationName) {
    const result = await deps.graphql(env, query, variables, operationName);
    if (result?.errors?.length || !result?.data || result.ok === false) {
      if (result?.errors?.some(e => e.extensions?.code === 'ACCESS_DENIED'))
        fail('DRAFT_ACCESS_REQUIRED', 'Draft order access is not enabled in Shopify. Ask the app owner to approve draft order access, then refresh.', 403);
      fail('DRAFT_SYNC_FAILED', 'Shopify draft orders could not load. Try refreshing.', 502);
    }
    return result.data;
  }
  async function fetchDraft(id, agent = false) {
    if (!draftGid(id)) fail('INVALID_DRAFT_ID', 'Draft order ID is invalid.');
    let after = null, node, items = [];
    do {
      const data = await graphql(agent ? AGENT_DETAIL_QUERY : DETAIL_QUERY, { id, after },
        agent ? 'PrintMOAgentAttachDraft' : 'PrintMODraft');
      const page = data.draftOrder;
      if (!page || (agent && page.id !== id)) fail('DRAFT_NOT_FOUND', 'This draft is no longer available in Shopify.', 404);
      if (agent && node && (node.updatedAt !== page.updatedAt || node.status !== page.status || node.order?.id !== page.order?.id)) {
        rejectAgentChange('DRAFT_CHANGED', 'The draft changed while reading its lines. Look up the current draft again.', page);
      }
      node = page;
      items.push(...(node.lineItems?.nodes || []));
      const next = node.lineItems?.pageInfo?.hasNextPage ? node.lineItems.pageInfo.endCursor : null;
      if (agent && node.lineItems?.pageInfo?.hasNextPage && (!next || next === after)) {
        fail('DRAFT_SYNC_FAILED', 'The draft lines could not be checked. Try again.', 502);
      }
      after = next;
      if (after && items.length >= 500) fail('DRAFT_TOO_LARGE', 'This draft has too many items to prepare here.', 422);
    } while (after);
    return { ...node, items };
  }
  async function orderItems(orderId) {
    let after = null, items = [];
    do {
      const data = await graphql(ORDER_LINES_QUERY, { id: orderId, after }, 'PrintMODraftOrderLines');
      if (!data.order) fail('ORDER_NOT_FOUND', 'The purchased order could not load. Try refreshing.', 404);
      items.push(...(data.order.lineItems?.nodes || []));
      after = data.order.lineItems?.pageInfo?.hasNextPage ? data.order.lineItems.pageInfo.endCursor : null;
      if (after && items.length >= 2000) fail('ORDER_TOO_LARGE', 'Order artwork needs manual review.', 422);
    } while (after);
    return items;
  }
  function projectionStatement(node, owner, stamp) {
    return db.prepare(`INSERT INTO draft_order_projection (shop_id, draft_gid, status, order_gid, summary_json, shopify_updated_at, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(shop_id, draft_gid) DO UPDATE SET
      status = excluded.status, order_gid = excluded.order_gid, summary_json = excluded.summary_json,
      shopify_updated_at = excluded.shopify_updated_at, synced_at = excluded.synced_at, deleted_at = NULL
      WHERE excluded.shopify_updated_at >= draft_order_projection.shopify_updated_at`)
      .bind(owner.id, node.id, node.status, node.order?.id || null, JSON.stringify(normalizeDraft(node)), node.updatedAt, stamp);
  }
  async function saveProjection(node) {
    await projectionStatement(node, await shop(), now()).run();
  }
  async function preparation(id) {
    const owner = await shop();
    return db.prepare('SELECT * FROM draft_preparation WHERE shop_id = ? AND draft_gid = ?').bind(owner.id, id).first();
  }
  function preparationDto(row, node) {
    return { targetDate: row?.target_date || null, targetDateRevision: row?.revision || 0,
      targetDateSyncPending: Boolean(node.order && row?.target_date && row.promoted_revision !== row.revision),
      targetDatePromotion: row?.promotion_outcome || null };
  }
  async function promoteDate(node) {
    if (!node.order?.id) return;
    const row = await preparation(node.id);
    if (!row?.target_date || row.promoted_revision === row.revision) return;
    const outcome = await deps.promoteTargetDate?.(node.order.id, row.target_date,
      `draft-target:${row.shop_id}:${node.id.split('/').pop()}:${row.revision}`) || 'pending';
    if (outcome === 'pending') return;
    const owner = await shop();
    await db.prepare(`UPDATE draft_preparation SET promoted_revision = ?, promoted_order_gid = ?, promotion_outcome = ?
      WHERE shop_id = ? AND draft_gid = ? AND revision = ?`)
      .bind(row.revision, node.order.id, outcome, owner.id, node.id, row.revision).run();
  }
  async function saveTargetDate(id, body, actor) {
    if (!validDraftTargetDate(body.targetDate) || !Number.isInteger(body.expectedVersion) || body.expectedVersion < 0)
      fail('INVALID_TARGET_DATE', 'Choose a valid target date, or clear the date.');
    const node = await fetchDraft(id);
    if (node.order || node.status === 'COMPLETED') fail('DRAFT_CONVERTED', 'This draft became an order. Change its target date on the purchased order.', 409);
    const owner = await shop(), stamp = now();
    await db.prepare(`INSERT INTO draft_preparation (shop_id, draft_gid, updated_by, updated_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(shop_id, draft_gid) DO NOTHING`).bind(owner.id, id, actor, stamp).run();
    const previous = await preparation(id);
    if (previous.revision !== body.expectedVersion) {
      if (previous.target_date === body.targetDate) return detail(id);
      fail('VERSION_CONFLICT', 'The target date changed on another device. Refresh the draft before saving.', 409);
    }
    const mutation = crypto.randomUUID();
    const [changed] = await db.batch([
      db.prepare(`UPDATE draft_preparation SET target_date = ?, revision = revision + 1,
        last_mutation_id = ?, promoted_revision = NULL, promoted_order_gid = NULL, promotion_outcome = NULL, updated_by = ?, updated_at = ?
        WHERE shop_id = ? AND draft_gid = ? AND revision = ?`)
        .bind(body.targetDate, mutation, actor, stamp, owner.id, id, body.expectedVersion),
      db.prepare(`INSERT INTO draft_preparation_events (id, shop_id, draft_gid, revision, target_date, actor_id, created_at)
        SELECT ?, shop_id, draft_gid, revision, target_date, ?, ? FROM draft_preparation
        WHERE shop_id = ? AND draft_gid = ? AND last_mutation_id = ?`)
        .bind(mutation, actor, stamp, owner.id, id, mutation)
    ]);
    if (!changed.meta?.changes) fail('VERSION_CONFLICT', 'The target date changed on another device. Refresh the draft before saving.', 409);
    return detail(id);
  }
  async function rows(id, { includeMobile = false } = {}) {
    const owner = await shop();
    return (await db.prepare(`SELECT * FROM draft_artwork WHERE shop_id = ? AND draft_gid = ? AND state = 'active'
      ${includeMobile ? '' : "AND preview_kind = ''"} ORDER BY created_at, id`)
      .bind(owner.id, id).all()).results || [];
  }
  function assetDto(row, items, kind) {
    const saved = parse(row.items_json, []);
    const result = matchDraftAssignments(saved, items, { sameKind: row.item_kind === kind });
    return { assetId: row.id, name: row.filename, contentType: row.content_type, byteSize: row.byte_size,
      role: row.preview_kind === 'mobile-front' ? 'mobile-preview' : row.role, placement: row.placement, revision: row.revision,
      lineItemIds: result.matched.map(item => item.id), needsReassignment: result.needsReview,
      appliesTo: saved.map(item => `${item.title}${item.variantTitle ? ` · ${item.variantTitle}` : ''}`).join(', ') };
  }
  async function promote(node, items) {
    if (!node.order?.id) return;
    const owner = await shop();
    const stamp = now();
    for (const row of await rows(node.id, { includeMobile: true })) {
      const mapped = matchDraftAssignments(parse(row.items_json, []), items, { sameKind: row.item_kind === 'order' });
      // Preserve files with no guessed associations if even one selected item is ambiguous.
      const ids = mapped.needsReview ? [''] : mapped.matched.map(item => item.id);
      const side = row.placement === 'front' || row.placement === 'back' ? row.placement : '';
      const sourceKey = `draft-upload:${row.id}`;
      const guard = `EXISTS (SELECT 1 FROM draft_artwork WHERE id = ? AND revision = ? AND state = 'active')
        AND NOT EXISTS (SELECT 1 FROM order_artwork_source_overrides
          WHERE shop_id = ? AND order_gid = ? AND role = ? AND source_key = ? AND line_item_id = '')`;
      const guards = [row.id, row.revision, owner.id, node.order.id, row.role, sourceKey];
      const statements = [db.prepare(`INSERT INTO asset_manifests
        (id, shop_id, order_gid, object_key, filename, content_type, byte_size, sha256, state, source_key, created_by, created_at, updated_at, role, side, preview_kind)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ? WHERE ${guard}
        ON CONFLICT(id) DO NOTHING`).bind(row.id, owner.id, node.order.id, row.object_key, row.filename,
          row.content_type, row.byte_size, row.sha256, sourceKey, row.created_by, row.created_at, stamp, row.role, side || null, row.preview_kind || '', ...guards),
        db.prepare(`DELETE FROM asset_manifest_links WHERE asset_id = ? AND source_key = ? AND ${guard}`)
          .bind(row.id, sourceKey, ...guards)];
      for (const id of ids) statements.push(db.prepare(`INSERT INTO asset_manifest_links
        (asset_id, line_item_id, design_ref, role, side, source_key, created_at, placement, assignment_status, assignment_label, origin_draft_gid, preview_kind)
        SELECT ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ${row.preview_kind === 'mobile-front' ? "'mobile-front'" : "''"} WHERE ${guard}
        ON CONFLICT(asset_id, line_item_id, design_ref, role, side) DO UPDATE SET
        placement = excluded.placement, assignment_status = excluded.assignment_status,
        assignment_label = excluded.assignment_label, origin_draft_gid = excluded.origin_draft_gid, preview_kind = excluded.preview_kind`)
        .bind(row.id, id, row.role, side, sourceKey, stamp, row.placement, mapped.needsReview ? 'needs_review' : 'assigned',
          parse(row.items_json, []).map(item => `${item.title} · ${item.variantTitle || item.sku || 'Custom item'}`).join(', '), node.id, ...guards));
      statements.push(db.prepare(`UPDATE draft_artwork SET converted_order_gid = ?, converted_revision = ?, sync_error = NULL
        WHERE id = ? AND revision = ? AND state = 'active'`).bind(node.order.id, row.revision, row.id, row.revision));
      await db.batch(statements);
    }
  }
  async function detail(id) {
    const node = await fetchDraft(id);
    await saveProjection(node);
    const items = node.order?.id ? await orderItems(node.order.id) : node.items;
    await promote(node, items);
    // A transient date handoff must not prevent artwork review; the retained
    // preparation remains visibly pending and is retried by paid events/cron.
    try { await promoteDate(node); } catch (_) { /* pending is derived below */ }
    const files = await rows(id, { includeMobile: true });
    const artwork = files.filter(row => !row.preview_kind).map(row => assetDto(row, items, node.order ? 'order' : 'draft'));
    const mobilePreview = files.filter(row => row.preview_kind === 'mobile-front').map(row => assetDto(row, items, node.order ? 'order' : 'draft')).find(asset => !asset.needsReassignment) || null;
    return { ...normalizeDraft(node), ...preparationDto(await preparation(id), node), items, artwork, mobilePreview, editable: !node.order && node.status !== 'COMPLETED',
      assignmentReview: artwork.some(asset => asset.needsReassignment) };
  }
  async function list({ after = null, query = '', status = 'active' } = {}) {
    if (after && (after.length > 1024 || /[\x00-\x1f]/.test(after))) fail('INVALID_CURSOR', 'Refresh the draft list and try again.');
    const filter = { active: '-status:completed', open: 'status:open', invoice: 'status:invoice_sent', converted: 'status:completed' }[status];
    if (!filter) fail('INVALID_FILTER', 'Choose a draft order filter.');
    const search = query.trim().slice(0, 120).replace(/[\\"()]/g, ' ');
    const data = await graphql(LIST_QUERY, { query: `${filter}${search ? ` AND "${search}"` : ''}`, after }, 'PrintMODrafts');
    const connection = data.draftOrders;
    if (!connection) fail('DRAFT_SYNC_FAILED', 'Draft orders could not load. Try refreshing.', 502);
    const nodes = connection.nodes || [];
    const artwork = new Map();
    const preparations = new Map();
    if (nodes.length) {
      const owner = await shop(), stamp = now();
      await db.batch(nodes.map(node => projectionStatement(node, owner, stamp)));
      // Only list metadata crosses this boundary; private keys and assignments stay in detail.
      const files = (await db.prepare(`SELECT draft_gid, id, role, revision, converted_revision FROM draft_artwork
        WHERE shop_id = ? AND draft_gid IN (${nodes.map(() => '?').join(',')}) AND state = 'active'
          AND preview_kind = ''
        ORDER BY draft_gid, created_at, id`).bind(owner.id, ...nodes.map(node => node.id)).all()).results || [];
      for (const file of files) {
        if (!artwork.has(file.draft_gid)) artwork.set(file.draft_gid, []);
        artwork.get(file.draft_gid).push(file);
      }
      const prepared = (await db.prepare(`SELECT * FROM draft_preparation WHERE shop_id = ?
        AND draft_gid IN (${nodes.map(() => '?').join(',')})`).bind(owner.id, ...nodes.map(node => node.id)).all()).results || [];
      for (const row of prepared) preparations.set(row.draft_gid, row);
    }
    const drafts = nodes.map(node => {
      const files = artwork.get(node.id) || [];
      const summary = normalizeDraft(node);
      return { ...summary, ...preparationDto(preparations.get(node.id), node), artworkCount: files.length,
        mockupCount: files.filter(file => file.role === 'mockup').length,
        designCount: files.filter(file => file.role === 'design').length,
        preview: files.find(file => file.role === 'mockup') ? { assetId: files.find(file => file.role === 'mockup').id } : null,
        syncPending: files.some(file => node.order && file.converted_revision !== file.revision) };
    });
    return { drafts, nextCursor: connection.pageInfo?.hasNextPage ? connection.pageInfo.endCursor : null };
  }
  async function selectedItems(node, ids, currentItems) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 500) fail('ITEMS_REQUIRED', 'Select the garments this artwork applies to.');
    const items = currentItems ?? (node.order?.id ? await orderItems(node.order.id) : node.items);
    const unique = [...new Set(ids)];
    const selected = unique.map(id => items.find(item => item.id === id));
    if (selected.some(item => !item)) fail('DRAFT_CHANGED', 'The items changed in Shopify. Refresh this draft, then select the current garments.', 409);
    return selected;
  }
  async function event(owner, id, assetId, actor, action) {
    return db.prepare(`INSERT INTO draft_artwork_events (id, shop_id, draft_gid, asset_id, actor_id, action, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(crypto.randomUUID(), owner.id, id, assetId, actor, action, now());
  }
  async function storeVerifiedArtwork(key, bytes, metadata, sha) {
    if (!env.R2_BUCKET) fail('R2_NOT_CONFIGURED', 'Artwork storage is unavailable. Try again later.', 503);
    const written = await env.R2_BUCKET.put(key, bytes, {
      sha256: sha, httpMetadata: { contentType: metadata.contentType },
    });
    if (written?.size === bytes.byteLength && written.checksums?.sha256 && hexBytes(written.checksums.sha256) === sha) return;
    const stored = await env.R2_BUCKET.get(key);
    if (!stored || await sha256Hex(await stored.arrayBuffer()) !== sha) {
      fail('UPLOAD_UNVERIFIED', 'The file could not be saved reliably. Try uploading it again.', 502);
    }
  }
  async function upload(id, form, actor) {
    const node = await fetchDraft(id);
    if (node.order || node.status === 'COMPLETED') fail('DRAFT_CONVERTED', 'This draft became an order. Open the purchased order to add files.', 409);
    const role = String(form.get('role') || ''), placement = String(form.get('placement') || '');
    const file = form.get('file');
    const metadata = draftUploadMetadata(file, role, placement);
    const selected = await selectedItems(node, parse(String(form.get('lineItemIds')), []));
    if (metadata.previewKind && selected.some(item => {
      const attributes = Object.fromEntries((item.customAttributes || []).map(value => [value.key, value.value]));
      return (attributes.batch_role || attributes.group_role || attributes._batch_role || attributes._group_role) !== 'garment';
    })) fail('INVALID_PREVIEW_ASSIGNMENT', 'A mobile preview must be attached to explicit garment lines.');
    const uploadId = String(form.get('uploadId') || '');
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId)) fail('UPLOAD_ID_REQUIRED', 'Refresh this draft before uploading.');
    const owner = await shop();
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength !== file.size) fail('FILE_CHANGED', 'The file changed during upload. Select it again.');
    const sha = await sha256Hex(bytes);
    const idDigest = await hashText(`${owner.id}:${id}:${uploadId}:${sha}${metadata.previewKind ? `:${metadata.previewKind}` : ''}`);
    const assetId = `draft_${idDigest.slice(0, 32)}`;
    const existing = await db.prepare('SELECT * FROM draft_artwork WHERE shop_id = ? AND id = ?').bind(owner.id, assetId).first();
    if (existing) return detail(id); // Safe retry never restores a removed/reassigned upload.
    const existingRows = await rows(id, { includeMobile: true });
    if (metadata.previewKind) {
      if (existingRows.filter(row => row.preview_kind === 'mobile-front').length >= 20)
        fail('TOO_MANY_PREVIEWS', 'This draft already has 20 mobile previews.', 422);
    } else if (existingRows.filter(row => !row.preview_kind).length >= 100)
      fail('TOO_MANY_FILES', 'This draft already has 100 files. Remove unused files before uploading more.', 422);
    const key = `drafts/${id.split('/').pop()}/${assetId}/${metadata.filename}`;
    await storeVerifiedArtwork(key, bytes, metadata, sha);
    const stamp = now();
    await db.batch([db.prepare(`INSERT INTO draft_artwork
      (id, shop_id, draft_gid, object_key, filename, content_type, byte_size, sha256, role, placement, items_json, item_kind, revision, state, created_by, created_at, updated_at, preview_kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 1, 'active', ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .bind(assetId, owner.id, id, key, metadata.filename, metadata.contentType, bytes.length, sha, metadata.role, placement, JSON.stringify(selected), actor, stamp, stamp, metadata.previewKind),
      await event(owner, id, assetId, actor, 'upload')]);
    // Re-fetch covers a conversion while the private bytes were being uploaded.
    return detail(id);
  }
  function agentDraftState(id, node) {
    return {
      id, status: node?.status || null, orderId: node?.order?.id || null,
      financialStatus: node?.order?.displayFinancialStatus || null,
      updatedAt: node?.updatedAt || null, observedAt: node ? now() : null,
    };
  }
  function rejectAgentChange(code, message, node) {
    throw Object.assign(new Error(message), { code, status: 409, details: { draft: agentDraftState(node.id, node) } });
  }
  async function currentAgentSelection(id, expectedVersion, ids) {
    const node = await fetchDraft(id, true);
    if (node.order || node.status === 'COMPLETED') {
      rejectAgentChange('DRAFT_CONVERTED', 'This draft became an order. Check the resulting order and select the current lines.', node);
    }
    if (!['OPEN', 'INVOICE_SENT'].includes(node.status) || await agentDraftVersion(node) !== expectedVersion) {
      rejectAgentChange('DRAFT_CHANGED', 'The draft changed in Shopify. Look up the draft and select its current garments again.', node);
    }
    const selected = await selectedItems(node, ids);
    if (selected.some(item => !(item.quantity > 0) || deps.isAgentGarmentLine?.(item) !== true)) {
      fail('INVALID_MOCKUP_ASSIGNMENT', 'Select only the draft garment lines this mockup belongs to.', 422);
    }
    return { node, items: agentItemSnapshots(selected, node.items) };
  }
  async function agentReplacementTarget(owner, node, replacement, ids, placement, role) {
    const row = await db.prepare(`SELECT id, revision, state, placement, items_json, item_kind,
        converted_order_gid, converted_revision,
        EXISTS (SELECT 1 FROM asset_manifests m WHERE m.id = draft_artwork.id) AS has_order_manifest
      FROM draft_artwork WHERE shop_id = ? AND draft_gid = ? AND id = ? AND role = ? AND preview_kind = ''`)
      .bind(owner.id, node.id, replacement.assetId, role).first();
    if (!row) fail('ASSET_NOT_FOUND', 'Select an existing file with the requested role on this draft.', 404);
    if (row.converted_order_gid || row.converted_revision != null || row.has_order_manifest || row.item_kind !== 'draft') {
      rejectAgentChange('DRAFT_CONVERTED', 'This artwork is associated with a Shopify order. No replacement was made.', node);
    }
    if (row.revision !== replacement.revision || row.state !== 'active') {
      fail('VERSION_CONFLICT', 'The artwork changed. List the draft artwork and select the current version.', 409);
    }
    const saved = parse(row.items_json, []);
    const matched = matchDraftAssignments(Array.isArray(saved) ? saved : [], node.items, { sameKind: true });
    if (row.placement !== placement || !Array.isArray(saved) || saved.length !== ids.length
        || !ids.every(id => saved.some(item => item.id === id))
        || matched.needsReview || !ids.every(id => matched.matched.some(item => item.id === id))) {
      rejectAgentChange('INVALID_MOCKUP_ASSIGNMENT', 'Use the existing file’s exact current garments and placement.', node);
    }
    return row;
  }
  async function attachAgentMockup(id, { file, lineItemIds, placement, expectedVersion, idempotencyKey, replacement, role = 'mockup' }, actor) {
    if (!enabled()) fail('DRAFT_ACCESS_REQUIRED', 'Draft orders are not enabled.', 503);
    if (!draftGid(id)) fail('INVALID_DRAFT_ID', 'Draft order ID is invalid.');
    if (!actor) fail('AGENT_ACTOR_REQUIRED', 'The authenticated attachment actor is required.', 403);
    if (!/^[A-Za-z0-9._:-]{16,100}$/.test(idempotencyKey || '')) {
      fail('IDEMPOTENCY_KEY_REQUIRED', 'Provide a stable idempotency key for this attachment.');
    }
    if (!/^[a-f0-9]{64}$/.test(expectedVersion || '')) {
      fail('DRAFT_VERSION_REQUIRED', 'Look up the current draft before attaching a mockup.');
    }
    if (!['mockup', 'design'].includes(role)) fail('INVALID_ARTWORK_ROLE', 'Choose a mockup or print artwork.');
    const ids = agentLineIds(lineItemIds);
    if (replacement !== undefined && (!replacement || typeof replacement.assetId !== 'string' || !replacement.assetId
      || replacement.assetId.length > 160 || !Number.isSafeInteger(replacement.revision) || replacement.revision < 1)) {
      fail(role === 'mockup' ? 'INVALID_MOCKUP_REPLACEMENT' : 'INVALID_ARTWORK_REPLACEMENT',
        'Select the exact existing artwork ID and revision.');
    }
    const metadata = draftUploadMetadata(file, role, placement);
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength !== file.size) fail('FILE_CHANGED', 'The file changed during upload. Select it again.');
    const sha = await sha256Hex(bytes);
    const fingerprint = await hashText(JSON.stringify([id, sha, ids, placement, metadata.filename,
      ...(replacement ? [replacement.assetId, replacement.revision] : []), ...(role === 'design' ? [role] : [])]));
    const owner = await shop();
    const receipt = () => db.prepare(`SELECT r.fingerprint, r.asset_id, a.id, a.filename, a.content_type,
        a.byte_size, a.sha256, a.role, a.placement, a.items_json, a.item_kind, a.state, a.converted_order_gid
      FROM agent_mockup_receipts r LEFT JOIN draft_artwork a ON a.id = r.asset_id AND a.shop_id = r.shop_id
      WHERE r.shop_id = ? AND r.actor_id = ? AND r.idempotency_key = ?`)
      .bind(owner.id, actor, idempotencyKey).first();
    async function result(saved, replayed) {
      if (saved.fingerprint !== fingerprint) {
        fail('IDEMPOTENCY_CONFLICT', 'This key already belongs to a different artwork attachment.', 409);
      }
      if (!saved.id || saved.sha256 !== sha || saved.role !== role) {
        fail('UPLOAD_UNVERIFIED', 'The saved attachment could not be verified.', 502);
      }
      let status = null;
      try { status = await fetchDraft(id, true); } catch { /* The receipt is committed even if Shopify is unavailable. */ }
      const observed = agentDraftState(id, status);
      const orderId = observed.orderId || saved.converted_order_gid;
      const availability = saved.state === 'removed' ? 'removed'
        : orderId ? (saved.converted_order_gid === orderId ? 'order' : 'conversion_pending')
          : observed.status ? (observed.status === 'COMPLETED' ? 'conversion_pending' : 'draft') : 'unknown';
      const storedItems = parse(saved.items_json, []);
      if (!replayed && (storedItems.length !== ids.length || !ids.every(id => storedItems.some(item => item.id === id))
        || saved.placement !== placement || saved.byte_size !== bytes.length || saved.content_type !== metadata.contentType)) {
        fail('UPLOAD_UNVERIFIED', 'The saved garment association could not be verified.', 502);
      }
      return {
        assetId: saved.asset_id, filename: saved.filename, contentType: saved.content_type, byteSize: saved.byte_size,
        sha256: saved.sha256, placement: saved.placement, role: saved.role, state: saved.state, replayed,
        lineItemIds: saved.state === 'active' ? storedItems.map(item => item.id) : [],
        lineItemKind: saved.item_kind, requestedLineItemIds: ids, availability,
        draft: { ...observed, orderId },
        selectionChanged: status ? await agentDraftVersion(status) !== expectedVersion : null,
        ...(replacement ? { replacedAssetId: replacement.assetId } : {}),
      };
    }
    const existing = await receipt();
    if (existing) return result(existing, true);

    const assetId = `draft_${(await hashText(JSON.stringify([owner.id, actor, idempotencyKey, fingerprint]))).slice(0, 32)}`;
    const key = `drafts/${id.split('/').pop()}/${assetId}/${metadata.filename}`;
    let selection, previous;
    try {
      const initial = await currentAgentSelection(id, expectedVersion, ids);
      if (replacement) await agentReplacementTarget(owner, initial.node, replacement, ids, placement, role);
      await storeVerifiedArtwork(key, bytes, metadata, sha);
      selection = await currentAgentSelection(id, expectedVersion, ids);
      if (replacement) previous = await agentReplacementTarget(owner, selection.node, replacement, ids, placement, role);
    } catch (error) {
      const raced = await receipt();
      if (raced) return result(raced, true);
      throw error;
    }
    const { node, items } = selection;
    const stamp = now();
    const swapTarget = `shop_id = ? AND draft_gid = ? AND id = ? AND revision = ?
      AND role = ? AND preview_kind = '' AND state = 'active' AND item_kind = 'draft'
      AND placement = ? AND items_json = ? AND converted_order_gid IS NULL AND converted_revision IS NULL
      AND NOT EXISTS (SELECT 1 FROM asset_manifests m WHERE m.id = draft_artwork.id)`;
    const swapBindings = previous ? [owner.id, id, previous.id, previous.revision, role, placement, previous.items_json] : [];
    const receiptKey = [owner.id, actor, idempotencyKey];
    // Fence against a conversion or edit already observed by the Worker. The Shopify
    // check above remains necessary because the projection can lag behind Shopify.
    const committed = await db.batch([
      db.prepare(`INSERT INTO draft_artwork
        (id, shop_id, draft_gid, object_key, filename, content_type, byte_size, sha256, role, placement,
         items_json, item_kind, revision, state, created_by, created_at, updated_at, preview_kind)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 1, 'active', ?, ?, ?, ''
        WHERE NOT EXISTS (SELECT 1 FROM agent_mockup_receipts WHERE shop_id = ? AND actor_id = ? AND idempotency_key = ?)
          AND NOT EXISTS (SELECT 1 FROM draft_order_projection WHERE shop_id = ? AND draft_gid = ?
            AND (order_gid IS NOT NULL OR status = 'COMPLETED' OR deleted_at IS NOT NULL OR shopify_updated_at > ?))
          AND ${previous ? `EXISTS (SELECT 1 FROM draft_artwork WHERE ${swapTarget})`
            : `(SELECT COUNT(*) FROM draft_artwork WHERE shop_id = ? AND draft_gid = ?
            AND state = 'active' AND preview_kind = '') < 100`}
        ON CONFLICT(id) DO NOTHING`)
        .bind(assetId, owner.id, id, key, metadata.filename, metadata.contentType, bytes.length, sha, role, placement,
          JSON.stringify(items), actor, stamp, stamp, ...receiptKey, owner.id, id, node.updatedAt,
          ...(previous ? swapBindings : [owner.id, id])),
      ...(previous ? [db.prepare(`UPDATE draft_artwork SET state = 'removed', revision = revision + 1, updated_at = ?
        WHERE ${swapTarget}
          AND EXISTS (SELECT 1 FROM draft_artwork successor WHERE successor.id = ? AND successor.state = 'active')
          AND NOT EXISTS (SELECT 1 FROM agent_mockup_receipts WHERE shop_id = ? AND actor_id = ? AND idempotency_key = ?)`)
        .bind(stamp, ...swapBindings, assetId, ...receiptKey)] : []),
      db.prepare(`INSERT INTO agent_mockup_receipts (shop_id, actor_id, idempotency_key, fingerprint, asset_id)
        SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM draft_artwork WHERE id = ? AND shop_id = ? AND draft_gid = ?)
        ON CONFLICT(shop_id, actor_id, idempotency_key) DO NOTHING`)
        .bind(...receiptKey, fingerprint, assetId, assetId, owner.id, id),
      db.prepare(`INSERT INTO draft_artwork_events (id, shop_id, draft_gid, asset_id, actor_id, action, created_at)
        SELECT ?, ?, ?, ?, ?, 'upload', ? WHERE EXISTS (
          SELECT 1 FROM agent_mockup_receipts WHERE shop_id = ? AND actor_id = ? AND idempotency_key = ? AND asset_id = ?)
        ON CONFLICT(id) DO NOTHING`)
        .bind(`agent-upload:${assetId}`, owner.id, id, assetId, actor, stamp, ...receiptKey, assetId),
      ...(previous ? [db.prepare(`INSERT INTO draft_artwork_events (id, shop_id, draft_gid, asset_id, actor_id, action, created_at)
        SELECT ?, ?, ?, ?, ?, 'remove', ? WHERE EXISTS (
          SELECT 1 FROM agent_mockup_receipts WHERE shop_id = ? AND actor_id = ? AND idempotency_key = ? AND asset_id = ?)
        ON CONFLICT(id) DO NOTHING`)
        .bind(`agent-replace:${assetId}`, owner.id, id, previous.id, actor, stamp, ...receiptKey, assetId)] : []),
    ]);
    const saved = await receipt();
    if (saved) return result(saved, !committed[0].meta?.changes);
    const projection = await db.prepare(`SELECT status, order_gid, shopify_updated_at, deleted_at
      FROM draft_order_projection WHERE shop_id = ? AND draft_gid = ?`).bind(owner.id, id).first();
    if (projection?.order_gid || projection?.status === 'COMPLETED') {
      rejectAgentChange('DRAFT_CONVERTED', 'This draft became an order. Check the resulting order and select the current lines.',
        { id, status: projection.status, updatedAt: projection.shopify_updated_at, order: { id: projection.order_gid } });
    }
    if (projection?.deleted_at || projection?.shopify_updated_at > node.updatedAt) {
      rejectAgentChange('DRAFT_CHANGED', 'The draft changed in Shopify. Look up the draft and select its current garments again.', node);
    }
    if (replacement) {
      await agentReplacementTarget(owner, node, replacement, ids, placement, role);
      fail('UPLOAD_UNVERIFIED', 'The artwork replacement did not commit. Try again with the same key.', 502);
    }
    fail('TOO_MANY_FILES', 'This draft already has 100 files. Remove unused files before uploading more.', 422);
  }
  async function reassignAgentArtwork(id, { assetId, assetRevision, lineItemIds, expectedVersion, role, placement, sourcePlacement }, actor) {
    if (!enabled()) fail('DRAFT_ACCESS_REQUIRED', 'Draft orders are not enabled.', 503);
    if (!draftGid(id)) fail('INVALID_DRAFT_ID', 'Draft order ID is invalid.');
    if (!actor) fail('AGENT_ACTOR_REQUIRED', 'The authenticated artwork actor is required.', 403);
    if (!/^[a-f0-9]{64}$/.test(expectedVersion || '')) {
      fail('DRAFT_VERSION_REQUIRED', 'Look up the current draft before reassigning artwork.');
    }
    if (typeof assetId !== 'string' || !assetId || assetId.length > 160 || !Number.isSafeInteger(assetRevision)
      || assetRevision < 1 || !['mockup', 'design'].includes(role)) {
      fail('INVALID_ARTWORK_REFERENCE', 'Select the exact draft artwork ID, revision, and role.');
    }
    if ([placement, sourcePlacement].some(value => value !== undefined && !DRAFT_PLACEMENTS.includes(value))) {
      fail('INVALID_PLACEMENT', 'Choose an artwork placement.');
    }
    const ids = agentLineIds(lineItemIds);
    const owner = await shop();
    const intent = [owner.id, id, assetId, assetRevision, actor, role, expectedVersion, ids];
    if (placement !== undefined || sourcePlacement !== undefined) intent.push(placement ?? null, sourcePlacement ?? null);
    const eventId = `agent-assign:${await hashText(JSON.stringify(intent))}`;
    async function artwork() {
      const row = await db.prepare(`SELECT id, revision, placement, items_json, state, item_kind,
          converted_order_gid, converted_revision,
          EXISTS (SELECT 1 FROM asset_manifests m WHERE m.id = draft_artwork.id) AS has_order_manifest
        FROM draft_artwork WHERE shop_id = ? AND draft_gid = ? AND id = ? AND role = ? AND preview_kind = ''`)
        .bind(owner.id, id, assetId, role).first();
      if (!row) fail('ASSET_NOT_FOUND', 'Select artwork with the requested role on this draft.', 404);
      return row;
    }
    const receipt = () => db.prepare('SELECT id FROM draft_artwork_events WHERE id = ? AND shop_id = ? AND draft_gid = ? AND asset_id = ?')
      .bind(eventId, owner.id, id, assetId).first();
    function checkArtwork(row, node) {
      if (row.converted_order_gid || row.converted_revision != null || row.has_order_manifest || row.item_kind !== 'draft') {
        rejectAgentChange('DRAFT_CONVERTED', 'This artwork is associated with a Shopify order. No reassignment was made.', node);
      }
      if (row.revision !== assetRevision || row.state !== 'active') {
        fail('VERSION_CONFLICT', 'The artwork changed. List draft artwork and select the current version.', 409);
      }
      if (sourcePlacement !== undefined && row.placement !== sourcePlacement) {
        fail('INVALID_PLACEMENT', 'Select the artwork’s current placement.', 409);
      }
    }
    async function result(row, replayed, node) {
      if (!node) {
        try { node = await fetchDraft(id, true); } catch { /* The assignment was already committed. */ }
      }
      return {
        assetId, revision: row.revision, role, placement: row.placement, state: row.state, replayed,
        lineItemIds: row.state === 'active' ? parse(row.items_json, []).map(item => item.id) : [],
        lineItemKind: row.item_kind, draft: agentDraftState(id, node),
      };
    }
    if (await receipt()) return result(await artwork(), true);
    const { node, items } = await currentAgentSelection(id, expectedVersion, ids);
    checkArtwork(await artwork(), node);
    const stamp = now();
    const guard = `shop_id = ? AND draft_gid = ? AND id = ? AND role = ? AND revision = ?
      AND preview_kind = '' AND state = 'active' AND item_kind = 'draft'
      AND converted_order_gid IS NULL AND converted_revision IS NULL
      AND NOT EXISTS (SELECT 1 FROM asset_manifests m WHERE m.id = draft_artwork.id)
      AND NOT EXISTS (SELECT 1 FROM draft_order_projection p WHERE p.shop_id = ? AND p.draft_gid = ?
        AND (p.order_gid IS NOT NULL OR p.status = 'COMPLETED' OR p.deleted_at IS NOT NULL OR p.shopify_updated_at > ?))`;
    const guardValues = [owner.id, id, assetId, role, assetRevision, owner.id, id, node.updatedAt];
    const [audit] = await db.batch([
      db.prepare(`INSERT INTO draft_artwork_events (id, shop_id, draft_gid, asset_id, actor_id, action, created_at)
        SELECT ?, ?, ?, ?, ?, 'assign', ? WHERE EXISTS (SELECT 1 FROM draft_artwork WHERE ${guard})
        ON CONFLICT(id) DO NOTHING`).bind(eventId, owner.id, id, assetId, actor, stamp, ...guardValues),
      db.prepare(`UPDATE draft_artwork SET items_json = ?, placement = COALESCE(?, placement), revision = revision + 1, updated_at = ? WHERE ${guard}
        AND EXISTS (SELECT 1 FROM draft_artwork_events WHERE id = ?)`)
        .bind(JSON.stringify(items), placement ?? null, stamp, ...guardValues, eventId),
    ]);
    const saved = await artwork();
    if (await receipt()) return result(saved, !audit.meta?.changes, node);
    checkArtwork(saved, node);
    const latest = await currentAgentSelection(id, expectedVersion, ids);
    rejectAgentChange('DRAFT_CHANGED', 'The reassignment did not commit. Look up the draft and artwork again.', latest.node);
  }
  async function mutate(id, assetId, body, actor, remove = false) {
    const node = await fetchDraft(id);
    const owner = await shop();
    const row = await db.prepare(`SELECT * FROM draft_artwork WHERE shop_id = ? AND draft_gid = ? AND id = ? AND state = 'active'`)
      .bind(owner.id, id, assetId).first();
    if (!row) fail('ASSET_NOT_FOUND', 'This artwork is no longer attached. Refresh the draft.', 404);
    if (!Number.isInteger(body.revision) || row.revision !== body.revision) fail('VERSION_CONFLICT', 'Artwork changed on another device. Refresh before saving.', 409);
    if (remove && (node.order || row.converted_order_gid)) fail('DRAFT_CONVERTED', 'Converted artwork is retained with the purchased order.', 409);
    if (!remove && !DRAFT_PLACEMENTS.includes(body.placement)) fail('INVALID_PLACEMENT', 'Choose a print placement.');
    if (!remove && row.preview_kind === 'mobile-front' && body.placement !== 'front') fail('INVALID_PLACEMENT', 'Mobile previews must show the front.');
    const current = remove ? [] : node.order?.id ? await orderItems(node.order.id) : node.items;
    let selected = remove ? [] : await selectedItems(node, body.lineItemIds, current);
    if (!remove) {
      const prior = parse(row.items_json, []);
      if (Array.isArray(prior)) {
        const tagged = new Set(prior.filter(item => item.agentSelection === true).map(item => item.id));
        if (tagged.size) selected = agentItemSnapshots(selected, current, item => tagged.size === prior.length || tagged.has(item.id));
      }
    }
    const updated = await db.prepare(`UPDATE draft_artwork SET items_json = ?, item_kind = ?, placement = ?, state = ?, revision = revision + 1, updated_at = ?
      WHERE shop_id = ? AND id = ? AND revision = ? AND state = 'active'${remove ? " AND converted_order_gid IS NULL AND NOT EXISTS (SELECT 1 FROM asset_manifests WHERE id = draft_artwork.id)" : ''}`)
      .bind(JSON.stringify(selected), node.order ? 'order' : 'draft', remove ? row.placement : body.placement,
        remove ? 'removed' : 'active', now(), owner.id, assetId, body.revision).run();
    if (!updated.meta?.changes && remove) fail('DRAFT_CHANGED', 'This draft or its artwork changed. Refresh before removing files.', 409);
    if (!updated.meta?.changes) fail('VERSION_CONFLICT', 'Artwork changed on another device. Refresh before saving.', 409);
    await (await event(owner, id, assetId, actor, remove ? 'remove' : 'assign')).run();
    return detail(id);
  }
  async function markStudioCheckoutReady(id, readyAt) {
    const owner = await shop();
    await db.prepare(`UPDATE draft_order_projection SET studio_checkout_ready_at = ?
      WHERE shop_id = ? AND draft_gid = ? AND studio_checkout_ready_at IS NULL`)
      .bind(readyAt, owner.id, id).run();
  }
  async function studioCheckoutActivity(params, clock = Date.now()) {
    if (!enabled()) fail('DRAFT_ACCESS_REQUIRED', 'Draft order access is required to view checkout exports.', 403);
    const validDate = text => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(text || '') && Number.isFinite(Date.parse(text));
    const after = params.get('after'), before = params.get('before');
    if (!validDate(after) || !validDate(before) || after >= before)
      fail('INVALID_RANGE', 'Choose a valid Studio Activity date range.');
    const limit = Number(params.get('limit') ?? 60);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      fail('INVALID_LIMIT', 'Choose a page size between 1 and 100.');
    const cursor = params.get('cursor');
    const [cursorDate, cursorId, extra] = cursor ? cursor.split('|') : [];
    if (cursor && (!validDate(cursorDate) || !/^draft_[a-f0-9]{32}$/.test(cursorId || '') || extra !== undefined))
      fail('INVALID_CURSOR', 'Refresh Studio Activity and try again.');
    const owner = await shop();
    const configuredHours = Number(env.RETAIN_PREVIEW_HOURS);
    const hours = Number.isFinite(configuredHours) && configuredHours > 0 ? configuredHours : 24;
    const cutoff = new Date(clock - hours * 3600_000).toISOString();
    const paid = `m.order_gid = p.order_gid AND json_extract(p.summary_json, '$.financialStatus') IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')`;
    const query = db.prepare(`SELECT a.id, a.filename, a.content_type, a.byte_size, a.items_json, a.role, a.placement, a.preview_kind,
        p.draft_gid, p.studio_checkout_ready_at AS ready_at,
        CASE WHEN ${paid} THEN p.order_gid END AS order_gid,
        CASE WHEN ${paid} THEN json_extract(p.summary_json, '$.orderName') END AS order_name
      FROM draft_order_projection p
      JOIN draft_artwork a ON a.shop_id = p.shop_id AND a.draft_gid = p.draft_gid
      LEFT JOIN asset_manifests m ON m.id = a.id AND m.shop_id = a.shop_id AND m.state = 'active'
      WHERE p.shop_id = ? AND p.studio_checkout_ready_at >= ? AND p.studio_checkout_ready_at < ?
        AND a.state = 'active' AND a.created_by = 'studio-checkout'
        AND ((p.deleted_at IS NULL AND p.studio_checkout_ready_at >= ?) OR (${paid}))
        ${cursor ? 'AND (p.studio_checkout_ready_at < ? OR (p.studio_checkout_ready_at = ? AND a.id < ?))' : ''}
      ORDER BY p.studio_checkout_ready_at DESC, a.id DESC LIMIT ?`);
    const { results = [] } = await query.bind(owner.id, after, before, cutoff,
      ...(cursor ? [cursorDate, cursorDate, cursorId] : []), limit + 1).all();
    const page = results.slice(0, limit), last = page.at(-1), hasMore = results.length > limit;
    return { items: page.map(row => {
      const lines = parse(row.items_json, []);
      const workspaces = new Set(lines.map(line => line.customAttributes?.find(attr => attr.key === '_preparedItemId')?.value || ''));
      const workspace = workspaces.size === 1 ? workspaces.values().next().value : '';
      return {
        id: row.id, filename: row.filename, contentType: row.content_type, size: row.byte_size, uploadedAt: row.ready_at,
        metadata: { source: 'studio-checkout', designref: row.draft_gid, workspaceid: workspace,
          producttitle: lines[0]?.title || '', side: row.placement === 'other' ? '' : row.placement,
          role: row.preview_kind === 'mobile-front' ? 'mobile-preview' : row.role,
          ordergid: row.order_gid || '', ordername: row.order_name || '' },
      };
    }), hasMore, cursor: hasMore ? `${last.ready_at}|${last.id}` : null };
  }
  async function findAsset(assetId) {
    const owner = await shop();
    return db.prepare(`SELECT id, object_key, filename FROM draft_artwork WHERE shop_id = ? AND id = ? AND state = 'active'`).bind(owner.id, assetId).first();
  }
  async function deleted(id) {
    if (!draftGid(id)) return;
    const owner = await shop();
    await db.prepare(`UPDATE draft_order_projection SET deleted_at = ?, synced_at = ? WHERE shop_id = ? AND draft_gid = ?`)
      .bind(now(), now(), owner.id, id).run(); // Preserve artwork; deletion is not conversion.
  }
  async function reconcile({ orderId } = {}) {
    if (!enabled()) return;
    const owner = await shop();
    if (orderId) {
      const known = (await db.prepare(`SELECT draft_gid FROM draft_order_projection WHERE shop_id = ? AND order_gid = ?`).bind(owner.id, orderId).all()).results || [];
      if (known.length) {
        for (const row of known) await detail(row.draft_gid);
      } else {
        // Shopify can deliver orders/paid before draft_orders/update. Check a bounded
        // recent conversion page; the rotating cron repairs older/missed transitions.
        const data = await graphql(LIST_QUERY, { query: 'status:completed', after: null }, 'PrintMODrafts');
        const converted = data.draftOrders?.nodes?.find(node => node.order?.id === orderId);
        if (converted && ((await rows(converted.id)).length || (await preparation(converted.id))?.target_date)) await detail(converted.id);
      }
      return;
    }
    // Oldest-checked first rotates through prepared drafts instead of starving later rows.
    // Artwork can be committed without a commerce projection on the narrow upload path.
    const pending = (await db.prepare(`SELECT DISTINCT p.draft_gid AS draft_gid, p.synced_at AS synced_at FROM draft_order_projection p
      LEFT JOIN draft_artwork a ON a.shop_id = p.shop_id AND a.draft_gid = p.draft_gid AND a.state = 'active'
      LEFT JOIN draft_preparation d ON d.shop_id = p.shop_id AND d.draft_gid = p.draft_gid
      WHERE p.shop_id = ? AND p.deleted_at IS NULL AND (
        (a.id IS NOT NULL AND (p.order_gid IS NULL OR a.converted_revision IS NULL OR a.converted_revision <> a.revision))
        OR (d.target_date IS NOT NULL AND (d.promoted_revision IS NULL OR d.promoted_revision <> d.revision)))
      UNION ALL
      SELECT a.draft_gid, MAX(a.updated_at) AS synced_at FROM draft_artwork a
      LEFT JOIN draft_order_projection p ON p.shop_id = a.shop_id AND p.draft_gid = a.draft_gid
      WHERE a.shop_id = ? AND p.draft_gid IS NULL AND a.state = 'active' AND a.sync_error IS NOT 'DRAFT_NOT_FOUND'
      GROUP BY a.draft_gid
      ORDER BY synced_at, draft_gid LIMIT 20`).bind(owner.id, owner.id).all()).results || [];
    for (const row of pending) {
      try { await detail(row.draft_gid); }
      catch (error) {
        if (error.code === 'DRAFT_NOT_FOUND') await deleted(row.draft_gid);
        else {
          await db.prepare(`UPDATE draft_order_projection SET synced_at = ? WHERE shop_id = ? AND draft_gid = ?`).bind(now(), owner.id, row.draft_gid).run();
        }
        await db.prepare(`UPDATE draft_artwork SET sync_error = ?, updated_at = ?
          WHERE shop_id = ? AND draft_gid = ? AND state = 'active'`)
          .bind(error.code || 'DRAFT_SYNC_FAILED', now(), owner.id, row.draft_gid).run();
      }
    }
  }
  async function handle(request, actor) {
    if (!enabled()) fail('DRAFT_ACCESS_REQUIRED', 'Draft orders are not enabled yet. The app owner needs to approve Shopify draft order access.', 503);
    const url = new URL(request.url);
    const parts = url.pathname.slice('/order-manager/v1/drafts'.length).split('/').filter(Boolean).map(decodeURIComponent);
    if (!parts.length && request.method === 'GET') return list({ after: url.searchParams.get('cursor'), query: url.searchParams.get('q') || '', status: url.searchParams.get('status') || 'active' });
    const id = draftGid(parts[0]);
    if (!id) fail('INVALID_DRAFT_ID', 'Draft order ID is invalid.');
    if (parts.length === 1 && request.method === 'GET') return detail(id);
    if (parts.length === 2 && parts[1] === 'target-date' && request.method === 'PATCH') return saveTargetDate(id, await request.json(), actor);
    if (parts.length === 2 && parts[1] === 'assets' && request.method === 'POST') return upload(id, await request.formData(), actor);
    if (parts.length === 3 && parts[1] === 'assets' && ['PATCH', 'DELETE'].includes(request.method))
      return mutate(id, parts[2], await request.json(), actor, request.method === 'DELETE');
    fail('METHOD_NOT_ALLOWED', 'This draft action is unavailable.', 405);
  }
  return { handle, detail, list, findAsset, deleted, reconcile, enabled, markStudioCheckoutReady, studioCheckoutActivity,
    attachAgentMockup, reassignAgentArtwork };
}
