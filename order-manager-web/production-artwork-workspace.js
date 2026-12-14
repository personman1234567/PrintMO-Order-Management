/* Shopify Order Detail artwork: staged intake and one selected-file inspector. */
(() => {
  const panel = document.getElementById('detail-design-panel');
  if (!panel) return;
  const $ = id => document.getElementById(id);
  const el = (tag, copy, className) => {
    const node = document.createElement(tag);
    if (copy !== undefined) node.textContent = copy;
    if (className) node.className = className;
    return node;
  };
  let state = { key: '', order: null, files: [], selected: '', pending: [], saved: [], busy: false, placement: 'front' };
  const canEdit = order => order?._candidate === true && (order._provider || 'shopify') === 'shopify'
    && Boolean(order._gid) && !order._historyReadOnly && order._capabilities?.artworkUpload !== false;
  const eligible = order => order?._candidate === true && (order._provider || 'shopify') === 'shopify';
  const placement = side => {
    if (!side || side === 'extra' || side === 'extras') return 'Extras';
    const label = String(side).replace(/[_-]/g, ' ');
    return label.charAt(0).toUpperCase() + label.slice(1);
  };
  const identity = file => `${file.assetId || file.url}|${file.side || ''}`;
  const referenceOnly = file => Boolean(state.order?.artworkReferences?.[identity(file)]);
  const nameOf = file => file.name || file.filename || 'Design file';
  const displayName = name => name.replace(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}_/i, '');
  const write = (node, copy) => { if (node && node.textContent !== copy) node.textContent = copy; };
  let controller;
  let draggedArtworkImage;
  let viewerArtwork;

  const notePanel = $('artwork-note');
  const input = $('artwork-note-input');
  const noteText = () => state.note?.text || '';
  const noteWritable = () => eligible(state.order) && !state.order._historyReadOnly
    && state.order._capabilities?.productionWrite !== false && !!state.key;
  function paintNote() {
    if (!notePanel) return;
    const editing = state.baseline !== undefined;
    const text = noteText();
    const changed = editing && state.baseline !== text;
    const date = new Date(state.note?.updatedAt);
    const by = window.api.artworkNoteAuthor?.(state.note?.updatedBy);
    const time = state.note?.updatedAt && Number.isFinite(date.getTime())
      ? date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
    notePanel.hidden = !text && !editing;
    $('production-add-note').hidden = !notePanel.hidden || !noteWritable();
    $('artwork-note-edit').hidden = editing || !noteWritable();
    $('artwork-note-editor').hidden = !editing;
    $('artwork-note-text').hidden = editing && !changed;
    write($('artwork-note-by'), editing && !changed ? '' : [by, time].filter(Boolean).join(' · '));
    write($('artwork-note-text'), text || (changed ? 'The saved note was cleared.' : ''));
    input.readOnly = !!state.savingNote;
    $('artwork-note-cancel').disabled = !!state.savingNote;
    $('artwork-note-save').disabled = !!state.savingNote;
    write($('artwork-note-save'), state.savingNote ? 'Saving…' : changed ? 'Save my note' : 'Save note');
    write($('artwork-note-error'), state.noteError || (changed ? 'The note changed. Saving replaces the update above.' : ''));
  }

  function syncNote(order) {
    if (!eligible(order) || !state.key || state.key !== order._gid || !Object.hasOwn(order, 'artworkNote')) return;
    const version = Number(order._version || 0);
    if (version < (state.noteVersion || 0)) { paintNote(); return; }
    state.noteVersion = version;
    state.note = order.artworkNote;
    paintNote();
  }

  function finishEditing() {
    state.baseline = undefined;
    state.noteError = '';
    input.value = '';
    paintNote();
    $(noteText() ? 'artwork-note-edit' : 'production-add-note').focus({ preventScroll: true });
  }
  if (notePanel) {
    $('production-add-note').onclick = $('artwork-note-edit').onclick = () => {
      state.baseline = input.value = noteText();
      paintNote();
      input.focus();
    };
    $('artwork-note-cancel').onclick = finishEditing;
    $('artwork-note-save').onclick = async () => {
      const text = input.value.trim();
      if (state.savingNote || !noteWritable()) return;
      if (text === noteText()) return finishEditing();
      if (text.length > 5000) {
        write($('artwork-note-error'), 'Shorten the note to 5,000 characters or fewer.');
        return;
      }
      const active = state;
      state.savingNote = true;
      state.noteError = '';
      paintNote();
      try {
        const result = await window.api.saveArtworkNote(active.key, text, noteText());
        if (state !== active || !state.key) return;
        const saved = result?.production;
        if (!saved || !Object.hasOwn(saved, 'artworkNote') || (saved.artworkNote?.text || '') !== text) {
          throw new Error('The server did not confirm this note. Try saving again.');
        }
        syncNote({ ...state.order, artworkNote: saved.artworkNote, _version: saved.version });
        finishEditing();
      } catch (error) {
        if (state !== active || !state.key) return;
        if (error.code === 'ARTWORK_NOTE_CONFLICT') {
          syncNote({ ...state.order, artworkNote: error.currentNote, _version: error.version });
        } else {
          state.noteError = 'Note not confirmed. ' + (error.message || 'Check your connection and try again.');
        }
      } finally {
        if (state === active && state.key) { state.savingNote = false; paintNote(); }
      }
    };
  }

  function notice(copy, error = false) {
    const node = $('production-artwork-status');
    write(node, copy);
    node.dataset.state = error ? 'error' : '';
  }
  function releasePending() {
    state.pending.forEach(entry => URL.revokeObjectURL(entry.url));
    state.pending = [];
    state.saved = [];
  }
  function canLeave(nextOrder) {
    if (!state.key || (eligible(nextOrder) && nextOrder._gid === state.key)) return true;
    if (state.savingNote) {
      write($('artwork-note-error'), 'Finishing your save…');
      return false;
    }
    if (state.busy || state.referenceSaving) {
      if (state.referenceSaving) { notice('Wait for the artwork change to finish before leaving this order.', true); return false; }
      notice('Finish or cancel the upload before leaving this order.', true);
      $('production-cancel-upload')?.focus();
      return false;
    }
    if (state.baseline !== undefined && !state.savingNote && input.value.trim() !== state.baseline
        && !confirm('Discard your unsaved artwork note?')) return false;
    if (state.pending.length && !confirm('Discard the files waiting to upload?')) return false;
    releasePending();
    return true;
  }

  function preview(container, file, { pending = false } = {}) {
    const image = el('img');
    image.alt = `${nameOf(file)} preview`;
    if (!pending) image.loading = 'lazy';
    const status = el('span', 'Loading preview…', 'production-preview-status');
    container.replaceChildren(image, status);
    image.onload = () => status.remove();
    image.onerror = () => { image.remove(); write(status, 'Preview unavailable'); };
    image.dataset.identity = identity(file);
    if (!pending && file.assetId && window.api.getOrderArtworkUrl) {
      const refreshSource = () => window.api.getOrderArtworkUrl(file.assetId).then(url => {
        if (image.isConnected && identity(file) === image.dataset.identity && image.src !== url) image.src = url;
      });
      // The signed preview URL already carries the saved name for ordinary image drags.
      refreshSource().catch(() => { if (image.isConnected) image.onerror(); });
      image.addEventListener('pointerenter', () => refreshSource().catch(() => {}));
    } else if (file.url) image.src = file.url;
    else image.onerror();
    return image;
  }
  function assignedItems(file) {
    return (state.order?.items || []).filter(item => file.lineItemIds.includes(item.id));
  }
  function dimensions(file) {
    const item = (state.order?.items || []).find(item => file.lineItemIds?.includes(item.id));
    const attrs = Object.fromEntries((item?.customAttributes || []).map(a => [a.key, a.value]));
    const value = file.dimensionsIn || file.metadata?.dimensionsIn || file.meta?.dimensionsIn || attrs.size_inches || item?.properties?.size_inches;
    return value ? `${value}${/\bin(?:ches)?\b|["″]/i.test(String(value)) ? '' : ' in'}` : '';
  }
  function fileMeta(file) {
    const format = /\.([a-z0-9]+)$/i.exec(nameOf(file))?.[1]?.toUpperCase() || 'File';
    return [placement(file.placement || file.side), dimensions(file), format].filter(Boolean).join(' · ');
  }
  function refreshViewerArtwork() {
    const viewerImage = $('asset-viewer-img');
    const artwork = viewerArtwork;
    if (!viewerImage || !artwork || viewerImage.src !== artwork.url) return;
    window.api.getOrderArtworkUrl(artwork.assetId).then(url => {
      if (viewerArtwork !== artwork || viewerImage.src !== artwork.url || url === artwork.url) return;
      viewerImage.src = url;
      artwork.url = viewerImage.src;
    }).catch(() => {});
  }

  // Only Studio placement groups are meaningful boundaries. Never put uploaded XML in the page DOM.
  function studioElements(xml) {
    if (/<!DOCTYPE|<\?xml-stylesheet/i.test(xml)) return [];
    const root = new DOMParser().parseFromString(xml, 'image/svg+xml').documentElement;
    if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') return [];
    const groups = [...root.children].filter(node => node.localName !== 'defs');
    if (!groups.length || !groups.some(node => node.id.startsWith('el_')) ||
        groups.some(node => node.localName !== 'g')) return [];
    // Only self-contained, static vector content is eligible for a standalone download.
    for (const node of [root, ...root.querySelectorAll('*')]) {
      if (node.namespaceURI !== root.namespaceURI ||
          !/^(svg|g|defs|clipPath|mask|path|rect|circle|ellipse|line|polyline|polygon|linearGradient|radialGradient|stop|image|title|desc)$/.test(node.localName)) return [];
      for (const attr of node.attributes) {
        if (/^on|^base$/i.test(attr.localName) || /url\s*\(\s*[^#]|@import/i.test(attr.value)) return [];
        if (attr.localName === 'href' && !/^data:image\/(png|jpeg|webp);base64,/i.test(attr.value)) return [];
      }
    }
    const parts = [];
    for (const [index, group] of groups.entries()) {
      const images = group.querySelectorAll('image');
      const data = images[0]?.getAttribute('href');
      const match = /^data:image\/(png|jpeg|webp);base64,/i.exec(data);
      if (group.dataset.type === 'image' && images.length === 1 && match) {
        const mime = match[1].toLowerCase();
        const bytes = Uint8Array.from(atob(data.slice(match[0].length)), c => c.charCodeAt(0));
        parts.push({ index, ext: mime === 'jpeg' ? 'jpg' : mime, blob: new Blob([bytes], { type: 'image/' + mime }) });
      } else if (groups.length > 1) {
        const svg = root.cloneNode(false);
        for (const child of root.children) if (child.localName === 'defs' || child === group) svg.append(child.cloneNode(true));
        parts.push({ index, ext: 'svg', blob: new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' }) });
      }
    }
    return parts;
  }

  let observeFile;
  const componentUrls = [];
  function releaseElements() {
    observeFile?.disconnect();
    componentUrls.splice(0).forEach(url => URL.revokeObjectURL(url));
  }

  function offerElements(file, frame, actions, download) {
    if (!file.assetId || !file.designRef || !window.api.readArtworkSvg) return;
    const observer = new IntersectionObserver(async entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      try {
        const xml = await window.api.readArtworkSvg(file.assetId);
        if (!frame.isConnected) return;
        const parts = studioElements(xml);
        if (!parts.length) return;
        const stem = nameOf(file).replace(/\.svg$/i, '');
        const disclosure = el('details', undefined, 'artwork-elements');
        disclosure.append(el('summary', 'Individual elements'));
        const strip = el('div');
        disclosure.append(strip);
        for (const { index, ext, blob } of parts) {
          const url = URL.createObjectURL(blob);
          componentUrls.push(url);
          const name = stem + (parts.length > 1 ? '-element-' + (index + 1) : '') + '.' + ext;
          const link = el('a', '↓ ' + ext.toUpperCase());
          link.download = name; link.href = url; link.setAttribute('aria-label', 'Download ' + name);
          const part = el('button');
          part.type = 'button';
          part.setAttribute('aria-label', 'View ' + name);
          const thumb = el('img');
          thumb.alt = ''; thumb.src = url;
          part.append(thumb);
          part.onclick = () => {
            viewerArtwork = null;
            openAssetViewer(url);
            write($('asset-viewer-caption'), name);
          };
          const pair = el('div');
          pair.append(part, link);
          strip.append(pair);
          if (parts.length === 1 && ext !== 'svg') {
            link.className = 'production-primary';
            link.textContent = 'Download ' + ext.toUpperCase();
            download.classList.replace('production-primary', 'production-use-action');
            download.before(link);
          }
        }
        if (parts.length > 1) actions.after(disclosure);
      } catch {
        // A complete SVG remains usable even if its individual placements cannot be recovered.
      }
    });
    observeFile = observer;
    observer.observe(frame);
  }

  function showInspector({ focus = false } = {}) {
    releaseElements();
    const inspector = $('production-file-inspector');
    const file = state.files.find(file => identity(file) === state.selected);
    inspector.replaceChildren();
    inspector.hidden = !file;
    if (!file) return;
    const heading = el('h4', displayName(nameOf(file)));
    heading.id = 'production-selected-title'; heading.tabIndex = -1;
    const frame = el('button', undefined, 'production-selected-preview');
    frame.type = 'button'; frame.setAttribute('aria-label', `Open full-size preview of ${nameOf(file)}`);
    const image = preview(frame, file);
    frame.onclick = () => {
      if (image.src && image.isConnected && typeof openAssetViewer === 'function') {
        openAssetViewer(image.src);
        viewerArtwork = file.assetId && window.api.getOrderArtworkUrl ? { assetId: file.assetId, url: image.src } : null;
        refreshViewerArtwork();
        write($('asset-viewer-caption'), nameOf(file));
      }
    };
    const stage = el('div', undefined, 'artwork-stage');
    const dark = el('button', '◐', 'artwork-toggle');
    dark.type = 'button';
    dark.title = 'Dark preview background';
    dark.setAttribute('aria-label', dark.title);
    dark.setAttribute('aria-pressed', 'false');
    dark.onclick = () => dark.setAttribute('aria-pressed', String(frame.classList.toggle('dark-background')));
    const expand = el('span', '⛶', 'artwork-expand');
    expand.setAttribute('aria-hidden', 'true');
    frame.append(expand);
    stage.append(frame, dark);
    const assigned = assignedItems(file);
    const actions = el('div', undefined, 'production-inspector-actions');
    const format = /\.(svg|png|jpe?g|webp)$/i.exec(nameOf(file))?.[1]?.toUpperCase();
    const downloadLabel = format ? 'Download ' + format : 'Download';
    heading.textContent = nameOf(file);
    const menu = el('details', undefined, 'production-file-menu');
    const summary = el('summary', '•••');
    summary.setAttribute('aria-label', 'More file actions');
    summary.title = 'More file actions';
    menu.append(summary);
    if (referenceOnly(file)) inspector.append(el('strong', 'Reference only', 'production-file-use'));
    inspector.append(stage);
    if (file.assignmentStatus === 'needs_review') {
      inspector.append(el('p', 'Needs reassignment before printing.', 'production-assignment-warning'));
    }
    const instructions = assigned.filter(item => (item.customAttributes || []).some(a => a.key === '_designer_item_instructions' && a.value));
    if (instructions.length) {
      const section = el('div', undefined, 'production-file-instructions');
      section.append(el('strong', 'Item instructions'));
      [...new Set(instructions.map(item => item.customAttributes.find(a => a.key === '_designer_item_instructions').value))]
        .forEach(text => section.append(el('p', text)));
      inspector.append(section);
    }
    actions.append(heading);
    const download = el('button', downloadLabel, 'production-primary'); download.type = 'button';
    download.onclick = async () => {
      download.disabled = true; write(download, 'Downloading…');
      try { await window.api.downloadAsset(file.url || image.src, nameOf(file), file.assetId); }
      catch (_) { notice('Download failed. Select the file again and retry.', true); }
      finally { download.disabled = false; write(download, downloadLabel); }
    };
    actions.append(download);
    if (file.assetId && canEdit(state.order)) {
      const use = el('button', referenceOnly(file) ? 'Restore to production' : 'Keep as reference', 'production-use-action');
      use.type = 'button'; use.disabled = Boolean(state.referenceSaving || state.busy);
      use.onclick = async () => {
        if (state.referenceSaving || state.busy) return;
        const key = state.key, keep = !referenceOnly(file);
        state.referenceSaving = true; use.disabled = true;
        notice('Saving artwork use.');
        try {
          const result = await window.api.setArtworkReference(key, file.assetId, file.side, keep);
          if (state.key !== key) return;
          state.order.artworkReferences = { ...result.production.artworkReferences };
          if (keep) $('production-references').open = false;
          state.selected = keep ? identity(state.files.find(entry => !referenceOnly(entry)) || {}) : identity(file);
          renderFiles();
          notice(keep ? 'Original kept in References. It is hidden from the production list.' : 'File restored to the production list.');
          ($('production-selected-title') || $('production-references-summary')).focus({ preventScroll: true });
        } catch (error) {
          if (state.key === key) notice(`Artwork change not confirmed. Refresh this order before retrying. ${error.message || ''}`, true);
        } finally {
          if (state.key === key) {
            state.referenceSaving = false;
            const currentUse = inspector.querySelector('.production-use-action');
            if (currentUse) currentUse.disabled = state.busy;
          }
        }
      };
      menu.append(use);
    }
    if (file.removable && canEdit(state.order)) {
      const remove = el('button', 'Remove file'); remove.type = 'button';
      remove.onclick = async () => {
        if (state.busy || state.referenceSaving || !confirm(`Remove "${nameOf(file)}" from this order?`)) return;
        const key = state.key;
        remove.disabled = true;
        try {
          await window.api.deleteOrderDesignAsset(file.assetId, file.side || 'extra');
          if (key !== state.key) return;
          state.files = state.files.filter(entry => identity(entry) !== identity(file));
          state.selected = identity(state.files[0] || {});
          renderFiles();
          notice('File removed.');
          await window.refreshCanonicalOrderDetail?.();
          if (key === state.key) ($('production-selected-title') || $('production-add-design')).focus();
        } catch (_) { notice('File could not be removed. Try again.', true); remove.disabled = false; }
      };
      menu.append(remove);
    }
    if (menu.childElementCount > 1) actions.append(menu);
    inspector.append(actions);
    if (format === 'SVG') offerElements(file, frame, actions, download);
    if (assigned.length) {
      const assignment = el('details', undefined, 'production-assignment');
      assignment.append(el('summary', 'Applies to'));
      assigned.forEach(item => assignment.append(el('p', [item.title, item.variantTitle].filter(Boolean).join(' · '))));
      inspector.append(assignment);
    } else if (file.assignmentLabel) {
      inspector.append(el('p', file.assignmentLabel, 'production-assignment'));
    }
    if (focus) {
      heading.focus({ preventScroll: true });
      if (matchMedia('(max-width: 900px)').matches) stage.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
  }
  function renderFiles({ focus = false } = {}) {
    const previousFocus = document.activeElement?.dataset.productionFile;
    const production = state.files.filter(file => !referenceOnly(file));
    const references = state.files.filter(referenceOnly);
    const referenceGroup = $('production-references');
    referenceGroup.hidden = !references.length;
    write($('production-references-summary'), `References (${references.length})`);
    if (!production.some(file => identity(file) === state.selected)
        && (!referenceGroup.open || !references.some(file => identity(file) === state.selected))) {
      state.selected = identity(production[0] || {});
    }
    const placementCounts = new Map();
    function groupKey(file) {
      return referenceOnly(file) + '|' + placement(file.placement || file.side);
    }
    for (const file of state.files) placementCounts.set(groupKey(file), (placementCounts.get(groupKey(file)) || 0) + 1);
    const rowFor = file => {
      const row = el('button', undefined, 'production-file-row'); row.type = 'button';
      row.dataset.productionFile = identity(file);
      row.setAttribute('aria-pressed', String(state.selected === identity(file)));
      const useLabel = referenceOnly(file) ? 'Reference only' : 'Production file';
      row.setAttribute('aria-label', `${nameOf(file)}, ${useLabel}, ${fileMeta(file)}${file.assignmentStatus === 'needs_review' ? ', needs reassignment' : ''}`);
      const thumb = el('span', undefined, 'production-file-thumbnail'); preview(thumb, file);
      const copy = el('span', undefined, 'production-file-copy');
      const items = assignedItems(file);
      const variants = [...new Set(items.map(item => item.variantTitle).filter(Boolean))];
      const location = placement(file.placement || file.side);
      // Two files for the same placement must still be distinguishable.
      const title = placementCounts.get(groupKey(file)) === 1 && location !== 'Extras' && (variants.length || file.assignmentLabel)
        ? location : displayName(nameOf(file));
      const name = el('strong', title);
      name.title = nameOf(file);
      copy.append(name);
      const description = file.assignmentLabel || variants.slice(0, 2).join(', ') + (variants.length > 2 ? ' +' + (variants.length - 2) : '');
      const meta = [title !== location && location !== 'Extras' ? location : '', description, dimensions(file)].filter(Boolean);
      if (meta.length) copy.append(el('span', meta.join(' · ')));
      if (file.assignmentStatus === 'needs_review') copy.append(el('span', 'Needs reassignment', 'production-assignment-warning'));
      row.append(thumb, copy);
      row.onclick = () => { state.selected = identity(file); renderFiles({ focus: true }); };
      return row;
    };
    for (const [side, suffix] of [['front', 'front'], ['back', 'back'], ['', 'extras']]) {
      const files = production.filter(file => (['front', 'back'].includes(file.side) ? file.side : '') === side);
      const group = $(`design-group-${suffix}`);
      group.classList.toggle('hidden', !files.length);
      if (files.length < 2) {
        group.classList.remove('is-collapsed');
        group.querySelector('.design-group-title').setAttribute('aria-expanded', 'true');
      }
      group.classList.toggle('single-design', files.length === 1);
      write(group.querySelector('.design-group-count'), String(files.length));
      group.querySelector('.design-group-title').setAttribute('aria-label', `${placement(side)}, ${files.length} ${files.length === 1 ? 'file' : 'files'}`);
      const list = $(`design-${suffix}-list`);
      list.replaceChildren(...files.map(rowFor));
    }
    if ($('production-print-label')) $('production-print-label').hidden = !production.length;
    $('production-reference-list').replaceChildren(...references.map(rowFor));
    $('detail-designs-placeholder').classList.toggle('hidden', production.length > 0);
    $('detail-designs-placeholder').textContent = references.length ? 'All files are in References.'
      : 'No design files attached.';
    write($('design-files-count'), `${production.length} production${references.length ? ` / ${references.length} reference` : ''}`);
    showInspector({ focus });
    if (!focus && previousFocus) Array.from(panel.querySelectorAll('[data-production-file]')).find(node => node.dataset.productionFile === previousFocus)?.focus({ preventScroll: true });
  }
  function render(order, buckets) {
    if (!eligible(order)) {
      state.key = '';
      releaseElements();
      if (notePanel) { notePanel.hidden = true; $('production-add-note').hidden = true; }
      panel.classList.remove('production-artwork-active');
      notice('');
      $('production-add-design').hidden = true;
      $('production-upload-form').hidden = true;
      $('production-file-inspector').hidden = true;
      return false;
    }
    if (state.key !== order._gid) {
      releasePending();
      if (input) input.value = '';
      state = { key: order._gid, order, files: [], selected: '', pending: [], saved: [], busy: false, placement: 'front' };
      notice('');
      $('production-references').open = false;
    }
    state.order = order;
    if (Object.hasOwn(order, 'artworkNote')) syncNote(order);
    else paintNote();
    const entries = [...(order.assets || []), ...buckets.front, ...buckets.back, ...buckets.extras];
    const merged = new Map();
    entries.filter(file => file.role !== 'mockup').forEach(file => {
      const key = identity(file);
      const old = merged.get(key);
      const lineItemIds = [...new Set([...(old?.lineItemIds || []), ...(file.lineItemIds || []), file.lineItemId].filter(Boolean))];
      merged.set(key, { ...old, ...file, lineItemIds });
    });
    state.files = [...merged.values()];
    if (!state.files.some(file => identity(file) === state.selected)) state.selected = identity(state.files[0] || {});
    panel.classList.add('production-artwork-active');
    $('production-add-design').hidden = !canEdit(order);
    $('production-add-design').disabled = state.busy;
    renderFiles();
    renderPending();
    return true;
  }
  function renderPending() {
    const form = $('production-upload-form');
    form.hidden = !state.pending.length;
    $('production-pending-placement').value = state.placement;
    $('production-pending-placement').disabled = state.busy;
    $('production-upload-submit').disabled = state.busy || !state.pending.length;
    $('production-discard-pending').disabled = state.busy;
    $('production-cancel-upload').hidden = !state.busy;
    $('production-add-design').disabled = state.busy;
    $('manual-design-file-input').disabled = state.busy;
    $('production-pending-files').replaceChildren(...state.pending.map(entry => {
      const row = el('div', undefined, 'production-pending-row');
      const thumb = el('span', undefined, 'production-file-thumbnail'); preview(thumb, { name: entry.file.name, url: entry.url }, { pending: true });
      const copy = el('div'); copy.append(el('strong', entry.file.name), el('p', entry.error || 'Waiting to upload'));
      row.append(thumb, copy);
      return row;
    }));
    write($('production-pending-summary'), `${state.pending.length} ${state.pending.length === 1 ? 'file' : 'files'} · ${placement(state.placement)} applies to every file in this batch. Files attach at order level.`);
    write($('production-saved-files'), state.saved.length ? `Already saved: ${state.saved.join(', ')}` : '');
    panel.setAttribute('aria-busy', String(state.busy));
  }
  function stage(order, files) {
    if (!canEdit(order) || state.busy || state.referenceSaving) return;
    const selected = Array.from(files || []);
    const invalid = selected.some(file => !/\.(svg|png|jpe?g|webp)$/i.test(file.name) || file.size <= 0 || file.size > 50 * 1024 * 1024);
    if (!selected.length) return;
    if (invalid) { notice('Choose SVG, PNG, JPG, or WebP files, up to 50 MB each. Your pending files are kept.', true); return; }
    if (!state.pending.length) { state.saved = []; state.placement = 'front'; }
    state.pending.push(...selected.map(file => ({ file, url: URL.createObjectURL(file), error: '' })));
    notice(''); renderPending();
    $('production-upload-title').focus({ preventScroll: true });
    $('production-upload-form').scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }
  async function upload() {
    if (!canEdit(state.order) || state.busy || !state.pending.length) return;
    const key = state.key;
    state.busy = true;
    controller = new AbortController();
    renderPending();
    let failed = false;
    try {
      while (state.pending.length) {
        const entry = state.pending[0];
        notice(`Uploading ${entry.file.name}…`);
        const timeout = setTimeout(() => controller.abort(), 90000);
        try { await window.api.uploadOrderDesignAsset(key, entry.file, state.placement, { signal: controller.signal }); }
        catch (error) {
          entry.error = error.name === 'AbortError' ? 'Upload stopped. Retry safely; a file may already have saved.' : 'Upload failed. This file is kept for retry.';
          failed = true;
          break;
        } finally { clearTimeout(timeout); }
        if (state.key !== key) return;
        state.saved.push(entry.file.name);
        state.pending.shift(); URL.revokeObjectURL(entry.url);
        renderPending();
      }
      const savedCount = state.saved.length;
      notice(failed ? `${savedCount ? `${savedCount} saved. ` : ''}Remaining files are kept. Retry upload when ready.` : `${savedCount} ${savedCount === 1 ? 'file' : 'files'} saved.`, failed);
      // Do not turn a failed refresh into a failed upload or retry saved files.
      try {
        let refreshTimeout;
        let refreshed;
        try {
          refreshed = await Promise.race([
            window.refreshCanonicalOrderDetail?.(),
            new Promise(resolve => { refreshTimeout = setTimeout(() => resolve({ ok: false }), 30000); })
          ]);
        } finally { clearTimeout(refreshTimeout); }
        if (refreshed?.ok === false) notice(`${savedCount} saved; current detail could not refresh. Retry detail loading. Pending files are kept.`, true);
      } catch (_) { notice(`${savedCount} saved; current detail could not refresh. Retry detail loading. Pending files are kept.`, true); }
    } finally {
      if (state.key === key) {
        state.busy = false; controller = null; renderPending();
        (state.pending.length ? $('production-upload-submit') : $('production-add-design')).focus({ preventScroll: true });
      }
    }
  }
  $('asset-viewer-img')?.addEventListener('pointerenter', refreshViewerArtwork);
  $('production-add-design').onclick = () => $('manual-design-file-input').click();
  $('production-references').addEventListener('toggle', () => {
    if (!$('production-references').open && state.files.some(file => referenceOnly(file) && identity(file) === state.selected)) {
      state.selected = identity(state.files.find(file => !referenceOnly(file)) || {});
      renderFiles();
    }
  });
  $('production-pending-placement').onchange = event => { state.placement = event.target.value; renderPending(); };
  $('production-upload-submit').onclick = upload;
  $('production-cancel-upload').onclick = () => controller?.abort();
  $('production-discard-pending').onclick = () => { releasePending(); renderPending(); notice('Pending files discarded.'); $('production-add-design').focus(); };
  $('production-manage-blanks').onclick = () => {
    $(window.MobileOrderDetail?.tabForTarget('shelf-allocation', 'detail-tab-items') || 'detail-tab-items').click();
    const target = $('shelf-allocation');
    const disclosure = target.querySelector('details');
    if (disclosure) disclosure.open = true;
    target.tabIndex = -1; target.scrollIntoView({ block: 'start', behavior: 'instant' }); target.focus({ preventScroll: true });
  };
  panel.addEventListener('dragstart', event => {
    if (event.target?.matches('img')) draggedArtworkImage = event.target;
  });
  panel.addEventListener('dragend', () => { draggedArtworkImage = null; });
  panel.addEventListener('dragover', event => {
    if (!draggedArtworkImage?.isConnected && canEdit(state.order) && !state.busy && Array.from(event.dataTransfer?.types || []).includes('Files')) { event.preventDefault(); panel.classList.add('production-drop-active'); }
  });
  panel.addEventListener('dragleave', event => { if (!panel.contains(event.relatedTarget)) panel.classList.remove('production-drop-active'); });
  panel.addEventListener('drop', event => {
    if (draggedArtworkImage?.isConnected || !canEdit(state.order)) return;
    event.preventDefault(); panel.classList.remove('production-drop-active'); stage(state.order, event.dataTransfer.files);
  });
  window.addEventListener('beforeunload', event => { if (state.pending.length || state.busy || state.savingNote || (state.baseline !== undefined && input.value.trim() !== state.baseline)) { event.preventDefault(); event.returnValue = ''; } });
  window.ProductionArtworkWorkspace = { render, stage, canLeave, syncNote, close() { releaseElements(); draggedArtworkImage = null; viewerArtwork = null; releasePending(); state.key = ''; state.order = null; } };
})();
