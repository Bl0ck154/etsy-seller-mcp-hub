import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.mjs';

const url = 'https://etsy-api-hub-malinary.malinary-art.workers.dev';
const owner = 'test-only-admin-bearer-longer-than-thirty-two-characters';
const env = {
  SHOPS_JSON: '{"main":{"shop_id":"12345678"},"secondary":{"shop_id":"98765432"}}',
  ENABLE_WRITES: 'false',
  ADMIN_BEARER: owner
};
const req = (path, body, authorization = owner) => new Request(url + path, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { 'content-type': 'application/json', ...(authorization ? { authorization: 'Bearer ' + authorization } : {}) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) })
});
test('public health contains no secrets or active Etsy credentials', async () => {
  const r = await worker.fetch(req('/health'), env);
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.configured_shops, 2);
  assert.equal(b.ok, true);
  assert.equal(b.oauth_ready, false);
  assert.equal(JSON.stringify(b).includes(owner), false);
});
test('GPT schema is independent of VPS and does not expose secrets', async () => {
  const r = await worker.fetch(req('/gpt/openapi.json'), env);
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.servers[0].url, url);
  assert.equal(b.paths['/gpt/read'].post['x-openai-isConsequential'], false);
  assert.equal(b.paths['/gpt/write'].post['x-openai-isConsequential'], true);
});
test('MCP requires authentication even for reads', async () => {
  const r = await worker.fetch(req('/mcp', {jsonrpc:'2.0', id:1, method:'tools/list'}, ''), env);
  assert.equal(r.status, 401);
});
test('MCP reuses full existing tool definitions', async () => {
  const r = await worker.fetch(req('/mcp', {jsonrpc:'2.0', id:1, method:'tools/list'}), env);
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.ok(b.result.tools.length >= 60);
  assert.ok(b.result.tools.some(t => t.name === 'etsy_request_read'));
  assert.ok(b.result.tools.some(t => t.name === 'etsy_request_multipart'));
});
test('MCP shop metadata uses configured aliases, no network or credentials', async () => {
  const r = await worker.fetch(req('/mcp', {jsonrpc:'2.0', id:2, method:'tools/call',params:{name:'etsy_shops',arguments:{}}}),env);
  const b = await r.json();
  assert.equal(b.result.structuredContent.default_shop, 'main');
  assert.equal(b.result.structuredContent.shops.secondary.shop_id, '98765432');
});
test('MCP consequential write is rejected during cutover', async () => {
  const r = await worker.fetch(req('/mcp', {jsonrpc:'2.0', id:3, method:'tools/call',params:{name:'etsy_request_write',arguments:{shop:'main',method:'DELETE',path:'/application/listings/1'}}}),env);
  const b = await r.json();
  assert.equal(b.result.isError, true);
  assert.match(b.result.content[0].text, /Writes disabled/);
});
test('GPT consequential write is rejected during cutover', async () => {
  const r = await worker.fetch(req('/gpt/write', {shop:'main',method:'DELETE',path:'/application/listings/1'}),env);
  assert.equal(r.status,401); // GPT Actions now require dedicated scoped service tokens.
});
test('owner bootstrap routes require admin bearer', async () => {
  const r = await worker.fetch(req('/admin/status',undefined,''),env);
  assert.equal(r.status,401);
});

const onlyOwner = {
  SHOPS_JSON: '{"main":{"shop_id":"12345678"}}',
  ENABLE_WRITES: 'false',
  MCP_OWNER_PASSWORD: 'this-is-a-test-owner-password-very-long-not-production',
  DB: {prepare: () => ({all: async () => ({results:[]}), first:async()=>({count:0})})}
};
test('one strong owner password unlocks read-only MCP without extra key secrets', async () => {
  const r = await worker.fetch(req('/mcp', { jsonrpc:'2.0',id:51,method:'tools/list' }, onlyOwner.MCP_OWNER_PASSWORD), onlyOwner);
  assert.equal(r.status, 200);
  assert.ok((await r.json()).result.tools.length >= 60);
});
test('owner password is sufficient for readiness, not echoed in health output', async () => {
  const r = await worker.fetch(req('/health'), onlyOwner);
  const body = await r.json();
  assert.equal(body.oauth_ready,true);
  assert.equal(body.etsy_ready,false);
  assert.equal(JSON.stringify(body).includes(onlyOwner.MCP_OWNER_PASSWORD),false);
});
test('web setup page offers shop choice and password without revealing it', async () => {
  const r = await worker.fetch(req('/admin/connect'),onlyOwner);
  assert.equal(r.status,200);
  const page = await r.text();
  assert.match(page,/Connect Etsy shop/);
  assert.match(page,/type="password"/);
  assert.equal(page.includes(onlyOwner.MCP_OWNER_PASSWORD),false);
});
test('browser setup forbids cross-origin POSTs', async () => {
  const request = new Request(url + '/admin/connect', {
    method:'POST',headers:{'content-type':'application/x-www-form-urlencoded','origin':'https://evil.example'},
    body:new URLSearchParams({shop:'main',password:onlyOwner.MCP_OWNER_PASSWORD})
  });
  assert.equal((await worker.fetch(request,onlyOwner)).status,403);
});

test('scheduled housekeeping prunes only ephemeral OAuth/audit, not Etsy tokens or backups', async () => {
  const {maintenance} = await import('../worker.mjs');
  const deleted=[];
  const fake={
    DB:{prepare(sql){return {bind(...params){return {run:async()=>{deleted.push(sql);return {meta:{changes:0}};}}}}}}
  };
  const result=await maintenance(fake);
  assert.equal(result.ok,true);
  assert.equal(deleted.length,6);
  assert.ok(deleted.some(s=>s.includes('mcp_oauth_diagnostics')));
  assert.ok(deleted.some(s=>s.includes('mcp_refresh')));
  assert.ok(deleted.some(s=>s.includes('hub_audit')));
  assert.equal(deleted.some(s=>s.includes('hub_tokens')),false);
  assert.equal(deleted.some(s=>s.includes('hub_snapshots')),false);
  assert.equal(deleted.some(s=>s.includes('hub_clients')),false);
});


test('login works when Firefox/privacy browsers omit Origin using strict same-site CSRF', async () => {
  const rows=[];
  const db={prepare(sql){return {all:async()=>({results:[]}),bind(...args){return {first:async()=>null, run:async()=>{rows.push({sql, args});return {meta:{changes:1}};}}}}}};
  const browserEnv={...onlyOwner,DB:db,ETSY_CLIENT_ID:'test-id',ETSY_CLIENT_SECRET:'test-secret'};
  const page=await worker.fetch(req('/admin/connect'),browserEnv);
  assert.equal(page.status,200);
  const cookie=page.headers.get('set-cookie');
  assert.match(cookie,/HttpOnly; SameSite=Strict/);
  const nonce=(await page.text()).match(/name="_csrf" value="([^"]+)"/)?.[1];
  assert.ok(nonce?.length>=32);
  const form=new URLSearchParams({shop:'main',password:onlyOwner.MCP_OWNER_PASSWORD,_csrf:nonce});
  const request=new Request(url+'/admin/connect',{method:'POST',headers:{'cookie':cookie.split(';')[0],'content-type':'application/x-www-form-urlencoded','sec-fetch-site':'same-origin'},body:form.toString()});
  const response=await worker.fetch(request,browserEnv);
  assert.equal(response.status,200);
  assert.match(await response.text(),/href="https:\/\/www\.etsy\.com\/oauth\/connect\?/);
  assert.equal(rows.some(x=>x.sql.includes('INSERT INTO hub_oauth')),true);
  const denied=await worker.fetch(new Request(url+'/admin/connect',{method:'POST',headers:{'cookie':cookie.split(';')[0],'content-type':'application/x-www-form-urlencoded','sec-fetch-site':'cross-site'},body:form.toString()}),browserEnv);
  assert.equal(denied.status,403);
  const missing=await worker.fetch(new Request(url+'/admin/connect',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:form.toString()}),browserEnv);
  assert.equal(missing.status,403);
});


test('Etsy getShopByOwnerUserId returns one shop object, not a results collection', async () => {
  const {ownsEtsyShop} = await import('../worker.mjs');
  assert.equal(ownsEtsyShop({shop_id:23207964,user_id:123},'23207964'),true);
  assert.equal(ownsEtsyShop({shop_id:'33448161',user_id:456},33448161),true);
  assert.equal(ownsEtsyShop({shop_id:'33448161'},23207964),false);
  assert.equal(ownsEtsyShop({results:[{shop_id:23207964}]},23207964),false);
  assert.equal(ownsEtsyShop(null,23207964),false);
  assert.equal(ownsEtsyShop({},23207964),false);
});

test('shop setup shows connected main, separate actionable second shop, no redundant main form', async () => {
  const fixtureDB={prepare(sql){return {all:async()=>({results:[{alias:'main'}]})};}};
  const page=await worker.fetch(req('/admin/connect'),{...env,DB:fixtureDB});
  assert.equal(page.status,200);
  const body=await page.text();
  assert.match(body,/main <span class="status">Connected/);
  assert.match(body,/secondary <span class="pending">Not connected/);
  assert.match(body,/Connect secondary on Etsy/);
  assert.doesNotMatch(body,/Connect main on Etsy/);
  assert.match(body,/private window or separate browser/);
});
test('Etsy OAuth decline shows human-readable error', async () => {
  const err='error=access_denied&error_description=Seller%20app%20limit';
  const res=await worker.fetch(req('/admin/oauth/callback?'+err),env);
  assert.equal(res.status,400);
  assert.match(await res.text(),/Seller app limit/);
});

test('existing Etsy API app grants work for the second shop without separate app keys', async () => {
  const local={...onlyOwner,
    SHOPS_JSON:'{"main":{"shop_id":"23207964"},"second":{"shop_id":"33448161"}}',
    ETSY_CLIENT_ID:'older-approved-personal-app',
    ETSY_CLIENT_SECRET:'shared-key',
    ETSY_SECOND_CLIENT_ID:'SET_SECOND_ETSY_CLIENT_ID_HERE',
    ETSY_SECOND_CLIENT_SECRET:'SET_SECOND_ETSY_CLIENT_SECRET_HERE',
    DB:{prepare:()=>({all:async()=>({results:[{alias:'main'}]})})}
  };
  const resp=await worker.fetch(req('/admin/connect'),local);
  assert.equal(resp.status,200);
  const page=await resp.text();
  assert.match(page,/Connect second on Etsy/);
  assert.doesNotMatch(page,/Separate Etsy app needed/);
  assert.doesNotMatch(page,/SET_SECOND_ETSY_CLIENT/);
  assert.match(page,/main <span class="status">Connected/);
});


test('second shop OAuth redirects with the original shared Etsy app and its own state', async () => {
  const statements = [];
  const DB={prepare(sql){
    if(sql.trim()==='SELECT alias FROM hub_tokens')return {all:async()=>({results:[{alias:'main'}]})};
    return {bind(...params){return {
      first:async()=>null,
      run:async()=>{statements.push(sql);return {meta:{changes:1}}}
    }}};
  }};
  const e={...onlyOwner, DB,
    SHOPS_JSON:'{"main":{"shop_id":"23207964"},"second":{"shop_id":"33448161"}}',
    ETSY_CLIENT_ID:'approved-existing-keystring',
    ETSY_CLIENT_SECRET:'dummy-shared-secret',
    ETSY_SECOND_CLIENT_ID:'SET_SECOND_ETSY_CLIENT_ID_HERE',
    ETSY_SECOND_CLIENT_SECRET:'SET_SECOND_ETSY_CLIENT_SECRET_HERE'
  };
  const page=await worker.fetch(req('/admin/connect'),e);
  const csrf=(await page.text()).match(/name="_csrf" value="([^"]+)"/)?.[1];
  const cookie=page.headers.get('set-cookie').split(';')[0];
  const body=new URLSearchParams({shop:'second',password:onlyOwner.MCP_OWNER_PASSWORD,_csrf:csrf});
  const response=await worker.fetch(new Request(url+'/admin/connect',{
    method:'POST',headers:{'cookie':cookie,'content-type':'application/x-www-form-urlencoded'},
    body:body.toString()
  }),e);
  assert.equal(response.status,200);
  const pageBody=await response.text();
  const auth=new URL(pageBody.match(/href="([^"]+)"/)?.[1]?.replace(/&amp;/g,'&'));
  assert.equal(auth.host,'www.etsy.com');
  assert.equal(auth.pathname,'/oauth/connect');
  assert.equal(auth.searchParams.get('client_id'),'approved-existing-keystring');
  assert.equal(auth.searchParams.get('redirect_uri'),url+'/admin/oauth/callback');
  assert.ok(statements.some(q=>q.includes('INSERT INTO hub_oauth')));
});


test('Cloudflare Etsy fetch wrapper never binds native fetch to EtsyClient as receiver', async () => {
  const { cloudflareEtsyFetch } = await import('../worker.mjs');
  const oldFetch = globalThis.fetch;
  let invoked = false;
  try {
    globalThis.fetch = function(url, options) {
      assert.equal(this, undefined);
      assert.equal(url, 'https://api.etsy.com/v3/application/shops/23207964');
      assert.equal(options.method, 'GET');
      invoked = true;
      return Promise.resolve(new Response('{}',{status:200}));
    };
    const result = await cloudflareEtsyFetch.call({unintendedReceiver:'client'},
      'https://api.etsy.com/v3/application/shops/23207964',{method:'GET'});
    assert.equal(result.status,200);
    assert.equal(invoked,true);
  } finally {
    globalThis.fetch = oldFetch;
  }
});


test('ChatGPT OAuth metadata fetch uses Cloudflare-supported manual redirects and rejects metadata redirects',async()=>{
  const client='https://chatgpt.com/oauth/test-connector/client.json';
  const callback='https://chatgpt.com/connector/oauth/test-connector';
  const query=new URLSearchParams({client_id:client,redirect_uri:callback,response_type:'code',code_challenge_method:'S256',code_challenge:'a'.repeat(43),resource:url+'/mcp',scope:'etsy',state:'test-state'});
  const old=globalThis.fetch;
  const authEnv={MCP_OWNER_PASSWORD:'test-owner-secret-at-least-thirty-two-characters'};
  try{
    globalThis.fetch=async (target,options)=>{
      assert.equal(target,client);
      assert.equal(options.redirect,'manual');
      return new Response(JSON.stringify({client_id:client,client_name:'ChatGPT',redirect_uris:[callback]}),{status:200,headers:{'content-type':'application/json'}});
    };
    const response=await worker.fetch(new Request(url+'/oauth/authorize?'+query),authEnv);
    assert.equal(response.status,200);
    assert.match(await response.text(),/Connect Etsy Hub/);
    globalThis.fetch=async (_target,options)=>{
      assert.equal(options.redirect,'manual');
      return new Response(null,{status:302,headers:{location:'https://evil.example/client.json'}});
    };
    const rejected=await worker.fetch(new Request(url+'/oauth/authorize?'+query),authEnv);
    assert.equal(rejected.status,400);
    assert.equal((await rejected.json()).error,'unauthorized_client');
  }finally{globalThis.fetch=old;}
});

test('ChatGPT and Claude can independently authorize, exchange and rotate grants despite legacy singleton lock', async()=>{
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync } = await import('node:fs');
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url),'utf8'));
  db.exec(readFileSync(new URL('../migrations/0003_mcp_oauth_diagnostics.sql', import.meta.url),'utf8'));
  const dbAdapter={prepare(sql){return {bind(...args){return {
    first:async()=>db.prepare(sql).get(...args),
    run:async()=>({meta:{changes:Number(db.prepare(sql).run(...args).changes)}})
  }}}}};
  const clients=[
    ['https://chatgpt.com/oauth/test-connector/client.json','https://chatgpt.com/connector/oauth/test-connector','ChatGPT'],
    ['https://claude.ai/oauth/mcp-oauth-client-metadata','https://claude.ai/api/mcp/auth_callback','Claude']
  ];
  db.prepare('INSERT INTO mcp_lock(id,client_id,at) VALUES(1,?,?)').run(clients[0][0],Date.now());
  const authEnv={...env,DB:dbAdapter,MCP_OWNER_PASSWORD:owner,ENABLE_WRITES:'true'};
  const resource=url+'/mcp';
  const verifier='z'.repeat(43);
  const challenge=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))).toString('base64url');
  const grants=[];
  const old=globalThis.fetch;
  const post=(path,params)=>worker.fetch(new Request(url+path,{method:'POST',body:new URLSearchParams(params)}),authEnv);
  try{
    globalThis.fetch=async (target,options)=>{
      const c=clients.find(c=>c[0]===target);
      assert.ok(c);assert.equal(options.redirect,'manual');
      return Response.json({client_id:c[0],client_name:c[2],redirect_uris:[c[1]],token_endpoint_auth_method:'none'});
    };
    for(const [client,callback] of clients){
      const q={client_id:client,redirect_uri:callback,response_type:'code',code_challenge_method:'S256',code_challenge:challenge,resource,scope:'etsy',state:'test-state'};
      const login=await worker.fetch(new Request(url+'/oauth/authorize?'+new URLSearchParams(q)),authEnv);
      assert.equal(login.status,200);
      const wrong=await post('/oauth/authorize',{...q,password:'wrong'});
      assert.equal(wrong.status,401);
      const consent=await post('/oauth/authorize',{...q,password:owner});
      const isClaude=client.startsWith('https://claude.ai/');
      assert.equal(consent.status,isClaude?200:302);
      let callbackUrl;
      if(isClaude){const page=await consent.text();assert.match(page,/Etsy Hub access approved/);assert.match(page,/Continue to Claude/);assert.equal(consent.headers.get('referrer-policy'),'no-referrer');callbackUrl=page.match(/href="([^"]+)"/)[1].replaceAll('&amp;','&');}else{callbackUrl=consent.headers.get('location');}
      const redirect=new URL(callbackUrl);
      assert.equal(redirect.origin+redirect.pathname,callback);
      assert.equal(redirect.searchParams.get('state'),'test-state');
      const code=redirect.searchParams.get('code');
      const params={grant_type:'authorization_code',client_id:client,redirect_uri:callback,code,code_verifier:verifier,resource};
      const other=clients.find(c=>c[0]!==client)[0];
      assert.equal((await post('/oauth/token',{...params,client_id:other})).status,400);
      assert.equal((await post('/oauth/token',{...params,code_verifier:'x'.repeat(43)})).status,400);
      const exchanged=await post('/oauth/token',params);
      assert.equal(exchanged.status,200);
      const grant=await exchanged.json();
      assert.equal((await post('/oauth/token',params)).status,400);
      const tools=await worker.fetch(req('/mcp',{jsonrpc:'2.0',id:7,method:'tools/list'},grant.access_token),authEnv);
      assert.equal(tools.status,200);
      const definitions=(await tools.json()).result.tools;
      assert.ok(!definitions.find(t=>t.name==='etsy_image_upload').inputSchema.properties.file_path);
      grants.push({client,grant});
    }
    for(const {client,grant} of grants){
      const params={grant_type:'refresh_token',client_id:client,refresh_token:grant.refresh_token,resource};
      const other=clients.find(c=>c[0]!==client)[0];
      assert.equal((await post('/oauth/token',{...params,client_id:other})).status,400);
      assert.equal((await post('/oauth/token',params)).status,200);
      assert.equal((await post('/oauth/token',params)).status,400);
    }
    const evil=await worker.fetch(new Request(url+'/oauth/authorize?'+new URLSearchParams({client_id:clients[1][0],redirect_uri:'https://evil.example/callback',response_type:'code',code_challenge_method:'S256',code_challenge:challenge,resource,scope:'etsy'})),authEnv);
    assert.equal(evil.status,400);
    const notification=await worker.fetch(req('/mcp',{jsonrpc:'2.0',method:'notifications/initialized'},grants[0].grant.access_token),authEnv);
    assert.equal(notification.status,202);
    const unauthenticated=await worker.fetch(req('/mcp',undefined,''),authEnv);
    assert.equal(unauthenticated.status,401);
    const sse=await worker.fetch(req('/mcp',undefined,grants[0].grant.access_token),authEnv);
    assert.equal(sse.status,405);
    const diagnostics=db.prepare('SELECT client_kind,stage,status FROM mcp_oauth_diagnostics').all();
    assert.ok(diagnostics.some(x=>x.client_kind==='Claude'&&x.stage==='code_exchanged'&&x.status===200));
    assert.ok(diagnostics.some(x=>x.client_kind==='Claude'&&x.stage==='token_received'));
    assert.ok(diagnostics.some(x=>x.stage==='pkce_mismatch'));
    assert.ok(diagnostics.some(x=>x.stage==='client_mismatch'));
    assert.ok(!JSON.stringify(diagnostics).includes(verifier));
  }finally{globalThis.fetch=old;db.close();}
});
