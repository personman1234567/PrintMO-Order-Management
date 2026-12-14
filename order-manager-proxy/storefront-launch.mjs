import { priceCents, readFulfillmentPricing } from './storefront-fulfillment-pricing.mjs';

const scopes = ['write_products', 'write_metaobjects', 'write_publications'];
const buyerChecks = ['desktop', 'mobile', 'productSelection', 'cart', 'checkout', 'shipping'];
const collectionUrl = handle => 'https://print-mo.com/collections/' + encodeURIComponent(handle);
const fields = 'fields{key value} capabilities{publishable{status}}';
const pageInfo = 'pageInfo{hasNextPage endCursor}';
const channelCheck = 'published:publishedOnPublication(publicationId:$publicationId) @include(if:$includePublication)';
const publicationVariables = '$publicationId:ID!,$includePublication:Boolean!';

export const STOREFRONT_LAUNCH_OPERATIONS = Object.freeze({
  access: 'query StorefrontLaunchAccess{currentAppInstallation{accessScopes{handle}}}',
  publications: 'query StorefrontLaunchPublications($after:String){publications(first:50,after:$after){nodes{id channels(first:8){nodes{handle}}}' + pageInfo + '}}',
  collection: 'query StorefrontLaunchCollection($id:ID!,$after:String,' + publicationVariables + '){collection(id:$id){id title handle templateSuffix ' + channelCheck + ' partner:metafield(namespace:"custom",key:"partner_reference"){value reference{...on Metaobject{id type ' + fields + '}}} rows:metafield(namespace:"custom",key:"partner_storefront_rows"){value} navigation:metafield(namespace:"custom",key:"partner_storefront_navigation"){value} groups:metafield(namespace:"custom",key:"partner_merch_groups"){value} products(first:100,after:$after){nodes{id}' + pageInfo + '}}}',
  layout: 'query StorefrontLaunchLayout($ids:[ID!]!){nodes(ids:$ids){...on Metaobject{id type ' + fields + '}}}',
  images: 'query StorefrontLaunchBrandImages($ids:[ID!]!){nodes(ids:$ids){...on MediaImage{id fileStatus image{url}}}}',
  product: 'query StorefrontLaunchProduct($id:ID!,$after:String,' + publicationVariables + '){product(id:$id){id title handle descriptionHtml status productType tags ' + channelCheck + ' partner:metafield(namespace:"custom",key:"partner_reference"){value} collection:metafield(namespace:"custom",key:"partner_collection"){value} source:metafield(namespace:"printmo_setup",key:"source_product"){value} fulfillment:metafield(namespace:"printmo_reports",key:"fulfillment_pricing"){value} merchType:metafield(namespace:"custom",key:"partner_merch_type"){value} variants(first:100,after:$after){nodes{id title sku price selectedOptions{name value} source:metafield(namespace:"printmo_setup",key:"source_variant"){value reference{...on ProductVariant{id sku product{id status}}}}}' + pageInfo + '} media(first:100){nodes{...on MediaImage{id fileStatus image{id url}}}' + pageInfo + '}}}',
  brand: 'mutation StorefrontLaunchBrand($id:ID!){metaobjectUpdate(id:$id,metaobject:{capabilities:{publishable:{status:ACTIVE}}}){metaobject{id capabilities{publishable{status}}} userErrors{field message}}}',
  activate: 'mutation StorefrontLaunchProductActivate($product:ProductUpdateInput!){productUpdate(product:$product){product{id status} userErrors{field message}}}',
  publish: 'mutation StorefrontLaunchPublish($id:ID!,$publicationId:ID!){publishablePublish(id:$id,input:[{publicationId:$publicationId}]){publishable{publishedOnPublication(publicationId:$publicationId)} userErrors{field message}}}',
});

function fail(code, message, status = 422) {
  throw Object.assign(new Error(message), { code, status });
}

const check = (code, message) => ({ code, message });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const unique = values => [...new Set(values)];
const field = (node, key) => node?.fields?.find(entry => entry.key === key)?.value;
const active = node => node && node.capabilities?.publishable?.status !== 'DRAFT';
const handle = text => String(text ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const named = values => values.map(({ title }) => title);
const assetReady = image => Boolean(image?.fileStatus === 'READY' && image.image?.url);

function references(value, type) {
  if (!value) return [];
  let ids;
  try { ids = JSON.parse(value); } catch { return null; }
  const prefix = 'gid://shopify/' + type + '/';
  return Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length))) ? ids : null;
}

function stored(row) {
  try { return JSON.parse(row.launch_json || '{}'); }
  catch { fail('STOREFRONT_LAUNCH_RECORD', 'The saved launch record cannot be read.'); }
}

async function fingerprint(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function layoutIntent(layout) {
  const label = value => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 150;
  const names = Array.isArray(layout?.rows) ? layout.rows.map(row => row?.title) : [];
  const navigation = layout?.navigation;
  if (layout?.type === 'grid' && (layout.rows == null || Array.isArray(layout.rows)) && names.length === 0 && (navigation == null || same(navigation, []))) return { type: 'grid', rows: [], navigation: [] };
  if (layout?.type !== 'rows' || !names.length || names.length > 50 || !names.every(label)
      || unique(names.map(name => name.trim())).length !== names.length
      || (navigation != null && (!Array.isArray(navigation) || !navigation.every(label) || unique(navigation.map(name => name.trim())).length !== navigation.length
      || navigation.some(name => !names.some(row => row.trim() === name.trim()))))) {
    fail('STOREFRONT_LAYOUT_INTENT', 'Choose a product grid or enter each expected row title in display order, with navigation matching the intended rows.', 400);
  }
  return { type: 'rows', rows: names.map(title => ({ title: title.trim() })), ...(navigation != null ? { navigation: navigation.map(name => name.trim()) } : {}) };
}

function productChecks(product, collectionId, partnerId) {
  const problems = [];
  const add = (code, message) => problems.push(check(code, product.title + ' — ' + message));
  if (product.partner?.value !== partnerId || product.collection?.value !== collectionId) add('PRODUCT_OWNER', 'Check the partner and collection links.');
  if (!['DRAFT', 'ACTIVE'].includes(product.status)) add('PRODUCT_STATUS', 'Use a draft or active product for the Online Store.');
  if (!product.variants.length || product.variants.some(variant => {
    try { return priceCents(variant.price) <= 0; } catch { return true; }
  })) add('PRODUCT_RETAIL', 'Set a positive retail price for every offered variant.');
  if (!product.media.some(assetReady)) add('PRODUCT_ARTWORK', 'Add at least one ready product gallery image.');
  let pricing;
  try { pricing = readFulfillmentPricing(product.fulfillment?.value); } catch {}
  const priced = new Map(pricing?.versions.at(-1)?.variants.map(variant => [variant.variantId, variant]) || []);
  const productSource = product.source?.value;
  if (!productSource || productSource === product.id || pricing?.sourceProductId !== productSource
      || pricing.productId !== product.id || pricing.partnerId !== partnerId || pricing.collectionId !== collectionId
      || product.variants.some(variant => {
        const source = variant.source?.reference;
        const base = priced.get(variant.id);
        return !source || source.id !== variant.source.value || source.product?.id !== productSource
          || !['ACTIVE', 'UNLISTED'].includes(source.product?.status) || !variant.sku || variant.sku === source.sku
          || base?.sourceVariantId !== source.id;
      })) add('PRODUCT_FULFILLMENT', 'Check the blank variant links, distinct storefront SKUs, and recorded fulfillment prices.');
  return problems;
}

function stagedLayout(collection, products, objects) {
  const problems = [];
  const add = (code, message) => problems.push(check(code, message));
  const list = (value, type, message) => {
    const ids = references(value, type);
    if (!ids || unique(ids).length !== ids.length) add('LAYOUT_REFERENCES', message);
    return ids || [];
  };
  const rowsIds = list(collection.rows?.value, 'Metaobject', 'Fix the storefront row references.');
  const navigationIds = list(collection.navigation?.value, 'Metaobject', 'Fix the storefront navigation references.');
  const configuredGroupIds = list(collection.groups?.value, 'Metaobject', 'Fix the storefront merch group references.');
  const byId = new Map(products.map(product => [product.id, product]));
  const rows = [];
  const structure = [];
  for (const id of rowsIds) {
    const row = objects.get(id);
    const title = field(row, 'title')?.trim();
    if (!row || !active(row) || field(row, 'enabled') === 'false' || !title) {
      add('LAYOUT_ROW_DISABLED', 'A configured storefront row is missing, unnamed, or disabled. Enable it or remove the reference.');
      continue;
    }
    const rowMode = (handle(field(row, 'row_mode')) || 'manual-products').replaceAll('-', '_');
    const cardType = handle(field(row, 'card_type')) || 'products';
    const groupIds = rowMode === 'manual_merch_groups'
      ? list(field(row, 'merch_groups'), 'Metaobject', title + ' — fix the merch group references.') : configuredGroupIds;
    const merchType = handle(field(row, 'merch_type'));
    const status = handle(field(row, 'status_label'));
    let productIds = [];
    if (rowMode === 'manual_products') {
      productIds = list(field(row, 'products'), 'Product', title + ' — fix the product references.');
    } else if (['manual_merch_groups', 'auto_merch_type', 'auto_status'].includes(rowMode)) {
      for (const groupId of groupIds) {
        const group = objects.get(groupId);
        if (!active(group)) {
          add('LAYOUT_GROUP_UNAVAILABLE', title + ' — a referenced merch group is missing or inactive.');
          continue;
        }
        const groupMatches = status && handle(field(group, 'status_label')) === status;
        const groupProductIds = list(field(group, 'products'), 'Product', title + ' — fix the merch group product references.');
        productIds.push(...groupProductIds.filter(productId => {
          const product = byId.get(productId);
          if (!product) {
            add('LAYOUT_PRODUCT_OUTSIDE_COLLECTION', title + ' — a merch group includes a product outside this collection.');
            return false;
          }
          if (rowMode === 'auto_merch_type') return merchType && handle(product.merchType?.value || product.productType) === merchType;
          if (rowMode === 'auto_status') return groupMatches || cardType !== 'merch-groups' && status && handle(product.tags?.join(' ')).includes(status);
          return true;
        }));
      }
    } else {
      add('LAYOUT_ROW_MODE', title + ' — the row type cannot be verified.');
    }
    if (productIds.some(id => !byId.has(id))) add('LAYOUT_PRODUCT_OUTSIDE_COLLECTION', title + ' — a row product is outside this collection.');
    productIds = unique(productIds.filter(id => byId.has(id)));
    if (!productIds.length) add('LAYOUT_EMPTY_ROW', title + ' — add at least one product to this row.');
    rows.push({ title, productIds });
    structure.push({ id, title, productIds, rowMode, cardType, groupIds, merchType, status, navigationArtwork: field(row, 'navigation_artwork') || null });
  }
  const navigation = navigationIds.map(id => {
    const row = structure.find(entry => entry.id === id && entry.productIds.length);
    if (!row) add('LAYOUT_NAVIGATION_ROW', 'Every navigation link must target a displayed, populated row.');
    return row?.title;
  }).filter(Boolean);
  if (navigation.length === 1) add('LAYOUT_NAVIGATION_COUNT', 'Add a second navigation link or clear navigation. The theme only shows navigation with two or more links.');
  if (unique(named(rows)).length !== rows.length) add('LAYOUT_DUPLICATE_ROW', 'Use a distinct title for each storefront row.');
  const rowProducts = new Set(rows.flatMap(row => row.productIds));
  const omittedProducts = rowsIds.length ? products.filter(product => !rowProducts.has(product.id)).map(product => product.title) : [];
  return { rows, navigation, problems, structure, omittedProducts, configured: Boolean(rowsIds.length || navigationIds.length || configuredGroupIds.length) };
}

function compareLayout(state, intent) {
  const problems = [...state.problems];
  if (!intent) return problems;
  if (intent.type === 'grid') {
    if (state.configured) problems.push(check('LAYOUT_GRID_CONFIGURED', 'The approved product grid requires clearing the configured storefront rows, navigation, and merch groups.'));
    return problems;
  }
  for (const title of state.omittedProducts || []) problems.push(check('LAYOUT_PRODUCT_MISSING', 'Add ' + title + ' to a displayed storefront row.'));
  const expected = named(intent.rows);
  const found = named(state.rows);
  for (const title of expected.filter(title => !found.includes(title))) problems.push(check('LAYOUT_ROW_MISSING', 'Missing expected storefront row: ' + title));
  for (const title of found.filter(title => !expected.includes(title))) problems.push(check('LAYOUT_ROW_UNEXPECTED', 'Unexpected storefront row: ' + title));
  if (expected.length === found.length && expected.every(title => found.includes(title)) && !same(expected, found)) {
    problems.push(check('LAYOUT_ROW_ORDER', 'Set storefront rows in the approved display order: ' + expected.join(', ') + '.'));
  }
  if (intent.navigation && !same(intent.navigation, state.navigation)) {
    problems.push(check('LAYOUT_NAVIGATION', 'Set storefront navigation to the approved links and order' + (intent.navigation.length ? ': ' + intent.navigation.join(', ') : ' (no links)') + '.'));
  }
  return problems;
}


export function createStorefrontLaunch({ graphql, required, operation, write, now }) {
  async function call(key, variables = {}) {
    const query = STOREFRONT_LAUNCH_OPERATIONS[key];
    let result;
    try { result = await graphql(query, variables, query.match(/(?:query|mutation) (\w+)/)[1]); }
    catch { fail('STOREFRONT_LAUNCH_UPSTREAM', 'Shopify could not confirm this launch action. Refresh and retry.', 503); }
    if (result?.errors?.some(error => error.extensions?.code === 'ACCESS_DENIED')) {
      fail('STOREFRONT_LAUNCH_ACCESS', 'Shopify denied access to launch data. Review the Order Manager Shopify permissions.', 403);
    }
    if (!result?.data || result.ok === false || result.errors?.length) {
      fail('STOREFRONT_LAUNCH_UPSTREAM', 'Shopify could not confirm this launch action. Refresh and retry.', 503);
    }
    return result.data;
  }

  async function paginate(fetch, read, limit) {
    const nodes = [];
    const cursors = new Set();
    let after = null;
    do {
      const response = await fetch(after);
      const page = read(response);
      if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') fail('STOREFRONT_LAUNCH_SOURCE', 'Shopify did not return the full storefront. Refresh before launching.', 503);
      nodes.push(...page.nodes);
      if (nodes.length > limit || page.pageInfo?.hasNextPage && nodes.length >= limit) {
        fail('STOREFRONT_LAUNCH_LIMIT', 'This storefront exceeds the supported launch review size.', 422);
      }
      after = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
      if (page.pageInfo?.hasNextPage && (!after || cursors.has(after))) {
        fail('STOREFRONT_LAUNCH_SOURCE', 'Shopify did not return the full storefront. Refresh before launching.', 503);
      }
      if (after) cursors.add(after);
    } while (after);
    return nodes;
  }

  async function access() {
    const installation = (await call('access')).currentAppInstallation;
    if (!Array.isArray(installation?.accessScopes)) fail('STOREFRONT_LAUNCH_ACCESS', 'Shopify did not confirm the app’s current access.', 503);
    const granted = new Set(installation.accessScopes.map(scope => scope.handle));
    const missing = scopes.filter(scope => !granted.has(scope));
    const canReadPublications = granted.has('write_publications') || granted.has('read_publications');
    let publications = [];
    if (canReadPublications) {
      publications = await paginate(after => call('publications', { after }), data => data.publications, 250);
    }
    const online = publications.filter(publication => publication.channels?.nodes?.some(channel => ['online-store', 'online_store'].includes(channel.handle)));
    return {
      ready: !missing.length && online.length === 1,
      missing,
      publicationId: online.length === 1 ? online[0].id : null,
      channelIssue: canReadPublications && online.length !== 1,
    };
  }

  async function readProduct(id, publication) {
    let product;
    const variants = await paginate(async after => {
      const data = await call('product', { id, after, ...publication });
      if (!product) product = data.product;
      if (data.product?.id !== id) fail('STOREFRONT_LAUNCH_SOURCE', 'A collection product could not be read. Refresh before launching.', 503);
      return data;
    }, data => data.product.variants, 1000);
    if (typeof product.media?.pageInfo?.hasNextPage !== 'boolean') fail('STOREFRONT_LAUNCH_SOURCE', 'Shopify did not confirm every gallery file for ' + product.title + '.', 503);
    if (product.media.pageInfo.hasNextPage) fail('STOREFRONT_LAUNCH_LIMIT', product.title + ' has more than 100 gallery files. Review the gallery before launch.');
    return { ...product, variants, media: product.media?.nodes || [] };
  }

  async function nodes(key, ids) {
    const entries = new Map();
    if (ids.length > 250) fail('STOREFRONT_LAUNCH_LIMIT', 'This storefront exceeds the supported layout size.');
    for (let i = 0; i < ids.length; i += 100) {
      const data = await call(key, { ids: ids.slice(i, i + 100) });
      for (const node of data.nodes || []) if (node?.id) entries.set(node.id, node);
    }
    return entries;
  }

  async function load(row, permission) {
    permission ||= await access();
    const accessCheck = permission.missing.length
      ? [check('SHOPIFY_LAUNCH_ACCESS', 'Enable Shopify access for ' + permission.missing.join(', ') + '.')]
      : [];
    if (permission.channelIssue) accessCheck.push(check('ONLINE_STORE_PUBLICATION', 'Shopify did not identify exactly one Online Store publication.'));
    const blank = { permission, approvalChecks: [], accessCheck, collection: null, branding: { active: false }, products: [], layout: { rows: [], navigation: [], problems: [], structure: [] }, fingerprint: null };
    if (!row.collection_gid || !row.partner_gid) {
      blank.approvalChecks.push(check('STOREFRONT_LINKS', 'Finish linking the Shopify collection and partner branding.'));
      return blank;
    }
    const publication = {
      publicationId: permission.publicationId || 'gid://shopify/Publication/0',
      includePublication: Boolean(permission.publicationId),
    };
    let collection;
    const ids = await paginate(async after => {
      const data = await call('collection', { id: row.collection_gid, after, ...publication });
      if (data.collection?.id !== row.collection_gid) fail('STOREFRONT_LAUNCH_SOURCE', 'The linked Shopify collection is unavailable. Check the storefront links.', 404);
      if (!collection) collection = data.collection;
      return data;
    }, data => data.collection.products, 100);
    const brand = collection.partner?.reference;
    const products = [];
    for (let index = 0; index < ids.length; index += 4) {
      products.push(...await Promise.all(ids.slice(index, index + 4).map(({ id }) => readProduct(id, publication))));
    }
    const rowIds = references(collection.rows?.value, 'Metaobject') || [];
    const navIds = references(collection.navigation?.value, 'Metaobject') || [];
    const rows = await nodes('layout', unique([...rowIds, ...navIds]));
    const explicitGroups = [...rows.values()].flatMap(row => references(field(row, 'merch_groups'), 'Metaobject') || []);
    const groupIds = unique([...(references(collection.groups?.value, 'Metaobject') || []), ...explicitGroups]);
    const layout = stagedLayout(collection, products, new Map([...rows, ...await nodes('layout', groupIds)]));
    const approvalChecks = [];
    if (collection.templateSuffix !== 'partner-storefront') approvalChecks.push(check('COLLECTION_TEMPLATE', 'Assign the shared partner-storefront theme template to this collection.'));
    const linked = collection.partner?.value === row.partner_gid && brand?.id === row.partner_gid && brand?.type === 'partner_branding';
    if (!linked) approvalChecks.push(check('STOREFRONT_LINKS', 'The collection and partner branding no longer point to the same storefront.'));
    if (linked && !['ACTIVE', 'DRAFT'].includes(brand.capabilities?.publishable?.status)) {
      approvalChecks.push(check('BRANDING_CAPABILITY', 'Enable publishing on the linked partner branding definition.'));
    }
    const brandingAssets = [['logo', 'logo'], ['hero_banner_desktop', 'desktop banner'], ['hero_banner_mobile', 'mobile banner']]
      .map(([key, label]) => ({ key, label, id: field(brand, key) || null }));
    const images = await nodes('images', unique(brandingAssets.map(asset => asset.id).filter(Boolean)));
    for (const { key, label, id } of brandingAssets) {
      if ((key !== 'hero_banner_mobile' || id) && !assetReady(images.get(id))) {
        approvalChecks.push(check('BRANDING_IMAGE', 'Add a ready storefront ' + label + '.'));
      }
    }
    if (linked && !field(brand, 'name')?.trim()) approvalChecks.push(check('BRANDING_NAME', 'Add the storefront name to partner branding.'));
    if (!products.length) approvalChecks.push(check('COLLECTION_EMPTY', 'Add the approved products to the storefront collection.'));
    for (const product of products) approvalChecks.push(...productChecks(product, collection.id, row.partner_gid));

    const capture = {
      collection: [collection.id, collection.title, collection.handle, collection.templateSuffix, row.partner_gid],
      brand: brand?.fields?.map(({ key, value }) => [key, value]).sort(),
      brandingAssets: [...images.values()].map(image => [image.id, image.image?.url]),
      layout: [collection.rows?.value || null, collection.navigation?.value || null, collection.groups?.value || null, layout.structure, layout.navigation],
      products: products.map(product => ({
        id: product.id, title: product.title, handle: product.handle, descriptionHtml: product.descriptionHtml,
        partner: product.partner?.value, collection: product.collection?.value, source: product.source?.value,
        fulfillment: product.fulfillment?.value,
        media: product.media.map(image => [image.id, image.image?.url, image.fileStatus]),
        variants: product.variants.map(variant => [variant.id, variant.title, variant.sku, variant.price, variant.selectedOptions, variant.source?.value]),
      })),
    };
    return {
      ...blank, layout, approvalChecks, fingerprint: await fingerprint(capture),
      collection: { id: collection.id, title: collection.title, url: collectionUrl(collection.handle), published: collection.published === true },
      branding: { id: brand?.id || null, active: brand?.capabilities?.publishable?.status === 'ACTIVE' },
      products: products.map(product => ({
        id: product.id, title: product.title, status: product.status, published: product.published === true,
        variants: product.variants.map(variant => ({ id: variant.id, title: variant.title, price: variant.price })),
      })),
    };
  }

  function view(current, saved) {
    const { permission, accessCheck, approvalChecks, collection, branding, products, layout } = current;
    const intent = saved.intent || null;
    const approval = saved.approval || null;
    const receipt = saved.receipt || null;
    const layoutChecks = compareLayout(layout, approval?.layout || intent);
    const currentApproval = Boolean(approval && approval.fingerprint === current.fingerprint && !approvalChecks.length && !layoutChecks.length);
    const publicResources = Boolean(collection?.published || products.some(product => product.published));
    const full = Boolean(collection?.published && branding.active && products.length
      && products.every(product => product.status === 'ACTIVE' && product.published));
    const managed = Boolean(receipt?.publishedAt && receipt.fingerprint === current.fingerprint && full);
    const partial = Boolean(!full && (publicResources || receipt?.attemptedAt && (branding.active || products.some(product => product.status === 'ACTIVE'))));
    const verification = saved.verification?.fingerprint === current.fingerprint && currentApproval && full ? saved.verification : null;
    const unmanaged = publicResources && !managed && !(receipt?.attemptedAt && receipt.fingerprint === current.fingerprint && !full);
    const checks = [...accessCheck, ...approvalChecks, ...layoutChecks];
    if (!intent) checks.push(check('LAYOUT_INTENT_REQUIRED', 'Choose the approved storefront layout before publishing.'));
    else if (!approval) checks.push(check('APPROVAL_REQUIRED', 'Confirm the staged storefront, products, prices, artwork, and fulfillment match the approved plan.'));
    else if (!currentApproval && !approvalChecks.length && !layoutChecks.length) checks.push(check('APPROVAL_STALE', 'Shopify changed since approval. Review the current lineup, prices, artwork, fulfillment, and layout again.'));
    if (receipt?.error && !full) checks.push(check('PUBLISH_INCOMPLETE', receipt.error));
    if (unmanaged && !verification) checks.push(check('UNMANAGED_PUBLICATION', 'Shopify is already public without a matching Order Manager launch. Review the current setup and finish buyer verification.'));
    const status = verification ? 'verified' : full ? 'published-pending' : partial ? 'partially-published'
      : !permission.ready ? 'unavailable' : currentApproval ? 'ready' : 'draft';
    return {
      status, intent, unmanaged, checks, access: { ready: permission.ready, missing: permission.missing },
      canPublish: currentApproval && permission.ready && !full,
      canVerify: currentApproval && full && !verification,
      approval: approval ? { layout: approval.layout, approvedAt: approval.approvedAt } : null,
      collection, branding, products, rows: layout.rows, navigation: layout.navigation,
      receipt: receipt ? { publishedAt: receipt.publishedAt || null, attemptedAt: receipt.attemptedAt } : null,
      verification: verification ? { checks: verification.checks, verifiedAt: verification.verifiedAt } : null,
    };
  }

  async function launch(id) {
    const row = await required(id);
    const saved = stored(row);
    let permission;
    try {
      permission = await access();
      return view(await load(row, permission), saved);
    }
    catch (error) {
      if (!error.code?.startsWith('STOREFRONT_LAUNCH')) throw error;
      return {
        status: 'unavailable', intent: saved.intent || null,
        approval: saved.approval ? { layout: saved.approval.layout, approvedAt: saved.approval.approvedAt } : null,
        checks: [check(error.code, error.message)], access: { ready: false, missing: permission?.missing || [] },
        collection: null, branding: { active: false }, products: [], rows: [], navigation: [],
        receipt: null, verification: null, unmanaged: false, canPublish: false, canVerify: false,
      };
    }
  }

  async function approveLaunch(id, input, actor) {
    if (input.confirmApproval !== true) fail('STOREFRONT_APPROVAL_REQUIRED', 'Confirm the storefront approvals before saving.', 400);
    const intent = layoutIntent(input.layout);
    return operation(id, 'launch-approval', { idempotencyKey: input.idempotencyKey, intent }, actor, async (_, __, row) => {
      const saved = stored(row);
      const current = await load(row);
      const problems = [...current.approvalChecks, ...compareLayout(current.layout, intent)];
      saved.intent = intent;
      saved.approval = problems.length ? null : {
        actor, approvedAt: now().toISOString(), fingerprint: current.fingerprint,
        layout: { type: intent.type, rows: current.layout.rows, navigation: current.layout.navigation },
      };
      await write(row.id, saved);
      return view(current, saved);
    });
  }

  async function mutation(key, variables, fieldName, confirmed, message) {
    const result = (await call(key, variables))[fieldName];
    if (result?.userErrors?.length || !confirmed(result)) {
      const reason = result?.userErrors?.map(error => error.message).filter(Boolean).join(' ');
      fail('STOREFRONT_LAUNCH_MUTATION', reason ? message + ' ' + reason.slice(0, 500) : message, 409);
    }
  }

  async function publishLaunch(id, input, actor) {
    if (input.confirmPublish !== true) fail('STOREFRONT_PUBLISH_CONFIRMATION', 'Confirm that this storefront may go live.', 400);
    return operation(id, 'launch-publish', { idempotencyKey: input.idempotencyKey }, actor, async (_, __, row) => {
      const saved = stored(row);
      const current = await load(row);
      const before = view(current, saved);
      if (['published-pending', 'verified'].includes(before.status) && !before.checks.some(item => item.code === 'APPROVAL_STALE')
          && !before.canPublish && saved.approval?.fingerprint === current.fingerprint) {
        if (before.unmanaged && saved.receipt?.attemptedAt && saved.receipt.fingerprint === current.fingerprint && before.canVerify) {
          saved.receipt = { ...saved.receipt, publishedAt: now().toISOString(), error: null };
          await write(row.id, saved);
          return view(current, saved);
        }
        return before;
      }
      if (!before.canPublish) {
        const error = new Error('Resolve the storefront launch checks, then retry.');
        throw Object.assign(error, { code: 'STOREFRONT_PUBLISH_BLOCKED', status: 409, details: before });
      }

      const attemptedAt = saved.receipt?.fingerprint === current.fingerprint ? saved.receipt.attemptedAt : now().toISOString();
      saved.receipt = { actor, attemptedAt, fingerprint: current.fingerprint, publishedAt: null, error: null };
      await write(row.id, saved);
      const publish = (resource, name) => mutation('publish', {
        id: resource.id, publicationId: current.permission.publicationId,
      }, 'publishablePublish', result => result?.publishable?.publishedOnPublication === true, 'Shopify did not confirm Online Store publication for ' + name + '.');
      let after;
      try {
        if (!current.branding.active) await mutation('brand', { id: current.branding.id }, 'metaobjectUpdate',
          result => result?.metaobject?.id === current.branding.id && result.metaobject.capabilities?.publishable?.status === 'ACTIVE', 'Shopify did not activate partner branding.');
        for (const product of current.products) {
          if (product.status !== 'ACTIVE') await mutation('activate', { product: { id: product.id, status: 'ACTIVE' } }, 'productUpdate',
            result => result?.product?.id === product.id && result.product.status === 'ACTIVE', 'Shopify did not activate ' + product.title + '.');
          if (!product.published) await publish(product, product.title);
        }
        if (!current.collection.published) {
          const stage = await load(row);
          const stillApproved = stage.fingerprint === current.fingerprint && !stage.approvalChecks.length
            && !compareLayout(stage.layout, saved.approval.layout).length;
          const productsReady = stage.branding.active && stage.products.every(product => product.published && product.status === 'ACTIVE');
          if (!stillApproved || !productsReady || stage.permission.publicationId !== current.permission.publicationId) {
            fail('STOREFRONT_LAUNCH_CHANGED', 'Shopify changed during publication. The collection was not published by Order Manager. Review the current storefront and retry.', 409);
          }
          if (!stage.collection.published) await publish(current.collection, current.collection.title);
        }
        after = await load(row);
        const confirmed = view(after, saved);
        if (confirmed.status !== 'published-pending' || !confirmed.canVerify) {
          fail('STOREFRONT_LAUNCH_CONFIRMATION', 'Shopify did not confirm the same approved storefront as fully published. Review the current setup and retry.', 409);
        }
      } catch (error) {
        saved.receipt.error = error.message;
        await write(row.id, saved);
        if (!after) {
          try { after = await load(row); } catch {}
        }
        throw Object.assign(new Error(error.message), {
          code: 'STOREFRONT_LAUNCH_INCOMPLETE', status: 409, details: after ? view(after, saved) : undefined,
        });
      }
      saved.receipt = { ...saved.receipt, publishedAt: now().toISOString() };
      await write(row.id, saved);
      return view(after, saved);
    });
  }

  async function verifyLaunch(id, input, actor) {
    if (!buyerChecks.every(key => input.checks?.[key] === true)) {
      fail('STOREFRONT_BUYER_CHECKS', 'Confirm each buyer check before recording verification.', 400);
    }
    const checks = Object.fromEntries(buyerChecks.map(key => [key, true]));
    return operation(id, 'launch-verification', { idempotencyKey: input.idempotencyKey, checks }, actor, async (_, __, row) => {
      const saved = stored(row);
      const current = await load(row);
      const before = view(current, saved);
      if (before.verification) return before;
      if (!before.canVerify) {
        throw Object.assign(new Error('Finish publication and resolve the current storefront checks before recording buyer verification.'), {
          code: 'STOREFRONT_VERIFICATION_BLOCKED', status: 409, details: before,
        });
      }
      saved.verification = { actor, checks, verifiedAt: now().toISOString(), fingerprint: current.fingerprint };
      await write(row.id, saved);
      return view(current, saved);
    });
  }

  return Object.freeze({ launch, approveLaunch, publishLaunch, verifyLaunch });
}

