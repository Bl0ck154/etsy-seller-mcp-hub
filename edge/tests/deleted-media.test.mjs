import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { EdgeHub } from '../worker.mjs';

test('deleted media records survive a round trip through D1 and stay within one shop', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(new URL('../migrations/0004_deleted_media.sql', import.meta.url), 'utf8'));
  const DB = { prepare: sql => ({ bind: (...p) => ({
    run: async () => db.prepare(sql).run(...p), first: async () => db.prepare(sql).get(...p) ?? null, all: async () => ({ results: db.prepare(sql).all(...p) }),
  }) }) };
  const hub = new EdgeHub({ SHOPS_JSON: '{"main":{"shop_id":"1"},"second":{"shop_id":"2"}}', DB });
  const record = { kind: 'image', shop: 'main', listing_id: '9', media_id: '102', url: 'https://i.etsystatic.com/2.jpg', rank: 2 };
  await hub.saveDeletedMedia(record);
  await hub.saveDeletedMedia(record);
  assert.deepEqual(await hub.findDeletedMedia('main', '9', 'image', '102'), record);
  assert.equal(await hub.findDeletedMedia('second', '9', 'image', '102'), null);
  assert.equal((await hub.listDeletedMedia({ shop: 'main' })).data.results.length, 1);
  assert.equal((await hub.listDeletedMedia({ shop: 'main', listingId: '8' })).data.results.length, 0);
  assert.equal((await hub.listDeletedMedia({ shop: 'second' })).data.results.length, 0);
});
