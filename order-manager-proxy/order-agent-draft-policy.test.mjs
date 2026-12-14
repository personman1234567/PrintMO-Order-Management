import assert from 'node:assert/strict';
import test from 'node:test';
import { automaticDraftTools, hasAutomaticDraftAccess, permitsAutomaticDraft } from './order-agent-draft-policy.mjs';

const admin = { appId: 1830279, appTitle: 'Shopify Web', author: 'Ethan Duke', attributeToUser: true };
const chatgpt = { appId: '340764327937', appTitle: 'Shopify ChatGPT MCP App', author: 'Shopify ChatGPT MCP App', attributeToUser: false };
const cutoff = '2026-12-06T18:17:00Z';
const grant = { shop: 'test.myshopify.com', automaticDrafts: { createdAtOrAfter: cutoff, sources: [admin, chatgpt] } };
const record = { shop: grant.shop, kind: 'draft', gid: 'gid://shopify/DraftOrder/744' };

function createEvent(ref, source, changes = {}) {
  return { __typename: 'BasicEvent', action: 'create', subjectId: ref.gid, attributeToApp: true,
    attributeToUser: source.attributeToUser, appTitle: source.appTitle, author: source.author,
    arguments: ['api_client_id', source.appId], ...changes };
}

function draft(ref = record, events = [createEvent(ref, admin)], changes = {}) {
  return { id: ref.gid, createdAt: cutoff, status: 'OPEN', order: null,
    events: { nodes: events, pageInfo: { hasNextPage: false } }, ...changes };
}

test('new open and invoice-sent drafts qualify from exactly the configured Shopify creation sources', async () => {
  const aiDraft = { ...record, gid: 'gid://shopify/DraftOrder/745' };
  const chatgptEvent = createEvent(aiDraft, chatgpt, { arguments: '["api_client_id",340764327937]' });
  const trustedNodes = new Map([
    [record.gid, draft(record, [createEvent(record, admin), { __typename: 'CommentEvent', action: 'comment' }])],
    [aiDraft.gid, draft(aiDraft, [chatgptEvent], { status: 'INVOICE_SENT', createdAt: '2026-12-06T18:17:01Z' })],
  ]);
  assert.deepEqual([...automaticDraftTools], ['read_status', 'list_assets', 'attach_mockup', 'replace_mockup']);
  for (const name of automaticDraftTools) {
    assert.equal(hasAutomaticDraftAccess(grant, name), true);
    assert.equal(await permitsAutomaticDraft(grant, record, name, async ref => trustedNodes.get(ref.gid)), true);
    assert.equal(await permitsAutomaticDraft(grant, aiDraft, name, async ref => trustedNodes.get(ref.gid)), true);
  }
});

test('automatic grants do not cross scope, shop, cutoffs, or converted drafts', async () => {
  const unreachable = async () => { assert.fail('Unscoped requests must not look up creation at Shopify.'); };
  for (const name of ['preview_mockup', 'attach_order_mockup', 'attach_print_file', 'reassign_artwork']) {
    assert.equal(hasAutomaticDraftAccess(grant, name), false);
    assert.equal(await permitsAutomaticDraft(grant, record, name, unreachable), false);
  }
  for (const invalid of [{ ...record, shop: 'other.myshopify.com' },
    { ...record, kind: 'order', gid: 'gid://shopify/Order/744' }, { ...record, gid: 'gid://shopify/Order/744' }]) {
    assert.equal(await permitsAutomaticDraft(grant, invalid, 'read_status', unreachable), false);
  }
  for (const changes of [{ id: 'gid://shopify/DraftOrder/745' }, { createdAt: '2026-12-06T18:16:59Z' },
    { status: 'COMPLETED' }, { order: { id: 'gid://shopify/Order/1' } }, { order: undefined }]) {
    assert.equal(await permitsAutomaticDraft(grant, record, 'read_status', async () => draft(record, undefined, changes)), false);
  }
  assert.equal(await permitsAutomaticDraft(grant, record, 'read_status', async () => null), false);
  assert.equal(await permitsAutomaticDraft(grant, record, 'read_status', async () => { throw Error('Unavailable'); }), false);
});

test('only a single complete BasicEvent with exact app ID, title, author, boolean flags and subject qualifies', async () => {
  const trusted = createEvent(record, admin);
  for (const changes of [{ __typename: 'CommentEvent' }, { action: 'update' }, { subjectId: 'gid://shopify/DraftOrder/745' },
    { attributeToApp: false }, { attributeToApp: 'true' }, { attributeToUser: false }, { author: 'Other staff' },
    { appTitle: 'A different app' }, { arguments: undefined }, { arguments: ['api_client_id', 123] },
    { arguments: ['user_id', admin.appId] }, { arguments: ['api_client_id', admin.appId, 'extra'] },
    { arguments: { api_client_id: admin.appId } }, { arguments: '{"api_client_id":1830279}' }]) {
    assert.equal(await permitsAutomaticDraft(grant, { ...record, author: admin.author, appTitle: admin.appTitle },
      'attach_mockup', async () => draft(record, [{ ...trusted, ...changes }])), false);
  }
  assert.equal(await permitsAutomaticDraft(grant, record, 'attach_mockup', async () => draft(record, [trusted, trusted])), false);
  assert.equal(await permitsAutomaticDraft(grant, record, 'attach_mockup',
    async () => draft(record, undefined, { events: { nodes: [trusted], pageInfo: { hasNextPage: true } } })), false);
});

test('absent and malformed rules grant no automatic access', async () => {
  for (const invalid of [undefined, {}, { createdAtOrAfter: cutoff, sources: [] },
    { createdAtOrAfter: '2026-12-06', sources: [admin] },
    { createdAtOrAfter: cutoff, sources: [{ ...admin, appId: 0 }] },
    { createdAtOrAfter: cutoff, sources: [{ ...admin, attributeToUser: 'true' }] },
    { createdAtOrAfter: cutoff, sources: [admin, { ...admin, appId: '1830279' }] }]) {
    const configured = { ...grant, automaticDrafts: invalid };
    assert.equal(hasAutomaticDraftAccess(configured, 'read_status'), false);
    assert.equal(await permitsAutomaticDraft(configured, record, 'read_status', async () => draft()), false);
  }
});
