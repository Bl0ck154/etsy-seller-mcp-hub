import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EtsyHub } from '../src/hub.mjs';
import { EtsyMcpAdapter, ETSY_MCP_TOOLS } from '../src/mcp-adapter.mjs';

// Fake Etsy: one listing with images that can be detached and attached again by ID.
async function setup(t, { failSave = false } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'etsy-media-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const config = { default_shop: 'main', backup_dir: dir, audit_file: null, shops: { main: { shop_id: '77' } }, server: {} };
  const hub = new EtsyHub(config);
  const calls = [];
  const images = [1, 2, 3].map(rank => ({ listing_image_id: 100 + rank, rank, alt_text: `alt ${rank}`, url_fullxfull: `https://i.etsystatic.com/${rank}.jpg` }));
  const videos = [{ video_id: 500, video_url: 'https://v.etsystatic.com/1.mp4', thumbnail_url: 'https://i.etsystatic.com/t.jpg' }];
  hub.request = async input => {
    calls.push(input);
    const { method = 'GET', apiPath } = input;
    if (apiPath.endsWith('/variation-images')) return { data: { results: [{ property_id: 1, value_id: 2, image_id: 102 }, { property_id: 1, value_id: 3, image_id: 101 }] } };
    const mid = Number(apiPath.match(/\/(?:images|videos)\/(\d+)$/)?.[1]);
    const list = apiPath.includes('/videos') ? videos : images;
    const index = list.findIndex(x => (x.listing_image_id ?? x.video_id) === mid);
    if (mid && index < 0) throw Object.assign(new Error('Etsy API HTTP 404'), { status: 404 });
    if (method === 'DELETE') { list.splice(index, 1); list.splice(0, list.length, ...list.map((x, i) => ({ ...x, rank: i + 1 }))); return { data: null, meta: { status: 204 } }; }
    if (method === 'POST') return { data: { ok: true }, meta: { status: 201 } };
    return { data: mid ? list[index] : { results: [...list] }, meta: { status: 200 } };
  };
  if (failSave) hub.saveDeletedMedia = async () => { throw new Error('storage down'); };
  return { hub, calls, adapter: new EtsyMcpAdapter(hub, config) };
}
const writes = calls => calls.filter(c => c.method && c.method !== 'GET');

test('bulk image deletion records each image and reports failures per item', async t => {
  const { adapter, calls } = await setup(t);
  const result = await adapter.call('etsy_images_delete', { images: [
    { listing_id: '9', image_id: '102' }, { listing_id: '9', image_id: '999' }, { listing_id: '9', image_id: '103' },
  ] });
  assert.deepEqual(result.results.map(r => r.ok), [true, false, true]);
  assert.equal(result.ok, false);
  assert.equal(result.results[0].deleted.url, 'https://i.etsystatic.com/2.jpg');
  assert.deepEqual(writes(calls).map(c => c.apiPath), ['/application/shops/77/listings/9/images/102', '/application/shops/77/listings/9/images/103']);
  const listed = await adapter.call('etsy_deleted_media_list', { listing_id: '9' });
  assert.deepEqual(listed.data.results.map(r => r.media_id).sort(), ['102', '103']);
  assert.equal((await adapter.call('etsy_deleted_media_list', {})).data.results.length, 2);
  for (const images of [[], [{ listing_id: '9', image_id: '../x' }], Array(16).fill({ listing_id: '9', image_id: '101' })]) {
    await assert.rejects(adapter.call('etsy_images_delete', { images }));
  }
  assert.equal(writes(calls).length, 2);
});

test('restore attaches the same Etsy image with its position, alt text and variation links', async t => {
  const { hub, adapter, calls } = await setup(t);
  await hub.deleteImage('9', '102', { backup: false });
  const { data } = await adapter.call('etsy_media_restore', { kind: 'image', listing_id: '9', media_id: '102' });
  const post = writes(calls).at(-1);
  assert.equal(post.method, 'POST');
  assert.equal(post.apiPath, '/application/shops/77/listings/9/images');
  assert.equal(post.form.listing_image_id, '102');
  assert.equal(post.form.rank, 2);
  assert.equal(post.form.alt_text, 'alt 2');
  assert.deepEqual(data.variation_links_to_reapply, [{ property_id: 1, value_id: 2, image_id: 102 }]);
});

test('restore without a record appends instead of taking the cover position', async t => {
  const { adapter, calls } = await setup(t);
  await adapter.call('etsy_media_restore', { kind: 'image', listing_id: '9', media_id: '555' });
  assert.equal(writes(calls).at(-1).form.rank, 4);
  const again = await adapter.call('etsy_media_restore', { kind: 'image', listing_id: '9', media_id: '101' });
  assert.equal(again.data.already_attached, true);
  assert.equal(writes(calls).length, 1);
});

test('restore keeps positions when several images were deleted', async t => {
  const { adapter, calls } = await setup(t);
  await adapter.call('etsy_images_delete', { images: [{ listing_id: '9', image_id: '101' }, { listing_id: '9', image_id: '102' }] });
  await adapter.call('etsy_media_restore', { kind: 'image', listing_id: '9', media_id: '101' });
  assert.equal(writes(calls).at(-1).form.rank, 1);
  await adapter.call('etsy_media_restore', { kind: 'image', listing_id: '9', media_id: '102' });
  assert.equal(writes(calls).at(-1).form.rank, 2);
});

test('video deletion is recorded and restorable', async t => {
  const { hub, adapter, calls } = await setup(t);
  const result = await hub.deleteVideo('9', '500', { backup: false });
  assert.equal(result.deleted.url, 'https://v.etsystatic.com/1.mp4');
  await adapter.call('etsy_media_restore', { kind: 'video', listing_id: '9', media_id: '500' });
  assert.equal(writes(calls).at(-1).form.video_id, '500');
});

test('nothing is deleted when the record cannot be saved', async t => {
  const { hub, calls } = await setup(t, { failSave: true });
  await assert.rejects(hub.deleteImage('9', '102', { backup: false }), /storage down/);
  assert.equal(writes(calls).length, 0);
});

test('only recoverable deletions are marked non-destructive', () => {
  const hint = name => ETSY_MCP_TOOLS.find(t => t.name === name).annotations.destructiveHint;
  for (const name of ['etsy_image_delete', 'etsy_images_delete', 'etsy_video_delete', 'etsy_media_restore']) assert.equal(hint(name), false, name);
  for (const name of ['etsy_listing_delete', 'etsy_file_delete', 'etsy_personalization_delete', 'etsy_request_write']) assert.equal(hint(name), true, name);
});
