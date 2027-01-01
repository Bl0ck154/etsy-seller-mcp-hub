import { EtsyHub } from '../src/hub.mjs';
import { EtsyClient } from '../src/client.mjs';
import { EtsyMcpAdapter } from '../src/mcp-adapter.mjs';
import { ETSY_MCP_TOOLS } from '../src/mcp-tools.mjs';
import { buildGptOpenApi, gptRead, gptWrite } from '../src/gpt-adapter.mjs';
import { listServiceClients, createServiceClient, revokeServiceClient, authenticateServiceClient, requireServiceAccess } from './client-access.mjs';

const enc = new TextEncoder();
const dec = new TextDecoder();
const noStore = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const b64 = bytes => { const b = new Uint8Array(bytes); let out = ''; for (let i=0;i<b.length;i+=8192) out += String.fromCharCode(...b.subarray(i,i+8192)); return btoa(out).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64 = s => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - String(s).length % 4) % 4)), c => c.charCodeAt(0));
const random = n => b64(crypto.getRandomValues(new Uint8Array(n)));
const escapeAttr = s => String(s).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const now = () => Date.now();
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { ...noStore, 'content-type': 'application/json; charset=utf-8', ...headers } });
const html = (body, status = 200) => new Response(body, { status, headers: { ...noStore, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; form-action 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'", 'referrer-policy': 'no-referrer' } });
const redirect = url => new Response(null, { status: 302, headers: { location: url, ...noStore } });
const hash = async value => b64(await crypto.subtle.digest('SHA-256', enc.encode(value)));
const same = async (a, b) => {
  const x = await crypto.subtle.digest('SHA-256', enc.encode(String(a)));
  const y = await crypto.subtle.digest('SHA-256', enc.encode(String(b)));
  return new Uint8Array(x).every((v, i) => v === new Uint8Array(y)[i]);
};
const getBody = async (req, max = 6 * 1024 * 1024) => {
  if (Number(req.headers.get('content-length') || 0) > max) throw fail('BODY_TOO_LARGE', 413);
  const txt = await req.text();
  if (enc.encode(txt).byteLength > max) throw fail('BODY_TOO_LARGE', 413);
  try { return txt ? JSON.parse(txt) : {}; } catch { throw fail('INVALID_JSON'); }
};
const scope = 'etsy';
const scopes = ['listings_r','listings_w','listings_d','transactions_r','transactions_w','shops_r','shops_w','profile_r','profile_w','address_r','address_w','email_r'];
const readShops = env => {
  let shops;
  try { shops = JSON.parse(env.SHOPS_JSON || '{}'); } catch { throw fail('INVALID_SHOPS_CONFIG', 503); }
  if (!shops || Array.isArray(shops) || typeof shops !== 'object') throw fail('INVALID_SHOPS_CONFIG', 503);
  for (const [alias, cfg] of Object.entries(shops)) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(alias) || !/^[0-9]+$/.test(String(cfg?.shop_id || ''))) throw fail('INVALID_SHOPS_CONFIG', 503);
  }
  return shops;
};
// One previously-approved Etsy app key can authorize multiple sellers by OAuth.
// Shop ownership is verified per OAuth callback; shops have independent tokens.
const appFor = (env, alias) => {
  const apps = JSON.parse(env.ETSY_APPS_JSON || '{}');
  const credentials = apps[alias] || { client_id: env.ETSY_CLIENT_ID, secret: env.ETSY_CLIENT_SECRET };
  if (!credentials.client_id || !credentials.secret) throw fail('ETSY_APP_NOT_CONFIGURED', 503);
  return credentials;
};
const aesKey = async env => {
  const secret = env.TOKEN_ENCRYPTION_KEY || env.MCP_OWNER_PASSWORD;
  if (!secret || secret.length < 32) throw fail('OWNER_PASSWORD_NOT_CONFIGURED', 503);
  // Domain-separated keys. Rotating OWNER password without re-encryption invalidates stored credentials.
  const raw = await crypto.subtle.digest('SHA-256', enc.encode('etsy-api-hub:token-encryption:v1:' + secret));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt','decrypt']);
};
async function seal(env, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), enc.encode(JSON.stringify(obj)));
  return 'v1.' + b64(iv) + '.' + b64(ciphertext);
}
async function unseal(env, value) {
  const [version, iv, ciphertext] = String(value).split('.');
  if (version !== 'v1' || !iv || !ciphertext) throw fail('INVALID_STORED_SECRET', 503);
  return JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await aesKey(env), unb64(ciphertext))));
}
class EdgeTokenStore {
  constructor(env, alias) { this.env = env; this.alias = alias; }
  async row() { return this.env.DB.prepare('SELECT sealed,lease_until FROM hub_tokens WHERE alias=?').bind(this.alias).first(); }
  async read() {
    const row = await this.row();
    if (!row) throw fail('SHOP_NOT_CONNECTED: ' + this.alias, 503);
    return unseal(this.env, row.sealed);
  }
  async apiKeyHeader() { const d = appFor(this.env, this.alias); return d.client_id + ':' + d.secret; }
  async accessToken() {
    const current = await this.read();
    return Number(current.expires_at || 0) > now() + 60000 ? current.access_token : this.refresh(current.access_token);
  }
  async refresh(stale) {
    const id = crypto.randomUUID();
    const db = this.env.DB;
    const deadline = now() + 15000;
    while (now() < deadline) {
      const current = await this.read();
      if (stale && current.access_token !== stale) return current.access_token;
      const take = await db.prepare('UPDATE hub_tokens SET lease_owner=?,lease_until=? WHERE alias=? AND lease_until<?').bind(id, now() + 120000, this.alias, now()).run();
      if (!take.meta.changes) { await new Promise(resolve => setTimeout(resolve, 300)); continue; }
      try {
        const fresh = await this.read();
        if (stale && fresh.access_token !== stale) return fresh.access_token;
        const app = appFor(this.env, this.alias);
        const res = await fetch('https://api.etsy.com/v3/public/oauth/token', {
          method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-api-key': app.client_id + ':' + app.secret },
          body: new URLSearchParams({ grant_type: 'refresh_token', client_id: app.client_id, client_secret: app.secret, refresh_token: fresh.refresh_token }),
          signal: AbortSignal.timeout(20000)
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.access_token || !body.refresh_token) throw fail('ETSY_REFRESH_FAILED_' + res.status, 503);
        const next = { ...fresh, ...body, expires_at: now() + Number(body.expires_in || 3600) * 1000 };
        const saved = await db.prepare('UPDATE hub_tokens SET sealed=?,lease_owner=NULL,lease_until=0,updated_at=? WHERE alias=? AND lease_owner=?').bind(await seal(this.env, next), now(), this.alias, id).run();
        if (!saved.meta.changes) throw fail('REFRESH_LEASE_LOST', 503);
        return next.access_token;
      } finally {
        await db.prepare('UPDATE hub_tokens SET lease_owner=NULL,lease_until=0 WHERE alias=? AND lease_owner=?').bind(this.alias, id).run();
      }
    }
    throw fail('TOKEN_REFRESH_BUSY', 503);
  }
}
// Cloudflare global fetch is sensitive to the call receiver. Do not pass it as a bare method reference.
export const cloudflareEtsyFetch = (...args) => fetch(...args);
export class EdgeHub extends EtsyHub {
  constructor(env) {
    const shops = readShops(env);
    super({ shops, default_shop: Object.keys(shops)[0] || 'main', audit_file: null, server: { host: 'cloudflare', port: 443, auth_token_file: null } });
    this.env = env;
  }
  client(alias) {
    const shop = this.shop(alias);
    if (!this.clients.has(shop.alias)) this.clients.set(shop.alias, new EtsyClient({ tokenStore: new EdgeTokenStore(this.env, shop.alias), fetchImpl: cloudflareEtsyFetch }));
    return this.clients.get(shop.alias);
  }
  async audit({ shop, method, apiPath, status, operation, ok }) {
    await this.env.DB.prepare('INSERT INTO hub_audit (at,alias,method,path,status,operation,ok) VALUES (?,?,?,?,?,?,?)').bind(now(), shop.alias, method, apiPath, status ?? null, operation || null, ok ? 1 : 0).run();
  }
  async snapshotListing(listingId, { shop = null } = {}) {
    const cfg = this.shop(shop);
    const id = String(listingId);
    const [listing, inventory, personalization] = await Promise.all([
      this.getListing(id, { shop: cfg.alias }),
      this.request({ shop: cfg.alias, apiPath: '/application/listings/' + id + '/inventory' }),
      this.request({ shop: cfg.alias, apiPath: '/application/listings/' + id + '/personalization' })
    ]);
    const snapshot = { at: new Date().toISOString(), shop: cfg.alias, listing_id: id, listing: listing.data, inventory: inventory.data, personalization: personalization.data };
    const payload = await seal(this.env, snapshot);
    if (payload.length > 1200000) throw fail('SNAPSHOT_TOO_LARGE_NO_MUTATION', 413);
    const key = crypto.randomUUID();
    await this.env.DB.prepare('INSERT INTO hub_snapshots(id,alias,listing_id,at,sealed) VALUES(?,?,?,?,?)').bind(key, cfg.alias, id, now(), payload).run();
    // setPersonalization() reads data.snapshot to preserve existing add-on prices.
    return { data: { file: 'd1://hub_snapshots/' + key, snapshot } };
  }
  async saveDeletedMedia(record) {
    await this.env.DB.prepare('INSERT OR REPLACE INTO hub_deleted_media(alias,listing_id,kind,media_id,at,record) VALUES(?,?,?,?,?,?)')
      .bind(record.shop, record.listing_id, record.kind, record.media_id, now(), JSON.stringify(record)).run();
  }
  async findDeletedMedia(alias, listingId, kind, mediaId) {
    const row = await this.env.DB.prepare('SELECT record FROM hub_deleted_media WHERE alias=? AND listing_id=? AND kind=? AND media_id=?').bind(alias, listingId, kind, mediaId).first();
    return row ? JSON.parse(row.record) : null;
  }
  async listDeletedMedia({ shop = null, listingId = null, limit = 25 } = {}) {
    const rows = await this.env.DB.prepare('SELECT record FROM hub_deleted_media WHERE alias=? AND (? IS NULL OR listing_id=?) ORDER BY at DESC LIMIT ?')
      .bind(this.shop(shop).alias, listingId, listingId, Math.min(Number(limit) || 25, 100)).all();
    return { data: { results: (rows.results || []).map(row => JSON.parse(row.record)) } };
  }
}
async function hmacKey(env) {
  const secret = env.MCP_SIGNING_KEY || env.MCP_OWNER_PASSWORD;
  if (!secret || secret.length < 32) throw fail('OWNER_PASSWORD_NOT_CONFIGURED', 503);
  const raw = await crypto.subtle.digest('SHA-256', enc.encode('etsy-api-hub:mcp-signing:v1:' + secret));
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
async function sign(env, obj) {
  const body = b64(enc.encode(JSON.stringify(obj)));
  const mac = b64(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(body)));
  return 'v1.' + body + '.' + mac;
}
async function verify(env, token, typ, resource) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const mac = b64(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(parts[1])));
  if (!(await same(mac, parts[2]))) return null;
  try {
    const obj = JSON.parse(dec.decode(unb64(parts[1])));
    return obj.typ === typ && obj.aud === resource && obj.sub === 'owner' && obj.exp > now() / 1000 && obj.iat <= now()/1000+60 ? obj : null;
  } catch { return null; }
}
async function issue(env, client, resource) {
  const at = Math.floor(now() / 1000);
  const refreshId = random(24);
  const core = { sub: 'owner', client_id: client, aud: resource, scope, iat: at };
  await env.DB.prepare('INSERT INTO mcp_refresh (jti,client_id,expires) VALUES (?,?,?)').bind(await hash(refreshId), client, (at + 86400*30)*1000).run();
  return {
    access_token: await sign(env, { ...core, typ: 'access', exp: at + 3600 }),
    refresh_token: await sign(env, { ...core, typ: 'refresh', jti: refreshId, exp: at + 86400*30 }),
    token_type: 'Bearer', expires_in: 3600, scope
  };
}
const authBearer = async (req, env) => {
  const got = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const owner = env.ADMIN_BEARER || env.MCP_OWNER_PASSWORD;
  return Boolean(owner && owner.length >= 32 && await same(got, owner));
};
async function authorized(req, env, resource) {
  if (await authBearer(req, env)) return true;
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  return Boolean(token && (env.MCP_SIGNING_KEY || env.MCP_OWNER_PASSWORD) && await verify(env, token, 'access', resource));
}
const MCP_READ_ONLY_TOOLS = new Set(["etsy_capabilities","etsy_shops","etsy_openapi_ping","etsy_shop_get","etsy_shop_search","etsy_shop_by_owner","etsy_listings_list","etsy_listing_get","etsy_listings_batch_get","etsy_listings_batch_inventory","etsy_listings_batch_shipping","etsy_listing_product_get","etsy_listing_offering_get","etsy_orders_list","etsy_order_get","etsy_transactions_list","etsy_transaction_get","etsy_reviews_list","etsy_payments_get","etsy_payment_by_receipt","etsy_ledger_entries","etsy_ledger_entry_get","etsy_payments_by_ledger_entries","etsy_personalization_get","etsy_inventory_get","etsy_images_list","etsy_image_get","etsy_deleted_media_list","etsy_videos_list","etsy_video_get","etsy_files_list","etsy_file_get","etsy_listing_properties_get","etsy_listing_translation_get","etsy_variation_images_get","etsy_shipping_profiles_list","etsy_shipping_profile_get","etsy_processing_profiles_list","etsy_processing_profile_get","etsy_return_policies_list","etsy_return_policy_get","etsy_sections_list","etsy_section_get","etsy_taxonomy_get","etsy_production_partners","etsy_holiday_preferences_list","etsy_shipping_carriers","etsy_user_me","etsy_user_get","etsy_user_addresses_list","etsy_user_address_get","etsy_request_read"]);
const mcpWrite = name => !MCP_READ_ONLY_TOOLS.has(name);
// Files do not fit into MCP tool arguments. This tool returns a short-lived signed URL,
// bound to one listing of one shop, that accepts raw bytes and forwards them to Etsy.
const UPLOAD_TTL = 1800;
const UPLOAD_LIMITS = { image: 20 * 1024 * 1024, video: 60 * 1024 * 1024, file: 20 * 1024 * 1024 };
const UPLOAD_LINK_TOOL = {
  name: 'etsy_upload_link',
  title: 'Get direct upload link',
  description: 'Use this for any image, video or digital file stored on disk instead of base64. Returns a URL valid for 30 minutes and bound to one listing. Send each file with: curl -T FILE "URL?kind=image&rank=1&alt=TEXT" (kind: image, video or file; optional: name, rank, alt, overwrite=true, multi=true for a second video). Several files can use the same URL.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    listing_id: { type: 'string', pattern: '^[0-9]+$', description: 'Etsy listing ID.' },
    shop: { type: 'string', minLength: 1, maxLength: 80, description: 'Configured Etsy Hub shop alias. Omit to use the default shop.' }
  }, required: ['listing_id'] },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
};
export function sniffUpload(bytes) {
  const ascii = (from, to) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png';
  if (ascii(0, 4) === 'GIF8') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(4, 8) === 'ftyp') return ascii(8, 10) === 'qt' ? 'video/quicktime' : 'video/mp4';
  return null;
}
async function uploadLink(env, origin, args) {
  const listing = String(args.listing_id || '');
  if (!/^[0-9]+$/.test(listing)) throw fail('listing_id must be numeric');
  const shop = new EdgeHub(env).shop(args.shop || null).alias;
  const at = Math.floor(now() / 1000);
  const token = await sign(env, { typ: 'upload', sub: 'owner', aud: origin + '/upload', shop, listing_id: listing, iat: at, exp: at + UPLOAD_TTL });
  const url = origin + '/upload/' + token;
  return { upload_url: url, shop, listing_id: listing, expires_in_seconds: UPLOAD_TTL,
    examples: ['curl -T photo.jpg "' + url + '?kind=image&rank=1&alt=Short%20description"', 'curl -T clip.mp4 "' + url + '?kind=video"'] };
}
async function receiveUpload(req, env, url) {
  const claims = await verify(env, url.pathname.slice('/upload/'.length).split('/')[0], 'upload', url.origin + '/upload');
  if (!claims) return json({ ok: false, error: 'invalid_or_expired_upload_link' }, 401);
  if (env.ENABLE_WRITES !== 'true') return json({ ok: false, error: 'writes_disabled' }, 403);
  const q = url.searchParams, kind = q.get('kind') || 'image', limit = UPLOAD_LIMITS[kind];
  if (!Object.hasOwn(UPLOAD_LIMITS, kind)) return json({ ok: false, error: 'kind must be image, video or file' }, 400);
  if (Number(req.headers.get('content-length') || 0) > limit) return json({ ok: false, error: 'file_too_large', max_bytes: limit }, 413);
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (!bytes.length) return json({ ok: false, error: 'empty_file' }, 400);
  if (bytes.length > limit) return json({ ok: false, error: 'file_too_large', max_bytes: limit }, 413);
  const mime = sniffUpload(bytes);
  if (kind !== 'file' && !mime?.startsWith(kind + '/')) return json({ ok: false, error: 'content_is_not_' + kind }, 415);
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/quicktime': 'mov' }[mime];
  const name = (q.get('name') || (ext ? kind + '.' + ext : 'file.bin')).replace(/[^\w. -]/g, '_').slice(0, 120);
  const rank = q.get('rank') ? Number(q.get('rank')) : undefined;
  if (rank !== undefined && !(Number.isInteger(rank) && rank >= 1 && rank <= 20)) return json({ ok: false, error: 'rank must be 1-20' }, 400);
  const file = { bytes, name, mime_type: mime || 'application/octet-stream' };
  const hub = new EdgeHub(env), shop = claims.shop, id = claims.listing_id;
  const result = kind === 'image' ? await hub.uploadImageData(id, file, { shop, rank, altText: q.get('alt')?.slice(0, 500), overwrite: q.get('overwrite') === 'true' ? true : undefined })
    : kind === 'video' ? await hub.uploadVideo(id, file, { shop, name, isMultiVideo: q.get('multi') === 'true' ? true : undefined })
    : await hub.uploadFile(id, file, { shop, name, rank });
  return json({ ok: true, kind, bytes: bytes.length, data: result.data });
}
const edgeTools = [...ETSY_MCP_TOOLS, UPLOAD_LINK_TOOL].map(tool => {
  if (tool.name !== 'etsy_image_upload') return tool;
  const { file_path, ...properties } = tool.inputSchema.properties;
  return { ...tool, description: 'Upload small base64 bytes or associate an existing Etsy image ID. For files on disk use etsy_upload_link. Supports rank, overwrite and alt text.', inputSchema: { ...tool.inputSchema, properties } };
});
// Record only fixed diagnostic labels, never OAuth codes, tokens, state, IPs or passwords.
async function oauthAudit(env, client, stage, status) {
  const kind = client === 'https://claude.ai/oauth/mcp-oauth-client-metadata' ? 'Claude' : /^https:\/\/chatgpt\.com\/oauth\//.test(client || '') ? 'ChatGPT' : client ? 'other' : 'missing';
  try {
    await env.DB.prepare('INSERT INTO mcp_oauth_diagnostics(at,client_kind,stage,status) VALUES(?,?,?,?)').bind(now(),kind,stage,status).run();
  } catch {}
}
async function oauth(req, env, url) {
  const origin = url.origin, resource = origin + '/mcp', path = url.pathname;
  if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') return json({ resource, authorization_servers: [origin], scopes_supported: [scope], bearer_methods_supported: ['header'] });
  if (path === '/.well-known/oauth-authorization-server' || path === '/.well-known/openid-configuration') return json({ issuer: origin, authorization_endpoint: origin + '/oauth/authorize', token_endpoint: origin + '/oauth/token', response_types_supported: ['code'], grant_types_supported: ['authorization_code','refresh_token'], token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'], scopes_supported: [scope], client_id_metadata_document_supported: true });
  if (path === '/oauth/authorize' && ['GET','POST'].includes(req.method)) {
    if (!env.MCP_OWNER_PASSWORD || env.MCP_OWNER_PASSWORD.length < 32) return json({ error: 'mcp_not_configured' }, 503);
    const q = req.method === 'GET' ? url.searchParams : new URLSearchParams(await req.text());
    const client = q.get('client_id') || '', target = q.get('redirect_uri') || '', challenge = q.get('code_challenge') || '', state = q.get('state') || '';
    let c, r;
    try { c = new URL(client); r = new URL(target); } catch { return json({ error: 'invalid_client' }, 400); }
    // Trust published client identities, not one permanently locked connector.
    // Restrict metadata fetches to these official endpoints to prevent SSRF.
    const chatgpt = c.origin === 'https://chatgpt.com' && /^\/oauth\/[^/]+\/client\.json$/.test(c.pathname) && r.origin === c.origin && r.pathname.startsWith('/connector/oauth/');
    const claude = client === 'https://claude.ai/oauth/mcp-oauth-client-metadata' && target === 'https://claude.ai/api/mcp/auth_callback';
    if ((!chatgpt && !claude) || c.username || c.password || c.search || c.hash || r.username || r.password || r.hash || q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || q.get('resource') !== resource || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || (q.get('scope') || scope) !== scope) return json({ error: 'invalid_request' }, 400);
    // Workers fetch does not support redirect:'error'; manual rejects redirects without following them.
    const metaReq = await fetch(client, { signal: AbortSignal.timeout(5000), redirect: 'manual' }).catch(() => null);
    const meta = metaReq?.ok ? await metaReq.json().catch(() => null) : null;
    if (!meta || meta.client_id !== client || !Array.isArray(meta.redirect_uris) || !meta.redirect_uris.includes(target) || (meta.token_endpoint_auth_method && meta.token_endpoint_auth_method !== 'none')) return json({ error: 'unauthorized_client' }, 400);
    if (req.method === 'GET') return html('<!doctype html><html><head><meta charset="utf-8"><title>Etsy Hub Owner Login</title></head><body><h2>Connect Etsy Hub</h2><form method="post"><input type="hidden" name="client_id" value="' + escapeAttr(client) + '"><input type="hidden" name="redirect_uri" value="' + escapeAttr(target) + '"><input type="hidden" name="code_challenge" value="' + challenge + '"><input type="hidden" name="code_challenge_method" value="S256"><input type="hidden" name="response_type" value="code"><input type="hidden" name="resource" value="' + resource + '"><input type="hidden" name="state" value="' + escapeAttr(state) + '"><label>Owner password <input type="password" name="password" autocomplete="current-password" required></label><button type="submit">Connect</button></form></body></html>');
    const ip = req.headers.get('cf-connecting-ip') || 'unknown';
    const attempts = await env.DB.prepare('SELECT count,until FROM mcp_failures WHERE ip=?').bind(ip).first();
    if (attempts && attempts.count >= 5 && attempts.until > now()) return json({ error: 'too_many_attempts' }, 429);
    if (!(await same(q.get('password') || '', env.MCP_OWNER_PASSWORD))) {
      await env.DB.prepare('INSERT INTO mcp_failures(ip,count,until) VALUES(?,1,?) ON CONFLICT(ip) DO UPDATE SET count=CASE WHEN until<? THEN 1 ELSE count+1 END, until=?').bind(ip, now()+900000, now(), now()+900000).run();
      return html('<p>Incorrect password.</p>',401);
    }
    await env.DB.prepare('DELETE FROM mcp_failures WHERE ip=?').bind(ip).run();
    const code = random(32);
    await env.DB.prepare('INSERT INTO mcp_codes(code,client_id,redirect_uri,challenge,resource,expires) VALUES(?,?,?,?,?,?)').bind(await hash(code), client, target, challenge, resource, now()+300000).run();
    const targetUrl = new URL(target); targetUrl.searchParams.set('code',code); if(state) targetUrl.searchParams.set('state',state);
    // Claude can repeat a form POST instead of following the OAuth redirect. Show an explicit callback link for Claude only.
    if (claude) {
      await oauthAudit(env,client,'code_issued',200);
      return html('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Etsy Hub access approved</title></head><body style="font:16px system-ui;max-width:440px;margin:12vh auto;padding:24px"><h2>Etsy Hub access approved</h2><p>Your password was accepted. Finish connecting this account in Claude.</p><p><a href="'+escapeAttr(targetUrl.toString())+'" style="display:inline-block;background:#222;color:white;padding:12px 20px;border-radius:8px;text-decoration:none">Continue to Claude</a></p><p>This authorization code expires in 5 minutes.</p></body></html>');
    }
    await oauthAudit(env,client,'code_issued',302);
    return redirect(targetUrl.toString());
  }
  if (path === '/oauth/token' && req.method === 'POST') {
    if (!env.MCP_SIGNING_KEY && !env.MCP_OWNER_PASSWORD) return json({ error: 'mcp_not_configured' }, 503);
    const q = new URLSearchParams(await req.text());
    const client = q.get('client_id') || '';
    const result = async (stage, value, status=200) => {
      await oauthAudit(env,client,stage,status);
      return json(value,status);
    };
    await oauthAudit(env,client,'token_received',0);
    if (!client) return result('missing_client',{ error: 'invalid_client' },401);
    if (q.get('grant_type') === 'authorization_code') {
      const codeHash = await hash(q.get('code') || '');
      const verifier = q.get('code_verifier') || '';
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return result('invalid_verifier_format',{ error: 'invalid_grant' },400);
      const record = await env.DB.prepare('DELETE FROM mcp_codes WHERE code=? AND client_id=? AND redirect_uri=? AND challenge=? AND resource=? AND expires>? RETURNING code')
        .bind(codeHash, client, q.get('redirect_uri') || '', await hash(verifier), q.get('resource') || resource, now()).first();
      if (!record || (q.get('resource') || resource) !== resource) {
        // Boolean comparisons only: don't load or log any stored credential.
        const check = await env.DB.prepare('SELECT client_id=? AS client_ok, redirect_uri=? AS redirect_ok, challenge=? AS pkce_ok, resource=? AS resource_ok, expires>? AS fresh FROM mcp_codes WHERE code=?')
          .bind(client,q.get('redirect_uri') || '',await hash(verifier),q.get('resource') || resource,now(),codeHash).first();
        const stage = !check ? 'code_missing_or_used' : !check.fresh ? 'code_expired' : !check.client_ok ? 'client_mismatch' : !check.redirect_ok ? 'redirect_mismatch' : !check.pkce_ok ? 'pkce_mismatch' : !check.resource_ok ? 'resource_mismatch' : 'invalid_grant';
        return result(stage,{error:'invalid_grant'},400);
      }
      return result('code_exchanged',await issue(env, client, resource));
    }
    if (q.get('grant_type') === 'refresh_token') {
      const claims = await verify(env, q.get('refresh_token'), 'refresh', resource);
      if (!claims || claims.client_id !== client) return result('refresh_invalid',{ error: 'invalid_grant' },400);
      const record = await env.DB.prepare('DELETE FROM mcp_refresh WHERE jti=? AND client_id=? AND expires>? RETURNING jti').bind(await hash(claims.jti), client, now()).first();
      if (!record) return result('refresh_missing_or_used',{ error: 'invalid_grant' },400);
      return result('refresh_exchanged',await issue(env, client, resource));
    }
    return result('unsupported_grant_type',{ error: 'unsupported_grant_type' },400);
  }
  return null;
}
async function beginEtsyAuthorization(env, url, alias) {
  const hub = new EdgeHub(env), cfg = hub.shop(alias), app = appFor(env, alias);
  if (await env.DB.prepare('SELECT alias FROM hub_tokens WHERE alias=?').bind(alias).first()) throw fail('shop_already_connected',409);
  const state = random(32), verifier = random(64), challenge = await hash(verifier);
  const redirectUri = url.origin + '/admin/oauth/callback';
  await env.DB.prepare('INSERT INTO hub_oauth(state,alias,verifier,redirect_uri,expires) VALUES(?,?,?,?,?)')
    .bind(await hash(state),alias,verifier,redirectUri,now()+900000).run();
  const etsy = new URL('https://www.etsy.com/oauth/connect');
  for (const [key,value] of Object.entries({response_type:'code',client_id:app.client_id,redirect_uri:redirectUri,scope:scopes.join(' '),state,code_challenge:challenge,code_challenge_method:'S256'})) etsy.searchParams.set(key,value);
  return {shop:alias,shop_id:String(cfg.shop_id),authorization_url:etsy.toString(),expires_in_seconds:900};
}
async function etsyConnect(req, env, url) {
  if (req.method === 'GET') {
    const shops = readShops(env), aliases = Object.keys(shops);
    const connectedRows = await env.DB.prepare('SELECT alias FROM hub_tokens').all();
    const connected = new Set((connectedRows.results || []).map(row => row.alias));
    const csrf = random(24);
    const blocks = aliases.map(alias => {
      const label = escapeAttr(alias), shopId = escapeAttr(shops[alias].shop_id);
      if (connected.has(alias)) return '<section><h3>'+label+' <span class="status">Connected</span></h3><p>Shop ID '+shopId+' — already authorized. No action needed.</p></section>';
      return '<section><h3>'+label+' <span class="pending">Not connected</span></h3><p>Shop ID '+shopId+'</p><form method="post" action="/admin/connect" novalidate><input type="hidden" name="_csrf" value="'+csrf+'"><input type="hidden" name="shop" value="'+label+'"><label>Hub owner password<input type="password" name="password" autocomplete="current-password" placeholder="Enter Hub owner password"></label><button type="submit">Connect '+label+' on Etsy</button></form></section>';
    }).join('');
    const extra = aliases.some(alias => !connected.has(alias))
      ? '<p class="tip">If Etsy shows your previously connected shop, sign out of Etsy and sign into the account that owns the selected shop. A private window or separate browser can avoid accidental account switching. Your existing Etsy app key can be used for both stores.</p>'
      : '<p>All configured shops are connected.</p>';
    const markup = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect Etsy shops</title><style>body{font:16px system-ui;max-width:520px;margin:2rem auto;padding:1rem;line-height:1.55}h2{margin:0 0 .5rem}section{border:1px solid #9996;border-radius:12px;padding:1rem;margin:1.1rem 0}h3{margin:0}.status{color:#1b7650}.pending{color:#95630c}.tip{font-size:.95rem;background:#8881;border-radius:8px;padding:.85rem}label{display:block;margin:.85rem 0}input,button{box-sizing:border-box;width:100%;font:inherit;padding:.75rem;border-radius:8px}button{cursor:pointer;background:#191919;color:#fff;border:0}p{margin:.5rem 0}</style></head><body><h2>Connect Etsy shops</h2><p>Choose the shop below. Your VPS connection stays unchanged.</p>'+ (aliases.length?blocks+extra:'<p>Configure SHOPS_JSON first.</p>')+'</body></html>';
    const response = html(markup);
    response.headers.set('set-cookie', '__Host-etsy_hub_csrf='+csrf+'; Path=/; Max-Age=900; Secure; HttpOnly; SameSite=Strict');
    return response;
  }
  if (req.method !== 'POST') return json({error:'method_not_allowed'},405);
  const origin = req.headers.get('origin');
  if (origin && origin !== 'null' && origin !== url.origin) return json({error:'invalid_origin'},403);
  const referer = req.headers.get('referer');
  if (referer) {
    let ref;
    try { ref = new URL(referer); } catch { return json({error:'invalid_referer'},403); }
    if (ref.origin !== url.origin) return json({error:'invalid_referer'},403);
  }
  if (req.headers.get('sec-fetch-site') === 'cross-site') return json({error:'cross_site_form_denied'},403);
  if (Number(req.headers.get('content-length')||0)>4096) return json({error:'too_large'},413);
  const raw = await req.text();if(raw.length>4096)return json({error:'too_large'},413);
  const form = new URLSearchParams(raw);
  const csrf = req.headers.get('cookie')?.match(/(?:^|;\s*)__Host-etsy_hub_csrf=([A-Za-z0-9_-]{32,})/)?.[1] || '';
  if (!csrf || csrf.length > 100 || !(await same(csrf,form.get('_csrf')||''))) return json({error:'csrf_required_reload_login_page'},403);
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  const record = await env.DB.prepare('SELECT count,until FROM mcp_failures WHERE ip=?').bind(ip).first();
  if (record && record.count>=5 && record.until>now()) return html('<p>Too many failed attempts.</p>',429);
  if (!env.MCP_OWNER_PASSWORD || env.MCP_OWNER_PASSWORD.length<32 || !(await same(form.get('password')||'',env.MCP_OWNER_PASSWORD))) {
    await env.DB.prepare('INSERT INTO mcp_failures(ip,count,until) VALUES(?,1,?) ON CONFLICT(ip) DO UPDATE SET count=CASE WHEN until<? THEN 1 ELSE count+1 END,until=?')
      .bind(ip,now()+900000,now(),now()+900000).run();
    return html('<p>Incorrect owner password or setup incomplete.</p>',401);
  }
  await env.DB.prepare('DELETE FROM mcp_failures WHERE ip=?').bind(ip).run();
  const requested = form.get('shop');
  if (!requested || !Object.prototype.hasOwnProperty.call(readShops(env),requested)) return json({error:'unknown_shop'},400);
  const data = await beginEtsyAuthorization(env,url,requested);
  return html('<h2>Step 1 completed</h2><p>Cloudflare accepted your request.</p><p><a href="'+escapeAttr(data.authorization_url)+'">Open Etsy authorization</a></p>');
}
async function etsyAdmin(req, env, url) {
  if (!await authBearer(req, env)) return json({error:'unauthorized'},401);
  if (url.pathname === '/admin/oauth/start' && req.method === 'POST') {
    const body = await getBody(req,4096);
    return json(await beginEtsyAuthorization(env,url,body.shop || new EdgeHub(env).config.default_shop));
  }
  if (url.pathname === '/admin/clients' && req.method === 'GET') {
    return json({clients: await listServiceClients(env)});
  }
  if (url.pathname === '/admin/clients' && req.method === 'POST') {
    return json(await createServiceClient(env,await getBody(req,8192)),201);
  }
  if (/^\/admin\/clients\/[0-9a-f-]{36}$/.test(url.pathname) && req.method === 'DELETE') {
    return json({revoked:await revokeServiceClient(env,url.pathname.split('/').pop())});
  }
  if (url.pathname === '/admin/status' && req.method === 'GET') {
    const rows = await env.DB.prepare('SELECT alias,updated_at FROM hub_tokens ORDER BY alias').all();
    return json({shops:readShops(env),connected:rows.results});
  }
  return json({error:'not_found'},404);
}
export const ownsEtsyShop = (shop, expectedId) => Boolean(shop && typeof shop === 'object' && !Array.isArray(shop) && shop.shop_id != null && String(shop.shop_id) === String(expectedId));
async function etsyCallback(env, url) {
  if (url.searchParams.has('error')) {
    const code = escapeAttr((url.searchParams.get('error') || 'access_denied').slice(0,120));
    const details = escapeAttr((url.searchParams.get('error_description') || '').slice(0,400));
    return html('<h2>Etsy authorization not completed</h2><p>'+code+'</p><p>'+details+'</p><a href="/admin/connect">Back to shops</a>',400);
  }
  const record = await env.DB.prepare('DELETE FROM hub_oauth WHERE state=? RETURNING *').bind(await hash(url.searchParams.get('state') || '')).first();
  if (!record || record.expires < now() || !url.searchParams.get('code')) return html('<p>Invalid or expired Etsy authorization.</p>',400);
  const hub = new EdgeHub(env), cfg = hub.shop(record.alias), app = appFor(env, record.alias);
  const res = await fetch('https://api.etsy.com/v3/public/oauth/token', { method:'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-api-key': app.client_id + ':' + app.secret }, body:new URLSearchParams({ grant_type:'authorization_code',client_id:app.client_id,client_secret:app.secret,code:url.searchParams.get('code'),code_verifier:record.verifier,redirect_uri:record.redirect_uri }) });
  const token = await res.json().catch(() => ({}));
  if (!res.ok || !token.access_token || !token.refresh_token) return html('<p>Etsy token exchange failed; start again.</p>',502);
  const headers = { 'x-api-key': app.client_id + ':' + app.secret, authorization:'Bearer ' + token.access_token };
  const meResp = await fetch('https://api.etsy.com/v3/application/users/me', {headers});
  const me = await meResp.json().catch(() => ({}));
  if (!meResp.ok || !me.user_id) return html('<p>Could not verify Etsy account ownership.</p>',502);
  const shopsResp = await fetch('https://api.etsy.com/v3/application/users/'+encodeURIComponent(me.user_id)+'/shops', {headers});
  const shop = await shopsResp.json().catch(() => null);
  // Etsy getShopByOwnerUserId returns ONE Shop object, not {results:[...]}. Never accept a different shop ID.
  if (!shopsResp.ok || !shop || !shop.shop_id) return html('<p>Etsy could not verify the shop. Please retry authorization.</p>',502);
  if (!ownsEtsyShop(shop, cfg.shop_id)) return html('<p>This Etsy account owns a different shop. Please sign in to the account for the selected shop and try again.</p>',409);
  const value = await seal(env, { ...token, expires_at: now()+Number(token.expires_in||3600)*1000, user_id:String(me.user_id) });
  const result = await env.DB.prepare('INSERT OR IGNORE INTO hub_tokens(alias,sealed,lease_owner,lease_until,updated_at) VALUES(?,?,NULL,0,?)').bind(record.alias,value,now()).run();
  if (!result.meta.changes) return html('<p>Shop already connected; existing tokens preserved.</p>',409);
  return html('<h2>Etsy shop connected</h2><p>Authorization saved securely. You can close this page.</p>');
}
// Ephemeral authorization records and audit metadata are pruned automatically.
export async function maintenance(env) {
  const ts = now();
  const changes = [];
  const rules = [
    ['DELETE FROM hub_oauth WHERE expires<?',ts],
    ['DELETE FROM mcp_codes WHERE expires<?',ts],
    ['DELETE FROM mcp_refresh WHERE expires<?',ts],
    ['DELETE FROM mcp_failures WHERE until<?',ts-86400000],
    ['DELETE FROM hub_audit WHERE at<?',ts-90*86400000],
    ['DELETE FROM mcp_oauth_diagnostics WHERE at<?',ts-7*86400000]
  ];
  for (const [sql,before] of rules) {
    const r=await env.DB.prepare(sql).bind(before).run();
    changes.push(r.meta?.changes || 0);
  }
  return {ok:true,records_pruned:changes.reduce((a,b)=>a+b,0)};
}
export default {
  async scheduled(controller,env,ctx) { await maintenance(env); },
  async fetch(req, env) {
    try {
      const url = new URL(req.url), path = url.pathname, origin = url.origin;
      if (path === '/health') {
        const shops = readShops(env);
        const configured_shops = Object.keys(shops).length;
        // Secret bindings alone are not proof that Etsy shops finished their OAuth flow.
        let connected_shops = 0;
        if (env.DB) {
          const result = await env.DB.prepare('SELECT COUNT(*) AS count FROM hub_tokens').first();
          connected_shops = Number(result?.count || 0);
        }
        const oauth_ready = Boolean(env.MCP_OWNER_PASSWORD && env.MCP_OWNER_PASSWORD.length >= 32);
        const etsy_ready = Boolean(configured_shops && connected_shops === configured_shops &&
          (env.TOKEN_ENCRYPTION_KEY || env.MCP_OWNER_PASSWORD) &&
          (env.ETSY_APPS_JSON || (env.ETSY_CLIENT_ID && env.ETSY_CLIENT_SECRET)));
        return json({ ok: true, service: 'etsy-api-hub-cloudflare',
          account: 'malinary-art', configured_shops, connected_shops, oauth_ready,
          etsy_ready, writes_enabled: env.ENABLE_WRITES === 'true',
          state: etsy_ready ? 'connected' : 'setup_required' });
      }
      if (path.startsWith('/.well-known/') || path === '/oauth/authorize' || path === '/oauth/token') {
        const resp = await oauth(req, env, url); if (resp) return resp;
      }
      if (path === '/gpt/openapi.json' && req.method === 'GET') return json(buildGptOpenApi({publicBaseUrl:origin}));
      if (path === '/admin/oauth/callback' && req.method === 'GET') return etsyCallback(env,url);
      if (path.startsWith('/upload/')) return ['PUT','POST'].includes(req.method) ? await receiveUpload(req,env,url) : json({error:'method_not_allowed'},405,{allow:'PUT, POST'});
      if (path === '/admin/connect') return etsyConnect(req,env,url);
      if (path.startsWith('/admin/')) return etsyAdmin(req,env,url);
      if (path === '/mcp' && ['POST','GET','DELETE'].includes(req.method)) {
        if (!await authorized(req,env,origin+'/mcp')) return json({ error: 'oauth_required' },401,{ 'www-authenticate': 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource"' });
        if (req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
        const body = await getBody(req), method = body.method, id = body.id ?? null;
        if (body.jsonrpc !== '2.0' || !method) return json({jsonrpc:'2.0',id,error:{code:-32600,message:'Invalid Request'}},400);
        if (body.id === undefined && method.startsWith('notifications/')) return new Response(null, { status: 202 });
        const modern = req.headers.get('mcp-protocol-version') === '2026-07-28' || method === 'server/discover';
        const reply = value => json({jsonrpc:'2.0',id,result:modern?{resultType:'complete',...value}:value});
        if (method === 'server/discover') return reply({ supportedVersions:['2026-07-28'],capabilities:{tools:{}},_meta:{'io.modelcontextprotocol/serverInfo':{name:'etsy-shop-manager',version:'1.1.0'}},ttlMs:300000,cacheScope:'private'});
        if (method === 'initialize') return reply({protocolVersion:['2025-03-26','2025-06-18'].includes(body.params?.protocolVersion) ? body.params.protocolVersion : '2025-06-18',capabilities:{tools:{}},serverInfo:{name:'etsy-shop-manager',version:'1.1.0'}});
        if (method === 'ping') return reply({});
        if (method === 'tools/list') return reply({tools:edgeTools,ttlMs:300000,cacheScope:'private'});
        if (method === 'tools/call') {
          const name = body.params?.name || '', args = body.params?.arguments || {};
          if (!edgeTools.some(tool => tool.name === name)) return json({jsonrpc:'2.0',id,error:{code:-32601,message:'Unknown tool'}},400);
          if (name === 'etsy_image_upload' && args.file_path != null) return reply({content:[{type:'text',text:'Local file paths are not available on Cloudflare. Call etsy_upload_link and send the file to the returned URL.'}],isError:true});
          if (mcpWrite(name) && env.ENABLE_WRITES !== 'true') return reply({content:[{type:'text',text:'Writes disabled during Cloudflare migration.'}],isError:true});
          try {
            const hub = new EdgeHub(env);
            const value = name === UPLOAD_LINK_TOOL.name ? await uploadLink(env,origin,args) : await new EtsyMcpAdapter(hub, hub.config).call(name,args);
            return reply({content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value});
          } catch (err) {
            return reply({content:[{type:'text',text:JSON.stringify({ok:false,error:err.message})}],isError:true});
          }
        }
        return json({jsonrpc:'2.0',id,error:{code:-32601,message:'Method not found'}},400);
      }
      if ((path === '/gpt/read' || path === '/gpt/write' || path === '/v1/request') && req.method === 'POST') {
        // Service credentials are distinct from MCP OAuth and owner/admin secrets.
        const client = await authenticateServiceClient(req,env);
        if (!client) return json({error:'service_token_required'},401);
        const body = await getBody(req), method = path === '/gpt/read' ? 'GET' : path === '/gpt/write' ? body.method : body.method || 'GET';
        const hasFiles = Boolean(body.multipart || body.files?.length);
        const allowed = requireServiceAccess(client,env,body,method,hasFiles);
        const hub = new EdgeHub(env);
        let result;
        if (path === '/gpt/read') result = await gptRead(hub,{...body,shop:allowed.shop});
        else if (path === '/gpt/write') result = await gptWrite(hub,{...body,shop:allowed.shop});
        else result = await hub.request({shop:allowed.shop,method:allowed.method,apiPath:allowed.apiPath,query:body.query,body:body.body,form:body.form,files:body.files,multipart:hasFiles,operation:'service.' + client.id});
        return json({ok:true,data:result.data,meta:result.meta});
      }
      return json({error:'not_found'},404);
    } catch (e) {
      const msg = e?.message || 'internal_error';
      return json({ok:false,error:msg.startsWith('ETSY_') ? msg : msg, status:e?.status||500},e?.status||500);
    }
  }
};
