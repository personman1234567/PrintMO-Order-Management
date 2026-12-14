import { loadOutcomeReport } from './studio-usage-outcomes.mjs';
export { createStudioUsageProjectThumbnailHandler, handleStudioUsageProjectThumbnail } from './studio-usage-outcomes.mjs';
// Read-only Analytics Engine reports. Call only after the Worker's staff authentication.
const DATASET = 'pm_designer_telemetry';
const DEFAULT_ACCOUNT = '74199fe95754f474f49f509e327cef0f';
const DAY = 86400000;
const MAX_RANGE = 31 * DAY + 3600000; // A local calendar range may cross DST.
const PROBLEM_EVENTS = {
  'designer.ai.generate.failure': 'ai', 'designer.ai.enhance.failure': 'ai', 'designer.ai.reuse.failure': 'ai',
  'designer.ai.history.fetch.failure': 'ai', 'designer.ai.history.delete.failure': 'ai',
  'designer.upload.rejected': 'uploads', 'designer.svg.rejected_active_content': 'uploads',
  'designer.save_share.preview.failure': 'preview', 'designer.capture.stage.failure': 'preview', 'designer.mockup.failure': 'preview',
  'designer.template.share_link.failure': 'saving', 'designer.template.create.failure': 'saving',
  'designer.resume.autosave.failure': 'saving', 'designer.resume.restore.failure': 'saving',
  'designer.template.apply.failure': 'saving', 'designer.template.library_fetch.failure': 'saving', 'designer.save_share.native_share.failure': 'saving', 'designer.save_share.download.failure': 'saving',
  'designer.add_to_cart.failure': 'cart',
};
const EVENTS = ['designer.session_started', 'designer.upload.accepted', 'designer.ai.generate.success',
  'designer.add_to_cart.start', 'designer.add_to_cart.success', 'designer.text.added', 'designer.product_selected',
  'designer.artwork.placed', 'designer.auth.state_resolved', ...Object.keys(PROBLEM_EVENTS)];
const FRONTEND_EVENTS = ['designer.artwork.placed', 'designer.auth.state_resolved'];
const BUCKET_EVENTS = ['designer.session_started', 'designer.add_to_cart.failure', 'designer.upload.accepted', 'designer.ai.generate.success'];
const MAX_SUMMARY_ROWS = EVENTS.length * 4 * 8 * 3 * 3;
const MAX_BUCKET_ROWS = 12000;
const REASONS = new Set(['timeout', 'network', 'export', 'preview', 'validation', 'inventory', 'pricing', 'unknown']);
const TEMPLATE_EVENT = 'designer.customer_template.interaction';
// First production shopper telemetry release. Keep this cutoff for historical reports.
const DEFAULT_TEMPLATE_USAGE_FROM = "2026-12-08T20:59:31.543Z";
const TEMPLATE_OPERATIONS = ['browse_open', 'collection_select', 'shortcut_select', 'search_results', 'search_no_results',
  'preview_play', 'side_select', 'use_click', 'apply_success', 'apply_failure', 'personalized', 'personalize_option'];
const PERSONALIZATION_CONTROLS = ['wording', 'name', 'year', 'location', 'photo', 'graphic', 'design_color'];
// Mirror Designer's customer template telemetry allowlist.
const TEMPLATE_CONTROLS = new Map([
  ['collection_select', ['all', 'reunions', 'birthdays', 'school', 'sports', 'work', 'fundraisers', 'church', 'trips', 'christmas', 'new-years']],
  ['shortcut_select', PERSONALIZATION_CONTROLS],
  ['side_select', ['front', 'back']],
  ['personalize_option', PERSONALIZATION_CONTROLS],
]);
const TEMPLATE_RANK_FIELDS = new Map([['use_click', 'useClicks'], ['apply_success', 'applied'], ['personalized', 'personalized']]);
// Public catalog IDs only. Retain withdrawn entries for historical reports.
const TEMPLATE_TITLES = new Map([
  ['a893da68-2179-4afa-bd1a-e4a0fde4fc1f', 'Ribbon Tree Family Christmas'],
  ['56df3239-2f21-4250-9eb2-79d990fba3a6', 'Christmas Chest Characters'],
  ['edc7b4d9-e0a2-4857-af23-64536dd1d640', 'Santa’s Favorite'],
  ['5ad7ade8-10a9-418e-b4a5-dcd73ad1e185', 'Family Christmas — Evergreen Crest'],
  ['d8866be2-66ec-4c25-b0af-91d72942adc8', 'Christmas Family Crest'],
  ['653ad82c-1ea7-485f-9faf-dd3d928139df', 'Registered Nurse'],
  ['5bf84bde-1e7d-4a34-a73e-0abeddfbe714', 'Last Frame of 2026'],
  ['0872d959-d89c-43ee-b9d3-1bde15181bed', 'New Year Crew — The Midnight Toast'],
  ['cdfb0395-66a2-4c70-8612-89c6f5ee52d5', 'New Year in Numbers'],
  ['37f929cb-0981-446e-b1e4-7a570f21639a', 'Torn Notebook Note'],
  ['f4530974-1da6-452c-9d5f-dd7793806600', 'Birthday Candle Name'],
  ['55598f93-30e0-4ef8-9790-353b1f5ac5a0', 'First Christmas'],
  ['9c0b339f-6967-4f1b-93e2-0e3102031d4e', 'It’s Fun to Be One'],
  ['a983a487-9ee6-46e0-be51-15ffb0383588', 'Christmas at the Door'],
  ['d51ade5a-3cf1-4959-8988-96faa890092a', 'Birthday Parade'],
  ['d6c0d839-ea92-4b75-aaa0-c191726bad97', 'Birthday Party Ticket'],
  ['642aeaf6-2a2c-4e9a-b194-77749f3b803c', 'Birthday Bash Piñata'],
]);
const MAX_TEMPLATE_ROWS = TEMPLATE_OPERATIONS.length + TEMPLATE_RANK_FIELDS.size * TEMPLATE_TITLES.size
  + [...TEMPLATE_CONTROLS.values()].reduce((total, controls) => total + controls.length, 0);

function response(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
}
function invalid(message) { throw Object.assign(new Error(message), { status: 400 }); }
function iso(value, name) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) invalid(`${name} must be a UTC ISO timestamp.`);
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value.replace(/Z$/, value.includes('.') ? 'Z' : '.000Z')) invalid(`${name} must be a valid UTC ISO timestamp.`);
  return time;
}
function bounds(params, afterName, beforeName, now) {
  const after = iso(params.get(afterName), afterName), before = iso(params.get(beforeName), beforeName);
  if (before <= after || before - after > MAX_RANGE) invalid('Choose a date range of at most 31 days.');
  if (after < now - 90 * DAY || after > now || before > now + DAY) invalid('Choose dates within the last 90 days.');
  return { after: new Date(after).toISOString(), before: new Date(before).toISOString(), start: after, end: before };
}
function requestOptions(request, now) {
  const params = new URL(request.url).searchParams;
  const allowed = new Set(['after', 'before', 'compareAfter', 'compareBefore', 'offsetMinutes', 'timeZone']);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) invalid('Unsupported or repeated report parameter.');
  const period = bounds(params, 'after', 'before', now);
  if (params.has('offsetMinutes')) {
    const offset = params.get('offsetMinutes');
    if (!/^-?\d{1,3}$/.test(offset || '') || Number(offset) < -840 || Number(offset) > 840) invalid('Invalid local time offset.');
  }
  if (params.has('timeZone')) {
    const zone = params.get('timeZone');
    if (!zone || zone.length > 80) invalid('Invalid time zone.');
    try { new Intl.DateTimeFormat('en', { timeZone: zone }).format(); } catch { invalid('Invalid time zone.'); }
  }
  let comparison = null;
  if (params.has('compareAfter') || params.has('compareBefore')) {
    comparison = bounds(params, 'compareAfter', 'compareBefore', now);
    if (Math.abs((period.end - period.start) - (comparison.end - comparison.start)) > 3600000) invalid('Comparison periods must have the same calendar length.');
    if (period.start < comparison.end && comparison.start < period.end) invalid('Comparison periods must not overlap.');
  }
  return { period, comparison };
}
function sqlTime(value) { return `toDateTime('${value.slice(0, 19).replace('T', ' ')}')`; }
function filter(period) {
  // Legacy SQL timestamps have second precision. Browser date boundaries are exact seconds.
  if (period.start % 1000 || period.end % 1000) invalid('Report boundaries must use whole seconds.');
  return `timestamp >= ${sqlTime(period.after)} AND timestamp < ${sqlTime(period.before)} AND blob3 = 'production' AND blob19 = 'external'`;
}
function queries(period, frontendFrom = null) {
  const where = filter(period), events = EVENTS.map(value => `'${value}'`).join(',');
  // AE timestamps have whole-second precision. Round coverage up so events in
  // the ambiguous activation second cannot be counted as production activity.
  const cutoff = frontendFrom ? Math.ceil(Date.parse(frontendFrom) / 1000) : null;
  const frontendEvents = FRONTEND_EVENTS.map(value => `'${value}'`).join(',');
  const frontendGuard = `blob1 NOT IN (${frontendEvents})${cutoff !== null && cutoff * 1000 < period.end ? ` OR toUInt32(timestamp) >= ${cutoff}` : ''}`;
  // Only categorical reasons leave the provider; free-text reasons, payloads and IDs do not.
  const reason = [['timeout', 'timeout'], ['network', 'network'], ['export', 'export'], ['preview', 'preview'],
    ['inventory', 'inventory'], ['price', 'pricing'], ['validation', 'validation']].reduceRight(
    (fallback, [match, category]) => `if(lower(blob10) LIKE '%${match}%' OR lower(blob18) LIKE '%${match}%', '${category}', ${fallback})`, "'unknown'");
  return [
    `SELECT blob1 AS eventName, if(blob12 IN ('local-upload','ai-generated','library'), blob12, 'other') AS source,
      ${reason} AS reason, if(blob1 = 'designer.auth.state_resolved' AND blob12 IN ('guest','authenticated'), blob12, 'unknown') AS authState, if(blob1 = 'designer.auth.state_resolved' AND blob14 IN ('initial','change'), blob14, 'other') AS authOperation, SUM(_sample_interval) AS events, COUNT() AS retainedRows,
      MAX(_sample_interval) AS maxInterval, MAX(timestamp) AS latestReceivedAt
      FROM ${DATASET} WHERE ${where} AND (${frontendGuard}) AND blob1 IN (${events}) GROUP BY eventName,source,reason,authState,authOperation LIMIT ${MAX_SUMMARY_ROWS} FORMAT JSON`,
    `SELECT intDiv(toUInt32(timestamp),900)*900 AS bucket, blob1 AS eventName, SUM(_sample_interval) AS events
      FROM ${DATASET} WHERE ${where} AND blob1 IN (${BUCKET_EVENTS.map(value => `'${value}'`).join(',')}) AND (blob1 != 'designer.upload.accepted' OR blob12 = 'local-upload')
      GROUP BY bucket,eventName ORDER BY bucket ASC LIMIT ${MAX_BUCKET_ROWS} FORMAT JSON`,
  ];
}
function templateTrackingStart(value) {
  if (value == null) return null;
  try { return Math.ceil(iso(value, 'Template tracking start') / 1000) * 1000; }
  catch { return null; }
}
function choices(values) { return [...values].map(value => `'${value}'`).join(','); }
function templateQuery(period, cutoff) {
  const rankOperations = choices(TEMPLATE_RANK_FIELDS.keys());
  const templateIds = choices(TEMPLATE_TITLES.keys());
  const allowedControls = [...TEMPLATE_CONTROLS].map(([operation, controls]) =>
    `(blob14 = '${operation}' AND blob7 IN (${choices(controls)}))`).join(' OR ');
  // Only public catalog IDs and fixed operation and control names can leave Analytics Engine.
  return `SELECT blob14 AS templateOperation,
    if(blob14 IN (${rankOperations}) AND blob17 IN (${templateIds}), blob17, '') AS publicTemplateId,
    if(${allowedControls}, blob7, '') AS templateControl,
    SUM(_sample_interval) AS events, COUNT() AS retainedRows, MAX(_sample_interval) AS maxInterval
    FROM ${DATASET} WHERE ${filter(period)} AND toUInt32(timestamp) >= ${cutoff / 1000}
    AND blob1 = '${TEMPLATE_EVENT}' AND blob12 IN ('desktop','mobile') AND blob14 IN (${choices(TEMPLATE_OPERATIONS)})
    GROUP BY templateOperation,publicTemplateId,templateControl LIMIT ${MAX_TEMPLATE_ROWS + 1} FORMAT JSON`;
}
function number(value, minimum = 0) {
  if (!(typeof value === 'number' || typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))) throw new Error('Invalid report number');
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < minimum) throw new Error('Invalid report number');
  return result;
}
function add(first, second) { return number(first + second); }
function assembleTemplates(rows, metadata) {
  const operations = Object.fromEntries(TEMPLATE_OPERATIONS.map(operation => [operation, 0]));
  const controls = Object.fromEntries([...TEMPLATE_CONTROLS.keys()].map(operation => [operation, {}]));
  const top = new Map(), seen = new Set();
  for (const { templateOperation, publicTemplateId, templateControl, events, retainedRows, maxInterval } of rows) {
    const field = TEMPLATE_RANK_FIELDS.get(templateOperation);
    if (!TEMPLATE_OPERATIONS.includes(templateOperation) || publicTemplateId !== '' && (!field || !TEMPLATE_TITLES.has(publicTemplateId))) {
      throw new Error('Invalid template report category');
    }
    if (templateControl !== '' && !TEMPLATE_CONTROLS.get(templateOperation)?.includes(templateControl)) {
      throw new Error('Invalid template report control');
    }
    const key = `${templateOperation}/${publicTemplateId}/${templateControl}`;
    if (seen.has(key)) throw new Error('Duplicate template report row');
    seen.add(key);
    const count = number(events, 1), retained = number(retainedRows, 1), interval = number(maxInterval, 1);
    if (count < retained || count > retained * interval) throw new Error('Invalid template report sampling');
    operations[templateOperation] = add(operations[templateOperation], count);
    if (templateControl) controls[templateOperation][templateControl] = count;
    if (publicTemplateId) {
      if (!top.has(publicTemplateId)) {
        top.set(publicTemplateId, { id: publicTemplateId, name: TEMPLATE_TITLES.get(publicTemplateId), useClicks: 0, applied: 0, personalized: 0 });
      }
      top.get(publicTemplateId)[field] = count;
    }
  }
  const topTemplates = [...top.values()].sort((a, b) => b.applied - a.applied || b.useClicks - a.useClicks
    || b.personalized - a.personalized || a.name.localeCompare(b.name)).slice(0, 5);
  return { ...metadata, status: 'ready', operations, controls, topTemplates };
}
async function loadTemplates(period, cutoff, now, run) {
  const from = cutoff === null ? null : new Date(cutoff).toISOString();
  const empty = { from, coverage: null, operations: null, controls: null, topTemplates: [] };
  if (cutoff === null || cutoff >= period.end || cutoff > now) return { ...empty, status: 'not-tracked' };
  const metadata = { from, coverage: cutoff > period.start ? 'partial' : 'complete' };
  try { return assembleTemplates(await run(templateQuery(period, cutoff), MAX_TEMPLATE_ROWS), metadata); }
  catch { return { ...empty, ...metadata, status: 'unavailable' }; }
}
function receivedAt(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z?$/.test(value)) throw new Error('Invalid report date');
  const normalized = value.replace(' ', 'T').replace(/Z?$/, 'Z');
  const result = Date.parse(normalized);
  if (!Number.isFinite(result)) throw new Error('Invalid report date');
  return new Date(result).toISOString();
}
function assemble(period, summary, hourly, generatedAt, outcomeReport) {
  const frontendFrom = outcomeReport.status === 'ready' ? outcomeReport.coverage.frontendFrom : null;
  const frontendCovered = Boolean(frontendFrom && Date.parse(frontendFrom) < period.end);
  const result = { outcomeReport,
    coverage: { frontendFrom, frontend: !frontendCovered ? 'unavailable' : Date.parse(frontendFrom) > period.start ? 'partial' : 'complete' },
    actions: { textAdditions: 0, artworkPlacements: frontendCovered ? 0 : null, garmentChanges: 0 },
    placement: { local: frontendCovered ? 0 : null, ai: frontendCovered ? 0 : null, library: frontendCovered ? 0 : null },
    auth: { guest: frontendCovered ? 0 : null, authenticated: frontendCovered ? 0 : null, unknown: frontendCovered ? 0 : null },
    authInitial: { guest: frontendCovered ? 0 : null, authenticated: frontendCovered ? 0 : null, unknown: frontendCovered ? 0 : null },
    authChanges: { guest: frontendCovered ? 0 : null, authenticated: frontendCovered ? 0 : null, unknown: frontendCovered ? 0 : null },
    problems: Object.values(PROBLEM_EVENTS).filter((value, index, values) => values.indexOf(value) === index).map(kind => ({ kind, count: 0 })),
    uploadBuckets: [], aiBuckets: [], after: period.after, before: period.before, generatedAt, latestReceivedAt: null,
    totals: { opens: 0, localUploads: 0, aiGenerations: 0 }, artwork: { local: 0, ai: 0, library: 0 },
    cart: { starts: 0, successes: 0, failures: 0, reasons: [], failureBuckets: [] }, opensBuckets: [], bucketSeconds: 900,
    sampling: { maxInterval: null, retainedRows: 0, estimatedEvents: 0 },
    notes: { directCheckoutIncluded: false, traffic: 'production/external', bucketTimeZone: 'UTC', counts: 'recorded-event-estimates', artwork: 'accepted-upload-or-reuse-events', placement: 'committed-artwork-placement-events', auth: 'auth-state-resolution-events', authInitial: 'initial-auth-state-resolution-events-including-reloads', authChanges: 'changed-auth-state-resolution-events', outcomes: 'ledger-record-counts', frontendCutoff: 'whole-second-timestamps-rounded-up' } };
  const reasons = new Map(), seen = new Set();
  for (const row of summary) {
    if (!EVENTS.includes(row.eventName) || !['local-upload', 'ai-generated', 'library', 'other'].includes(row.source) || !REASONS.has(row.reason)) throw new Error('Invalid report category');
    const authState = row.authState ?? 'unknown';
    if (!['guest', 'authenticated', 'unknown'].includes(authState) || row.eventName !== 'designer.auth.state_resolved' && authState !== 'unknown') throw new Error('Invalid auth category');
    const authOperation = row.authOperation ?? 'other';
    if (!['initial', 'change', 'other'].includes(authOperation) || row.eventName !== 'designer.auth.state_resolved' && authOperation !== 'other') throw new Error('Invalid auth operation');
    const key = `${row.eventName}/${row.source}/${row.reason}/${authState}/${authOperation}`;
    if (seen.has(key)) throw new Error('Duplicate report row');
    seen.add(key);
    const count = number(row.events, 1), retained = number(row.retainedRows, 1), interval = number(row.maxInterval, 1);
    if (count < retained || count > retained * interval) throw new Error('Invalid report sampling');
    const latest = receivedAt(row.latestReceivedAt), time = Date.parse(latest);
    if (time < period.start || time >= period.end) throw new Error('Report date outside period');
    if (!result.latestReceivedAt || latest > result.latestReceivedAt) result.latestReceivedAt = latest;
    result.sampling.estimatedEvents = add(result.sampling.estimatedEvents, count);
    result.sampling.retainedRows = add(result.sampling.retainedRows, retained);
    result.sampling.maxInterval = Math.max(result.sampling.maxInterval || 1, interval);
    const problem = result.problems.find(problem => problem.kind === PROBLEM_EVENTS[row.eventName]);
    if (problem) problem.count = add(problem.count, count);
    if (row.eventName === 'designer.text.added') result.actions.textAdditions = add(result.actions.textAdditions, count);
    if (row.eventName === 'designer.product_selected') result.actions.garmentChanges = add(result.actions.garmentChanges, count);
    if (frontendCovered && row.eventName === 'designer.artwork.placed') {
      const source = { 'local-upload': 'local', 'ai-generated': 'ai', library: 'library' }[row.source];
      if (!source) throw new Error('Invalid placement source');
      result.actions.artworkPlacements = add(result.actions.artworkPlacements, count);
      result.placement[source] = add(result.placement[source], count);
    }
    if (frontendCovered && row.eventName === 'designer.auth.state_resolved') {
      result.auth[authState] = add(result.auth[authState], count);
      const operationCounts = authOperation === 'initial' ? result.authInitial : authOperation === 'change' ? result.authChanges : null;
      if (operationCounts) operationCounts[authState] = add(operationCounts[authState], count);
    }
    if (row.eventName === 'designer.session_started') result.totals.opens = add(result.totals.opens, count);
    if (row.eventName === 'designer.ai.generate.success') result.totals.aiGenerations = add(result.totals.aiGenerations, count);
    if (row.eventName === 'designer.upload.accepted') {
      const name = { 'local-upload': 'local', 'ai-generated': 'ai', library: 'library' }[row.source];
      if (name) result.artwork[name] = add(result.artwork[name], count);
      if (row.source === 'local-upload') result.totals.localUploads = add(result.totals.localUploads, count);
    }
    const name = { 'designer.add_to_cart.start': 'starts', 'designer.add_to_cart.success': 'successes', 'designer.add_to_cart.failure': 'failures' }[row.eventName];
    if (name) result.cart[name] = add(result.cart[name], count);
    if (name === 'failures') reasons.set(row.reason, add(reasons.get(row.reason) || 0, count));
  }
  result.cart.reasons = [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
  const hoursSeen = new Set();
  for (const row of hourly) {
    if (!BUCKET_EVENTS.includes(row.eventName)) throw new Error('Invalid hourly category');
    const bucket = number(row.bucket), count = number(row.events, 1), milliseconds = bucket * 1000;
    if (bucket % 900 || milliseconds < Math.floor(period.start / 900000) * 900000 || milliseconds >= period.end) throw new Error('Invalid bucket date');
    const key = `${row.eventName}/${bucket}`;
    if (hoursSeen.has(key)) throw new Error('Duplicate hourly row');
    hoursSeen.add(key);
    const destination = { 'designer.session_started': result.opensBuckets, 'designer.add_to_cart.failure': result.cart.failureBuckets, 'designer.upload.accepted': result.uploadBuckets, 'designer.ai.generate.success': result.aiBuckets }[row.eventName];
    destination.push({ timestamp: new Date(milliseconds).toISOString(), count });
  }
  for (const entries of [result.opensBuckets, result.cart.failureBuckets, result.uploadBuckets, result.aiBuckets]) entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return result;
}

export function createStudioUsageHandler({ fetcher = globalThis.fetch, now = Date.now, timeoutMs = 10000 } = {}) {
  const cache = new Map();
  return async function studioUsage(request, env) {
    if (request.method !== 'GET') return response({ error: 'Use GET to load Studio usage.' }, 405);
    let options;
    try { options = requestOptions(request, now()); queries(options.period); if (options.comparison) queries(options.comparison); }
    catch (error) { return response({ error: error.status === 400 ? error.message : 'Invalid report dates.' }, 400); }
    const token = env.STUDIO_ANALYTICS_TOKEN, account = env.STUDIO_ANALYTICS_ACCOUNT_ID || DEFAULT_ACCOUNT;
    if (typeof token !== 'string' || !token.trim() || !/^[a-f0-9]{32}$/.test(account)) return response({ error: 'Studio usage is temporarily unavailable.' }, 503);
    const templateCutoff = templateTrackingStart(env.STUDIO_TEMPLATE_USAGE_FROM ?? DEFAULT_TEMPLATE_USAGE_FROM);
    // Credential identity stays server-side and prevents cached results crossing credentials.
    const key = JSON.stringify([account, token, env.PREPARED_ORDER_ADMIN_TOKEN || null, templateCutoff, options]);
    const cached = cache.get(key);
    if (cached && cached.expires > now()) return response(cached.value);
    async function run(sql, maxRows = sql.includes('AS bucket') ? MAX_BUCKET_ROWS : MAX_SUMMARY_ROWS) {
      const controller = new AbortController();
      let timer;
      try {
        const timedOut = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('Report timeout')); }, timeoutMs); });
        const result = await Promise.race([(async () => {
          const upstream = await fetcher(`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`, {
            method: 'POST', redirect: 'manual', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' }, body: sql, signal: controller.signal });
          if (!upstream.ok) throw new Error('Report unavailable');
          const data = await upstream.json();
          // Provider preaggregation metadata counts inputs, not missing aggregate rows.
          // Every grouping dimension is bounded categorical; quarter-hour/event rows
          // are bounded independently across the maximum 31-day + DST range.
          if (!data || !Array.isArray(data.data) || data.data.length > maxRows
            || data.rows !== undefined && number(data.rows) !== data.data.length) throw new Error('Incomplete report');
          return data.data;
        })(), timedOut]);
        return result;
      } finally { clearTimeout(timer); }
    }
    try {
      const generatedTime = now(), generatedAt = new Date(generatedTime).toISOString();
      const periods = [options.period, ...(options.comparison ? [options.comparison] : [])];
      const reports = await Promise.all(periods.map(async period => {
        // Coverage must be validated before querying newly introduced events.
        // Ledger failure still leaves all legacy telemetry available.
        const templateReport = loadTemplates(period, templateCutoff, generatedTime, run);
        const outcomeReport = await loadOutcomeReport(env, period, fetcher, timeoutMs);
        const frontendFrom = outcomeReport.status === 'ready' ? outcomeReport.coverage.frontendFrom : null;
        const [summary, hourly] = await Promise.all(queries(period, frontendFrom).map(sql => run(sql)));
        return { ...assemble(period, summary, hourly, generatedAt, outcomeReport), templates: await templateReport };
      }));
      const value = { ...reports[0], ...(reports[1] ? { comparison: reports[1] } : {}) };
      for (const [entryKey, entry] of cache) if (entry.expires <= now()) cache.delete(entryKey);
      if (cache.size >= 50) cache.delete(cache.keys().next().value);
      const ready = reports.every(report => report.outcomeReport.status === 'ready' && report.templates.status !== 'unavailable');
      cache.set(key, { expires: now() + (ready ? 60000 : 5000), value });
      return response(value);
    } catch { return response({ error: 'Studio usage could not load. Try again shortly.' }, 503); }
  };
}

export const handleStudioUsage = createStudioUsageHandler();
