import { DRAFT_PLACEMENTS, draftLineIdentity, draftUploadMetadata } from './draft-orders.mjs';

const ORDER_GID = /^gid:\/\/shopify\/Order\/\d+$/;
const LINE_GID = /^gid:\/\/shopify\/LineItem\/\d+$/;
const roles = ['mockup', 'design'];
const keyPattern = /^[A-Za-z0-9._:-]{16,100}$/;

function fail(code, message, status = 400, details) {
  throw Object.assign(new Error(message), { code, status, details });
}

function hex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256(bytes) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

const hashJson = value => sha256(new TextEncoder().encode(JSON.stringify(value)));

export function agentPaidOrderVersion(node) {
  const lines = node.items.map(line => [line.id, line.quantity, line.currentQuantity ?? line.quantity,
    line.variant?.id ?? line.variantId ?? null, draftLineIdentity(line)]);
  lines.sort(([a], [b]) => a.localeCompare(b));
  return hashJson([node.id, node.updatedAt, node.displayFinancialStatus ?? null, node.cancelledAt ?? null, lines]);
}

function orderState(id, node) {
  return {
    id, financialStatus: node?.displayFinancialStatus ?? null, cancelledAt: node?.cancelledAt ?? null,
    updatedAt: node?.updatedAt ?? null, observedAt: node ? new Date().toISOString() : null,
  };
}

// Keep reads and compare-and-swap on the same canonical snapshot. In particular,
// neither a link-only change nor a shared blob with another role can escape it.
const linkSnapshot = `(
  SELECT json_group_array(json_array(line_item_id, design_ref, role, side, source_key, placement,
    assignment_status, assignment_label, origin_draft_gid, preview_kind))
  FROM (SELECT l.* FROM asset_manifest_links l WHERE l.asset_id = m.id ORDER BY line_item_id, design_ref, role, side)
)`;
const manifestSnapshot = `json_array(m.object_key, m.filename, m.content_type, m.byte_size, m.sha256,
  m.state, m.source_key, m.created_by, m.updated_at, m.line_item_id, m.design_ref, m.role, m.side, m.preview_kind)`;
const selectAssets = `SELECT m.*, ${linkSnapshot} AS links_json, ${manifestSnapshot} AS manifest_json
  FROM asset_manifests m WHERE m.shop_id = ? AND m.order_gid = ? AND m.preview_kind = ''`;
const unchangedAsset = `EXISTS (SELECT 1 FROM asset_manifests m WHERE m.shop_id = ? AND m.order_gid = ? AND m.id = ?
  AND ${manifestSnapshot} = ? AND ${linkSnapshot} = ?)`;
const currentProjection = `NOT EXISTS (SELECT 1 FROM order_projection
  WHERE shop_id = ? AND order_gid = ? AND shopify_updated_at > ?)`;
const assignmentCommitted = `EXISTS (SELECT 1 FROM order_artwork_mutations WHERE id = ? AND attempt_id = ?)`;

function assetLinks(row) {
  const links = JSON.parse(row.links_json);
  if (!links.length) links.push([
    row.line_item_id, row.design_ref, row.role, row.side, row.source_key, '', '', '', '', row.preview_kind,
  ]);
  return links.filter(link => roles.includes(link[2]) && !link[9]);
}

function effectivePlacement(link) {
  return link[5] || link[3] || 'other';
}

function assignedIds(links) {
  return [...new Set(links.filter(link => LINE_GID.test(link[0] || '') && link[6] !== 'needs_review').map(link => link[0]))].sort();
}

async function artworkRevision(row, role) {
  const hash = await hashJson([row.id, role, row.manifest_json, row.links_json]);
  return Number.parseInt(hash.slice(0, 13), 16) + 1;
}

export async function readPaidArtworkSnapshot(db, shopId, gid) {
  const result = await db.prepare(selectAssets + " AND m.state = 'active' ORDER BY m.created_at, m.id").bind(shopId, gid).all();
  const rows = [], revisions = new Map();
  for (const row of result.results || []) {
    const links = assetLinks(row);
    for (const role of new Set(links.map(link => link[2]))) {
      const revision = await artworkRevision(row, role);
      revisions.set(row.id + ':' + role, revision);
      for (const link of links.filter(link => link[2] === role)) {
        const manual = String(link[4] || row.source_key || '').startsWith('manual-upload:');
        rows.push({
          assetId: row.id, name: row.filename, contentType: row.content_type, byteSize: row.byte_size, sha256: row.sha256,
          lineItemId: link[0] || null, designRef: link[1] || null, role, side: link[3] || null, placement: link[5] || (manual && !link[3] ? 'other' : null),
          assignmentStatus: link[6] || null, assignmentLabel: link[7] || null, originDraftId: link[8] || null,
          manualUpload: manual, removable: manual, revision,
        });
      }
    }
  }
  return { rows, revisions };
}

function exactInputs(id, actor, expectedVersion, lineItemIds, role, allowed) {
  if (typeof id !== 'string' || !ORDER_GID.test(id)) fail('INVALID_REFERENCE', 'Choose an exact Shopify order ID.');
  if (!actor) fail('AGENT_ACTOR_REQUIRED', 'An authenticated artwork actor is required.', 403);
  if (!roles.includes(role)) fail('INVALID_ARTWORK_ROLE', 'Choose a mockup or print artwork.');
  if (!/^[a-f0-9]{64}$/.test(expectedVersion || '')) fail('ORDER_VERSION_REQUIRED', 'Look up the current order and select its garments.');
  if (!Array.isArray(lineItemIds) || !lineItemIds.length || lineItemIds.length > 500 ||
    lineItemIds.some(value => typeof value !== 'string' || value.length > 160 || !LINE_GID.test(value))) {
    fail('ITEMS_REQUIRED', 'Select exact Shopify garment line IDs on this order.');
  }
  const ids = [...new Set(lineItemIds)].sort();
  if (allowed != null && (!Array.isArray(allowed) || ids.some(value => !allowed.includes(value)))) {
    fail('RECORD_NOT_AVAILABLE', 'This order garment is outside the connection’s granted access.', 403);
  }
  return ids;
}

function checkAssetReference(assetId, revision) {
  if (typeof assetId !== 'string' || !assetId || assetId.length > 160 || !Number.isSafeInteger(revision) || revision < 1) {
    fail('INVALID_ARTWORK_REFERENCE', 'Select the exact existing artwork ID and revision.');
  }
}

function checkPlacement(placement) {
  if (!DRAFT_PLACEMENTS.includes(placement)) fail('INVALID_PLACEMENT', 'Choose an artwork placement.');
}

export function createOrderAgentPaidMockup(env, deps) {
  const db = env.ORDER_DB;
  const bucket = env.R2_BUCKET;

  const snapshot = (owner, id, assetId) => db.prepare(selectAssets + ' AND m.id = ?').bind(owner.id, id, assetId).first();
  const snapshotBindings = (owner, id, row) => [owner.id, id, row.id, row.manifest_json, row.links_json];

  async function selectOrder(id, expectedVersion, ids) {
    const node = await deps.readOrderSelection(id);
    if (node?.id !== id) fail('RECORD_NOT_AVAILABLE', 'This order is not available.', 404);
    if (await agentPaidOrderVersion(node) !== expectedVersion) {
      fail('ORDER_CHANGED', 'The order changed. Look up its current garment lines and try again.', 409, { order: orderState(id, node) });
    }
    for (const lineId of ids) {
      const line = node.items.find(item => item.id === lineId);
      const quantity = line?.currentQuantity ?? line?.quantity;
      if (!Number.isSafeInteger(quantity) || quantity <= 0 || deps.isGarmentLine?.(line) !== true) {
        fail('INVALID_MOCKUP_ASSIGNMENT', 'Select only current garment lines on this order.', 422);
      }
    }
    return node;
  }

  async function targetArtwork(owner, id, assetId, revision, role, allowed, order, sourcePlacement) {
    const row = await snapshot(owner, id, assetId);
    if (!row || !assetLinks(row).some(link => link[2] === role)) {
      fail('ASSET_NOT_FOUND', 'Select existing artwork with the requested role on this order.', 404);
    }
    if (row.state !== 'active' || await artworkRevision(row, role) !== revision) {
      fail('VERSION_CONFLICT', 'The artwork changed. List order artwork and select the current version.', 409);
    }
    const links = assetLinks(row).filter(link => link[2] === role &&
      (sourcePlacement === undefined || effectivePlacement(link) === sourcePlacement));
    if (!links.length) fail('INVALID_MOCKUP_ASSIGNMENT', 'Select the artwork’s current placement.', 409);
    if (allowed != null && links.some(link => {
      const line = order.items.find(item => item.id === link[0]);
      return link[6] === 'needs_review' || !allowed.includes(link[0]) ||
        !line || (line.currentQuantity ?? line.quantity) <= 0 || deps.isGarmentLine?.(line) !== true;
    })) {
      fail('RECORD_NOT_AVAILABLE', 'This connection cannot edit artwork with unassigned or out-of-scope source garments.', 403);
    }
    const placements = [...new Set(links.map(effectivePlacement))];
    const origins = [...new Set(links.map(link => link[8]).filter(Boolean))];
    if (placements.length !== 1 || origins.length > 1) {
      fail('AMBIGUOUS_ARTWORK_ASSIGNMENT', 'This file has distinct placement or draft associations that must be reviewed separately.', 409);
    }
    return { row, links, lineItemIds: assignedIds(links), placement: placements[0], origin: origins[0] || '' };
  }

  function verifyReplacement(target, ids) {
    const unassigned = target.links.every(link => !link[0]);
    const exact = target.links.every(link => link[6] !== 'needs_review' && LINE_GID.test(link[0] || '')) &&
      JSON.stringify(target.lineItemIds) === JSON.stringify(ids);
    if (!unassigned && !exact) {
      fail('INVALID_MOCKUP_ASSIGNMENT', 'Use the existing file’s exact current garments and placement.', 409);
    }
  }

  async function verifyObject(key, byteSize, hash, written) {
    try {
      const metadata = written ?? await bucket.head?.(key);
      const checksum = metadata?.checksums?.sha256;
      if (checksum) {
        if (metadata.size === byteSize && hex(new Uint8Array(checksum)) === hash) return;
      } else {
        const stored = await bucket.get(key);
        if (stored && (stored.size == null || stored.size === byteSize)) {
          const bytes = new Uint8Array(await stored.arrayBuffer());
          if (bytes.byteLength === byteSize && await sha256(bytes) === hash) return;
        }
      }
    } catch { /* Return the same safe error for inaccessible or corrupt private bytes. */ }
    fail('UPLOAD_UNVERIFIED', 'The private artwork could not be verified. Retry with the same key.', 502);
  }

  function addLinks(assetId, ids, role, placement, source, origin, stamp, guard, binds) {
    const side = placement === 'front' || placement === 'back' ? placement : '';
    return db.prepare(`INSERT INTO asset_manifest_links
      (asset_id, line_item_id, design_ref, role, side, source_key, created_at, placement, assignment_status, origin_draft_gid, preview_kind)
      SELECT ?, chosen.value, '', ?, ?, ?, ?, ?, 'assigned', ?, '' FROM json_each(?) AS chosen WHERE ${guard}
      ON CONFLICT(asset_id, line_item_id, design_ref, role, side) DO NOTHING`)
      .bind(assetId, role, side, source, stamp, placement, origin, JSON.stringify(ids), ...binds);
  }

  function removeRoleLinks(assetId, role, placement, guard, binds) {
    return db.prepare(`DELETE FROM asset_manifest_links WHERE asset_id = ? AND role = ? AND preview_kind = ''
      AND COALESCE(NULLIF(placement, ''), NULLIF(side, ''), 'other') = ? AND ${guard}`)
      .bind(assetId, role, placement, ...binds);
  }

  function sourceOverrides(owner, id, role, previous, operationId, guard, binds) {
    const keys = [];
    for (const link of previous.links) {
      const source = String(link[4] || '');
      if (source.startsWith('draft-upload:')) keys.push([source, '']);
      if (source.startsWith('previews/')) keys.push([source, link[0] || '']);
    }
    return db.prepare(`INSERT INTO order_artwork_source_overrides (shop_id, order_gid, role, source_key, line_item_id, operation_id)
      SELECT ?, ?, ?, json_extract(value,'$[0]'), json_extract(value,'$[1]'), ?
      FROM json_each(?) WHERE ${guard}
      ON CONFLICT(shop_id, order_gid, role, source_key, line_item_id) DO NOTHING`)
      .bind(owner.id, id, role, operationId, JSON.stringify(keys), ...binds);
  }

  async function result(owner, id, saved, role, allowed, replayed, order, expectedVersion, fallbackPlacement, linkSource) {
    if (!order) {
      try { order = await deps.readOrderSelection(id); } catch { /* The receipt is already committed. */ }
    }
    const row = await snapshot(owner, id, saved.id);
    if (!row) fail('UPLOAD_UNVERIFIED', 'The saved artwork could not be verified.', 502);
    const links = row.state === 'active' ? assetLinks(row).filter(link => link[2] === role) : [];
    const visible = links.filter(link => (linkSource === undefined || link[4] === linkSource) &&
      (allowed == null || allowed.includes(link[0])));
    const placements = [...new Set(visible.map(effectivePlacement))];
    return {
      assetId: row.id, filename: row.filename, contentType: row.content_type, byteSize: row.byte_size, sha256: row.sha256,
      role, placement: placements.length === 1 ? placements[0] : fallbackPlacement,
      revision: links.length ? await artworkRevision(row, role) : null,
      state: links.length ? 'active' : 'removed', availability: 'order', lineItemIds: assignedIds(visible), lineItemKind: 'order',
      replayed, order: orderState(id, order), selectionChanged: order ? await agentPaidOrderVersion(order) !== expectedVersion : null,
    };
  }

  async function attachArtwork(id, { file, lineItemIds, placement, expectedVersion, idempotencyKey, role = 'mockup',
    replacement, allowedLineItemIds: allowed }, actor) {
    if (!db || !bucket) fail('ARTWORK_STORAGE_UNAVAILABLE', 'Private artwork storage is unavailable.', 503);
    const ids = exactInputs(id, actor, expectedVersion, lineItemIds, role, allowed);
    if (!keyPattern.test(idempotencyKey || '')) fail('IDEMPOTENCY_KEY_REQUIRED', 'Provide a stable idempotency key for this attachment.');
    if (replacement !== undefined) checkAssetReference(replacement?.assetId, replacement?.revision);
    const metadata = draftUploadMetadata(file, role, placement);
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength !== file.size) fail('FILE_CHANGED', 'The file changed during upload. Select it again.');

    const owner = await deps.shop();
    const hash = await sha256(bytes);
    const fingerprint = await hashJson([id, ids, placement, hash,
      ...(role === 'design' ? [role] : []), ...(replacement ? [replacement.assetId, replacement.revision] : [])]);
    const assetId = await deps.stableAssetId(JSON.stringify(['agent-paid-mockup', owner.id, actor, idempotencyKey]));
    const source = 'agent-paid-mockup:' + fingerprint;
    // Preserve the original paid attachment receipts and their private R2 names.
    const storedName = metadata.contentType === 'image/png' ? hash + '.png' : hash;
    const objectKey = 'orders/' + id.split('/').at(-1) + '/assets/' + assetId + '/' + storedName;
    const filename = deps.safeAssetName(file.name);
    const side = placement === 'front' || placement === 'back' ? placement : '';
    const receipt = () => db.prepare('SELECT * FROM asset_manifests WHERE shop_id = ? AND id = ?').bind(owner.id, assetId).first();
    async function savedResult(saved, replayed, order) {
      if (saved.source_key !== source || saved.order_gid !== id || saved.created_by !== actor) {
        fail('IDEMPOTENCY_CONFLICT', 'This key already belongs to a different artwork attachment.', 409);
      }
      if (saved.sha256 !== hash || saved.byte_size !== bytes.length || saved.content_type !== metadata.contentType || saved.object_key !== objectKey) {
        fail('UPLOAD_UNVERIFIED', 'The saved artwork could not be verified.', 502);
      }
      if (replayed) await verifyObject(objectKey, bytes.length, hash);
      const answer = await result(owner, id, saved, role, allowed, replayed, order, expectedVersion, placement);
      if (!replayed && (answer.state !== 'active' || answer.placement !== placement ||
        JSON.stringify(answer.lineItemIds) !== JSON.stringify(ids))) {
        fail('UPLOAD_UNVERIFIED', 'The saved garment links could not be verified.', 502);
      }
      return replacement ? { ...answer, replacedAssetId: replacement.assetId } : answer;
    }
    const existing = await receipt();
    if (existing) return savedResult(existing, true);

    let order, previous;
    try {
      order = await selectOrder(id, expectedVersion, ids);
      if (replacement) verifyReplacement(await targetArtwork(owner, id, replacement.assetId, replacement.revision, role, allowed, order, placement), ids);
      const written = await bucket.put(objectKey, bytes, {
        sha256: hash, httpMetadata: { contentType: metadata.contentType }, customMetadata: { sha256: hash, source: 'agent-paid-artwork' },
      });
      await verifyObject(objectKey, bytes.length, hash, written);
      order = await selectOrder(id, expectedVersion, ids);
      if (replacement) {
        previous = await targetArtwork(owner, id, replacement.assetId, replacement.revision, role, allowed, order, placement);
        verifyReplacement(previous, ids);
      }
    } catch (error) {
      const raced = await receipt();
      if (raced) return savedResult(raced, true);
      throw error;
    }

    const stamp = new Date().toISOString();
    const operationId = 'attach:' + assetId;
    const nonce = crypto.randomUUID();
    const binds = [operationId, nonce];
    // Claim before changing links so a same-key concurrent request cannot restore
    // links that staff reassigned after the first request completed.
    const statements = [
      db.prepare(`INSERT INTO order_artwork_mutations
        (id, shop_id, order_gid, asset_id, role, action, actor_id, fingerprint, result_asset_id, attempt_id, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${currentProjection}
        AND NOT EXISTS (SELECT 1 FROM asset_manifests WHERE id = ?) ${previous ? 'AND ' + unchangedAsset : ''}
        ON CONFLICT(id) DO NOTHING`).bind(operationId, owner.id, id, previous?.row.id || assetId, role,
        previous ? 'replace' : 'attach', actor, fingerprint, assetId, nonce, stamp, owner.id, id, order.updatedAt, assetId,
        ...(previous ? snapshotBindings(owner, id, previous.row) : [])),
      db.prepare(`INSERT INTO asset_manifests
        (id, shop_id, order_gid, object_key, filename, content_type, byte_size, sha256, state,
          source_key, created_by, created_at, updated_at, line_item_id, role, side, preview_kind)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, '' WHERE ${assignmentCommitted}`)
        .bind(assetId, owner.id, id, objectKey, filename, metadata.contentType, bytes.length, hash, source,
          actor, stamp, stamp, ids[0], role, side || null, ...binds),
      addLinks(assetId, ids, role, placement, source, previous?.origin || '', stamp, assignmentCommitted, binds),
    ];
    if (previous) statements.push(
      sourceOverrides(owner, id, role, previous, operationId, assignmentCommitted, binds),
      removeRoleLinks(previous.row.id, role, previous.placement, assignmentCommitted, binds),
      db.prepare(`UPDATE asset_manifests SET state = 'deleted', deleted_at = ?, updated_at = ?
        WHERE id = ? AND shop_id = ? AND order_gid = ?
        AND NOT EXISTS (SELECT 1 FROM asset_manifest_links WHERE asset_id = ?) AND ${assignmentCommitted}`)
        .bind(stamp, stamp, previous.row.id, owner.id, id, previous.row.id, ...binds),
    );
    const [written] = await db.batch(statements);
    const saved = await receipt();
    if (saved) return savedResult(saved, !written.meta?.changes, order);
    if (replacement) await targetArtwork(owner, id, replacement.assetId, replacement.revision, role, allowed, order, placement);
    fail('ORDER_CHANGED', 'The order changed before the artwork committed. Look up the current order again.', 409);
  }

  async function reassignArtwork(id, { assetId, assetRevision, lineItemIds, expectedVersion, role,
    placement, sourcePlacement, idempotencyKey, allowedLineItemIds: allowed }, actor) {
    if (!db) fail('ARTWORK_STORAGE_UNAVAILABLE', 'Private artwork storage is unavailable.', 503);
    const ids = exactInputs(id, actor, expectedVersion, lineItemIds, role, allowed);
    checkAssetReference(assetId, assetRevision);
    if (placement !== undefined) checkPlacement(placement);
    if (sourcePlacement !== undefined) checkPlacement(sourcePlacement);
    if (idempotencyKey !== undefined && !keyPattern.test(idempotencyKey)) fail('IDEMPOTENCY_KEY_REQUIRED', 'Provide a stable reassignment key.');
    const owner = await deps.shop();
    const fingerprint = await hashJson([id, assetId, assetRevision, role, ids, placement ?? null, sourcePlacement ?? null]);
    const operationId = 'assign:' + await deps.stableAssetId(JSON.stringify([owner.id, actor, idempotencyKey ?? fingerprint]));
    const source = 'agent-order-assignment:' + operationId;
    const receipt = () => db.prepare('SELECT fingerprint FROM order_artwork_mutations WHERE id = ? AND shop_id = ?').bind(operationId, owner.id).first();
    async function savedResult(saved, replayed, order, fallbackPlacement) {
      if (saved.fingerprint !== fingerprint) fail('IDEMPOTENCY_CONFLICT', 'This key already belongs to a different artwork reassignment.', 409);
      const answer = await result(owner, id, { id: assetId }, role, allowed, replayed, order, expectedVersion, fallbackPlacement, source);
      if (!replayed && (answer.state !== 'active' || JSON.stringify(answer.lineItemIds) !== JSON.stringify(ids) ||
        answer.placement !== fallbackPlacement)) fail('UPLOAD_UNVERIFIED', 'The saved garment links could not be verified.', 502);
      return answer;
    }

    const existing = await receipt();
    if (existing) return savedResult(existing, true, undefined, placement);
    const order = await selectOrder(id, expectedVersion, ids);
    let previous;
    try {
      previous = await targetArtwork(owner, id, assetId, assetRevision, role, allowed, order, sourcePlacement);
    } catch (error) {
      const raced = await receipt();
      if (raced) return savedResult(raced, true, order, placement);
      throw error;
    }
    const nextPlacement = placement ?? previous.placement;
    checkPlacement(nextPlacement);
    const nextSide = nextPlacement === 'front' || nextPlacement === 'back' ? nextPlacement : '';
    if (assetLinks(previous.row).some(link => link[2] === role && effectivePlacement(link) !== previous.placement &&
      (effectivePlacement(link) === nextPlacement || (link[3] === nextSide && !link[1] && ids.includes(link[0]))))) {
      fail('ARTWORK_PLACEMENT_ALREADY_LINKED', 'This file already has another association in the destination placement. Review those links before reassigning.', 409);
    }
    const stamp = new Date().toISOString();
    const nonce = crypto.randomUUID();
    const binds = [operationId, nonce];
    const [written] = await db.batch([
      db.prepare(`INSERT INTO order_artwork_mutations
        (id, shop_id, order_gid, asset_id, role, action, actor_id, fingerprint, result_asset_id, attempt_id, created_at)
        SELECT ?, ?, ?, ?, ?, 'assign', ?, ?, ?, ?, ? WHERE ${currentProjection} AND ${unchangedAsset}
        ON CONFLICT(id) DO NOTHING`).bind(operationId, owner.id, id, assetId, role, actor, fingerprint, assetId, nonce, stamp,
        owner.id, id, order.updatedAt, ...snapshotBindings(owner, id, previous.row)),
      sourceOverrides(owner, id, role, previous, operationId, assignmentCommitted, binds),
      removeRoleLinks(assetId, role, previous.placement, assignmentCommitted, binds),
      addLinks(assetId, ids, role, nextPlacement, source, previous.origin, stamp, assignmentCommitted, binds),
    ]);
    const saved = await receipt();
    if (saved) return savedResult(saved, !written.meta?.changes, order, nextPlacement);
    await targetArtwork(owner, id, assetId, assetRevision, role, allowed, order, sourcePlacement);
    fail('ORDER_CHANGED', 'The order changed before the artwork committed. Look up the current order again.', 409);
  }

  return {
    attachArtwork,
    attachMockup: (id, options, actor) => attachArtwork(id, { ...options, role: 'mockup' }, actor),
    reassignArtwork,
  };
}
