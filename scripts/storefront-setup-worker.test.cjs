const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{pathToFileURL}=require('node:url');
const dir=path.resolve(__dirname,'../order-manager-proxy');let runtimePromise;
function runtime(){return runtimePromise ||= import('data:text/javascript;base64,'+Buffer.from(fs.readFileSync(path.join(dir,'worker.js'),'utf8').replace(/from '(\.\/[^']+\.mjs)'/g,(_,f)=>'from '+JSON.stringify(pathToFileURL(path.resolve(dir,f)).href))).toString('base64'));}
function token(env, subject = 'owner'){const now=Math.floor(Date.now()/1000),part=v=>Buffer.from(JSON.stringify(v)).toString('base64url');const h=part({alg:'HS256',typ:'JWT'}),b=part({iss:'https://'+env.SHOPIFY_SHOP_DOMAIN+'/admin',dest:'https://'+env.SHOPIFY_SHOP_DOMAIN,aud:env.SHOPIFY_API_KEY,sub:subject,iat:now,nbf:now-1,exp:now+60});return h+'.'+b+'.'+crypto.createHmac('sha256',env.SHOPIFY_API_SECRET).update(h+'.'+b).digest('base64url');}
function fixture(){let reads=0,calls=0;const page=nodes=>({nodes,pageInfo:{hasNextPage:false,endCursor:null}});const env={SHOPIFY_API_KEY:'fixture',SHOPIFY_API_SECRET:'fixture-secret',SHOPIFY_SHOP_DOMAIN:'fixture.myshopify.com',PARTNER_USER_IDS:'owner',ORDER_DB:{prepare(sql){reads++;return{bind(){return this},async run(){assert.match(sql,/INSERT INTO shops/);return{success:true,meta:{changes:1}}},async first(){assert.match(sql,/shops/);return{id:1,shop_domain:'fixture.myshopify.com',installed_at:'2026-01-01'}},async all(){assert.match(sql,/storefront_setup_drafts/);return{results:[]}}}},async batch(){throw Error('Read must not write D1')}},ORDER_SYNC_COORDINATOR:{idFromName:v=>v,get:()=>({fetch:async req=>{calls++;const b=await req.json();assert.match(b.query,/^query /);assert.doesNotMatch(b.query,/\bmutation\b/);return Response.json({data:{collections:page([{id:'gid://shopify/Collection/481089487096',title:'Dallas',handle:'dallas',partnerReference:{value:'gid://shopify/Metaobject/241830428920'}}])}})}})},get R2_BUCKET(){throw Error('No asset writes or reads in setup planning')}};return{env,stats:()=>({reads,calls})};}
test('storefront setup authenticates before D1, Shopify or asset access',async()=>{const{default:worker}=await runtime(),f=fixture();const r=await worker.fetch(new Request('https://unit/order-manager/v1/storefront-setup/collections'),f.env);assert.equal(r.status,401);assert.deepEqual(f.stats(),{reads:0,calls:0});});
test('storefront launch rejects unauthorized publication before contacting Shopify', async () => {
  const { default: worker } = await runtime();
  const { env, stats } = fixture();
  const url = 'https://unit/order-manager/v1/storefront-management/store-id/launch/publish';
  for (const headers of [{}, { Authorization: 'Bearer ' + token(env, 'unauthorized-user') }]) {
    const response = await worker.fetch(new Request(url, { method: 'POST', headers, body: '{}' }), env);
    assert.equal(response.status, 401);
    assert.deepEqual(stats(), { reads: 0, calls: 0 });
  }
});

test('storefront launch rejects a malformed publish request before contacting Shopify', async () => {
  const { default: worker } = await runtime();
  const { env, stats } = fixture();
  const headers = { Authorization: 'Bearer ' + token(env), 'Content-Type': 'application/json' };
  const url = 'https://unit/order-manager/v1/storefront-management/store-id/launch/publish';
  const response = await worker.fetch(new Request(url, { method: 'POST', headers, body: '{' }), env);
  assert.equal(response.status, 400);
  assert.equal(stats().calls, 0);
});

test('authenticated storefront discovery is query-only and private; saved plans stay separate',async()=>{const{default:worker}=await runtime(),f=fixture(),headers={Authorization:'Bearer '+token(f.env)};let r=await worker.fetch(new Request('https://unit/order-manager/v1/storefront-setup/collections',{headers}),f.env);assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/no-store/);const data=await r.json();assert.equal(data.collections[0].configuredOwner.id,'dr-dallas');assert.equal(f.stats().calls,1);r=await worker.fetch(new Request('https://unit/order-manager/v1/storefront-setup/drafts',{headers}),f.env);assert.equal(r.status,200);assert.deepEqual((await r.json()).drafts,[]);assert.equal(f.stats().calls,1);});
test('setup save rejects malformed, oversized and unsupported requests without draft writes',async()=>{const{default:worker}=await runtime(),f=fixture(),headers={Authorization:'Bearer '+token(f.env),'Content-Type':'application/json'};for(const[method,body,status]of[['PUT','{',400],['PUT',' '.repeat(129*1024),413],['DELETE',undefined,405]]){const r=await worker.fetch(new Request('https://unit/order-manager/v1/storefront-setup/drafts/10000000-0000-4000-8000-000000000001',{method,headers,...(body===undefined?{}:{body})}),f.env);assert.equal(r.status,status);}assert.equal(f.stats().calls,0);});
