import assert from 'node:assert/strict';
import test from 'node:test';
import { createStorefrontLaunch } from './storefront-launch.mjs';

const gid = (type, id) => 'gid://shopify/' + type + '/' + id;
const partner = gid('Metaobject', 1);
const collection = gid('Collection', 2);
const publication = gid('Publication', 3);
const productId = gid('Product', 4);
const otherId = gid('Product', 5);
const logoId = gid('MediaImage', 6);
const bannerId = gid('MediaImage', 7);
const rowIds = [gid('Metaobject', 11), gid('Metaobject', 12)];
const page = nodes => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
const ref = value => ({ value });
const fields = values => Object.entries(values).map(([key, value]) => ({ key, value }));
const approval = layout => ({ idempotencyKey: 'approval-key', confirmApproval: true, layout });
const publishInput = { idempotencyKey: 'publish-key', confirmPublish: true };
const checks = { desktop: true, mobile: true, productSelection: true, cart: true, checkout: true, shipping: true };

function merchandise(id, title) {
  const n = Number(id.split('/').at(-1));
  const variant = gid('ProductVariant', n);
  const blank = gid('ProductVariant', n + 100);
  const source = gid('Product', n + 100);
  const price = JSON.stringify({
    schema: 1, productId: id, partnerId: partner, collectionId: collection, sourceProductId: source,
    versions: [{ id: 'baseline', effectiveFrom: '2026-12-09T00:00:00.000Z', variants: [
      { variantId: variant, sourceVariantId: blank, blankCents: 500, printingCents: 200, unitBaseCents: 700 },
    ] }],
  });
  return {
    id, title, status: 'DRAFT', published: false, productType: 'Shirts',
    partner: ref(partner), collection: ref(collection), source: ref(source), fulfillment: ref(price),
    variants: page([{ id: variant, title: 'Black / Small', price: '29.99', sku: 'PARTNER-TEE', selectedOptions: [{ name: 'Color', value: 'Black' }],
      source: { value: blank, reference: { id: blank, sku: 'TEE', product: { id: source, status: 'ACTIVE' } } },
    }]),
    media: page([{ id: gid('MediaImage', n + 100), image: { id: gid('Image', n + 100), url: 'https://cdn.shopify.com/Shirt.webp' }, fileStatus: 'READY' }]),
  };
}

function fixture({ withRows = false, alreadyPublic = false, failSecondPublish = false, missingPublicationAccess = false } = {}) {
  let launchJson = '{}';
  const actions = [];
  const brand = { id: partner, type: 'partner_branding', capabilities: { publishable: { status: alreadyPublic ? 'ACTIVE' : 'DRAFT' } },
    fields: fields({ name: 'Blorp', logo: logoId, hero_banner_desktop: bannerId }) };
  const products = [merchandise(productId, 'Core Tee'), merchandise(otherId, 'Cherry Tee')];
  if (alreadyPublic) for (const product of products) Object.assign(product, { published: true, status: 'ACTIVE' });
  const source = { id: collection, title: 'Blorp', handle: 'blorp-soda', templateSuffix: 'partner-storefront', published: alreadyPublic,
    partner: { value: partner, reference: brand }, products: page(products.map(({ id }) => ({ id }))) };
  const rows = [
    { id: rowIds[0], fields: fields({ title: 'Core Series', products: JSON.stringify([productId]) }) },
    { id: rowIds[1], fields: fields({ title: 'Expedition Series', products: JSON.stringify([otherId]) }) },
  ];
  const setRows = ids => {
    source.rows = ref(JSON.stringify(ids));
    source.navigation = ref(JSON.stringify(ids.length > 1 ? ids : []));
  };
  if (withRows) setRows(rowIds);
  const store = () => ({ id: 'blorp', collection_gid: collection, partner_gid: partner, launch_json: launchJson });
  const graphql = async (_query, variables, operationName) => {
    let data;
    switch (operationName) {
      case 'StorefrontLaunchAccess':
        data = { currentAppInstallation: { accessScopes: ['write_products', 'write_metaobjects', ...missingPublicationAccess ? [] : ['write_publications']].map(handle => ({ handle })) } };
        break;
      case 'StorefrontLaunchPublications':
        data = { publications: page([{ id: publication, channels: { nodes: [{ handle: 'online_store' }] } }]) };
        break;
      case 'StorefrontLaunchCollection': data = { collection: source }; break;
      case 'StorefrontLaunchLayout': data = { nodes: rows.filter(row => variables.ids.includes(row.id)) }; break;
      case 'StorefrontLaunchBrandImages':
        data = { nodes: variables.ids.map(id => ({ id, fileStatus: 'READY', image: { url: 'https://cdn.shopify.com/Brand.webp' } })) };
        break;
      case 'StorefrontLaunchProduct': data = { product: products.find(({ id }) => id === variables.id) }; break;
      case 'StorefrontLaunchBrand':
        actions.push(['brand', variables.id]);
        brand.capabilities.publishable.status = 'ACTIVE';
        data = { metaobjectUpdate: { metaobject: brand, userErrors: [] } };
        break;
      case 'StorefrontLaunchProductActivate': {
        const product = products.find(({ id }) => id === variables.product.id);
        actions.push(['activate', product.id]);
        product.status = variables.product.status;
        data = { productUpdate: { product, userErrors: [] } };
        break;
      }
      case 'StorefrontLaunchPublish': {
        const resource = variables.id === collection ? source : products.find(({ id }) => id === variables.id);
        assert.equal(variables.publicationId, publication);
        actions.push(['publish', resource.id]);
        if (resource.id === otherId && failSecondPublish) {
          failSecondPublish = false;
          return { data: { publishablePublish: { userErrors: [{ message: 'Publication is temporarily unavailable.' }] } } };
        }
        resource.published = true;
        data = { publishablePublish: { publishable: { publishedOnPublication: true }, userErrors: [] } };
        break;
      }
      default: assert.fail('Unexpected operation ' + operationName);
    }
    return { data: structuredClone(data) };
  };
  const service = createStorefrontLaunch({ graphql, required: async () => store(),
    operation: async (_id, _kind, _input, _actor, perform) => perform({}, async () => {}, store()),
    write: async (_id, state) => { launchJson = JSON.stringify(state); }, now: () => new Date('2026-12-10T12:00:00Z'),
  });
  return { service, actions, source, setRows, products, rows };
}

test('a planned row storefront names missing rows and cannot publish or silently approve a grid', async () => {
  const { service, actions, setRows } = fixture();
  const rows = [{ title: 'Core Series' }, { title: 'Expedition Series' }];
  const intent = { type: 'rows', rows, navigation: rows.map(({ title }) => title) };
  const absent = await service.approveLaunch('blorp', approval(intent), 'staff');
  assert.deepEqual(absent.intent, intent);
  assert.equal(absent.approval, null);
  assert.deepEqual(absent.checks.filter(({ code }) => code === 'LAYOUT_ROW_MISSING').map(({ message }) => message), [
    'Missing expected storefront row: Core Series', 'Missing expected storefront row: Expedition Series',
  ]);
  assert.equal(absent.canPublish, false);
  await assert.rejects(service.publishLaunch('blorp', publishInput, 'staff'), { code: 'STOREFRONT_PUBLISH_BLOCKED' });
  setRows([rowIds[0]]);
  const incomplete = await service.approveLaunch('blorp', approval(intent), 'staff');
  assert.equal(incomplete.approval, null);
  assert.ok(incomplete.checks.some(({ message }) => message === 'Missing expected storefront row: Expedition Series'));
  setRows(rowIds);
  const wrongGrid = await service.approveLaunch('blorp', approval({ type: 'grid' }), 'staff');
  assert.ok(wrongGrid.checks.some(({ code }) => code === 'LAYOUT_GRID_CONFIGURED'));
  const corrected = await service.approveLaunch('blorp', approval(intent), 'staff');
  assert.equal(corrected.canPublish, true);
  assert.deepEqual(corrected.approval.layout.rows, [{ title: 'Core Series', productIds: [productId] }, { title: 'Expedition Series', productIds: [otherId] }]);
  assert.deepEqual(actions, []);
});

test('fresh approval blocks price drift and the wrong Shopify template', async () => {
  const { service, actions, source, products } = fixture();
  const ready = await service.approveLaunch('blorp', approval({ type: 'grid' }), 'staff');
  assert.equal(ready.status, 'ready');
  products[0].variants.nodes[0].price = '30.00';
  await assert.rejects(service.publishLaunch('blorp', publishInput, 'staff'), error => {
    assert.ok(error.details.checks.some(({ code }) => code === 'APPROVAL_STALE'));
    return error.code === 'STOREFRONT_PUBLISH_BLOCKED';
  });
  source.templateSuffix = '';
  const defaultTheme = await service.approveLaunch('blorp', approval({ type: 'grid' }), 'staff');
  assert.ok(defaultTheme.checks.some(({ code }) => code === 'COLLECTION_TEMPLATE'));
  assert.deepEqual(actions, []);
});

test('a Shopify failure preserves partial progress, retries unpublished resources, and requires buyer verification', async () => {
  const { service, actions } = fixture({ failSecondPublish: true });
  await service.approveLaunch('blorp', approval({ type: 'grid' }), 'staff');
  await assert.rejects(service.publishLaunch('blorp', publishInput, 'staff'), error => {
    assert.equal(error.details.status, 'partially-published');
    assert.equal(error.details.canVerify, false);
    assert.equal(error.details.canPublish, true);
    return error.code === 'STOREFRONT_LAUNCH_INCOMPLETE';
  });
  const pending = await service.publishLaunch('blorp', publishInput, 'staff');
  assert.equal(pending.status, 'published-pending');
  assert.equal(pending.canVerify, true);
  assert.equal(pending.unmanaged, false);
  assert.deepEqual(actions, [
    ['brand', partner], ['activate', productId], ['publish', productId], ['activate', otherId],
    ['publish', otherId], ['publish', otherId], ['publish', collection],
  ]);
  await assert.rejects(service.verifyLaunch('blorp', { checks: { ...checks, mobile: false } }, 'staff'), { code: 'STOREFRONT_BUYER_CHECKS' });
  const verified = await service.verifyLaunch('blorp', { idempotencyKey: 'verify-key', checks }, 'staff');
  assert.equal(verified.status, 'verified');
  assert.deepEqual(verified.verification.checks, checks);
  assert.equal((await service.launch('blorp')).status, 'verified');
});

test('an untracked live Shopify store requires current approval and the same buyer verification without republishing', async () => {
  const { service, actions } = fixture({ alreadyPublic: true });
  const before = await service.launch('blorp');
  assert.equal(before.status, 'published-pending');
  assert.equal(before.unmanaged, true);
  assert.equal(before.canVerify, false);
  const approved = await service.approveLaunch('blorp', approval({ type: 'grid' }), 'staff');
  assert.equal(approved.canVerify, true);
  const verified = await service.verifyLaunch('blorp', { idempotencyKey: 'verify-key', checks }, 'staff');
  assert.equal(verified.status, 'verified');
  assert.equal(verified.unmanaged, true);
  assert.deepEqual(actions, []);
});

test('missing publication access is visible and prevents mutations', async () => {
  const { service, actions } = fixture({ missingPublicationAccess: true });
  const current = await service.launch('blorp');
  assert.equal(current.status, 'unavailable');
  assert.deepEqual(current.access, { ready: false, missing: ['write_publications'] });
  assert.equal(current.canPublish, false);
  assert.deepEqual(actions, []);
});


test('a named row layout cannot hide a product in the approved lineup', async () => {
  const { service, rows } = fixture({ withRows: true });
  rows[1].fields.find(entry => entry.key === 'products').value = JSON.stringify([productId]);
  const decisions = { type: 'rows', rows: [{ title: 'Core Series' }, { title: 'Expedition Series' }] };
  const current = await service.approveLaunch('blorp', approval(decisions), 'staff');
  assert.ok(current.checks.some(({ code, message }) => code === 'LAYOUT_PRODUCT_MISSING' && message.includes('Cherry Tee')));
  assert.equal(current.canPublish, false);
});

test('an explicitly recorded zero print rate is a valid fulfillment price', async () => {
  const { service, products } = fixture();
  const pricing = JSON.parse(products[0].fulfillment.value);
  Object.assign(pricing.versions[0].variants[0], { printingCents: 0, unitBaseCents: 500 });
  products[0].fulfillment.value = JSON.stringify(pricing);
  const current = await service.approveLaunch('blorp', approval({ type: 'grid' }), 'staff');
  assert.equal(current.canPublish, true);
});