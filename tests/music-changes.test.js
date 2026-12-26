import test from 'node:test';
import assert from 'node:assert/strict';
import { musicChanges, mergeMusic, selectItems, orderMusic } from '../extension/library-model.js';

test('staging is non-mutating, ignores identical data and preserves optional metadata', () => {
  const old = { id: '91', title: '甲', author: 'A', kind: 'music', durationSeconds: 30, musicPath: '/music/91' };
  const index = new Map(mergeMusic(null, [old]).library.items.map(item => [item.id, item]));
  assert.equal(musicChanges(index, [old]).changes.size, 0);
  const { changes, added } = musicChanges(index, [
    { id: '91', kind: 'music', title: '乙' }, { ...old, id: '92', musicPath: null },
    { ...old, id: '92', title: '丙', musicPath: null }, { id: '93', kind: 'video' }
  ]);
  assert.equal(added, 1);
  assert.equal(index.size, 1);
  assert.equal(index.get('91').title, '甲');
  assert.equal(changes.get('91').musicPath, old.musicPath);
  assert.equal(changes.get('91').durationSeconds, 30);
  assert.equal(changes.get('92').title, '丙');
});

test('cached title sorting preserves saved order and new snapshots invalidate old search terms', () => {
  const first = mergeMusic(null, [{ id: '2', kind: 'music', title: '中文', author: 'Singer' },
    { id: '1', kind: 'music', title: '北京', author: 'Singer' }]).library;
  const sorted = { order: 'title', query: 'singer' };
  assert.deepEqual(selectItems(first, sorted).map(item => item.id), ['1', '2']);
  selectItems(first, { order: 'title' }).reverse();
  assert.equal(selectItems(first, sorted)[0].id, '1');
  assert.equal(selectItems(first)[0].id, '2');
  const fresh = mergeMusic(first, [{ id: '2', kind: 'music', title: '安徽' }]).library;
  assert.equal(selectItems(fresh, { ...sorted, query: 'SINGER 安' })[0].id, '2');
  assert.equal(selectItems(fresh, { query: '中文' }).length, 0);
});

test('latest favorites lead without dropping any of the 300 original rows', () => {
  const old = Array.from({ length: 300 }, (_, n) => ({ id: String(n) }));
  const latest = { id: 'card:' + 'a'.repeat(64) };
  const items = [...old, latest];
  const result = orderMusic(items, [latest.id, '18', '18', 'missing', '3']);
  assert.deepEqual(result.slice(0, 3), [latest, old[18], old[3]]);
  assert.equal(result.length, 301);
  assert.deepEqual(new Set(result), new Set(items));
  assert.deepEqual(result.slice(3), old.filter(item => !['3', '18'].includes(item.id)));
  assert.equal(items.at(-1), latest);
  assert.equal(orderMusic(items, []), items);
});
