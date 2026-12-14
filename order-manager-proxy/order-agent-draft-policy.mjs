const DRAFT_GID = /^gid:\/\/shopify\/DraftOrder\/[1-9]\d*$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
export const automaticDraftTools = new Set(['read_status', 'list_assets', 'attach_mockup', 'replace_mockup']);

function time(value) {
  return typeof value === 'string' && TIMESTAMP.test(value) ? Date.parse(value) : NaN;
}

function appId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) ? value : null;
}

function sourceMeaning(source) {
  const id = appId(source?.appId);
  if (!id || typeof source.appTitle !== 'string' || !source.appTitle.trim()
    || typeof source.author !== 'string' || !source.author.trim() || typeof source.attributeToUser !== 'boolean') return null;
  return { appId: id, appTitle: source.appTitle, author: source.author, attributeToUser: source.attributeToUser };
}

function automaticRule(grant, name) {
  if (!automaticDraftTools.has(name) || typeof grant?.shop !== 'string' || !grant.shop) return null;
  const rule = grant.automaticDrafts;
  const cutoff = time(rule?.createdAtOrAfter);
  if (!Number.isFinite(cutoff) || !Array.isArray(rule.sources) || !rule.sources.length) return null;
  const sources = rule.sources.map(sourceMeaning);
  if (sources.some(source => !source) || new Set(sources.map(source => JSON.stringify(source))).size !== sources.length) return null;
  return { cutoff, sources };
}

export function hasAutomaticDraftAccess(grant, name) {
  return automaticRule(grant, name) !== null;
}

function creationAppId(args) {
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return null; }
  }
  return Array.isArray(args) && args.length === 2 && args[0] === 'api_client_id' ? appId(args[1]) : null;
}

export async function permitsAutomaticDraft(grant, record, name, readCreation) {
  const rule = automaticRule(grant, name);
  if (!rule || record?.shop !== grant.shop || record.kind !== 'draft' || typeof record.gid !== 'string'
    || !DRAFT_GID.test(record.gid) || typeof readCreation !== 'function') return false;

  let draft;
  try { draft = await readCreation(record); } catch { return false; }
  if (draft?.id !== record.gid || !(time(draft.createdAt) >= rule.cutoff) || draft.order !== null
    || !['OPEN', 'INVOICE_SENT'].includes(draft.status) || draft.events?.pageInfo?.hasNextPage !== false
    || !Array.isArray(draft.events.nodes)) return false;

  // Associate the proof with the sole creation event, even when other timeline
  // entries have since been added by an authorized user or app.
  const creates = draft.events.nodes.filter(event => event?.action === 'create');
  if (creates.length !== 1) return false;
  const [event] = creates;
  if (event.__typename !== 'BasicEvent' || event.subjectId !== draft.id || event.attributeToApp !== true) return false;

  const id = creationAppId(event.arguments);
  return rule.sources.some(source =>
    source.appId === id && source.appTitle === event.appTitle && source.author === event.author
    && source.attributeToUser === event.attributeToUser);
}
