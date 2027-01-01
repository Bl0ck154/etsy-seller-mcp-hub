import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.mjs';

const origin='https://hub.example';
const env0={SHOPS_JSON:'{"main":{"shop_id":"12345678"},"second":{"shop_id":"87654321"}}',ENABLE_WRITES:'true',ETSY_CLIENT_ID:'id',ETSY_CLIENT_SECRET:'secret',MCP_OWNER_PASSWORD:'this-is-a-test-owner-password-very-long-not-production'};
// Minimal D1 stand-in: one sealed Etsy token per shop, everything else accepted.
async function makeEnv(extra={}){
  const env={...env0,...extra};
  const raw=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('etsy-api-hub:token-encryption:v1:'+env.MCP_OWNER_PASSWORD));
  const key=await crypto.subtle.importKey('raw',raw,'AES-GCM',false,['encrypt']);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const ct=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,new TextEncoder().encode(JSON.stringify({access_token:'tok',refresh_token:'r',expires_at:Date.now()+3600000})));
  const u=b=>Buffer.from(b).toString('base64url');
  const sealed='v1.'+u(iv)+'.'+u(ct);
  env.DB={prepare:sql=>({bind:()=>({first:async()=>sql.includes('hub_tokens')?{sealed,lease_until:0}:null,run:async()=>({meta:{changes:1}}),all:async()=>({results:[]})})})};
  return env;
}
const call=async(env,name,args)=>{const r=await worker.fetch(new Request(origin+'/mcp',{method:'POST',headers:{authorization:'Bearer '+env.MCP_OWNER_PASSWORD,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),env);return (await r.json()).result;};
const put=(env,url,bytes)=>worker.fetch(new Request(url,{method:'PUT',body:bytes}),env);
const jpg=new Uint8Array([0xff,0xd8,0xff,0xe0,1,2,3,4,5,6,7,8]);
const mp4=new Uint8Array([0,0,0,24,...Buffer.from('ftypisom'),0,0,0,0]);
async function withEtsy(fn,responder=()=>({ok:1})){
  const saved=globalThis.fetch,calls=[];
  globalThis.fetch=async(u,init={})=>{const url=new URL(u);calls.push({path:url.pathname,method:init.method||'GET',body:init.body});return Response.json(responder(url,init));};
  try{await fn(calls);}finally{globalThis.fetch=saved;}
}
test('upload link sends image and video bytes to the bound listing only',async()=>{
  const env=await makeEnv();
  await withEtsy(async calls=>{
    const link=(await call(env,'etsy_upload_link',{listing_id:'555',shop:'second'})).structuredContent;
    assert.equal(link.listing_id,'555');
    let r=await put(env,link.upload_url+'?kind=image&rank=3&alt=Hello%20there',jpg);
    assert.equal(r.status,200);
    const img=calls.find(c=>c.method==='POST');
    assert.equal(img.path,'/v3/application/shops/87654321/listings/555/images');
    assert.equal(img.body.get('rank'),'3');assert.equal(img.body.get('alt_text'),'Hello there');
    assert.deepEqual(new Uint8Array(await img.body.get('image').arrayBuffer()),jpg);
    r=await put(env,link.upload_url+'?kind=video&name=clip.mp4',mp4);
    assert.equal(r.status,200);
    const vid=calls.filter(c=>c.method==='POST')[1];
    assert.equal(vid.path,'/v3/application/shops/87654321/listings/555/videos');
    assert.equal(vid.body.get('name'),'clip.mp4');
  });
});
test('upload link rejects forged tokens, access tokens, wrong content, bad rank and disabled writes',async()=>{
  const env=await makeEnv();
  await withEtsy(async calls=>{
    const {upload_url}=(await call(env,'etsy_upload_link',{listing_id:'555'})).structuredContent;
    const [v,b]=new URL(upload_url).pathname.split('/')[2].split('.');
    const claims=JSON.parse(Buffer.from(b,'base64url'));claims.listing_id='999';
    const forged=origin+'/upload/'+v+'.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.'+upload_url.split('.').pop();
    assert.equal((await put(env,forged,jpg)).status,401);
    assert.equal((await put(env,origin+'/upload/'+env.MCP_OWNER_PASSWORD,jpg)).status,401);
    assert.equal((await put(env,upload_url+'?kind=video',jpg)).status,415);
    assert.equal((await put(env,upload_url+'?kind=toString',jpg)).status,400);
    assert.equal((await put(env,upload_url+'?rank=21',jpg)).status,400);
    assert.equal((await put(env,upload_url,new Uint8Array())).status,400);
    assert.equal((await put({...env,ENABLE_WRITES:'false'},upload_url,jpg)).status,403);
    assert.equal((await worker.fetch(new Request(upload_url),env)).status,405);
    // An upload link must not open the MCP endpoint.
    const r=await worker.fetch(new Request(origin+'/mcp',{method:'POST',headers:{authorization:'Bearer '+upload_url.split('/upload/')[1]},body:'{}'}),env);
    assert.equal(r.status,401);
    assert.equal(calls.length,0);
  });
});
test('upload link expires',async()=>{
  const env=await makeEnv();
  await withEtsy(async()=>{
    const {upload_url}=(await call(env,'etsy_upload_link',{listing_id:'555'})).structuredContent;
    const real=Date.now;Date.now=()=>real()+31*60000;
    try{assert.equal((await put(env,upload_url,jpg)).status,401);}finally{Date.now=real;}
  });
});
test('personalization_set works on the edge and keeps existing add-on prices',async()=>{
  const env=await makeEnv();
  const existing={question_id:7,question_text:'Add song',question_type:'text_input',required:false,max_allowed_characters:100,add_on_price:{amount:1900,divisor:100,currency_code:'USD'}};
  await withEtsy(async calls=>{
    const r=await call(env,'etsy_personalization_set',{listing_id:'555',questions:[{question_id:7,question_text:'Add song',question_type:'text_input',required:false,max_allowed_characters:100}]});
    assert.notEqual(r.isError,true,r.content[0].text);
    const sent=JSON.parse(calls.find(c=>c.method==='POST').body);
    assert.equal(sent.personalization_questions[0].add_on_price,19);
  },url=>url.pathname.endsWith('/personalization')?{personalization_questions:[existing]}:{});
});
