const centralTime = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const occasionNames = {
  reunions: 'Family reunions', birthdays: 'Birthdays & parties', school: 'School events',
  sports: 'Sports teams', work: 'Work & business', fundraisers: 'Fundraisers',
  church: 'Church groups', trips: 'Trips & outings', christmas: 'Christmas', 'new-years': 'New Year’s',
};
const emptyPlacement = { collection: '', heading: '', imageUrl: '', collectionOrder: [], sampleIds: [] };
const fields = [
  { key: 'collection', label: 'Featured collection', type: 'collection' },
  { key: 'heading', label: 'Banner heading', type: 'text' },
  { key: 'imageUrl', label: 'Banner image URL', type: 'url' },
  { key: 'collectionOrder', label: 'Collection order', type: 'order' },
  { key: 'sampleIds', label: 'Featured designs', type: 'order', limit: 5 },
];

export function chicagoInput(instant) {
  const date = new Date(instant);
  if (!instant || !Number.isFinite(date.getTime())) return '';
  const parts = Object.fromEntries(centralTime.formatToParts(date).map(({ type, value }) => [type, value]));
  return parts.year + '-' + parts.month + '-' + parts.day + 'T' + parts.hour + ':' + parts.minute;
}

export function scheduledBannerLabel(entry, index) {
  const name = entry.placement.heading?.trim() || occasionNames[entry.placement.collection] || 'Untitled banner ' + (index + 1);
  const start = chicagoInput(entry.startsAt).replace('T', ' ');
  return name + ' · ' + (start || 'No start date');
}

export function chicagoInstant(value) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return '';
  const local = Date.parse(value + 'Z');
  // In the repeated fall hour the first occurrence is Central Daylight Time.
  for (const offset of [5, 6]) {
    const instant = new Date(local + offset * 3600000);
    if (chicagoInput(instant) === value) return instant.toISOString();
  }
  return '';
}

export function resolveBrowsePreview(config, instant) {
  const active = config.campaigns.find(campaign =>
    campaign.startsAt && campaign.endsAt && Date.parse(campaign.startsAt) <= instant && instant < Date.parse(campaign.endsAt));
  return { default: config.default, active: active ? { ...config.default, ...active.placement } : null };
}

function validateMenu(config) {
  for (const placement of [config.default, ...config.campaigns.map(campaign => campaign.placement)]) {
    if (!placement.imageUrl) continue;
    try {
      const url = new URL(placement.imageUrl);
      if (url.origin !== 'https://cdn.shopify.com' || url.username || url.password || url.hash) throw new Error();
    } catch {
      return 'Use an image from the Print-MO Shopify Files library.';
    }
  }
  const campaigns = config.campaigns.map(campaign => [Date.parse(campaign.startsAt), Date.parse(campaign.endsAt)]);
  if (campaigns.some(([start, end]) => !Number.isFinite(start) || !Number.isFinite(end))) {
    return 'Enter valid Central Time start and end dates for every banner. Times in the spring clock change are unavailable.';
  }
  if (campaigns.some(([start, end]) => end <= start)) return 'End each banner after it starts.';
  campaigns.sort(([startA], [startB]) => startA - startB);
  if (campaigns.some(([start], index) => index > 0 && campaigns[index - 1][1] > start)) {
    return 'Scheduled banners overlap. Set a banner to end by the next start.';
  }
  return '';
}

function node(tag, text, attributes = {}) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

function button(label, listener, attributes = {}) {
  const control = node('button', label, { type: 'button', ...attributes });
  control.addEventListener('click', listener);
  return control;
}

function option(value, label) {
  return node('option', label, { value });
}

function mount(root) {
  root.innerHTML = '<div class="browse-menu-loading" role="status">Opening Browse Templates…</div>';
  const starting = root.firstElementChild;
  const editor = node('div', '', { class: 'browse-menu-editor', hidden: '' });
  editor.innerHTML = [
    '<div class="browse-menu-body">',
    '<section class="browse-menu-form" aria-label="Browse menu settings">',
    '<p class="browse-menu-environment">Designer Testing 2</p>',
    '<div class="browse-menu-tabs" aria-label="Browse menu sections"></div>',
    '<div class="browse-menu-fields"></div></section>',
    '<section class="browse-menu-preview" aria-labelledby="browse-menu-preview-title">',
    '<div class="browse-menu-preview-header"><h3 id="browse-menu-preview-title">Shopper preview</h3>',
    '<div class="browse-menu-device" aria-label="Preview viewport"></div></div>',
    '<label class="browse-menu-time">Preview time<select></select></label>',
    '<p class="browse-menu-preview-date"></p>',
    '<div class="browse-menu-preview-status" hidden><p role="status"></p></div>',
    '<div class="browse-menu-preview-viewport"></div>',
    '</section></div>',
    '<footer class="browse-menu-footer">',
    '<div><p class="browse-menu-error" role="alert" hidden></p><p class="browse-menu-status" role="status"></p></div>',
    '<div class="browse-menu-actions"></div></footer>',
  ].join('');
  const dialog = node('dialog', '', { class: 'browse-menu-dialog', 'aria-labelledby': 'browse-menu-dialog-title' });
  root.append(editor, dialog);
  const form = editor.querySelector('.browse-menu-fields');
  const tabs = editor.querySelector('.browse-menu-tabs');
  const previewViewport = editor.querySelector('.browse-menu-preview-viewport');
  const previewStatus = editor.querySelector('.browse-menu-preview-status');
  const previewMessage = previewStatus.querySelector('[role="status"]');
  const retryPreview = button('Reload preview', () => openPreview(), { hidden: '' });
  previewStatus.append(retryPreview);
  const timeSelect = editor.querySelector('.browse-menu-time select');
  const previewDate = editor.querySelector('.browse-menu-preview-date');
  const devices = editor.querySelector('.browse-menu-device');
  const status = editor.querySelector('.browse-menu-status');
  const error = editor.querySelector('.browse-menu-error');
  const actions = editor.querySelector('.browse-menu-actions');

  let active = false;
  let payload, config, snapshot, request, frame, resize, previewTick, previewTimeout;
  let section = 'default';
  let selectedCampaignId = '';
  let timing = 'now';
  let device = window.matchMedia('(max-width: 650px)').matches ? 'phone' : 'desktop';
  let dirty = false;
  let busy = false;
  let conflict = false;
  let ready = false;
  let clockOffset = 0;
  let previewOptions = '';
  let previewGeometry = '';
  let sentPlacement = '';
  let sentEntries;

  const campaign = () => config?.campaigns.find(entry => entry.id === selectedCampaignId);
  const selections = () => ({
    collectionOrder: [...new Set(payload.entries.flatMap(entry => entry.occasionIds ?? []))]
      .map(id => [id, occasionNames[id] || id]),
    sampleIds: payload.entries.map(entry => [entry.id, entry.title]),
  });
  const showError = message => { error.textContent = message; error.hidden = !message; };
  const clearError = () => { if (!conflict) showError(''); };
  const renderButtons = () => {
    save.disabled = busy || conflict || !dirty;
    publish.disabled = busy || conflict;
    rollback.disabled = busy || conflict || !payload?.previous || dirty;
    reload.hidden = !conflict;
    editor.setAttribute('aria-busy', String(busy));
  };
  function ask(title, description, action, proceed) {
    dialog.replaceChildren();
    dialog.append(node('h3', title, { id: 'browse-menu-dialog-title' }), node('p', description));
    dialog.append(node('div'));
    dialog.lastElementChild.append(button('Cancel', () => dialog.close()), button(action, () => {
      dialog.close();
      proceed();
    }, { class: 'browse-menu-primary' }));
    dialog.showModal();
  }
  const save = button('Save draft', () => void mutation('save'));
  const publish = button('Publish menu', () => {
    const invalid = validateMenu(config);
    if (invalid) { showError(invalid); return; }
    ask('Publish this menu?', 'Designer Testing 2 will use these placements and schedules.', 'Publish menu', () => void mutation('publish'));
  }, { class: 'browse-menu-primary' });
  const rollback = button('Restore previous menu', () => {
    ask('Restore the previous menu?', 'Designer Testing 2 will use the prior menu placements and schedules.', 'Restore menu', () => void mutation('rollback'));
  });
  const reload = button('Load saved menu', () => {
    ask('Load the saved menu?', 'Edits on this screen will be discarded.', 'Load saved menu', () => void load());
  });
  actions.append(reload, rollback, save, publish);

  function refreshCampaignLabels(select) {
    for (const [index, entry] of config.campaigns.entries()) {
      const label = scheduledBannerLabel(entry, index);
      const currentOption = select.options[index];
      if (!currentOption) select.append(option(entry.id, label));
      else if (currentOption.textContent !== label) currentOption.textContent = label;
    }
  }

  function changed() {
    const select = form.querySelector('[aria-label="Choose scheduled banner"]');
    if (select && select.options.length === config.campaigns.length) refreshCampaignLabels(select);
    dirty = JSON.stringify(config) !== snapshot;
    status.textContent = dirty ? 'Unsaved changes' : '';
    clearError();
    renderButtons();
    renderPreview();
  }

  function orderedField(parent, field, placement, assign, disabled, choices) {
    const values = [...(placement[field.key] ?? [])];
    const names = new Map(choices);
    const list = node('ol', '', { class: 'browse-menu-picks', 'aria-label': field.label });
    const add = node('select', '', { 'aria-label': 'Add to ' + field.label.toLowerCase() });
    function updateList(focusIndex, focusLabel) {
      list.replaceChildren();
      for (const [index, value] of values.entries()) {
        const label = names.get(value) || 'Unavailable (' + value + ')';
        const item = node('li');
        const controls = node('div');
        item.append(node('span', label), controls);
        const swap = (offset, action) => {
          const target = index + offset;
          [values[index], values[target]] = [values[target], values[index]];
          assign(field.key, [...values]);
          updateList(target, action);
        };
        const up = button('↑', () => swap(-1, 'up'), { 'aria-label': 'Move ' + label + ' up', 'data-list-action': 'up' });
        const down = button('↓', () => swap(1, 'down'), { 'aria-label': 'Move ' + label + ' down', 'data-list-action': 'down' });
        const remove = button('×', () => {
          values.splice(index, 1);
          assign(field.key, [...values]);
          updateList(Math.min(index, values.length - 1), 'remove');
        }, { 'aria-label': 'Remove ' + label, 'data-list-action': 'remove' });
        up.disabled = disabled || index === 0;
        down.disabled = disabled || index === values.length - 1;
        remove.disabled = disabled;
        controls.append(up, down, remove);
        list.append(item);
      }
      const remaining = choices.filter(([value]) => !values.includes(value));
      const full = field.limit && values.length >= field.limit;
      add.replaceChildren(option('', full ? 'All five slots filled' : 'Add a choice…'), ...remaining.map(([value, label]) => option(value, label)));
      add.disabled = disabled || full || !remaining.length;
      if (focusLabel) {
        const focusItem = list.children[focusIndex];
        const control = focusItem?.querySelector('[data-list-action="' + focusLabel + '"]:not(:disabled)')
          || focusItem?.querySelector('[data-list-action="remove"]:not(:disabled)') || add;
        control.focus();
      }
    }
    add.addEventListener('change', () => {
      if (!add.value) return;
      values.push(add.value);
      assign(field.key, [...values]);
      updateList(values.length - 1, 'up');
    });
    updateList();
    parent.append(node('span', field.label, { class: 'browse-menu-field-label' }), add, list);
  }

  function renderPlacement(current) {
    const choices = selections();
    const placement = current?.placement ?? config.default;
    const group = node('div', '', { class: 'browse-menu-placement' });
    const assign = (key, value) => { placement[key] = value; changed(); };
    for (const field of fields) {
      const fieldRoot = node('div', '', { class: 'browse-menu-field' });
      group.append(fieldRoot);
      const enabled = !current || Object.hasOwn(placement, field.key);
      const effective = enabled ? placement : config.default;
      if (current) {
        const checkbox = node('input', '', { type: 'checkbox' });
        checkbox.checked = enabled;
        const toggle = node('label', 'Override ' + field.label.toLowerCase(), { class: 'browse-menu-toggle' });
        toggle.prepend(checkbox);
        fieldRoot.append(toggle);
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) placement[field.key] = structuredClone(config.default[field.key]);
          else delete placement[field.key];
          changed();
          const replacement = renderPlacement(current);
          group.replaceWith(replacement);
          replacement.querySelectorAll('.browse-menu-toggle input')[[...group.children].indexOf(fieldRoot)]?.focus();
        });
      }
      if (field.type === 'order') {
        orderedField(fieldRoot, field, effective, assign, !enabled, choices[field.key]);
        continue;
      }
      const label = node('label', '', { class: 'browse-menu-label' });
      label.append(node('span', field.label));
      const control = field.type === 'collection' ? node('select') : node('input', '', {
        type: field.type, maxlength: field.type === 'text' ? '100' : '1024',
      });
      if (field.type === 'collection') {
        control.append(option('', 'Automatic'), ...choices.collectionOrder.map(([id, name]) => option(id, name)));
        if (effective[field.key] && !choices.collectionOrder.some(([id]) => id === effective[field.key])) {
          control.append(option(effective[field.key], 'Unavailable (' + effective[field.key] + ')'));
        }
      }
      if (field.type === 'url') control.placeholder = 'Image link from Print-MO Shopify Files';
      control.value = effective[field.key] ?? '';
      control.disabled = !enabled;
      control.addEventListener(field.type === 'collection' ? 'change' : 'input', () => assign(field.key, control.value));
      label.append(control);
      fieldRoot.append(label);
    }
    return group;
  }

  function renderForm() {
    tabs.replaceChildren(...[['default', 'Default menu'], ['campaigns', 'Scheduled banners']].map(([key, label]) =>
      button(label, () => {
        section = key;
        if (key === 'default') timing = 'now';
        renderForm();
        renderPreview();
        tabs.querySelector('[aria-pressed="true"]')?.focus();
      }, { 'aria-pressed': String(key === section) })));
    form.replaceChildren();
    if (section === 'default') {
      form.append(renderPlacement(null));
      return;
    }
    const heading = node('div', '', { class: 'browse-menu-campaign-heading' });
    const addBanner = button('Add banner', () => {
      const entry = { id: crypto.randomUUID(), startsAt: '', endsAt: '', placement: {} };
      config.campaigns.push(entry);
      selectedCampaignId = entry.id;
      timing = 'now';
      changed();
      renderForm();
      form.querySelector('input[type="datetime-local"]')?.focus();
    });
    addBanner.disabled = config.campaigns.length >= 24;
    heading.append(node('h3', 'Scheduled banners'), addBanner);
    form.append(heading);
    if (!config.campaigns.length) {
      form.append(node('p', 'No scheduled banners.'));
      return;
    }
    if (!campaign()) selectedCampaignId = config.campaigns[0].id;
    const select = node('select', '', { 'aria-label': 'Choose scheduled banner' });
    refreshCampaignLabels(select);
    select.value = selectedCampaignId;
    const detail = node('div', '', { class: 'browse-menu-campaign-detail' });
    select.addEventListener('change', () => {
      selectedCampaignId = select.value;
      timing = 'now';
      renderCampaignDetail(detail);
      renderPreview();
    });
    form.append(select, detail);
    renderCampaignDetail(detail);
  }

  function renderCampaignDetail(detail) {
    const current = campaign();
    const dates = node('div', '', { class: 'browse-menu-dates' });
    for (const [key, label] of [['startsAt', 'Start'], ['endsAt', 'End']]) {
      const labelNode = node('label', '', { class: 'browse-menu-label' });
      labelNode.append(node('span', label + ' (Central Time)'));
      const control = node('input', '', { type: 'datetime-local' });
      control.value = chicagoInput(current[key]);
      control.addEventListener('input', () => {
        current[key] = chicagoInstant(control.value);
        control.setCustomValidity(control.value && !current[key] ? 'Choose a time outside the spring clock change.' : '');
        changed();
      });
      labelNode.append(control);
      dates.append(labelNode);
    }
    detail.replaceChildren(dates, renderPlacement(current), button('Remove banner', () => {
      ask('Remove this banner from the draft?', 'Save or publish the draft to keep this change.', 'Remove banner', () => {
        config.campaigns = config.campaigns.filter(entry => entry.id !== current.id);
        selectedCampaignId = config.campaigns[0]?.id ?? '';
        timing = 'now';
        changed();
        renderForm();
      });
    }));
  }

  function renderTimes() {
    const focused = section === 'campaigns' ? campaign() : null;
    const values = [['now', 'Now']];
    if (focused?.startsAt) values.push(['before', 'Before this banner']);
    if (focused?.startsAt && focused?.endsAt && focused.endsAt > focused.startsAt) values.push(['during', 'During this banner']);
    if (focused?.endsAt) values.push(['after', 'After this banner']);
    if (!values.some(([value]) => value === timing)) timing = 'now';
    const optionsKey = values.map(([value]) => value).join(',');
    if (optionsKey !== previewOptions) {
      previewOptions = optionsKey;
      timeSelect.replaceChildren(...values.map(([value, label]) => option(value, label)));
    }
    if (timeSelect.value !== timing) timeSelect.value = timing;
  }

  function renderPreview() {
    if (!config) return;
    renderTimes();
    const focused = campaign();
    let instant = Date.now() + clockOffset;
    if (timing === 'before') instant = Date.parse(focused.startsAt) - 60000;
    if (timing === 'during') instant = Date.parse(focused.startsAt);
    if (timing === 'after') instant = Date.parse(focused.endsAt);
    const label = chicagoInput(instant).replace('T', ' · ') + ' CT';
    if (previewDate.textContent !== label) previewDate.textContent = label;
    if (!ready) return;
    const menu = resolveBrowsePreview(config, instant);
    const placementKey = JSON.stringify(menu);
    if (sentEntries === payload.entries && sentPlacement === placementKey) return;
    sentEntries = payload.entries;
    sentPlacement = placementKey;
    frame.contentWindow.postMessage({ type: 'pm-browse:render', entries: sentEntries, menu }, location.origin);
  }

  function sizePreview() {
    if (!frame) return;
    const availableWidth = previewViewport.clientWidth;
    if (!availableWidth) return;
    const geometry = device + ':' + availableWidth;
    // The height write also triggers ResizeObserver. Only width or device changes need layout.
    if (geometry === previewGeometry) return;
    previewGeometry = geometry;
    const phone = device === 'phone';
    const width = phone ? Math.min(390, availableWidth) : 1120;
    const height = phone ? 640 : 720;
    const scale = Math.min(1, availableWidth / width);
    previewViewport.style.height = (height * scale) + 'px';
    frame.style.width = width + 'px';
    frame.style.height = height + 'px';
    frame.style.marginInlineStart = (availableWidth - width * scale) / 2 + 'px';
    frame.style.transform = scale === 1 ? '' : 'scale(' + scale + ')';
  }

  for (const [key, label] of [['desktop', 'Desktop'], ['phone', 'Phone']]) {
    devices.append(button(label, () => {
      device = key;
      for (const element of devices.children) element.setAttribute('aria-pressed', String(element.dataset.device === key));
      sizePreview();
    }, { 'data-device': key, 'aria-pressed': String(key === device) }));
  }
  timeSelect.addEventListener('change', () => { timing = timeSelect.value; renderPreview(); });

  function stopPreview() {
    window.clearTimeout(previewTimeout);
    resize?.disconnect();
    frame?.remove();
    frame = null;
    ready = false;
    previewGeometry = '';
    sentEntries = undefined;
  }

  function openPreview() {
    if (frame) return;
    previewMessage.textContent = 'Loading shopper preview…';
    retryPreview.hidden = true;
    previewStatus.hidden = previewViewport.hidden = false;
    const url = new URL('./browse-preview/index.html', location.href);
    url.search = new URL(import.meta.url).search;
    const pendingFrame = node('iframe', '', { title: 'Shopper Browse Templates preview', src: url.href });
    frame = pendingFrame;
    previewViewport.append(pendingFrame);
    if (typeof ResizeObserver === 'function') {
      resize = new ResizeObserver(sizePreview);
      resize.observe(previewViewport);
    }
    sizePreview();
    previewTimeout = window.setTimeout(() => {
      if (frame !== pendingFrame || ready) return;
      stopPreview();
      previewViewport.hidden = true;
      previewMessage.textContent = 'The shopper preview could not load.';
      retryPreview.hidden = false;
    }, 12000);
  }

  window.addEventListener('message', async event => {
    if (!active || !frame || event.origin !== location.origin || event.source !== frame.contentWindow) return;
    const data = event.data;
    if (data?.type === 'pm-browse:ready') {
      window.clearTimeout(previewTimeout);
      previewStatus.hidden = true;
      ready = true;
      sentEntries = undefined;
      renderPreview();
      return;
    }
    if (data?.type !== 'pm-browse:asset' || typeof data.path !== 'string'
        || typeof data.requestId !== 'string' || data.requestId.length > 100) return;
    const source = event.source;
    const task = request;
    let result;
    try {
      const response = await window.api.getBrowseMenuPreviewAsset(data.path, { signal: task.signal });
      result = { status: response.status, contentType: response.headers.get('Content-Type') || '', body: await response.arrayBuffer() };
    } catch (failure) {
      result = { status: failure.status || 503, contentType: '', body: new ArrayBuffer(0) };
    }
    if (!active || task.signal.aborted || source !== frame?.contentWindow) return;
    source.postMessage({ type: 'pm-browse:asset-result', requestId: data.requestId, ...result }, location.origin, [result.body]);
  });

  function accept(data, message) {
    payload = data;
    clockOffset = Number.isFinite(Date.parse(data.serverTime)) ? Date.parse(data.serverTime) - Date.now() : 0;
    config = structuredClone(data.draft || { default: emptyPlacement, campaigns: [] });
    snapshot = JSON.stringify(config);
    dirty = conflict = false;
    showError('');
    status.textContent = message;
    starting.hidden = true;
    editor.hidden = false;
    renderForm();
    renderButtons();
    openPreview();
    renderPreview();
  }

  async function load() {
    const task = request;
    starting.hidden = false;
    starting.textContent = 'Opening Browse Templates…';
    editor.hidden = true;
    try {
      const data = await window.api.getBrowseMenu({ signal: task.signal });
      if (!task.signal.aborted) accept(data, '');
    } catch (failure) {
      if (task.signal.aborted) return;
      if (config) {
        starting.hidden = true;
        editor.hidden = false;
        showError('The saved menu could not load. Your edits are still here.');
        return;
      }
      starting.textContent = failure.status === 403 ? 'This account does not have access to Browse Templates.' : 'Browse Templates could not load.';
      starting.append(button('Try again', () => void load()));
    }
  }

  async function mutation(action) {
    if (busy || conflict) return;
    const invalid = action === 'rollback' ? '' : validateMenu(config);
    if (invalid) { showError(invalid); return; }
    const task = request;
    busy = true;
    showError('');
    const disabledControls = [...form.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled)')];
    for (const control of disabledControls) control.disabled = true;
    for (const tab of tabs.children) tab.disabled = true;
    renderButtons();
    try {
      const latest = await window.api.saveBrowseMenu({ revision: payload.revision, config, action }, { signal: task.signal });
      if (!task.signal.aborted) accept(latest, { save: 'Draft saved', publish: 'Menu published', rollback: 'Previous menu restored' }[action]);
    } catch (failure) {
      if (task.signal.aborted) return;
      conflict = failure.status === 409;
      const validationError = failure.status === 400 ? failure.payload?.error : null;
      showError(conflict ? 'Someone changed this menu. Your edits are still here. Load the saved menu before trying again.'
        : (typeof validationError === 'string' ? validationError : validationError?.message)
          || (failure.status === 403 ? 'This account cannot perform that action.' : 'The change could not be saved. Try again.'));
    } finally {
      if (request === task) {
        busy = false;
        for (const control of disabledControls) control.disabled = false;
        for (const tab of tabs.children) tab.disabled = false;
        renderButtons();
      }
    }
  }

  return {
    onEnter() {
      active = true;
      request = new AbortController();
      previewTick = window.setInterval(() => { if (timing === 'now' && ready) renderPreview(); }, 60000);
      void load();
    },
    onLeave() {
      active = ready = busy = false;
      request?.abort();
      window.clearInterval(previewTick);
      stopPreview();
      if (dialog.open) dialog.close();
    },
    canLeave({ resume }) {
      if (busy) return false;
      if (!dirty) return true;
      ask('Discard unsaved changes?', 'The last saved draft will still be available.', 'Discard changes', resume);
      return false;
    },
  };
}

if (typeof document !== 'undefined') {
  const root = document.getElementById('browse-templates-root');
  if (root) {
    const editor = mount(root);
    window.OrderManagerNavigation.register('browseTemplates', editor);
    document.querySelector('[data-view="browseTemplates"]')?.toggleAttribute('hidden', document.body.dataset.orderSource !== 'shopify');
  }
}
