import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { importLocalLibrary, importMyLike, mergeMusic, mergePage, workUrl } from '../extension/library-model.js';

const sample = () => JSON.parse(readFileSync(new URL('../examples/local-works.sample.dylist', import.meta.url), 'utf8'));

test('loads format 2 .dylist works offline, preserves exact IDs and distinguishes galleries', () => {
  const raw = sample();
  raw.items.push(raw.items[0]);
  const lib = importLocalLibrary(raw);
  assert.deepEqual(lib.items.map(item => item.kind), ['video', 'gallery']);
  assert.equal(lib.items[0].id, '7000000000000000001');
  assert.equal(lib.items[0].publishedAt, new Date(raw.items[0].CreateTime * 1000).toISOString());
  assert.equal(lib.label, '本地作品（.dylist）');
  assert.throws(() => importLocalLibrary({ ...raw, app: 'Unrelated' }), /有效的 .dylist 作品清单/);
  raw.items[0].AwemeId = Number(raw.items[0].AwemeId);
  assert.throws(() => importLocalLibrary(raw), /编号无效/);
});

test('keeps real music links separate from local likes and accepts only numeric-ID music paths', () => {
  const music = { id: '7000000000000000011', title: '测试音乐', kind: 'music', musicPath: '/music/原声-7000000000000000011' };
  const work = importLocalLibrary(sample()).items[0];
  let merged = mergeMusic(null, [music, music, work, { ...music, musicPath: '/music/%2F-7000000000000000011' }]);
  assert.equal(merged.added, 1);
  assert.equal(merged.library.items.length, 1);
  assert.equal(workUrl(merged.library.items[0]), 'https://www.douyin.com/music/原声-7000000000000000011');
  merged = mergeMusic(merged.library, [{ ...music, title: '' }]);
  assert.equal(merged.added, 0);
  assert.equal(merged.library.items[0].title, '测试音乐');
  assert.equal(mergePage(null, [music, work]).added, 1);
  assert.throws(() => workUrl({ ...music, musicPath: '/music/111' }), /音乐链接无效/);
  assert.throws(() => importMyLike({ format: 'mylike.library', version: 3, source: { kind: 'douyin.favorites' }, items: [music], folders: [] }), /编号或类型无效/);
});

test('keeps visible music rows without inventing a link or losing an existing one', () => {
  const row = { id: '22', title: '无网页链接的歌曲', kind: 'music' };
  const local = mergeMusic(null, [row]);
  assert.equal(local.added, 1);
  assert.equal(workUrl(local.library.items[0]), null);
  const withLink = mergeMusic(local.library, [{ ...row, musicPath: '/music/测试-22' }]);
  const withoutLink = mergeMusic(withLink.library, [row]);
  assert.equal(withoutLink.added, 0);
  assert.equal(workUrl(withoutLink.library.items[0]), 'https://www.douyin.com/music/测试-22');
});

test('keeps and de-duplicates local card metadata without treating the local key as a Douyin ID', () => {
  const row = { id: 'card:' + 'a'.repeat(64), identity: 'visible-card', kind: 'music', title: '原声', author: '作者', durationSeconds: 101 };
  const first = mergeMusic(null, [row, row]);
  assert.equal(first.added, 1);
  assert.equal(first.library.items[0].durationSeconds, 101);
  assert.equal(workUrl(first.library.items[0]), null);
  assert.equal(mergeMusic(first.library, [row]).added, 0);
  assert.equal(mergeMusic(null, [{ ...row, durationSeconds: 0 }, { ...row, author: '' }, { ...row, musicPath: '/music/22' }]).added, 0);
  assert.equal(mergePage(null, [row]).added, 0);
});
