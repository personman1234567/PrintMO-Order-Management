import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createStorefrontSetupService} from './storefront-setup.mjs';
import {createStorefrontSetupExecution,STOREFRONT_SETUP_SCOPES} from './storefront-setup-execution.mjs';
const id='10000000-0000-4000-8000-000000000001',g=(t,id)=>`gid://shopify/${t}/${id}`;
const definition={type:'partner_branding',capabilities:{publishable:{enabled:true}},fieldDefinitions:Object.entries({name:'single_line_text_field',logo:'file_reference',hero_banner_desktop:'file_reference',hero_banner_mobile:'file_reference',background_color:'color',text_color:'color',primary_color:'color',secondary_color:'color'}).map(([key,name])=>({key,type:{name},required:key==='name'}))};
const variant={id:g('ProductVariant',31),sku:'SUPPLIER-31',price:'6.97',selectedOptions:[{name:'Color',value:'Black'},{name:'Size',value:'M'}],product:{id:g('Product',22),status:'ACTIVE'}};
async function fixture(){
 const sql=new DatabaseSync(':memory:');for(const f of ['0001_redis_free.sql','0016_storefront_setup.sql','0017_storefront_setup_execution.sql'])sql.exec(readFileSync(new URL('./migrations/'+f,import.meta.url),'utf8'));sql.exec("INSERT INTO shops(id,shop_domain,installed_at,created_at,updated_at)VALUES(1,'test.myshopify.com','now','now','now')");
 const wrap=(q,args=[])=>({bind:(...a)=>wrap(q,a),run:async()=>({meta:{changes:sql.prepare(q).run(...args).changes}}),first:async()=>sql.prepare(q).get(...args),all:async()=>({results:sql.prepare(q).all(...args)})});
 const db={prepare:q=>wrap(q),batch:async items=>{sql.exec('BEGIN');try{const result=[];for(const i of items)result.push(await i.run());sql.exec('COMMIT');return result;}catch(e){sql.exec('ROLLBACK');throw e;}}};
 const state={scopes:[...STOREFRONT_SETUP_SCOPES],calls:[],writes:[],variant:structuredClone(variant),existing:null,brand:null,definition:structuredClone(definition),collectionPartner:g('Metaobject',1),loseProductResponse:false,fileId:null,fileReady:false,failProduct:false};
 const graphql=async(q,v,name)=>{assert.equal(q.match(/^(?:query|mutation)\s+(\w+)/)[1],name);state.calls.push(name);if(q.startsWith('mutation'))state.writes.push({name,v});let data;
 switch(name){
 case'StorefrontSetupAccess':data={currentAppInstallation:{accessScopes:state.scopes.map(handle=>({handle}))}};break;
 case'StorefrontSetupDefinition':data={metaobjectDefinitionByType:state.definition};break;
 case'StorefrontSetupContext':data={metaobject:{id:g('Metaobject',1),definition:state.definition,fields:[]},collection:{id:g('Collection',2),partner:{value:state.collectionPartner}}};break;
 case'StorefrontSetupSelectedVariants':data={nodes:v.ids.map(()=>state.variant)};break;
 case'StorefrontSetupExisting':if(state.editOnExisting){sql.exec('UPDATE storefront_setup_drafts SET revision=2');state.editOnExisting=false;}data={productByIdentifier:state.existing,metaobjectByHandle:state.brand,collectionByHandle:state.collection||null};break;
 case'StorefrontSetupBranding':state.brand={id:g('Metaobject',90),capabilities:{publishable:{status:'DRAFT'}}};data={metaobjectUpsert:{metaobject:state.brand,userErrors:[]}};break;
 case'StorefrontSetupCollection':state.collection={id:g('Collection',90),handle:v.input.handle,setupId:{value:id},partner:{value:g('Metaobject',90)}};data={collectionCreate:{collection:state.collection,userErrors:[]}};break;
 case'StorefrontSetupProduct':if(state.failProduct)throw Error('Network');state.existing={id:g('Product',90),status:'DRAFT',title:v.input.title,handle:v.input.handle,setupId:{value:id},variants:{nodes:[],pageInfo:{hasNextPage:false}}};if(state.loseProductResponse){state.loseProductResponse=false;throw Error('Response lost');}data={productSet:{product:state.existing,userErrors:[]}};break;
 case'StorefrontSetupStage':data={stagedUploadsCreate:{stagedTargets:[{url:'https://storage.googleapis.com/upload',resourceUrl:'https://storage.googleapis.com/resource',parameters:[]}],userErrors:[]}};break;
 case'StorefrontSetupFiles':data={files:{nodes:state.fileId?[{id:state.fileId,alt:'Print-MO setup upload '+state.uploadId,fileStatus:'PROCESSING'}]:[]}};break;
 case'StorefrontSetupFileCreate':state.fileId=g('MediaImage',91);data={fileCreate:{files:[{id:state.fileId,fileStatus:'PROCESSING'}],userErrors:[]}};break;
 case'StorefrontSetupFile':data={node:{id:state.fileId,fileStatus:state.fileReady?'READY':'PROCESSING',image:state.fileReady?{url:'https://cdn.shopify.com/test/upload.png'}:null}};break;
 default:throw Error('Unexpected operation '+name);
 }return{data};};
 const setup=createStorefrontSetupService({db,shopId:1,graphql});await setup.saveDraft({id,expectedRevision:0,idempotencyKey:crypto.randomUUID(),draft:{title:'Test plan',owner:{name:'Dallas'},product:{title:'Draft Dallas shirt',sourceProductId:g('Product',22),selectedVariantIds:[variant.id],retailPrices:{[variant.id]:1997}}}},'owner');
 const service=createStorefrontSetupExecution({db,shopId:1,graphql,setup,shopDomain:'test.myshopify.com'});return{sql,db,state,setup,service};
}
const execute=f=>f.service.execute(id,{expectedRevision:1,confirmDraftOnly:true},'owner');
test('creating drafts uses validated source/options and never activates or publishes anything',async()=>{const f=await fixture(),r=await execute(f);assert.equal(r.state,'complete');assert.equal(r.product.status,'DRAFT');assert.equal(r.branding.status,'DRAFT');const mutation=f.state.writes.find(x=>x.name==='StorefrontSetupProduct').v;assert.equal(mutation.input.status,'DRAFT');assert.equal(mutation.input.variants[0].sku,'SF-DALLAS-DRAFT-DALLAS-SHIRT-10000000000040008000000000000001-SUPPLIER-31');assert.equal(mutation.input.variants[0].price,'19.97');assert(mutation.input.metafields.some(x=>x.key==='source_product'&&x.value===g('Product',22)));assert(mutation.input.variants[0].metafields.some(x=>x.key==='source_variant'&&x.value===variant.id));assert.deepEqual(f.state.writes.map(x=>x.name),['StorefrontSetupBranding','StorefrontSetupCollection','StorefrontSetupProduct']);const count=f.state.writes.length;assert.deepEqual(await execute(f),r);assert.equal(f.state.writes.length,count);});
test('missing Shopify access fails before any Shopify mutation',async()=>{const f=await fixture();f.state.scopes=['read_products'];assert.equal((await f.service.access()).ready,false);await assert.rejects(execute(f),{code:'SETUP_ACCESS_REQUIRED'});assert.equal(f.state.writes.length,0);});
test('draft execution requires an exact reviewed saved revision',async()=>{const f=await fixture();await assert.rejects(f.service.execute(id,{},'owner'),{code:'SETUP_REVIEW_REQUIRED'});await assert.rejects(f.service.execute(id,{expectedRevision:2,confirmDraftOnly:true},'owner'),{code:'VERSION_CONFLICT'});assert.equal(f.state.writes.length,0);});
test('variant identity, positive retail prices and branding draft capability are enforced before writes',async()=>{for(const kind of ['foreign','price','schema']){const f=await fixture();if(kind==='foreign')f.state.variant.product.id=g('Product',999);if(kind==='price'){const row=await f.setup.getDraft(id);row.draft.product.retailPrices[variant.id]=0;f.sql.prepare('UPDATE storefront_setup_drafts SET draft_json=?').run(JSON.stringify(row.draft));}if(kind==='schema')f.state.definition.capabilities.publishable.enabled=false;await assert.rejects(execute(f));assert.equal(f.state.writes.length,0);}});
test('published or unrelated products cannot be overwritten by retry',async()=>{for(const change of [{status:'ACTIVE'},{status:'DRAFT',setupId:{value:'other-plan'}}]){const f=await fixture();f.state.existing={id:g('Product',90),...change};await assert.rejects(execute(f),{code:'SETUP_DRAFT_OWNERSHIP'});assert.equal(f.state.writes.length,0);}});
test('existing owner links must agree; no live branding or collection writes are used for Dallas',async()=>{const f=await fixture(),row=await f.setup.getDraft(id);Object.assign(row.draft,{partnerId:g('Metaobject',1),collectionId:g('Collection',2)});f.sql.prepare('UPDATE storefront_setup_drafts SET draft_json=?').run(JSON.stringify(row.draft));f.state.collectionPartner=g('Metaobject',999);await assert.rejects(execute(f),{code:'SETUP_OWNER_LINK_MISMATCH'});assert.equal(f.state.writes.length,0);f.state.collectionPartner=g('Metaobject',1);const r=await execute(f);assert(r.collection.existing);assert(!f.state.writes.some(x=>x.name==='StorefrontSetupCollection'));assert.equal(f.state.writes[0].v.handle.handle,'printmo-setup-'+id);assert.notEqual(f.state.writes[0].v.handle.handle,'the-dr-dallas-show');});
test('concurrent execution and an edit between validation and claim cannot start mutations',async()=>{for(const busy of [true,false]){const f=await fixture();if(busy)f.sql.prepare("INSERT INTO storefront_setup_execution(shop_id,draft_id,revision,state,lease_id,lease_until,updated_by,updated_at)VALUES(?, ?,1,'running','other',?,'owner','now')").run(1,id,Date.now()+60000);else f.state.editOnExisting=true;await assert.rejects(execute(f),{code:'SETUP_EXECUTION_BUSY'});assert.equal(f.state.writes.length,0);}});
test('an uncertain product response preserves partial progress and reconciles the stable handle on retry',async()=>{const f=await fixture();f.state.loseProductResponse=true;await assert.rejects(execute(f),{code:'SETUP_SHOPIFY_UNAVAILABLE'});const partial=await f.service.result(id);assert.equal(partial.state,'needs-review');assert.equal(partial.branding.status,'DRAFT');assert.equal(partial.product,undefined);const r=await execute(f);assert.equal(r.state,'complete');assert.equal(r.product.id,g('Product',90));assert.equal(new Set(f.state.writes.filter(x=>x.name==='StorefrontSetupProduct').map(x=>x.v.identifier.handle)).size,1);assert.equal(f.state.writes.filter(x=>x.name==='StorefrontSetupCollection').length,1);});
test('server-side upload records enforce identity, safe types, ready state and reuse one Shopify file',async()=>{const f=await fixture(),uploadId=crypto.randomUUID();f.state.uploadId=uploadId;await assert.rejects(f.service.stageUpload(id,{id:uploadId,mimeType:'image/svg+xml',size:50}),{code:'SETUP_UPLOAD_INVALID'});await f.service.stageUpload(id,{id:uploadId,mimeType:'image/png',size:50});let r=await f.service.finishUpload(id,uploadId);assert.equal(r.state,'PROCESSING');assert.equal(r.url,null);f.state.fileReady=true;r=await f.service.finishUpload(id,uploadId);assert.equal(r.state,'READY');assert.equal(r.url,'https://cdn.shopify.com/test/upload.png');assert.equal(f.state.writes.filter(x=>x.name==='StorefrontSetupFileCreate').length,1);await assert.rejects(f.service.finishUpload(id,crypto.randomUUID()),{code:'SETUP_UPLOAD_NOT_FOUND'});});

test('an existing draft keeps its SKU even when a retry regenerates product inputs', async () => {
  const f = await fixture();
  f.state.existing = {
    id: g('Product', 90),
    status: 'DRAFT',
    setupId: { value: id },
    storefrontSkuPrefix: { value: 'SF-BLORP-CORE-' },
    variants: {
      nodes: [{ id: g('ProductVariant', 91), sku: 'SF-BLORP-CORE-SUPPLIER-31', selectedOptions: variant.selectedOptions }],
      pageInfo: { hasNextPage: false }
    }
  };
  await execute(f);
  const { input } = f.state.writes.find(x => x.name === 'StorefrontSetupProduct').v;
  assert.equal(input.variants[0].id, g('ProductVariant', 91));
  assert.equal(Object.hasOwn(input.variants[0], 'sku'), false);
  assert.equal(input.variants[0].metafields[0].value, variant.id);
  assert.equal(input.metafields.find(m => m.key === 'storefront_sku_prefix').value, 'SF-BLORP-CORE-');
});

test('new variants use the saved prefix and preserve the exact supplier SKU', async () => {
  const f = await fixture();
  f.state.variant.sku = 'SuPpLiEr_Code-31';
  f.state.existing = {
    id: g('Product', 90),
    status: 'DRAFT',
    setupId: { value: id },
    storefrontSkuPrefix: { value: 'SF-BLORP-CORE-' },
    variants: { nodes: [], pageInfo: { hasNextPage: false } }
  };
  await execute(f);
  const { input } = f.state.writes.find(x => x.name === 'StorefrontSetupProduct').v;
  assert.equal(input.variants[0].sku, 'SF-BLORP-CORE-SuPpLiEr_Code-31');
});

test('missing blank SKU blocks creation before any Shopify writes', async () => {
  const f = await fixture();
  f.state.variant.sku = '';
  await assert.rejects(execute(f), { code: 'SETUP_SOURCE_SKU_REQUIRED' });
  assert.equal(f.state.writes.length, 0);
});
