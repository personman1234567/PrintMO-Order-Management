import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { DRAFT_PLACEMENTS } from './draft-orders.mjs';
import { readAgentImage, readAgentImageBody } from './order-agent-image.mjs';
import { hasAutomaticDraftAccess, permitsAutomaticDraft } from './order-agent-draft-policy.mjs';

const base = '/order-manager/agent/v1';
const mcpPath = base + '/mcp';
const uploadPath = base + '/upload';
const authorizePath = base + '/authorize';
const connectScope = 'order-manager:connect';
const scopes = { read_status: 'status:read', list_assets: 'assets:read', preview_mockup: 'assets:read' };
const imageRoles = { attach_order_mockup: 'mockup', attach_mockup: 'mockup', replace_mockup: 'mockup',
  attach_print_file: 'design', replace_print_file: 'design' };
const orderOnlyTools = new Set(['preview_mockup', 'attach_order_mockup']);
const replacementTools = new Set(['replace_mockup', 'replace_print_file']);
const standingScopes = {
  draft: new Set(['status:read', 'assets:read', 'mockup:write', 'printfile:read', 'printfile:write']),
  order: new Set(['status:read', 'assets:read', 'printfile:read']),
};
const gidPatterns = { draft: /^gid:\/\/shopify\/DraftOrder\/[1-9]\d*$/, order: /^gid:\/\/shopify\/Order\/[1-9]\d*$/ };
const tokenPattern = /^pmo_[A-Za-z0-9_-]{43}$/;
// Legacy inline input stays bounded. Local file uploads use the binary route.
const base64Limit = Math.ceil(10 * 1024 * 1024 / 3) * 4;
const encoder = new TextEncoder();

const recordInput = z.strictObject({
  shop: z.string().max(255),
  kind: z.enum(['draft', 'order']),
  gid: z.string().max(128),
});
const fileInput = z.strictObject({
  file_id: z.string().min(1).max(512),
  download_url: z.string().max(16_384),
  file_name: z.string().max(512).optional(),
  mime_type: z.string().max(120).optional(),
});
const localPngInput = z.strictObject({
  filename: z.string().min(1).max(255),
  dataBase64: z.string().min(1).max(base64Limit),
});
const garmentSelection = {
  record: recordInput, lineItemIds: z.array(z.string().min(1).max(160)).min(1).max(100),
  selectionVersion: z.string().regex(/^[0-9a-f]{64}$/),
};
const existingArtwork = { assetId: z.string().min(1).max(160), assetRevision: z.number().int().positive() };
const attachmentInput = {
  ...garmentSelection, placement: z.enum(DRAFT_PLACEMENTS),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{16,80}$/),
  file: fileInput.optional(), localPng: localPngInput.optional(),
  localImage: localPngInput.extend({ contentType: z.string().max(120).optional() }).optional(),
};
const descriptions = {
  read_status: 'Read Shopify commerce and recorded Order Manager production status. For mixed edits, check the invoice and read garments and print charges before and after any separately authorized unsent quote edit. Aggregated charges can be unassigned.',
  list_assets: 'List the saved private mockups and garment coverage on the exact record. On orders this includes the staff gallery. An unassigned proof needs review before a missing-proof decision. Set includePrintFiles to verify print files separately.',
  preview_mockup: 'Show one original private image from list_assets on the exact Shopify order. Use the returned asset ID. This displays the existing Order Manager file.',
  attach_order_mockup: 'Add an image proof up to 50 MB to one exact current garment line of a Shopify order. Verify the intended garment, artwork and placement against the order and any authorized customer correspondence. Use the latest selectionVersion and garment ID from list_assets. Reuse the upload key on retry.',
  attach_mockup: 'Attach one internal image mockup up to 50 MB to selected garment lines on an exact Shopify draft or order using its current selectionVersion. Use a new idempotency key only for a new intended attachment. Stop and reselect the record or garments on a conflict.',
  replace_mockup: 'Replace one existing internal mockup with an image up to 50 MB on an exact Shopify draft or order. Use the assetId, garment line IDs, placement, and revision from list_assets. Pass that revision as assetRevision and use the current selectionVersion from read_status for drafts or list_assets for orders. Use a new idempotency key only for a new intended replacement.',
  attach_print_file: 'Attach an explicitly selected image up to 50 MB as a private print file on exact draft or order garment lines and the selected placement. Use the actual file and current selection. This does not approve the artwork, change the quote, set dimensions, or make the job print-ready.',
  replace_print_file: 'Replace one existing private draft or order print file with an image up to 50 MB. Use the exact print file assetId and revision from list_assets with includePrintFiles, plus its existing garments, placement and current selectionVersion. Use a new idempotency key for a new replacement.',
  reassign_artwork: 'Repair one saved mockup or print file on an exact draft or order. Use its asset ID and revision and select exact current garments. Omit placement to retain it or supply the confirmed new placement. If the exact file has several existing placements, use sourcePlacement to select the group being corrected. The bytes and role stay the same. Confirm the intended destination if the evidence does not establish it.',
};
const schemas = {
  read_status: { record: recordInput, includeGarments: z.boolean().optional(), includePrintCharges: z.boolean().optional() },
  list_assets: { record: recordInput, includePrintFiles: z.boolean().optional() },
  preview_mockup: { record: recordInput, assetId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/) },
  attach_order_mockup: { ...attachmentInput, lineItemIds: z.array(z.string().regex(/^gid:\/\/shopify\/LineItem\/\d+$/)).length(1) },
  attach_mockup: attachmentInput,
  replace_mockup: { ...attachmentInput, ...existingArtwork },
  attach_print_file: attachmentInput,
  replace_print_file: { ...attachmentInput, ...existingArtwork },
  reassign_artwork: { ...garmentSelection, ...existingArtwork, role: z.enum(['mockup', 'design']),
    placement: z.enum(DRAFT_PLACEMENTS).optional(), sourcePlacement: z.enum(DRAFT_PLACEMENTS).optional(),
    idempotencyKey: attachmentInput.idempotencyKey.optional() },
};

function failure(code, message) {
  return Object.assign(new Error(message), { code, status: 400 });
}

function loadShopArtworkRole(env) {
  try {
    const role = JSON.parse(env.ORDER_AGENT_SHOP_ARTWORK_ROLE || 'null');
    return typeof role?.grantId === 'string' && typeof role.shop === 'string' &&
      typeof role.paidMockupWrite === 'boolean' ? role : null;
  } catch {
    return null;
  }
}

function loadGrants(env, shopDomain) {
  const role = loadShopArtworkRole(env);
  try {
    const configured = JSON.parse(env.ORDER_AGENT_GRANTS || '[]');
    if (!Array.isArray(configured)) return [];
    return configured.filter(grant =>
      grant && /^[a-zA-Z0-9_-]{1,80}$/.test(grant.id || '') && /^[a-f0-9]{64}$/.test(grant.tokenSha256 || '') &&
      grant.shop === shopDomain && Date.parse(grant.expiresAt) > Date.now() && Array.isArray(grant.records) &&
      configured.filter(other => other?.id === grant.id || other?.tokenSha256 === grant.tokenSha256).length === 1)
      .map(grant => ({ ...grant, shopArtworkRole: role?.grantId === grant.id && role.shop === grant.shop ? role : null }));
  } catch {
    return [];
  }
}

async function findGrant(grants, token) {
  if (!tokenPattern.test(token)) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token)));
  const sha = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  let match = null;
  for (const grant of grants) {
    let difference = 0;
    for (let i = 0; i < sha.length; i++) difference |= sha.charCodeAt(i) ^ grant.tokenSha256.charCodeAt(i);
    if (difference === 0) match = grant;
  }
  return match;
}

function activeExactEntry(entry) {
  return entry && (entry.expiresAt === undefined || Date.parse(entry.expiresAt) > Date.now());
}

function exactHasScope(entry, scope) {
  return activeExactEntry(entry) && Array.isArray(entry.scopes) && entry.scopes.includes(scope);
}

function standingPermits(grant, kind, scope) {
  const role = grant.shopArtworkRole;
  return Boolean(role && (standingScopes[kind].has(scope) ||
    (kind === 'order' && role.paidMockupWrite && ['order_mockup:write', 'printfile:write'].includes(scope))));
}

function operationScope(name, kind, role) {
  if (Object.hasOwn(scopes, name)) return scopes[name];
  if ((role ?? imageRoles[name]) === 'design') return 'printfile:write';
  return kind === 'order' ? 'order_mockup:write' : 'mockup:write';
}

function permittedOrderLines(grant, record) {
  return [...new Set(grant.records.filter(entry => exactHasScope(entry, 'order_mockup:write') &&
    entry.kind === record.kind && entry.gid === record.gid && Array.isArray(entry.mockupLineItemIds))
    .flatMap(entry => entry.mockupLineItemIds))];
}

function permits(grant, record, scope) {
  return record.shop === grant.shop && (standingPermits(grant, record.kind, scope) ||
    grant.records.some(entry => exactHasScope(entry, scope) && entry.kind === record.kind && entry.gid === record.gid));
}

function canSeeOrder(grant, gid, scope) {
  return permits(grant, { shop: grant.shop, kind: 'order', gid }, scope);
}

function restrictWriteState(data, allowed) {
  if (!data || !data.draft?.orderId || allowed(data.draft.orderId)) return data;
  return { ...data, draft: { ...data.draft, orderId: null, financialStatus: 'unknown' } };
}

function result(value, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    structuredContent: value,
    content: [{ type: 'text', text: JSON.stringify(value) }],
  };
}

function previewResult(preview) {
  const { bytes, ...metadata } = preview;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 24 * 1024) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 24 * 1024));
  }
  const output = result(metadata);
  output.content.push({ type: 'image', data: btoa(binary), mimeType: metadata.contentType });
  return output;
}

async function invoke(name, args, grant, deps, readImage = () => readAgentImage(args)) {
  const { record } = args;
  if (!gidPatterns[record.kind].test(record.gid)) {
    throw failure('INVALID_REFERENCE', 'Use the exact Shopify GID for the selected record type.');
  }
  if (orderOnlyTools.has(name) && record.kind !== 'order') {
    throw failure('INVALID_REFERENCE', 'Choose a Shopify order for this operation.');
  }
  const role = name === 'reassign_artwork' ? args.role : imageRoles[name];
  const scope = operationScope(name, record.kind, role);
  const includePrintFiles = name === 'list_assets' && args.includePrintFiles === true;
  if (includePrintFiles && !permits(grant, record, 'printfile:read')) {
    throw failure('RECORD_NOT_AVAILABLE', 'This connection cannot read print files for this record.');
  }
  if (!permits(grant, record, scope) && !await permitsAutomaticDraft(grant, record, name, deps.reads.readDraftCreation)) {
    throw failure('RECORD_NOT_AVAILABLE', 'This record or artwork action is outside the connection’s granted access.');
  }
  const seeOrder = gid => canSeeOrder(grant, gid, scope) &&
    (!includePrintFiles || canSeeOrder(grant, gid, 'printfile:read'));
  if (name === 'read_status') {
    return deps.reads.readStatus(record, {
      includeGarments: args.includeGarments, includePrintCharges: args.includePrintCharges, canSeeOrder: seeOrder,
    });
  }
  if (name === 'list_assets') {
    return deps.reads.listAssets(record, { includePrintFiles: args.includePrintFiles, canSeeOrder: seeOrder });
  }
  if (name === 'preview_mockup') return deps.reads.readMockup(record, args.assetId);
  if (record.kind === 'order') {
    const allowedLineItemIds = scope === 'order_mockup:write' && !standingPermits(grant, 'order', scope)
      ? permittedOrderLines(grant, record) : undefined;
    if (allowedLineItemIds && !args.lineItemIds.every(id => allowedLineItemIds.includes(id))) {
      throw failure('RECORD_NOT_AVAILABLE', 'This order garment is outside the connection’s granted access.');
    }
    const actor = 'agent:' + grant.id;
    const selection = { lineItemIds: args.lineItemIds, expectedVersion: args.selectionVersion,
      role, placement: args.placement, idempotencyKey: args.idempotencyKey, allowedLineItemIds };
    if (name === 'reassign_artwork') return deps.paidMockups.reassignArtwork(record.gid, {
      ...selection, assetId: args.assetId, assetRevision: args.assetRevision, sourcePlacement: args.sourcePlacement,
    }, actor);
    return deps.paidMockups.attachArtwork(record.gid, {
      ...selection, file: await readImage(),
      ...(replacementTools.has(name) ? { replacement: { assetId: args.assetId, revision: args.assetRevision } } : {}),
    }, actor);
  }
  if (!deps.drafts.enabled()) throw failure('DRAFT_ORDERS_DISABLED', 'Draft orders are unavailable.');
  const allowStatus = gid => canSeeOrder(grant, gid, scopes.read_status);
  const actor = 'agent:' + grant.id;
  try {
    if (name === 'reassign_artwork') {
      return restrictWriteState(await deps.drafts.reassignAgentArtwork(record.gid, {
        assetId: args.assetId, assetRevision: args.assetRevision, lineItemIds: args.lineItemIds,
        expectedVersion: args.selectionVersion, role, placement: args.placement, sourcePlacement: args.sourcePlacement,
      }, actor), allowStatus);
    }
    const file = await readImage();
    return restrictWriteState(await deps.drafts.attachAgentMockup(record.gid, {
      file, lineItemIds: args.lineItemIds, placement: args.placement,
      expectedVersion: args.selectionVersion, idempotencyKey: args.idempotencyKey,
      role,
      ...(replacementTools.has(name)
        ? { replacement: { assetId: args.assetId, revision: args.assetRevision } } : {}),
    }, actor), allowStatus);
  } catch (error) {
    error.details = restrictWriteState(error.details, allowStatus);
    throw error;
  }
}

async function serveUpload(request, grant, deps) {
  const headers = { 'Cache-Control': 'no-store' };
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, Allow: 'POST' } });
  if (request.headers.get('Content-Type') !== 'application/octet-stream') {
    return Response.json({ code: 'INVALID_FILE_INPUT', message: 'Send the original image bytes.' }, { status: 415, headers });
  }
  try {
    const encoded = request.headers.get('X-Order-Agent-Request');
    let descriptor;
    try {
      if (!encoded || encoded.length > 32_768 || !/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error();
      const bytes = Uint8Array.from(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
      descriptor = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw failure('INVALID_FILE_INPUT', 'Provide the requested image and its Order Manager tool arguments.');
    }
    const { name, args, filename, contentType } = descriptor || {};
    if (!Object.hasOwn(imageRoles, name) ||
        typeof filename !== 'string' || !filename || filename.length > 512 ||
        (contentType !== undefined && (typeof contentType !== 'string' || contentType.length > 120))) {
      throw failure('INVALID_FILE_INPUT', 'Provide an image filename and a supported artwork upload operation.');
    }
    const parsed = z.strictObject(schemas[name]).safeParse(args);
    if (!parsed.success || parsed.data.file || parsed.data.localPng || parsed.data.localImage) {
      throw failure('INVALID_TOOL_ARGUMENTS', 'Provide the exact record, current garment selection and upload arguments.');
    }
    const data = await invoke(name, parsed.data, grant, deps, () => readAgentImageBody(request.body, {
      filename, contentType, contentLength: request.headers.get('Content-Length'),
    }));
    return Response.json(data, { headers });
  } catch (error) {
    const known = /^[A-Z][A-Z0-9_]+$/.test(error?.code || '') && Number.isInteger(error?.status);
    const payload = known ? { code: error.code, message: error.message, details: error.details }
      : { code: 'UNAVAILABLE', message: 'Order Manager could not complete this request.' };
    return Response.json(payload, { status: known ? error.status : 500, headers });
  }
}

async function boundedBytes(request, limit) {
  if (!request.body || Number(request.headers.get('Content-Length')) > limit) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.length;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

async function serveMcp(request, grant, deps) {
  if (new URL(request.url).pathname !== mcpPath) return new Response('Not Found', { status: 404 });
  if (!grant) return new Response('Access denied', { status: 403 });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const origin = request.headers.get('Origin');
  if (origin && !['https://chatgpt.com', 'https://chat.openai.com'].includes(origin)) {
    return new Response('Origin not allowed', { status: 403 });
  }
  const body = await boundedBytes(request, base64Limit + 32_768);
  if (!body) return new Response('The request exceeds the file size limit.', { status: 413 });

  const server = new McpServer({ name: 'Print-MO Order Manager', version: '1.2.0' }, {
    instructions: [
      'Start with the exact order, its current garment lines, the saved mockups and any authorized customer correspondence or order notes. Use preview_mockup to inspect unassigned gallery images before deciding a proof is missing. For a confirmed missing proof, reuse the exact approved prior proof when available, or make an internal proof from the confirmed art and garment. Attach only to the authorized garment line and read the link back.',
      'For a mixed quote and artwork request, read the current garments, print charges and assets first. Only consider a separately authorized quote edit on an open, unsent draft. When checkout or conversion is uncertain, stop before commerce changes.',
      'Complete any authorized quote edit first, then re-read the draft. Confirm the exact garment and named placement for each selected file. Treat unassigned print charges as quantities only. Preserve alternatives as mockups. Use attach_print_file for new print artwork or replace_print_file to swap an explicitly selected saved print file. Use the authorized file reference with its original bytes. When links need repair, reassign the existing asset only after confirming its current destination.',
      'After the final edit, read back the quote and artwork links and report each saved, linked or blocked step separately. On an upload timeout retry once with the same file, selection and key. Never repeat a Shopify edit to recover a file upload.',
    ].join(' '),
  });
  for (const name of Object.keys(schemas)) {
    const kinds = orderOnlyTools.has(name) ? ['order'] : ['draft', 'order'];
    const roles = name === 'reassign_artwork' ? ['mockup', 'design'] : [imageRoles[name]];
    const granted = kinds.some(kind => roles.some(role => {
      const scope = operationScope(name, kind, role);
      return standingPermits(grant, kind, scope) || grant.records.some(record =>
        record?.kind === kind && gidPatterns[kind].test(record.gid) && exactHasScope(record, scope) &&
        (scope !== 'order_mockup:write' || (Array.isArray(record.mockupLineItemIds) && record.mockupLineItemIds.length)));
    }));
    if (!granted && !hasAutomaticDraftAccess(grant, name)) continue;
    const uploadsFile = Object.hasOwn(schemas[name], 'file');
    const changesExistingArtwork = replacementTools.has(name) || name === 'reassign_artwork';
    server.registerTool(name, {
      description: descriptions[name], inputSchema: schemas[name],
      annotations: { readOnlyHint: !uploadsFile && !changesExistingArtwork, destructiveHint: changesExistingArtwork, openWorldHint: false },
      _meta: {
        securitySchemes: [{ type: 'oauth2', scopes: [connectScope] }],
        ...(uploadsFile ? { 'openai/fileParams': ['file'] } : {}),
      },
    }, async args => {
      try {
        const value = await invoke(name, args, grant, deps);
        return name === 'preview_mockup' ? previewResult(value) : result(value);
      } catch (error) {
        if (!/^[A-Z][A-Z0-9_]+$/.test(error?.code || '') || !Number.isInteger(error?.status)) {
          return result({ code: 'UNAVAILABLE', message: 'Order Manager could not complete this request.' }, true);
        }
        const { code, message, details } = error;
        return result({ code, message, ...(details ? { details } : {}) }, true);
      }
    });
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  try {
    await server.connect(transport);
    const reply = await transport.handleRequest(new Request(request, { body }));
    reply.headers.set('Cache-Control', 'no-store');
    return reply;
  } finally {
    await server.close();
  }
}

function allowedCallback(value) {
  const url = new URL(value);
  if (url.username || url.password) return false;
  if (url.protocol === 'http:') return ['localhost', '127.0.0.1'].includes(url.hostname);
  return url.protocol === 'https:' && !url.port &&
    ['chatgpt.com', 'chat.openai.com', 'platform.openai.com'].includes(url.hostname);
}

function signIn(callbackOrigin, rejected = false) {
  return new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8"><title>Print-MO Order Manager</title><h1>Print-MO Order Manager</h1>' +
    '<p>Authorize the Order Manager connection associated with your scoped access code.</p>' +
    (rejected ? '<p>That access code is invalid or expired.</p>' : '') +
    '<form method="post"><label>Access code <input name="code" type="password" required autocomplete="off"></label> <button>Authorize</button></form>',
    { status: rejected ? 403 : 200, headers: {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'origin',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; form-action 'self' " + callbackOrigin + "; base-uri 'none'",
    } },
  );
}

export async function handleOrderAgentMcp(request, env, ctx, deps) {
  const url = new URL(request.url);
  const origin = env.ORDER_AGENT_ORIGIN;
  const grants = loadGrants(env, deps.shopDomain);
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (origin !== url.origin || (url.protocol !== 'https:' && !local) || !grants.length) {
    return new Response('Not Found', { status: 404 });
  }

  const token = /^Bearer (.+)$/.exec(request.headers.get('Authorization') || '')?.[1] || '';
  if (url.pathname === uploadPath || (url.pathname === mcpPath && token.startsWith('pmo_'))) {
    const grant = await findGrant(grants, token);
    if (!grant) return new Response('Invalid token', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
    return url.pathname === uploadPath ? serveUpload(request, grant, deps) : serveMcp(request, grant, deps);
  }

  if (!env.OAUTH_KV) {
    return new Response('Authentication required', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
  }
  const { OAuthProvider } = await import('@cloudflare/workers-oauth-provider');
  const provider = new OAuthProvider({
    apiRoute: mcpPath,
    apiHandler: { fetch: (req, _env, auth) => serveMcp(req, grants.find(grant =>
      grant.id === auth.props?.grantId && grant.tokenSha256 === auth.props?.grantHash), deps) },
    defaultHandler: { async fetch(req, oauthEnv) {
      if (new URL(req.url).pathname !== authorizePath) return new Response('Not Found', { status: 404 });
      if (!['GET', 'POST'].includes(req.method)) return new Response(null, { status: 405 });
      let authRequest;
      try {
        authRequest = await oauthEnv.OAUTH_PROVIDER.parseAuthRequest(req);
        if (!allowedCallback(authRequest.redirectUri)) throw new Error();
      } catch {
        return new Response('Start sign-in from ChatGPT or Codex.', { status: 400 });
      }
      const callbackOrigin = new URL(authRequest.redirectUri).origin;
      if (req.method === 'GET') return signIn(callbackOrigin);
      if (req.headers.get('Origin') !== origin ||
          !req.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')) {
        return new Response('Open the sign-in form again.', { status: 403 });
      }
      const bytes = await boundedBytes(req, 4096);
      const code = bytes ? new URLSearchParams(new TextDecoder().decode(bytes)).get('code')?.trim() || '' : '';
      const grant = await findGrant(grants, code);
      if (!grant) return signIn(callbackOrigin, true);
      const { redirectTo } = await oauthEnv.OAUTH_PROVIDER.completeAuthorization({
        request: authRequest, userId: grant.id, scope: [connectScope],
        metadata: { purpose: 'Order Manager' }, props: { grantId: grant.id, grantHash: grant.tokenSha256 },
      });
      return new Response(null, { status: 303, headers: {
        Location: redirectTo, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      } });
    } },
    authorizeEndpoint: authorizePath,
    tokenEndpoint: base + '/oauth/token',
    clientRegistrationEndpoint: base + '/oauth/register',
    clientIdMetadataDocumentEnabled: false,
    scopesSupported: [connectScope], requiredScopes: [connectScope],
    resourceMetadata: { resource: origin + mcpPath, authorization_servers: [origin], resource_name: 'Print-MO Order Manager' },
    accessTokenTTL: 3600, refreshTokenTTL: 3 * 86_400,
  });
  return provider.fetch(request, env, ctx);
}
