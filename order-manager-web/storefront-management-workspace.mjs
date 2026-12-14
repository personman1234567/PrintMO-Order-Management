const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const clone=value=>JSON.parse(JSON.stringify(value));
const uid=()=>crypto.randomUUID();
const field=(label,name,value,type='text')=>`<label class="setup-field">${label}<input data-edit="${name}" type="${type}" value="${esc(value)}"></label>`;
const button=(label,action,primary=false,extra='')=>`<button type="button" data-manage="${action}" class="${primary?'setup-primary':''}" ${extra}>${label}</button>`;
const image=(url,alt)=>{try{const u=new URL(url);if(u.protocol==='https:'&&u.hostname==='cdn.shopify.com')return `<img src="${esc(u.href)}" alt="${esc(alt)}" loading="lazy">`;}catch{}return '';};
const message=error=>error?.code==='SETUP_ACCESS_REQUIRED'?'Shopify access is required. Choose Enable Shopify access below.':error?.status===401?'Your session expired. Reopen Order Manager and retry; your entries are retained.':error?.message||'This action could not finish. Your entries are retained; retry the same save.';
const launchStatusLabels = {
  draft: 'Setup in progress',
  ready: 'Ready to publish',
  'partially-published': 'Publication incomplete',
  'published-pending': 'Published · buyer checks pending',
  verified: 'Published · buyer checks complete',
  unavailable: 'Launch status unavailable'
};
const buyerChecks = [
  ['desktop', 'Storefront opens on desktop'],
  ['mobile', 'Storefront opens on mobile'],
  ['productSelection', 'Products and size and color selections work'],
  ['cart', 'Selected items and prices match in the cart'],
  ['checkout', 'Checkout opens'],
  ['shipping', 'Expected shipping options appear']
];
const launchPublished = launch => ['published-pending', 'verified'].includes(launch?.status);
const storefrontUrl = value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
};
export async function mountStorefrontSetup({root}){
 const win=root.ownerDocument.defaultView,api=()=>win.api;
 let active=false,controller,epoch=0,view='list',tab='overview',stores=[],store=null,appearance=null,details=null,product=null,productForm=null,products=[],work=[],after=null,more=false,listAfter=null,listMore=false;
 let busy=false,dirty=false,status='',error='',access=null,pendingSave=null,pendingUpload=null,pendingCreate=null,newName='',newId=null,child=null,leave=null;
 let launch=null,launchDraft=null,launchBuyerChecks=null,launchRequests={};
 const options=()=>({signal:controller?.signal});
 const changed=()=>{dirty=true;pendingSave=null;status='';updateFooter();};
 function updateFooter(){root.querySelectorAll('[data-manage="save"]').forEach(b=>b.disabled=busy||!dirty);root.querySelectorAll('[data-status]').forEach(n=>n.textContent=busy?'Saving…':dirty?'Unsaved changes':status||'No changes');}
 const appearanceDirty=()=>Object.fromEntries(Object.entries(appearance||{}).filter(([k,v])=>v!==(store?.appearance[k]||'')));
 const chevron='<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m9 5 7 7-7 7"/></svg>';
 const backIcon='<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m14 5-7 7 7 7M7 12h14"/></svg>';
 const taskRow=(label,description,action,disabled=false)=>`<button type="button" data-manage="${action}" aria-label="${esc(label)}" class="manage-task" ${disabled?'disabled':''}><span><strong>${esc(label)}</strong><small>${esc(description)}</small></span>${chevron}</button>`;
 function listPage(){return `<div class="manage-store-list">${stores.map((s,i)=>`<article class="manage-store-row"><div><h3>${esc(s.name)}</h3>${s.incomplete?'<small>Setup unfinished</small>':''}</div>${button(s.incomplete?'Continue setup':'Manage storefront','open',false,`data-index="${i}"`)}</article>`).join('')||'<p>No storefronts are loaded. Add a storefront or retry loading Shopify.</p>'}</div>${listMore?button('Load more storefronts','more-stores'):''}`;}
 function newPage(){return `<section class="manage-form"><p>Add branding and products after creating the storefront.</p>${field('Storefront name','newName',newName)}<p class="setup-muted">Creates unpublished branding and a collection. You can finish later.</p>${button(busy?'Creating…':pendingCreate?'Retry creating storefront':'Create storefront','create-store',true,busy?'disabled':'')}</section>`;}
 function overview(){return `<nav class="manage-tasks" aria-label="Manage storefront">${taskRow('Appearance','Logo, banners and colors','tab-appearance')}${taskRow('Products','Add or edit merchandise','tab-products')}${api().getManagedStorefrontLaunch?taskRow('Launch',launchStatusLabels[launch?.status ?? store.launchStatus]||'Review and publish','tab-launch'):''}${taskRow('Reports',store.reportOwnerId?'Choose dates and create a PDF':'Reporting is not configured','reports',!store.reportOwnerId)}${taskRow('Contact & notes','Private to your team','tab-details')}</nav>`;}
 function launchPage(){
  if (!launch) return `<p class="setup-muted" role="status">${busy ? 'Checking launch status…' : 'Launch status could not be loaded.'}</p>`;
  const published = launchPublished(launch);
  const launchProducts = launch.products ?? [];
  const productTitles = new Map(launchProducts.map(product => [product.id, product.title]));
  const currentRows = launch.rows ?? [];
  const quickLinks = launch.navigation ?? [];
  const issues = (launch.checks ?? []).filter(issue => issue?.message);
  const missingAccess = launch.access?.missing ?? [];
  const canEnablePublishing = launch.access?.ready === false && missingAccess.includes('write_publications') && typeof win.shopify?.scopes?.request === 'function';
  const link = storefrontUrl(launch.collection?.url);
  const disabled = busy ? 'disabled' : '';
  return `<section class="manage-form manage-launch">
    <div class="manage-launch-summary"><h3>${esc(launchStatusLabels[launch.status] || 'Launch status unavailable')}</h3>${button('Refresh launch checks','launch-refresh',false,disabled)}</div>
    ${issues.length || (missingAccess.length && launch.access?.ready === false) ? `<section class="manage-launch-group"><h3>${published ? 'Items to review' : 'What needs fixing'}</h3><ul>${issues.map(issue => `<li>${esc(issue.message)}</li>`).join('')}${missingAccess.length && launch.access?.ready === false ? `<li>Shopify launch access is missing: ${esc(missingAccess.join(', '))}.</li>` : ''}</ul>${canEnablePublishing ? button('Enable Shopify publishing', 'launch-enable-publishing', false, disabled) : ''}</section>` : ''}
    <section class="manage-launch-group"><h3>Online Store</h3><ul>
      <li>Branding · ${launch.branding?.active ? 'Active' : 'Draft'}</li>
      <li>Collection · ${launch.collection?.published ? 'Published' : 'Unpublished'}</li>
      ${launchProducts.map(item => `<li>${esc(item.title)} · ${item.published ? 'Published' : item.status === 'DRAFT' ? 'Draft' : 'Unpublished'}</li>`).join('')}
    </ul></section>
    ${(!published || launch.canVerify !== true) && launch.status !== 'unavailable' ? `<section class="manage-launch-group"><h3>Storefront approval</h3>
      ${launch.approval ? '<p class="setup-muted">Approval recorded for the reviewed setup.</p>' : '<p class="setup-muted">Review the lineup, prices, artwork, fulfillment and layout before recording approval.</p>'}
      <label class="setup-field">Approved layout<select data-launch-layout><option value="" disabled ${launchDraft.type ? '' : 'selected'}>Choose layout</option><option value="grid" ${launchDraft.type === 'grid' ? 'selected' : ''}>Product grid</option><option value="rows" ${launchDraft.type === 'rows' ? 'selected' : ''}>Curated rows</option></select></label>
      ${launchDraft.type === 'rows' ? `<section aria-label="Current curated layout">
        ${currentRows.length ? `<ul>${currentRows.map(row => `<li><strong>${esc(row.title)}</strong> · ${esc((row.productIds ?? []).map(id => productTitles.get(id)).filter(Boolean).join(', ') || 'No products assigned')}</li>`).join('')}</ul>` : '<p class="setup-muted">No curated rows configured in Shopify.</p>'}
        <p class="setup-muted">${quickLinks.length ? `Quick links in order · ${esc(quickLinks.join(' → '))}` : 'No quick links configured.'}</p>
      </section>
      <label class="setup-field">Approved row names<textarea rows="3" data-launch-rows aria-describedby="launch-row-hint">${esc(launchDraft.rows)}</textarea></label><p id="launch-row-hint" class="setup-muted">Enter one row name per line in the approved order.</p>` : ''}
      ${button('Record approval','launch-approve',false,busy || !launchDraft.type ? 'disabled' : '')}
    </section>` : ''}
    ${!published && launch.status !== 'unavailable' ? `<section class="manage-launch-group"><h3>Publish</h3><p class="setup-muted">Publishing makes this collection and its listed products available in the Online Store.</p>${button('Publish storefront','launch-publish',true,busy || !canPublishLaunch() ? 'disabled' : '')}</section>` : ''}
    ${published ? `<section class="manage-launch-group"><h3>Buyer verification</h3>
      ${link ? `<a class="manage-preview" href="${esc(link)}" target="_blank" rel="noopener noreferrer">Open storefront</a>` : ''}
      ${launch.canVerify === true ? `<fieldset class="manage-launch-buyer"><legend>Check the storefront as a buyer</legend>${buyerChecks.map(([key, label]) => `<label><input type="checkbox" data-launch-check="${key}" ${launchBuyerChecks[key] ? 'checked' : ''}>${label}</label>`).join('')}</fieldset>${button('Save buyer checks','launch-verify',true,disabled)}` : '<p class="setup-muted">Resolve the launch items above before saving buyer checks.</p>'}
    </section>` : ''}
  </section>`;
 }
 function applyLaunch(result, action) {
  launch = result;
  if (!launchDraft || (action === 'launch-approve' && (result.approval || result.intent))) {
    const approved = result.approval?.layout ?? result.intent;
    const rows = approved?.rows ?? result.rows ?? [];
    launchDraft = {type: approved?.type ?? '', rows: rows.map(row => row.title).join('\n')};
  }
  if (!launchBuyerChecks || action === 'launch-verify') launchBuyerChecks = {...result.verification?.checks};
 }
 async function loadLaunch(){
  await task(() => api().getManagedStorefrontLaunch(store.id,options()), result => applyLaunch(result));
 }
 async function submitLaunch(action, method, data) {
  const signature = JSON.stringify(data);
  const request = launchRequests[action];
  const idempotencyKey = request?.signature === signature ? request.key : uid();
  launchRequests[action] = {signature, key: idempotencyKey};
  status = '';
  const response = await task(async () => {
    try {
      return await api()[method](store.id,{...data,idempotencyKey},options());
    } catch (cause) {
      if (cause.name !== 'AbortError') {
        const current = await api().getManagedStorefrontLaunch(store.id,options()).catch(() => null);
        if (current && active && tab === 'launch') applyLaunch(current);
      }
      throw cause;
    }
  }, result => {
    applyLaunch(result, action);
    if (action === 'launch-approve' && result.approval) status = 'Storefront approval recorded.';
    if (action === 'launch-publish' && launchPublished(result)) status = 'Storefront published.';
    if (action === 'launch-verify') status = 'Buyer checks saved.';
  });
  if (response) delete launchRequests[action];
 }
 function requestedLaunchLayout() {
   const type = launchDraft.type;
   const rows = type === 'rows' ? launchDraft.rows.split(/\r?\n/).map(title => title.trim()).filter(Boolean).map(title => ({title})) : [];
   return {type, rows};
 }
 function canPublishLaunch() {
   const approved = launch?.approval?.layout;
   if (!launch?.canPublish || !approved || !launchDraft) return false;
   const layout = requestedLaunchLayout();
   return layout.type === approved.type && JSON.stringify(layout.rows.map(row => row.title)) === JSON.stringify((approved.rows ?? []).map(row => row.title));
 }
 function updateLaunchPublishButton() {
   const publish = root.querySelector('[data-manage="launch-publish"]');
   if (publish) publish.disabled = busy || !canPublishLaunch();
 }
 async function launchAction(action) {
   if (action === 'launch-refresh') return loadLaunch();
   if (!launch) return;
   if (action === 'launch-enable-publishing' && launch.access?.missing?.includes('write_publications') && typeof win.shopify?.scopes?.request === 'function') {
     await task(async () => {
       await win.shopify.scopes.request(['write_publications']);
       return await api().getManagedStorefrontLaunch(store.id,options());
     }, result => applyLaunch(result));
     return;
   }
   if (action === 'launch-approve') {
     const layout = requestedLaunchLayout();
     if (!layout.type) return;
     if (layout.type === 'rows' && layout.rows.length === 0) {
       error = 'Enter the approved row names.';
       render();
       return;
     }
     return submitLaunch(action, 'saveManagedStorefrontLaunch', {layout, confirmApproval: true});
   }
   if (action === 'launch-publish' && canPublishLaunch()) return submitLaunch(action, 'publishManagedStorefront', {confirmPublish: true});
   if (action === 'launch-verify' && launch.canVerify === true) {
     const checks = Object.fromEntries(buyerChecks.map(([key]) => [key, Boolean(launchBuyerChecks[key])]));
     return submitLaunch(action, 'saveManagedStorefrontBuyerChecks', {checks});
   }
 }
 function detailsPage(){return `<section class="manage-form"><p class="setup-muted">Private to your team.</p>${field('Contact name','contactName',details.contactName||'')}${field('Email','email',details.email||'','email')}<label class="setup-field">Team notes<textarea data-edit="notes" rows="5">${esc(details.notes||'')}</textarea></label></section>`;}
 function earlierWork(){return work.length?`<details class="manage-earlier"><summary>Saved work and earlier drafts</summary>${work.map((w,i)=>`<article class="manage-work"><div><strong>${esc(w.title)}</strong><small>${w.productId?'Created in Shopify':'Not created in Shopify'}</small></div>${w.productId?(w.canEditProduct===false?`<a href="${esc(w.productUrl)}" target="_blank" rel="noopener noreferrer">Review earlier draft</a>`:button('Edit product','edit-work-product',false,`data-index="${i}"`)):w.hasProduct?button('Continue product','continue-work',false,`data-index="${i}"`):button('View saved entries','view-work',false,`data-index="${i}"`)}${w.brandingUrl?`<a href="${esc(w.brandingUrl)}" target="_blank" rel="noopener noreferrer">Earlier branding draft</a>`:''}</article>`).join('')}</details>`:'';}
 function upload(label,target){return `<div class="manage-upload"><input hidden type="file" id="manage-upload-${target}" data-upload="${target}" accept="image/png,image/jpeg,image/webp" aria-label="${esc(label)}">${button(label,'choose-upload',false,`data-target="${target}"`)}</div>`;}
 function appearancePage(){return `<section class="manage-form"><p class="setup-muted">${store.status==='In setup'?'Changes update unpublished branding.':'Saving updates the branding used by this storefront.'}</p>${field('Public storefront name','name',appearance.name)}<h3>Colors</h3><div class="manage-color-grid">${[['background','Background'],['text','Text'],['primary','Primary color'],['secondary','Secondary color']].map(([key,label])=>`<div class="manage-color"><label for="manage-color-${key}">${label}</label><div><input id="manage-color-${key}" type="color" data-edit="${key}" value="${esc(/^#[a-f0-9]{6}$/i.test(appearance[key])?appearance[key]:'#ffffff')}" aria-label="${label}"><input type="text" data-color-value="${key}" value="${esc(appearance[key]||'')}" aria-label="${label} hex" maxlength="7" spellcheck="false" autocapitalize="off"></div></div>`).join('')}</div><h3>Logo & banners</h3><div class="manage-image-list">${[['logoUrl','Logo'],['mobileBannerUrl','Mobile banner'],['desktopBannerUrl','Desktop banner']].map(([key,label])=>`<section class="manage-image-row"><div class="manage-image-preview">${image(appearance[key],label)||'<span>No image</span>'}</div><div class="manage-image-controls"><h4>${label}</h4>${upload(appearance[key]?'Change '+label.toLowerCase():'Add '+label.toLowerCase(),key)}<details class="manage-image-link"><summary>Use an image link</summary>${field(label+' URL',key,appearance[key]||'','url')}</details></div></section>`).join('')}</div></section>`;}
 function productsPage(){return `<div class="manage-products-tools">${button('Add product','add-product',true)}</div><div class="setup-product-list">${products.map((p,i)=>`<article class="setup-live-product">${image(p.image,p.title)}<div><h3>${esc(p.title)}</h3><small>${esc(p.status==='DRAFT'?'Draft · not published':p.status==='ACTIVE'?'Active':p.status||'')}</small></div>${p.canEdit===false?`<a href="${esc(p.adminUrl)}" target="_blank" rel="noopener noreferrer">Review owner links in Shopify</a>`:button('Edit product','edit-product',false,`data-index="${i}"`)}</article>`).join('')||'<p>No products yet. Add a product to start preparing merchandise.</p>'}</div>${more?button('Load more products','more-products'):''}${earlierWork()}`;}
 function fulfillmentSection(){const choice=product.printChoices?.find(p=>p.type===productForm.printType),latest=product.fulfillmentPricing?.versions.at(-1);return `<section class="manage-section"><h3>Fulfillment pricing</h3><label class="setup-field">Printing<select data-edit="product.printType"><option value="">Choose printing</option>${(product.printChoices||[]).map(p=>`<option value="${esc(p.type)}" ${p.type===productForm.printType?'selected':''} ${p.priceCents==null?'disabled':''}>${esc(p.label)}${p.priceCents==null?' — unavailable':' · $'+(p.priceCents/100).toFixed(2)}</option>`).join('')}</select></label><p class="setup-muted">New orders only. Earlier order rates stay unchanged.</p>${button('Refresh garment & print prices','reprice',false,productForm.printType?'':'disabled')}${latest?`<details><summary>Garment + printing</summary>${product.variants.map(v=>{const row=latest.variants.find(r=>r.variantId===v.id),amount=row&&choice?.priceCents!=null?row.blankCents+choice.priceCents:null;return `<p>${esc(v.title)} · ${amount==null?'Needs pricing':'$'+(row.blankCents/100).toFixed(2)+' + $'+(choice.priceCents/100).toFixed(2)+' = $'+(amount/100).toFixed(2)}${amount==null?'':' · margin $'+((Math.round(Number(productForm.prices[v.id])*100)-amount)/100).toFixed(2)}</p>`;}).join('')}</details>`:''}</section>`;}
 function productPage(){return `<section class="manage-form">${product.status==='DRAFT'?'<p class="setup-muted">This product is unpublished.</p>':'<p class="setup-muted">Saving updates this product in Shopify.</p>'}${field('Product name','product.title',productForm.title)}<label class="setup-field">Description<textarea rows="4" data-edit="product.description">${esc(productForm.description)}</textarea></label>${fulfillmentSection()}<details class="manage-section" open><summary>Retail prices</summary><p class="setup-muted">Prices for existing sizes, in USD.</p><div class="setup-variants">${product.variants.map(v=>`<div class="setup-variant"><div><strong>${esc(v.title)}</strong></div><label class="setup-field">Retail price (USD)<input type="number" min="0.01" step="0.01" data-price="${esc(v.id)}" value="${esc(productForm.prices[v.id])}"></label></div>`).join('')}</div></details><h3>Photos</h3><div class="manage-media-grid">${productForm.media.map((m,i)=>`<article>${image(m.url,productForm.title)}${m.type!=='IMAGE'?`<p>${esc(m.type)} media</p>`:''}${m.type==='IMAGE'?button('Remove photo','remove-media',false,`data-index="${i}"`):''}</article>`).join('')}</div>${upload('Add product photo','product')}<details class="manage-section"><summary>Storefront SKUs</summary>${product.variants.map(v=>`<p>${esc(v.title)} · ${esc(v.sku||'Not recorded')}</p>`).join('')}</details></section>`;}
 function accessPanel(){return access&&!access.ready?`<section class="setup-panel setup-panel-pad"><h3>Shopify access</h3><p>Enable product, branding and file access for storefront management.</p>${button('Enable Shopify access','access')}</section>`:'';}
 function heading(){let title,subtitle='',back,backLabel,extra='';if(view==='list'){title='Storefronts';extra=button('Add storefront','new',true);}else if(view==='new'){title='Add storefront';back='back';backLabel='Back to storefronts';}else if(view==='product'){title='Edit product';subtitle=store.name;back='close-product';backLabel='← Products';}else if(tab==='overview'){title=store.name;back='back';backLabel='← Storefronts';if(store.url&&store.status!=='In setup')extra=`<a class="manage-preview" href="${esc(store.url)}" target="_blank" rel="noopener noreferrer">View storefront</a>`;}else{title={appearance:'Appearance',products:'Products',details:'Contact & notes',launch:'Launch'}[tab]||'Storefront';subtitle=store.name;back='home';backLabel='Back to storefront';}return `<header class="manage-header">${back?`<button type="button" data-manage="${back}" aria-label="${backLabel}" class="manage-back">${backIcon}</button>`:''}<div><h2>${esc(title)}</h2>${subtitle?`<p>${esc(subtitle)}</p>`:''}</div>${extra}</header>`;}
 function render(){if(!active||view==='creator')return;const scroll=root.querySelector('.setup-scroll')?.scrollTop||0;const editing=view==='product'||view==='store'&&['details','appearance'].includes(tab);const content=view==='list'?listPage():view==='new'?newPage():view==='product'?productPage():({overview,details:detailsPage,appearance:appearancePage,products:productsPage,launch:launchPage})[tab]();const footer=editing?`<footer class="manage-footer"><span data-status role="status" aria-live="polite"></span>${button(view==='product'?'Save product':tab==='appearance'?'Save appearance':'Save details','save',true,busy||!dirty?'disabled':'')}</footer>`:'';
  root.innerHTML=`<div class="manage-shell">${heading()}<div class="setup-scroll" tabindex="-1"><div class="setup-content manage-content">${error?`<div class="setup-error" role="alert"><p>${esc(error)}</p>${pendingSave?button('Retry save','save'):button('Retry loading','refresh')}${dirty?button('Copy my entries','copy'):''}</div>`:''}${status&&!editing?`<p class="manage-status" role="status">${esc(status)}</p>`:''}${content}${accessPanel()}${pendingUpload?button('Retry image upload','retry-upload'):''}</div></div>${footer}</div><dialog class="setup-dialog" data-manage-leave><h2>Save your changes?</h2><p>Save before leaving, or discard these unsaved edits.</p><div>${button('Keep editing','stay')}${button('Discard edits','discard')}${button('Save and continue','save-leave',true)}</div></dialog><dialog class="setup-dialog" data-manage-copy><h2>Saved entries</h2><textarea rows="12" readonly aria-label="Storefront entries"></textarea>${button('Close','close-copy')}</dialog>`;
  root.querySelector('.setup-scroll').scrollTop=scroll;updateFooter();if(busy)root.querySelectorAll('input,textarea,button').forEach(el=>el.disabled=true);if(pendingCreate)root.querySelector('[data-edit="newName"]')?.setAttribute('disabled','');
 }

 async function task(fn,success){if(busy)return;busy=true;error='';const token=epoch;render();try{const value=await fn();if(active&&token===epoch)await success?.(value);return value;}catch(cause){if(active&&token===epoch&&cause.name!=='AbortError')error=message(cause);return null;}finally{busy=false;if(active&&token===epoch)render();}}
 function guarded(action){if(busy){status='Wait for the current Shopify action to finish.';return false;}if(!dirty){action();return true;}leave=action;root.querySelector('[data-manage-leave]').showModal();return false;}
 async function loadList(afterCursor=null){await task(()=>api().listManagedStorefronts({after:afterCursor,...options()}),r=>{stores=afterCursor?[...stores,...r.storefronts.filter(s=>!stores.some(o=>o.id===s.id))]:r.storefronts;listMore=r.hasNextPage;listAfter=r.endCursor;});}
 async function loadRelated(){const responses=await Promise.all([api().getManagedStorefrontProducts(store.id,options()),api().getManagedStorefrontWork(store.id,options())]);products=responses[0].products;more=responses[0].hasNextPage;after=responses[0].endCursor;work=responses[1].items;}
 function setStore(value){if(store?.id!==value.id){launch=null;launchDraft=null;launchBuyerChecks=null;launchRequests={};}store=value;appearance=clone(value.appearance);details=clone(value.details);dirty=false;pendingSave=null;product=null;productForm=null;view='store';}
 async function open(s){if(s.incomplete){newId=s.id;newName=s.name;pendingCreate=null;view='new';dirty=false;render();return;}await task(async()=>{const value=s.registered?await api().getManagedStorefront(s.id,options()):await api().registerManagedStorefront({collectionId:s.collectionId,partnerId:s.partnerId},options());setStore(value);await loadRelated();return value;},()=>{tab='overview';status='';});}
 async function refresh(){if(view==='list')return loadList();if(view==='new'){render();return;}if(view==='store'&&tab==='launch')return loadLaunch();await task(async()=>{const value=await api().getManagedStorefront(store.id,options());setStore(value);await loadRelated();return value;});}
 async function save(){if(busy||!dirty)return !dirty;if(tab==='appearance'&&['background','text','primary','secondary'].some(k=>appearance[k]&&!/^#[a-f0-9]{6}$/i.test(appearance[k]))){error='Enter a six-digit hex color, such as #1A73E8.';render();return false;}if(!pendingSave){let changes;if(view==='product'){changes={};if(productForm.reprice||productForm.printType!==(product.fulfillmentPricing?.versions.at(-1)?.printType||''))changes.printType=productForm.printType;if(productForm.title!==product.title)changes.title=productForm.title;if(productForm.description!==product.description)changes.description=productForm.description;const prices={};for(const [id,value]of Object.entries(productForm.prices)){if(!/^[0-9]+(?:\.[0-9]{1,2})?$/.test(value)||Number(value)<=0){error='Enter a positive retail price with up to two decimal places.';render();return false;}const cents=Math.round(Number(value)*100);if(cents!==product.variants.find(v=>v.id===id)?.priceCents)prices[id]=cents;}if(Object.keys(prices).length)changes.prices=prices;if(JSON.stringify(productForm.media.map(m=>m.id))!==JSON.stringify(product.media.map(m=>m.id)))changes.mediaIds=productForm.media.map(m=>m.id);pendingSave={target:'product',idempotencyKey:uid(),expectedVersion:product.version,changes};}else if(tab==='appearance')pendingSave={target:'appearance',idempotencyKey:uid(),expectedVersion:store.appearanceVersion,changes:appearanceDirty()};else pendingSave={target:'details',idempotencyKey:uid(),expectedRevision:store.revision,details:clone(details)};}
  const input=pendingSave;const value=await task(()=>input.target==='product'?api().saveManagedStorefrontProduct(store.id,product.id,input,options()):input.target==='appearance'?api().saveManagedStorefrontAppearance(store.id,input,options()):api().saveManagedStorefrontDetails(store.id,input,options()),r=>{if(input.target==='product'){product=r;productForm={title:r.title,description:r.description,printType:r.fulfillmentPricing?.versions.at(-1)?.printType||'',prices:Object.fromEntries(r.variants.map(v=>[v.id,(v.priceCents/100).toFixed(2)])),media:clone(r.media)};status='Product updated in Shopify.';}else{const selected=tab;setStore(r);tab=selected;status=input.target==='appearance'?(r.status==='In setup'?'Unpublished storefront appearance updated.':'Storefront appearance updated.'):'Storefront details saved.';}dirty=false;pendingSave=null;});return Boolean(value);
 }
 async function editProduct(p){await task(()=>api().getManagedStorefrontProduct(store.id,p.id,options()),r=>{product=r;productForm={title:r.title,description:r.description,printType:r.fulfillmentPricing?.versions.at(-1)?.printType||'',prices:Object.fromEntries(r.variants.map(v=>[v.id,(v.priceCents/100).toFixed(2)])),media:clone(r.media)};view='product';dirty=false;pendingSave=null;status='';});}
 async function openCreator(planId=null){const draft=await task(()=>api().newManagedStorefrontProduct(store.id,{id:planId||uid()},options()));if(!draft)return;view='creator';dirty=false;root.innerHTML='<div class="manage-product-creator"></div>';const childRoot=root.firstElementChild;const module=await import('./storefront-setup-workspace.mjs');const owner=store;const override={...api(),executeStorefrontSetup:(id,input,opts)=>api().createManagedStorefrontProduct(owner.id,id,input,opts)};
  child=await module.mountStorefrontSetup({root:childRoot,mode:'product',initialDraftId:draft.id,apiOverride:override,onClose:()=>void closeCreator(),onCreated:()=>void closeCreator('Product created as an unpublished Shopify draft.')});await child.onEnter();
 }
 async function closeCreator(done=''){if(child?.dispose)child.dispose();else child?.onLeave();child=null;view='store';tab='products';status=done;render();await task(()=>loadRelated());}
 async function uploadImage(){if(busy||!pendingUpload)return;const upload=pendingUpload,owner=store;await task(async()=>{if(!upload.uploaded){const staged=await api().stageStorefrontSetupUpload(owner.workspaceId,{id:upload.id,mimeType:upload.file.type,size:upload.file.size},options());const form=new win.FormData();for(const p of staged.target.parameters)form.append(p.name,p.value);form.append('file',upload.file);const sent=await win.fetch(staged.target.url,{method:'POST',body:form,signal:controller.signal});if(!sent.ok)throw Error('The image transfer did not finish. Retry the image upload.');upload.uploaded=true;}for(let i=0;i<12;i++){const ready=await api().finishStorefrontSetupUpload(owner.workspaceId,upload.id,options());if(ready.url)return ready;await new Promise(resolve=>win.setTimeout(resolve,1500));}throw Error('Shopify is still processing this image. Retry the image upload to check it again.');},ready=>{if(upload.target==='product')productForm.media.push({id:ready.fileId,url:ready.url,type:'IMAGE',ready:true,alt:''});else appearance[upload.target]=ready.url;pendingUpload=null;changed();status=upload.target==='product'?'Photo uploaded. Save product to apply it.':'Image uploaded. Save appearance to apply it.';});}
 root.addEventListener('input',e=>{if(view==='creator')return;if(e.target.hasAttribute('data-launch-rows')){launchDraft.rows=e.target.value;updateLaunchPublishButton();return;}const k=e.target.dataset.edit||e.target.dataset.colorValue;if(!k){if(e.target.dataset.price&&productForm){productForm.prices[e.target.dataset.price]=e.target.value;changed();}return;}if(k==='newName'){newName=e.target.value;return;}if(k.startsWith('product.'))productForm[k.slice(8)]=e.target.value;else if(tab==='appearance'){appearance[k]=e.target.value;if(['background','text','primary','secondary'].includes(k)){const color=root.querySelector('[data-edit="'+k+'"]'),hex=root.querySelector('[data-color-value="'+k+'"]');if(e.target===color&&hex)hex.value=e.target.value;else if(color&&/^#[a-f0-9]{6}$/i.test(e.target.value))color.value=e.target.value;}}else details[k]=e.target.value;changed();});
 root.addEventListener('change',e=>{if(view==='creator')return;if(e.target.hasAttribute('data-launch-layout')){launchDraft.type=e.target.value;render();return;}if(e.target.dataset.launchCheck){launchBuyerChecks[e.target.dataset.launchCheck]=e.target.checked;return;}if(e.target.dataset.edit==='product.printType'){productForm.printType=e.target.value;changed();render();return;}if(!e.target.dataset.upload||!e.target.files?.[0]||busy)return;const file=e.target.files[0];if(!['image/png','image/jpeg','image/webp'].includes(file.type)||!file.size||file.size>20*1024*1024){error='Choose a PNG, JPEG or WebP image up to 20 MB.';render();return;}pendingUpload={id:uid(),file,target:e.target.dataset.upload,uploaded:false};status='Uploading image to Shopify…';void uploadImage();});
 root.addEventListener('click',async e=>{const el=e.target.closest('[data-manage]');if(!el||!root.contains(el)||view==='creator')return;const action=el.dataset.manage,index=Number(el.dataset.index);if(action==='stay'){leave=null;root.querySelector('[data-manage-leave]').close();return;}if(action==='discard'){dirty=false;pendingSave=null;if(store){appearance=clone(store.appearance);details=clone(store.details);}if(product)productForm={title:product.title,description:product.description,printType:product.fulfillmentPricing?.versions.at(-1)?.printType||'',prices:Object.fromEntries(product.variants.map(v=>[v.id,(v.priceCents/100).toFixed(2)])),media:clone(product.media)};const next=leave;leave=null;next?.();return;}if(action==='save-leave'){const next=leave;root.querySelector('[data-manage-leave]').close();if(await save()){leave=null;next?.();}return;}if(busy)return;
  if(action==='reprice'){productForm.reprice=true;changed();status='Current catalog and printing prices will apply when you save.';updateFooter();return;}if(action==='choose-upload'){root.querySelector('#manage-upload-'+el.dataset.target)?.click();return;}if(action==='home'){guarded(()=>{tab='overview';view='store';status='';error='';render();});return;}if(action==='save'){await save();return;}if(action==='new'){guarded(()=>{newId=uid();newName='';pendingCreate=null;dirty=false;view='new';status='';render();});return;}if(action==='create-store'){if(!newName.trim()){error='Enter a storefront name.';render();return;}pendingCreate ||= {id:newId||uid(),name:newName.trim(),idempotencyKey:uid()};await task(()=>api().createManagedStorefront(pendingCreate,options()),async r=>{pendingCreate=null;setStore(r);tab='appearance';status='Storefront created. Add branding and products here; it is not published.';await loadRelated();});return;}
  if(action==='open'){guarded(()=>void open(stores[index]));return;}if(action==='back'){guarded(()=>{view='list';status='';render();void loadList();});return;}if(action==='close-product'){guarded(()=>{view='store';tab='products';status='';render();void task(()=>loadRelated());});return;}if(action.startsWith('tab-')){guarded(()=>{tab=action.slice(4);status='';error='';view='store';render();root.querySelector('.setup-scroll').scrollTop=0;if(tab==='launch')void loadLaunch();});return;}if(action.startsWith('launch-')){await launchAction(action);return;}if(action==='refresh'){guarded(()=>void refresh());return;}if(action==='more-stores'){await loadList(listAfter);return;}if(action==='more-products'){await task(()=>api().getManagedStorefrontProducts(store.id,{after,...options()}),r=>{products.push(...r.products);more=r.hasNextPage;after=r.endCursor;});return;}if(action==='edit-work-product'){guarded(()=>void editProduct({id:work[index].productId}));return;}if(action==='edit-product'){guarded(()=>void editProduct(products[index]));return;}if(action==='add-product'){guarded(()=>void openCreator());return;}if(action==='continue-work'){guarded(()=>void openCreator(work[index].id));return;}if(action==='remove-media'){productForm.media.splice(index,1);changed();render();return;}if(action==='retry-upload'){await uploadImage();return;}
  if(action==='reports'){guarded(()=>{win.StorefrontReports?.selectOwner(store.reportOwnerId);win.OrderManagerNavigation.navigate('reports');});return;}
  if(action==='access'){try{if(!win.shopify?.scopes?.request)throw Error('Open Order Manager inside Shopify Admin to enable this access.');await win.shopify.scopes.request(['write_products','write_metaobjects','read_metaobject_definitions','write_files']);access=await api().getStorefrontSetupAccess(options());error='';render();}catch(cause){error=message(cause);render();}return;}
  if(action==='view-work'){const r=await task(()=>api().getStorefrontSetupDraft(work[index].id,options()));if(r){const dialog=root.querySelector('[data-manage-copy]');dialog.querySelector('textarea').value=JSON.stringify(r.draft,null,2);dialog.showModal();}return;}
  if(action==='copy'){const dialog=root.querySelector('[data-manage-copy]');dialog.querySelector('textarea').value=JSON.stringify({appearance,details,product:productForm},null,2);dialog.showModal();return;}if(action==='close-copy')root.querySelector('[data-manage-copy]').close();
 });
 const unload=e=>{if(dirty||busy){e.preventDefault();e.returnValue='';}};win.addEventListener('beforeunload',unload);
 return {async onEnter(){if(win.document.body.dataset.orderSource!=='shopify'||active)return;active=true;root.classList.add('manage-root');root.closest('#storefront-setup-view')?.classList.add('manage-workspace-active');epoch++;controller=new AbortController();if(view==='creator'){await child?.onEnter();return;}render();if(view==='list')await loadList();else if(store)await refresh();try{access=await api().getStorefrontSetupAccess(options());render();}catch{}},onLeave(){active=false;root.closest('#storefront-setup-view')?.classList.remove('manage-workspace-active');epoch++;controller?.abort();child?.onLeave();root.querySelectorAll('dialog[open]').forEach(d=>d.close());},canLeave(ctx={}){if(child)return child.canLeave(ctx);if(!dirty&&!busy)return true;guarded(ctx.resume||(()=>render()));return false;}};
}
