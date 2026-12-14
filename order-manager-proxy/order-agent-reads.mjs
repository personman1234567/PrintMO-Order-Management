import { agentDraftVersion, matchDraftAssignments } from './draft-orders.mjs';

const DRAFT_FIELDS = 'id name status updatedAt invoiceSentAt order { id name displayFinancialStatus }';
const DRAFT_STATUS = 'query PrintMOAgentDraftStatus($id: ID!) { draftOrder(id: $id) { ' + DRAFT_FIELDS + ' } }';
const DRAFT_CREATION = [
  'query PrintMOAgentDraftCreation($id: ID!) { draftOrder(id: $id) { id status createdAt order { id }',
  'events(first: 2, query: "action:create comments:false") { nodes { __typename',
  '  ... on BasicEvent { action subjectId createdAt attributeToApp attributeToUser author appTitle arguments }',
  '} pageInfo { hasNextPage } } } }',
].join('\n');
const DRAFT_GARMENTS = [
  'query PrintMOAgentDraftGarments($id: ID!, $after: String) { draftOrder(id: $id) {', DRAFT_FIELDS,
  'lineItems(first: 100, after: $after) {',
  '  nodes { id title variantTitle sku quantity variant { id } customAttributes { key value } }',
  '  pageInfo { hasNextPage endCursor }',
  '} } }',
].join('\n');

const ORDER_STATUS = [
  'query PrintMOAgentOrderStatus($id: ID!) { order(id: $id) {',
  '  id name displayFinancialStatus displayFulfillmentStatus cancelledAt closedAt',
  '  metafield(namespace: "$app:printmo", key: "production_state_v1") { value }',
  '} }',
].join('\n');

const ORDER_ASSET_REFERENCE = 'query PrintMOAgentOrderAssetReference($id: ID!) { order(id: $id) { id name } }';
const ORDER_GARMENTS = [
  'query PrintMOAgentOrderGarments($id: ID!, $after: String) { order(id: $id) { id name updatedAt displayFinancialStatus cancelledAt',
  'lineItems(first: 100, after: $after) {',
  '  nodes { id title variantTitle sku quantity currentQuantity variant { id } customAttributes { key value } }',
  '  pageInfo { hasNextPage endCursor }',
  '} } }',
].join('\n');
const MOCKUP_PREVIEW_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
export const ORDER_AGENT_INLINE_PREVIEW_MAX_BYTES = 5 * 1024 * 1024;

function fail(code, message, status) {
  throw Object.assign(new Error(message), { code, status });
}

function checkRecord(record, env) {
  const shop = String(env.SHOPIFY_SHOP_DOMAIN || '').toLowerCase();
  const pattern = record?.kind === 'draft' ? /^gid:\/\/shopify\/DraftOrder\/\d+$/
    : record?.kind === 'order' ? /^gid:\/\/shopify\/Order\/\d+$/ : null;
  if (!pattern || typeof record.gid !== 'string' || !pattern.test(record.gid)) {
    fail('INVALID_REFERENCE', 'Choose an exact Shopify draft or order ID of the indicated type.', 400);
  }
  if (!shop || record.shop !== shop) fail('RECORD_NOT_AVAILABLE', 'This record is not available.', 404);
  return { shop, kind: record.kind, gid: record.gid };
}

function productionStatus(order, stages) {
  if (order.metafield == null) return { productionStatus: 'not_recorded', productionRevision: null };
  try {
    const state = JSON.parse(order.metafield.value);
    if (stages.has(state?.stage)) {
      return { productionStatus: state.stage, productionRevision: Number.isInteger(state.revision) ? state.revision : null };
    }
  } catch {
    // A recorded but malformed value does not describe a known stage.
  }
  return { productionStatus: 'unknown', productionRevision: null };
}

function groupOrderAssets(rows, revisions, includePrintFiles) {
  const grouped = new Map();
  for (const row of rows) {
    if (row.previewKind || (row.role !== 'mockup' && !(includePrintFiles && row.role === 'design'))) continue;
    const key = row.assetId + ':' + row.role;
    const placement = row.placement || row.side || null;
    let asset = grouped.get(key);
    if (!asset) {
      const revision = revisions.get(key);
      asset = { assetId: row.assetId, name: row.name, contentType: row.contentType, byteSize: row.byteSize,
        sha256: row.sha256, role: row.role, placement,
        ...(Number.isSafeInteger(revision) && revision > 0 ? { revision } : {}),
        links: [], assignmentStatus: 'unassigned', needsReassignment: false };
      grouped.set(key, asset);
    } else if (asset.placement !== placement) {
      asset.placement = null;
    }
    if (row.assignmentStatus === 'needs_review') {
      asset.assignmentStatus = 'needs_review';
      asset.needsReassignment = true;
    }
    if (row.lineItemId && row.assignmentStatus !== 'needs_review') {
      if (!asset.needsReassignment) asset.assignmentStatus = 'assigned';
      asset.links.push({ lineItemId: row.lineItemId, placement });
    }
  }
  return [...grouped.values()];
}

function manualOrderNumber(name) {
  return /^#?([A-Za-z0-9_-]{1,80})$/.exec(name || '')?.[1] || null;
}

function manualMockupAsset(row) {
  if (typeof row?.id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(row.id)) return null;
  const contentType = String(row.contentType || '').toLowerCase();
  const filename = typeof row.filename === 'string'
    ? row.filename.split(/[\\/]/).at(-1).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 255)
    : '';
  return {
    assetId: row.id,
    name: filename || 'Mockup',
    contentType: /^image\/[a-z0-9!#$&^_.+-]+$/.test(contentType) ? contentType : null,
    byteSize: Number.isSafeInteger(row.byteSize) && row.byteSize > 0 ? row.byteSize : null,
    sha256: /^[a-f0-9]{64}$/.test(row.sha256 || '') ? row.sha256 : null,
    role: 'mockup',
    source: 'manual-order-gallery',
    links: [],
    assignmentStatus: 'unassigned',
    needsReassignment: false,
  };
}

function orderMockupCoverage(assets, items, isGarmentLine, manualGalleryStatus) {
  const garments = items.filter(line => (line.currentQuantity ?? line.quantity) > 0 && isGarmentLine(line));
  const linkedByGarment = new Map(garments.map(line => [line.id, new Set()]));
  let unassignedMockupCount = 0;
  for (const asset of assets) {
    if (asset.role !== 'mockup') continue;
    const currentLinks = asset.links.filter(link => linkedByGarment.has(link.lineItemId));
    if (!currentLinks.length) unassignedMockupCount++;
    for (const link of currentLinks) linkedByGarment.get(link.lineItemId).add(asset.assetId);
  }
  return {
    unassignedMockupCount,
    garments: garments.map(line => {
      const mockupAssetIds = [...linkedByGarment.get(line.id)];
      return {
        ...lineFields(line), title: line.title,
        quantity: line.currentQuantity ?? line.quantity,
        mockupAssetIds,
        coverage: mockupAssetIds.length ? 'linked'
          : unassignedMockupCount || manualGalleryStatus !== 'checked' ? 'unverified' : 'missing',
      };
    }),
  };
}

function lineFields(line) {
  return { id: line.id, sku: line.sku || null, variantTitle: line.variantTitle || null, quantity: line.quantity,
    variantId: line.variant?.id || line.variantId || null };
}

function priorAssignment(row, lines) {
  return { placement: row.placement, garments: lines.map(lineFields) };
}

function storedLines(row) {
  try {
    const lines = JSON.parse(row.items_json);
    if (Array.isArray(lines) && lines.every(line => line && typeof line.id === 'string' &&
      (line.customAttributes == null || Array.isArray(line.customAttributes)))) return lines;
  } catch { /* An unreadable snapshot cannot support an assignment. */ }
  return [];
}

function attributeValues(line, name) {
  return [...new Set((line.customAttributes || [])
    .filter(value => value.key === name || value.key === '_' + name)
    .map(value => value.value).filter(value => typeof value === 'string' && value.length > 0))];
}

function printCharges(items, garments, isPrintLine) {
  const scopeKeys = ['batch_id', 'group_id', 'preparedOrderId', 'preparedConfigId', 'preparedItemId'];
  return items.filter(line => isPrintLine?.(line) ||
    ['batch_role', 'group_role'].some(key => attributeValues(line, key).includes('print'))).map(line => {
    const [parent, extraParent] = attributeValues(line, 'parent_id');
    const scope = scopeKeys.map(key => [key, attributeValues(line, key)]).filter(([, values]) => values.length);
    const variantId = /^[1-9]\d*$/.test(parent || '') ? 'gid://shopify/ProductVariant/' + parent : parent;
    const scoped = scope.some(([key]) => key === 'batch_id' || key === 'group_id');
    // Prepared checkout writes a variant parent ID and shared group or batch metadata.
    // Quantity, titles and variant identity alone cannot assign an aggregate print charge.
    const candidates = !extraParent && scoped && /^gid:\/\/shopify\/ProductVariant\/[1-9]\d*$/.test(variantId || '')
      ? garments.filter(garment => garment.variant?.id === variantId && scope.every(([key, values]) => {
        const matching = attributeValues(garment, key);
        return values.length === 1 && matching.length === 1 && matching[0] === values[0];
      })) : [];
    const linkedGarmentIds = candidates.length === 1 ? [candidates[0].id] : [];
    return { ...lineFields(line), title: line.title, linkedGarmentIds,
      assignmentStatus: linkedGarmentIds.length ? 'linked' : 'unassigned' };
  });
}

export function createOrderAgentReads(env, deps) {
  const db = env.ORDER_DB;
  const stages = deps.productionStages || new Set(['received', 'to_order', 'blanks_cart', 'blanks_ordered', 'print', 'completed']);

  async function readNode(record, query, operationName, variables = {}) {
    let result;
    try {
      result = await deps.graphql(env, query, { id: record.gid, ...variables }, operationName);
    } catch {
      fail('SOURCE_UNAVAILABLE', 'The Shopify record could not be checked. Try again.', 502);
    }
    if (result?.errors?.length || !result?.data || result.ok === false) {
      fail('SOURCE_UNAVAILABLE', 'The Shopify record could not be checked. Try again.', 502);
    }
    const node = result.data[record.kind === 'draft' ? 'draftOrder' : 'order'];
    if (node?.id !== record.gid) fail('RECORD_NOT_AVAILABLE', 'This record is not available.', 404);
    return node;
  }

  async function draftNode(record, withLines) {
    if (env.DRAFT_ORDERS_ENABLED !== '1') fail('SOURCE_UNAVAILABLE', 'Draft Orders is unavailable.', 503);
    if (!withLines) return readNode(record, DRAFT_STATUS, 'PrintMOAgentDraftStatus');
    let after = null, snapshot;
    const items = [];
    do {
      const page = await readNode(record, DRAFT_GARMENTS, 'PrintMOAgentDraftGarments', { after });
      if (snapshot && (page.updatedAt !== snapshot.updatedAt || page.order?.id !== snapshot.order?.id
        || page.status !== snapshot.status)) {
        fail('LINE_CHANGED', 'The draft changed while reading its lines. Try again.', 409);
      }
      snapshot ||= page;
      if (!Array.isArray(page.lineItems?.nodes)) fail('SOURCE_UNAVAILABLE', 'Draft lines were unavailable.', 502);
      items.push(...page.lineItems.nodes);
      const info = page.lineItems.pageInfo;
      if (!info?.hasNextPage) break;
      if (items.length >= 500 || !info.endCursor || info.endCursor === after) {
        fail('DRAFT_TOO_LARGE', 'This draft has too many lines to select safely.', 422);
      }
      after = info.endCursor;
    } while (after);
    return { ...snapshot, items };
  }

  async function orderNode(record) {
    return readNode(record, ORDER_STATUS, 'PrintMOAgentOrderStatus');
  }

  async function readOrderSelection(record) {
    record = checkRecord(record, env);
    if (record.kind !== 'order') fail('RECORD_NOT_AVAILABLE', 'This order is unavailable.', 404);
    let after = null, snapshot;
    const items = [];
    const seenCursors = new Set();
    const seenLines = new Set();
    for (let pageNumber = 0; pageNumber < 5; pageNumber++) {
      const page = await readNode(record, ORDER_GARMENTS, 'PrintMOAgentOrderGarments', { after });
      if (snapshot && (page.updatedAt !== snapshot.updatedAt || page.name !== snapshot.name
        || page.displayFinancialStatus !== snapshot.displayFinancialStatus || page.cancelledAt !== snapshot.cancelledAt)) {
        fail('LINE_CHANGED', 'The order changed while reading its lines. Try again.', 409);
      }
      snapshot ||= page;
      const nodes = page.lineItems?.nodes;
      const info = page.lineItems?.pageInfo;
      if (!Array.isArray(nodes) || typeof info?.hasNextPage !== 'boolean' || nodes.length > 100) {
        fail('SOURCE_UNAVAILABLE', 'Shopify order lines were unavailable.', 502);
      }
      for (const line of nodes) {
        if (!/^gid:\/\/shopify\/LineItem\/\d+$/.test(line?.id || '') || seenLines.has(line.id)
          || !Number.isInteger(line.currentQuantity ?? line.quantity)) {
          fail('LINE_CHANGED', 'The order lines could not be verified. Try again.', 409);
        }
        seenLines.add(line.id);
        items.push(line);
      }
      if (!info.hasNextPage) {
        const { id, name, updatedAt, displayFinancialStatus, cancelledAt } = snapshot;
        return { id, name, updatedAt, displayFinancialStatus, cancelledAt, items };
      }
      if (!info.endCursor || seenCursors.has(info.endCursor)) {
        fail('SOURCE_UNAVAILABLE', 'Shopify order lines could not be paged safely.', 502);
      }
      seenCursors.add(info.endCursor);
      after = info.endCursor;
    }
    fail('ORDER_TOO_LARGE', 'This order has too many lines to verify its garment coverage.', 422);
  }

  async function readManualGallery(orderNumber) {
    if (!orderNumber || !deps.manualMockups) return null;
    try {
      const rows = await deps.manualMockups(orderNumber);
      return Array.isArray(rows) ? rows : null;
    } catch {
      return null;
    }
  }

  async function loadOrderAssets(record, shopId, order, includePrintFiles) {
    const orderNumber = manualOrderNumber(order.name);
    const [{ rows, revisions }, manualRows] = await Promise.all([
      deps.paidArtworkSnapshot(shopId, record.gid),
      readManualGallery(orderNumber),
    ]);
    const canonical = groupOrderAssets(rows, revisions, includePrintFiles);
    const listedIds = new Set(canonical.map(asset => asset.assetId + ':' + asset.role));
    const manual = [];
    for (const row of manualRows ?? []) {
      const asset = manualMockupAsset(row);
      if (!asset) continue;
      const key = asset.assetId + ':' + asset.role;
      if (listedIds.has(key)) continue;
      listedIds.add(key);
      manual.push(asset);
    }
    return {
      orderNumber, manualGalleryStatus: manualRows ? 'checked' : 'unavailable',
      assets: [...canonical, ...manual].map(asset => {
        const previewReader = asset.source === 'manual-order-gallery' ? deps.readManualMockup : deps.readCanonicalMockup;
        if (asset.role !== 'mockup') return { ...asset, previewEligible: false };
        let previewUnavailableReason;
        if (!MOCKUP_PREVIEW_TYPES.has(asset.contentType)) previewUnavailableReason = 'unsupported_format';
        else if (asset.byteSize > ORDER_AGENT_INLINE_PREVIEW_MAX_BYTES) previewUnavailableReason = 'too_large';
        else if (!previewReader) previewUnavailableReason = 'unavailable';
        return {
          ...asset,
          previewEligible: !previewUnavailableReason,
          ...(previewUnavailableReason ? { previewUnavailableReason } : {}),
        };
      }),
    };
  }

  async function visibleLinkedOrder(record, node, canSeeOrder) {
    const gid = node.order?.id;
    if (!/^gid:\/\/shopify\/Order\/\d+$/.test(gid || '') || !await canSeeOrder?.(gid)) return null;
    return { kind: 'order', gid, shop: record.shop };
  }

  async function readStatus(record, { includeGarments = false, includePrintCharges = false, canSeeOrder } = {}) {
    record = checkRecord(record, env);
    if (record.kind === 'order') {
      const order = await orderNode(record);
      return { record, displayName: order.name, state: order.cancelledAt ? 'CANCELLED' : order.closedAt ? 'CLOSED' : 'OPEN',
        converted: null, conversionStatus: 'unknown', orderId: order.id,
        financialStatus: order.displayFinancialStatus || 'unknown', fulfillmentStatus: order.displayFulfillmentStatus || 'unknown',
        ...productionStatus(order, stages), observedAt: new Date().toISOString() };
    }

    const draft = await draftNode(record, includeGarments || includePrintCharges);
    const converted = Boolean(draft.order?.id) || draft.status === 'COMPLETED';
    const linked = await visibleLinkedOrder(record, draft, canSeeOrder);
    const order = linked && await orderNode(linked).catch(error => {
      if (!['RECORD_NOT_AVAILABLE', 'SOURCE_UNAVAILABLE'].includes(error.code)) throw error;
      return null;
    });
    const attachable = !converted && ['OPEN', 'INVOICE_SENT'].includes(draft.status);
    const invoiceEditEligible = !converted && draft.status === 'OPEN' && draft.invoiceSentAt === null;
    const result = { record, displayName: draft.name, state: draft.status || 'unknown', converted, attachable, invoiceEditEligible,
      conversionStatus: draft.order?.id ? 'converted' : converted ? 'transition_pending' : 'not_converted',
      orderId: linked?.gid || null, invoiceSentAt: draft.invoiceSentAt || null,
      financialStatus: order?.displayFinancialStatus || (linked && draft.order.displayFinancialStatus) || 'unknown',
      ...(order ? productionStatus(order, stages) : {
        productionStatus: converted ? 'unknown' : 'not_recorded', productionRevision: null,
      }), observedAt: new Date().toISOString() };
    if (includeGarments || includePrintCharges) {
      const garments = draft.items.filter(deps.isGarmentLine);
      if (includeGarments && attachable) {
        result.selectionVersion = await agentDraftVersion(draft);
        result.garments = garments.map(line => ({ ...lineFields(line), title: line.title }));
      }
      if (includePrintCharges) result.printCharges = printCharges(draft.items, garments, deps.isPrintLine);
    }
    return result;
  }

  async function listAssets(record, { canSeeOrder, includePrintFiles = false } = {}) {
    record = checkRecord(record, env);
    const shop = await deps.shop();
    if (record.kind === 'order') {
      const order = await readOrderSelection(record);
      const [{ assets, manualGalleryStatus }, selectionVersion] = await Promise.all([
        loadOrderAssets(record, shop.id, order, includePrintFiles),
        deps.paidOrderVersion?.(order),
      ]);
      return {
        record, displayName: order.name, observedAt: new Date().toISOString(), assets, manualGalleryStatus,
        ...(selectionVersion ? { selectionVersion } : {}),
        ...orderMockupCoverage(assets, order.items, deps.isGarmentLine, manualGalleryStatus),
      };
    }

    const draft = await draftNode(record, true);
    const linked = await visibleLinkedOrder(record, draft, canSeeOrder);
    const rows = (await db.prepare([
      'SELECT id, filename, content_type, byte_size, sha256, placement, items_json, item_kind, revision, role,',
      'converted_order_gid, converted_revision FROM draft_artwork',
      "WHERE shop_id = ? AND draft_gid = ? AND state = 'active' AND preview_kind = ''",
      includePrintFiles ? "AND role IN ('mockup', 'design')" : "AND role = 'mockup'",
      'ORDER BY created_at, id',
    ].join(' ')).bind(shop.id, record.gid).all()).results || [];
    const orderSnapshot = linked ? await deps.paidArtworkSnapshot(shop.id, linked.gid) : null;
    const orderAssets = orderSnapshot ? groupOrderAssets(
      orderSnapshot.rows.filter(row => row.originDraftId === record.gid), orderSnapshot.revisions, includePrintFiles,
    ) : [];
    const transferred = new Map(orderAssets.map(asset => [asset.assetId + ':' + asset.role, asset]));
    const converted = Boolean(draft.order?.id) || draft.status === 'COMPLETED';
    const assets = [];
    for (const row of rows) {
      const key = row.id + ':' + row.role;
      const orderAsset = transferred.get(key);
      if (orderAsset) {
        assets.push({ ...orderAsset,
          ...(orderAsset.needsReassignment ? { priorAssignment: priorAssignment(row, storedLines(row)) } : {}) });
        transferred.delete(key);
        continue;
      }
      // A fully transferred source without a current link has been replaced or removed on the order.
      if (linked && row.converted_order_gid === linked.gid && row.converted_revision === row.revision) continue;
      const base = { assetId: row.id, name: row.filename, contentType: row.content_type, byteSize: row.byte_size,
        sha256: row.sha256, role: row.role, revision: row.revision };
      if (converted) {
        assets.push({ ...base, links: [], assignmentStatus: linked || !draft.order?.id ? 'transfer_pending' : 'not_visible',
          needsReassignment: false });
        continue;
      }
      const saved = storedLines(row);
      const match = matchDraftAssignments(saved, draft.items, { sameKind: row.item_kind === 'draft' });
      assets.push({ ...base, links: match.needsReview ? [] : match.matched.map(line => ({ lineItemId: line.id, placement: row.placement })),
        assignmentStatus: match.needsReview ? 'needs_review' : 'assigned', needsReassignment: match.needsReview,
        ...(match.needsReview ? { priorAssignment: priorAssignment(row, saved) } : {}) });
    }
    for (const successor of transferred.values()) assets.push(successor);
    return { record, ...(linked ? { orderRecord: linked } : {}), observedAt: new Date().toISOString(), assets };
  }

  async function readMockup(record, assetId) {
    record = checkRecord(record, env);
    if (record.kind !== 'order' || typeof assetId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(assetId)) {
      fail('ASSET_NOT_AVAILABLE', 'This order mockup is unavailable.', 404);
    }
    const order = await readNode(record, ORDER_ASSET_REFERENCE, 'PrintMOAgentOrderAssetReference');
    const shop = await deps.shop();
    const { assets, orderNumber } = await loadOrderAssets(record, shop.id, order, false);
    const asset = assets.find(item => item.assetId === assetId);
    if (asset?.previewUnavailableReason === 'too_large') {
      fail('PREVIEW_TOO_LARGE', 'This mockup is too large for an inline preview.', 413);
    }
    if (!asset?.previewEligible) fail('ASSET_NOT_AVAILABLE', 'This order mockup is unavailable.', 404);
    const preview = asset.source === 'manual-order-gallery'
      ? await deps.readManualMockup(orderNumber, assetId)
      : await deps.readCanonicalMockup(shop.id, record, assetId);
    if (!preview || !MOCKUP_PREVIEW_TYPES.has(preview.contentType) || !preview.bytes?.byteLength) {
      fail('ASSET_NOT_AVAILABLE', 'This order mockup is unavailable.', 404);
    }
    return { assetId, name: asset.name, contentType: preview.contentType, bytes: preview.bytes };
  }

  async function readDraftCreation(record) {
    record = checkRecord(record, env);
    if (record.kind !== 'draft' || env.DRAFT_ORDERS_ENABLED !== '1') return null;
    try {
      return await readNode(record, DRAFT_CREATION, 'PrintMOAgentDraftCreation');
    } catch (error) {
      if (error?.code === 'RECORD_NOT_AVAILABLE') return null;
      throw error;
    }
  }

  return { readStatus, listAssets, readMockup, readOrderSelection, readDraftCreation };
}
