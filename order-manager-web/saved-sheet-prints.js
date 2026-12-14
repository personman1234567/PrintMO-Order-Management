/* Persisted print purchases. Production authority remains the canonical per-order Worker path. */
(() => {
  function setup() {
    const tools = document.querySelector('.order-workspace-tools'); if (!tools) return;
    const { make, pick } = window.materialBatchUi;
    const active = () => document.body.dataset.orderSource === 'shopify' && (!document.body.dataset.activeView || document.body.dataset.activeView === 'orders');
    const eligible = o => o?._candidate && o._provider === 'shopify' && !o._historyReadOnly && o._capabilities?.productionWrite !== false && o.productionStage !== 'completed' && o.displayFulfillmentStatus !== 'FULFILLED' && !Number(o.printsStatus);
    const snapshot = () => window.getOrderManagerBoardSnapshot?.() || [];
    const trigger = make('button', 'Print batches', 'saved-sheet-trigger'); trigger.id = 'saved-sheet-prints-open'; trigger.setAttribute('aria-haspopup','dialog'); tools.append(trigger);
    const dialog = make('dialog', undefined, 'saved-sheet-dialog material-batch-dialog'); dialog.id = 'saved-sheet-prints-dialog'; dialog.setAttribute('aria-labelledby','saved-sheet-prints-title');
    const heading = make('h2', 'Print batches'); heading.id = 'saved-sheet-prints-title'; const body = make('div');
    const status = make('p'); status.id = 'saved-sheet-prints-status'; status.setAttribute('role','status'); status.setAttribute('aria-live','polite');
    const footer = make('div', undefined, 'saved-sheet-actions'); const close = make('button', 'Done'); close.onclick = () => dialog.close(); footer.append(close); dialog.append(heading,body,status,footer); document.body.append(dialog);
    const rejectedSaveCodes = new Set([
      'INVALID_BATCH', 'INVALID_MEMBERS', 'INVALID_MODE', 'INVALID_BATCH_NAME', 'INVALID_ORDERED_DATE',
      'PRINT_STATUS_CHANGED', 'PRINT_ALREADY_BATCHED', 'BATCH_INTENT_CHANGED',
    ]);
    const retrySaveMessage = 'Batch save not confirmed. Retry saving the reviewed batch.';
    let busy = false, selected = null, entries = null, cursor = null, pending = null;
    let orderingUnconfirmed = false, boardRefresh = null;
    function message(text) { status.textContent = text; }
    function button(text, fn, primary = false) { const b = make('button', text, primary ? 'saved-sheet-save' : ''); b.type='button'; b.onclick = () => task(fn); return b; }
    async function task(fn) { if (busy || !active()) return; busy=true; dialog.setAttribute('aria-busy','true'); const controls=[...dialog.querySelectorAll('button,input')].map(b=>[b,b.disabled]); controls.forEach(([b])=>b.disabled=true); try { await fn(); } catch(error) { message(error.message || 'The action could not finish. Refresh to review saved results.'); } finally { busy=false; dialog.removeAttribute('aria-busy'); controls.forEach(([b,disabled])=>{if(b.isConnected)b.disabled=disabled;}); sync(); } }
    function sync() { trigger.hidden = !active(); trigger.disabled = busy; if (!active() && dialog.open && !busy) dialog.close(); }
    async function refresh(append = false) {
      message(append ? 'Loading older batches…' : 'Loading saved batches…');
      const result = await window.api.printBatches('GET', append && cursor ? { before: cursor } : {});
      entries = append ? [...(entries ?? []), ...result.batches] : result.batches;
      cursor = result.cursor;
      selected = null;
      renderList();
      message(pending ? retrySaveMessage : '');
    }
    async function openBatch(id) {
      message('Loading saved batch…');
      selected = (await window.api.printBatches('GET', { id })).batch;
      orderingUnconfirmed = false;
      renderDetail(selected.mode === 'saved-sheet' ? orderingFeedback(selected) : undefined);
    }
    function renderList() {
      body.replaceChildren();
      heading.textContent = 'Print batches';
      const actions = make('div', undefined, 'saved-sheet-actions');
      if (pending) actions.append(button('Retry saving reviewed batch', savePending, true));
      else actions.append(
        button('Saved-sheet prints → Ordered', () => create('saved-sheet'), true),
        button('Group already ordered prints', () => create('ordered')),
      );
      actions.append(button('Refresh', () => refresh()));
      body.append(actions);
      if (entries?.length === 0) body.append(make('p', 'No saved print batches yet. Save a batch when marking prints Ordered.'));
      for (const batch of entries ?? []) {
        const card = button(batch.label, () => openBatch(batch.id));
        card.className = 'material-batch-card';
        const count = batch.members.filter(member => member.inHand && !member.removedAt).length;
        card.append(make('span', batch.orderedDate + ' · ' + count + '/' + batch.members.length + ' orders’ prints In hand'));
        body.append(card);
      }
      if (cursor) body.append(button('Load older batches', () => refresh(true)));
    }
    async function create(mode) {
      if (boardRefresh) {
        message('Refreshing current print statuses…');
        if (!await boardRefresh) {
          message('Could not refresh print statuses. Use Refresh Shopify before starting another batch.');
          return;
        }
        if (!active()) return;
      }
      const orders=snapshot().filter(o=>eligible(o)&&(mode==='saved-sheet'?o.printsOnSavedSheet&&!Number(o.printsOrdered):Number(o.printsOrdered)));
      if(!orders.length){message(mode==='saved-sheet'?'No active orders have prints On saved sheet.':'No eligible ordered prints are available.');return;}
      dialog.close(); const choice=await pick({kind:'prints',orders,title:mode==='saved-sheet'?'Mark prints Ordered · save batch':'Group already ordered prints'}); if(!active())return;dialog.showModal();if(!choice)return;
      pending={id:`${Date.now()}-${crypto.randomUUID()}`,mode,label:choice.label,orderedDate:choice.orderedDate,orders:choice.orders.map(o=>({provider:o._provider,orderKey:o._orderKey||o._gid}))};await savePending();
    }
    const orderCount = count => count + (count === 1 ? ' order' : ' orders');
    async function savePending() {
      const reviewed = pending;
      message('Saving batch for ' + orderCount(reviewed.orders.length) + '…');
      try {
        const { batch } = await window.api.printBatches('POST', reviewed);
        if (batch?.id !== reviewed.id) throw new Error('The saved batch was not confirmed.');
        selected = batch;
      } catch (error) {
        if (rejectedSaveCodes.has(error.code)) pending = null;
        renderList();
        if (!pending) throw error;
        message(retrySaveMessage);
        return;
      }
      pending = null;
      orderingUnconfirmed = false;
      if (selected.mode === 'saved-sheet') await markOrdered();
      else {
        renderDetail('Batch saved.');
        refreshBoard();
      }
    }
    async function markOrdered(retryReviewed = false) {
      const remaining = selected.members.filter(member => !member.removedAt && !member.ordered && !member.inHand).length;
      if (remaining) {
        message('Marking prints Ordered for ' + orderCount(remaining) + '…');
        try {
          const { batch } = await window.api.printBatches('PATCH', {
            id: selected.id, action: 'mark-ordered', expectedRevision: selected.revision,
            ...(retryReviewed ? { retryReviewed: true } : {}),
          });
          if (batch?.id !== selected.id) throw new Error('The batch update was not confirmed.');
          selected = batch;
        } catch {
          orderingUnconfirmed = true;
          renderDetail('Batch saved. Ordering was not confirmed. Refresh this batch before continuing.');
          return;
        }
      }
      renderDetail(orderingFeedback(selected));
      refreshBoard();
    }
    function orderingFeedback(batch) {
      const members = batch.members.filter(member => !member.removedAt);
      const ordered = members.filter(member => member.ordered || member.inHand).length;
      const unresolved = ordered < members.length ? ' Review the unresolved orders below.' : '';
      return 'Batch saved. ' + ordered + ' of ' + orderCount(members.length) + ' marked Ordered.' + unresolved;
    }
    function refreshBoard() {
      const batch = selected;
      const confirmedMessage = status.textContent;
      const refresh = Promise.resolve().then(() => window.refreshOrderManagerNow?.()).then(() => true, () => {
        if (!busy && dialog.open && selected === batch && status.textContent === confirmedMessage) {
          message(confirmedMessage + ' Board refresh failed. Use Refresh Shopify to update the board.');
        }
        return false;
      });
      boardRefresh = refresh;
      void refresh.then(() => { if (boardRefresh === refresh) boardRefresh = null; });
    }
    function renderDetail(feedback = 'Receive complete sets only. Paid orders with all materials in hand and no holds can move to To Print.') {
      body.replaceChildren(); heading.textContent=selected.label;
      body.append(make('p',`Ordered ${selected.orderedDate} · ${selected.members.length} customer orders`),make('p',`Recorded ${new Date(selected.createdAt).toLocaleString('en-US',{timeZone:'America/Chicago'})}`));
      const checks=[]; const allRow=make('label',undefined,'saved-sheet-row'); const all=make('input');all.type='checkbox';allRow.append(all,make('span','Select all remaining orders'));body.append(allRow);
      for(const m of selected.members){const row=make('label',undefined,'saved-sheet-row');const check=make('input');check.type='checkbox';check.disabled=m.inHand||Boolean(m.removedAt);const text=make('span');text.append(make('strong',m.name),make('span',m.removedAt?'Removed from batch':m.inHand?'In hand':m.ordered?'Ordered':'Ordering needs confirmation'));if(m.message)text.append(make('span',m.message));row.append(check,text);body.append(row);if(!m.inHand&&!m.removedAt)checks.push({check,m});}
      all.onchange=()=>checks.forEach(({check})=>{check.checked=all.checked;});
      const actions=make('div',undefined,'saved-sheet-actions');
      actions.append(button('All batches', () => refresh()), button('Refresh batch', () => openBatch(selected.id)));
      if (orderingUnconfirmed) {
        body.append(actions);
        message(feedback);
        return;
      }
      actions.append(button('Rename / ordered date',async()=>{dialog.close();const change=await pick({kind:'prints',orders:[],batch:selected,title:'Edit print batch'});if(!active())return;dialog.showModal();if(change){selected=(await window.api.printBatches('PATCH',{id:selected.id,action:'metadata',expectedRevision:selected.revision,...change,orders:undefined})).batch;renderDetail();}}));
      if (selected.members.some(member => !member.ordered && !member.inHand && !member.removedAt)) {
        actions.append(button('Finish marking Ordered', async () => {
          if (window.confirm('Retry unresolved ordering saves using the orders’ current print status?')) await markOrdered(true);
        }));
      }
      if(checks.length)actions.append(button('Mark selected prints In hand',async()=>{const ids=checks.filter(x=>x.check.checked).map(x=>x.m.orderKey);if(!ids.length){message('Select the orders whose complete set of prints arrived.');return;}if(!window.confirm(`Mark the complete usable set of prints for ${ids.length} selected customer orders In hand?\n\n${selected.label}\n\nLeave orders with missing prints unchecked. Paid orders with all garments and prints in hand and no holds move to To Print.`))return;selected=(await window.api.printBatches('PATCH',{id:selected.id,action:'receive',expectedRevision:selected.revision,orderKeys:ids,confirmComplete:true,retryReviewed:true,moveReadyToPrint:true})).batch;renderDetail();message(`${selected.members.filter(m=>m.inHand).length}/${selected.members.length} orders’ prints In hand. ${selected.members.filter(m=>m.movedToPrint && ids.includes(m.orderKey)).length} moved to To Print. ${selected.members.some(m=>m.message)?'Review the unresolved orders above.':''}`);refreshBoard();},true));
      if(checks.length)actions.append(button('Remove selected from batch',async()=>{const ids=checks.filter(x=>x.check.checked).map(x=>x.m.orderKey);if(!ids.length){message('Select the orders to remove.');return;}if(!window.confirm('Remove '+ids.length+' selected orders from this batch? Their print status stays unchanged. You can then group them into the correct purchase.'))return;selected=(await window.api.printBatches('PATCH',{id:selected.id,action:'remove',expectedRevision:selected.revision,orderKeys:ids})).batch;renderDetail();}));
      body.append(actions); message(feedback);
    }
    trigger.onclick = () => {
      if (!active() || busy) return;
      renderList();
      dialog.showModal();
      task(() => refresh());
    };
    dialog.addEventListener('cancel',event=>{if(busy)event.preventDefault();});dialog.addEventListener('close',()=>trigger.focus());
    document.addEventListener('printmo:board-updated',sync);new MutationObserver(sync).observe(document.body,{attributes:true,attributeFilter:['data-order-source','data-active-view']});sync();
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',setup,{once:true});else setup();
})();
