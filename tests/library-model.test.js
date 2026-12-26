import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LibraryInputError, importMyLike, mergePage, safeCover, selectItems, workUrl } from '../extension/library-model.js';

const sample = () => JSON.parse(readFileSync(new URL('../examples/mylike-v3.sample.json', import.meta.url), 'utf8'));

test('imports MyLike v3 Favorites, multiple folders and exact string IDs', () => {
  const raw = sample();
  raw.items.push(raw.items[0]);
  raw.folders[0].workIds.push(raw.items[0].id, '99');
  const library = importMyLike(raw);
  assert.equal(library.items.length, 3);
  assert.equal(library.items[0].id, '7000000000000000001');
  assert.deepEqual(library.folders[0].workIds, [raw.items[0].id, raw.items[2].id]);
  assert.equal(library.items.filter(i => library.folders.every(f => f.workIds.includes(i.id)))[0].kind, 'live-gallery');
});

test('rejects Likes and malformed or lossy work IDs', () => {
  const raw = sample();
  assert.throws(() => importMyLike({ ...raw, version: 2, source: { kind: 'douyin.likes' } }), { constructor: LibraryInputError, message: /不支持「喜欢」清单/ });
  assert.throws(() => importMyLike({ ...raw, folders: null }), /缺少作品或收藏夹数据/);
  raw.items[0].id = Number(raw.items[0].id);
  assert.throws(() => importMyLike(raw), /编号或类型无效/);
});

test('localizes only fallback names and sorts Chinese titles by pinyin', () => {
  const raw = sample();
  raw.source.label = '';
  raw.folders[0].title = '';
  raw.items.forEach((item, i) => { item.title = ['北京', '上海', '广州'][i]; });
  const library = importMyLike(raw);
  assert.equal(library.label, 'MyLike 收藏清单');
  assert.equal(library.folders[0].title, '未命名收藏夹');
  assert.equal(library.folders[1].title, raw.folders[1].title);
  assert.deepEqual(selectItems(library, { order: 'title' }).map(item => item.title), ['北京', '广州', '上海']);
});

test('matches title and author, intersects folder and type and sorts unknown dates last', () => {
  const library = importMyLike(sample());
  assert.deepEqual(selectItems(library, { query: 'quiet common' }).map(item => item.title), ['Quiet vinyl session']);
  assert.deepEqual(selectItems(library, { kind: 'gallery', folder: 'music' }).map(item => item.title), ['Morning groove']);
  assert.deepEqual(selectItems(library, { order: 'newest' }).map(item => item.title), ['Morning groove', 'Quiet vinyl session', 'Blue-hour gallery']);
  assert.deepEqual(selectItems(library, { order: 'oldest' }).map(item => item.title), ['Quiet vinyl session', 'Morning groove', 'Blue-hour gallery']);
});

test('deduplicates repeated browser captures and does not overwrite known titles with blanks', () => {
  const [first, second] = sample().items;
  const initial = mergePage(null, [first, { id: 'junk' }]);
  assert.equal(initial.added, 1);
  const merged = mergePage(initial.library, [{ ...first, title: '', publishedAt: null }, second, second]);
  assert.equal(merged.added, 1);
  assert.deepEqual(merged.library.items.map(item => item.title), [first.title, second.title]);
  assert.equal(merged.library.items[0].publishedAt, first.publishedAt);
});

test('covers and links are restricted to expected HTTPS hosts and canonical work paths', () => {
  assert.equal(safeCover('https://p3.douyinpic.com/c.jpg'), 'https://p3.douyinpic.com/c.jpg');
  for (const url of ['javascript:alert(1)', 'http://douyinpic.com/c.jpg', 'https://douyinpic.com.example/c.jpg', 'https://evil@douyinpic.com/c.jpg', 'https://douyinpic.com:8080/c.jpg']) {
    assert.equal(safeCover(url), null);
  }
  assert.equal(workUrl({ id: '123', kind: 'video' }), 'https://www.douyin.com/video/123');
  assert.equal(workUrl({ id: '123', kind: 'gallery', pathType: 'note' }), 'https://www.douyin.com/note/123');
  assert.equal(workUrl(importMyLike(sample()).items[2]), 'https://www.douyin.com/video/7000000000000000003');
  assert.throws(() => workUrl({ id: 'bad/123' }), /作品编号无效/);
});
