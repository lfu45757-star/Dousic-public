import assert from 'node:assert/strict';
import test from 'node:test';
import { createMusicReader, matchesMusicCard, retainedMusicList, warmMusicRows } from '../extension/music-page.js';

const location = { href: 'https://www.douyin.com/user/self' };

function fixture(count, virtual = false) {
  let selected;
  const element = {
    getClientRects: () => [{}], closest: () => null, querySelector: () => null,
    querySelectorAll: () => [], matches: () => false, contains: () => true
  };
  function row(id) {
    return {
      ...element, style: { setProperty() {} }, setAttribute() {},
      getAttribute: key => key === 'data-music-id' ? String(id) : key === 'title' ? 'Title ' + id : null,
      scrollIntoView() { selected = id; }
    };
  }
  const rows = Array.from({ length: count }, (_, i) => row(i + 1));
  const scope = {
    ...element, scrollTop: 0, clientHeight: 600,
    get scrollHeight() { return rows.length * 60; },
    querySelectorAll(key) {
      if (key !== '[data-music-id]') return [];
      return virtual ? rows.slice(Math.floor(this.scrollTop / 60), Math.ceil((this.scrollTop + 600) / 60)) : rows;
    }
  };
  const page = {
    scrollingElement: scope, defaultView: { getComputedStyle: () => ({}) },
    querySelectorAll: key => key.startsWith('[data-e2e="favorite-music-list"]') ? [scope] : [],
    createTreeWalker: () => ({ nextNode: () => null })
  };
  return { read: createMusicReader(page, location), selected: () => selected, scope, page, prepend: id => rows.unshift(row(id)) };
}

function collect(read, runId) {
  let ready = false;
  const ids = new Set();
  for (let i = 0; i < 600; i++) {
    const step = read({ runId, advance: ready, rewind: !ready });
    if (step.status === 'rewound') continue;
    assert.equal(step.status, 'ready');
    assert.ok(step.items.length <= 256);
    if (step.more) assert.equal(step.moved, false);
    for (const row of step.items) {
      assert.ok(!ids.has(row.id));
      ids.add(row.id);
    }
    if (ready && !step.moved && !step.more) return ids;
    ready = true;
  }
  assert.fail('reader did not finish');
}

test('drains a retained 1,200-track document without dropping the last 200 or truncating playback lookup', () => {
  const { read, selected, scope } = fixture(1200);
  const ids = collect(read, 'one');
  assert.equal(ids.size, 1200);
  assert.ok(ids.has('1200'));
  assert.equal(scope.scrollTop, scope.scrollHeight - scope.clientHeight);
  assert.equal(read({ playback: { id: '1001' }, highlight: true }).status, 'play-located');
  assert.equal(selected(), 1001);
});

test('playback can relocate the same id from a stale tail after a virtual list changes', () => {
  const { read, scope, prepend, selected } = fixture(100, true);
  scope.scrollTop = scope.scrollHeight - scope.clientHeight;
  const target = { playback: { id: '101' }, highlight: true };
  assert.equal(read({ ...target, advance: true }).status, 'play-search');
  assert.equal(selected(), undefined);
  prepend(101);
  assert.equal(read({ ...target, rewind: true }).moved, true);
  assert.equal(scope.scrollTop, 0);
  assert.equal(read({ ...target, advance: true }).status, 'play-located');
  assert.equal(selected(), 101);
});

test('a new run rewinds a virtual list and includes the new first row', () => {
  const { read, prepend, scope } = fixture(100, true);
  assert.equal(collect(read, 'one').size, 100);
  assert.ok(scope.scrollTop > 0);
  prepend(101);
  const second = collect(read, 'two');
  assert.equal(second.size, 101);
  assert.equal(second.values().next().value, '101');
});

test('a reused document resets its sent set even without a scroll bar', () => {
  const { read } = fixture(3);
  assert.equal(collect(read, 'a').size, 3);
  assert.equal(collect(read, 'b').size, 3);
});

test('retries the exact Favorites music tab after hydration but never through a verification prompt', () => {
  let clicks = 0;
  let verification = false;
  const tab = {
    id: 'semiTabmusic', innerText: '音乐', getAttribute: () => null,
    getClientRects: () => [{}], closest: () => null,
    matches: query => query.startsWith('[role="tab"]'),
    click: () => { clicks++; }
  };
  const page = {
    defaultView: { getComputedStyle: () => ({}) },
    querySelectorAll: query => query.startsWith('[role="tab"]') ? [tab] :
      query.startsWith('[role="dialog"]') && verification ? [{...tab, innerText: '安全验证'}] : [],
    getElementById: () => null,
    createTreeWalker: () => ({ nextNode: () => null })
  };
  const read = createMusicReader(page, { href: location.href + '?showTab=favorite_collection' });
  const options = { runId: 'retry', allowOpen: true };
  assert.equal(read(options).status, 'opening');
  assert.equal(read(options).status, 'opening');
  assert.equal(read({ ...options, allowOpen: false }).status, 'no-tab');
  verification = true;
  assert.equal(read(options).status, 'verification');
  assert.equal(clicks, 2);
  const warm = { warmOnly: true, allowOpen: true };
  assert.equal(read(warm).status, 'verification');
  verification = false;
  assert.equal(read(warm).status, 'opening');
  assert.equal(clicks, 3);
});

test('tab warmup neither walks the music cards nor moves or plays the list', () => {
  const { read, scope, selected } = fixture(1200, true);
  scope.scrollTop = 600;
  scope.querySelectorAll = () => assert.fail('unexpected row read');
  const result = read({ warmOnly: true, advance: true, allowOpen: true });
  assert.equal(result.status, 'music-tab');
  assert.deepEqual(result.items, []);
  assert.equal(scope.scrollTop, 600);
  assert.equal(selected(), undefined);
});

test('playback lookup distinguishes a loading tail from a stale list', () => {
  const { read, scope } = fixture(10, true);
  const lookup = { playback: { id: '99' }, advance: true };
  assert.equal(read(lookup).loading, false);
  scope.matches = key => key === '[aria-busy="true"]';
  assert.equal(read(lookup).loading, true);
});

test('only cross already scanned continuous cards, never skip an unmounted gap', () => {
  const { read, scope, page } = fixture(100, true);
  const lookup = { playback: { title: 'missing', durationSeconds: 31 }, advance: true };
  let positions = [640, 840, 1040, 1240, 1440, 1640, 1840];
  page.createTreeWalker = () => {
    const nodes = positions.map(bottom => ({ nodeValue: '00:30',
      parentElement: { ...scope, parentElement: scope, getBoundingClientRect: () => ({ bottom }) }
    }));
    return { nextNode: () => nodes.shift() };
  };
  const first = read(lookup);
  assert.equal(first.atStart, true);
  assert.equal(first.durationMarkers, positions.length);
  assert.equal(scope.scrollTop, 1120);
  positions = [640, 1700, 2000];
  assert.equal(read(lookup).atStart, false);
  assert.equal(scope.scrollTop, 1600);
  assert.equal(read({ ...lookup, rewind: true, advance: false }).moved, true);
  assert.equal(scope.scrollTop, 0);
});

const legacy = { id: 'card:legacy', title: '@演示歌手', author: '演示歌手', durationSeconds: 35, coverKey: '/cover/record-12345' };
const art = { coverUrl: 'https://example.douyinpic.com/cover/record-12345~size.jpg?variant=small' };

test('legacy creator titles accept both suffix layouts with the same art, author and duration', () => {
  for (const label of ['@演示歌手 创作的原声', '@演示歌手创作的原声']) {
    assert.equal(matchesMusicCard(legacy, label, legacy.author, 35, art), true);
    assert.equal(matchesMusicCard({ ...legacy, title: label }, legacy.title, legacy.author, 35, art), true);
  }
  assert.equal(matchesMusicCard(legacy, legacy.title, legacy.author, 35), true);
});

test('unrelated songs, changed author, absent or wrong cover and numeric IDs cannot use the alias', () => {
  const title = '@演示歌手 创作的原声';
  assert.equal(matchesMusicCard(legacy, title, '另一位作者', 35, art), false);
  assert.equal(matchesMusicCard(legacy, title, legacy.author, 34, art), false);
  assert.equal(matchesMusicCard(legacy, title, legacy.author, 35, {}), false);
  assert.equal(matchesMusicCard(legacy, title, legacy.author, 35, { coverUrl: art.coverUrl.replace('12345', '12346') }), false);
  assert.equal(matchesMusicCard(legacy, title + ' Remix', legacy.author, 35, art), false);
  assert.equal(matchesMusicCard({ ...legacy, id: '123' }, title, legacy.author, 35, art), false);
});

test('the sticky tab may sit six levels below the list section; ignore nested action lists', () => {
  const outer = { parentElement: { closest: () => null }, contains: () => false, closest: () => null, querySelector: () => ({}) };
  const nested = { ...outer, parentElement: { closest: () => outer } };
  const lists = [outer, nested];
  const scope = {};
  let section = { parentElement: scope, querySelectorAll: () => lists };
  for (let i = 0; i < 5; i++) section = { parentElement: section, querySelectorAll: () => [] };
  const tab = { parentElement: section, contains: () => false, compareDocumentPosition: () => 4 };
  assert.equal(retainedMusicList(tab, scope), outer);
  lists.push({ ...outer });
  assert.equal(retainedMusicList(tab, scope), null);
  lists.pop();
  tab.compareDocumentPosition = () => 2;
  assert.equal(retainedMusicList(tab, scope), null);
});

test('idle warmup only scrolls to a real music card and stops at the cap', () => {
  let moved = 0;
  const row = { textContent: '示例 01:30', matches: q => q === 'li', querySelector: () => ({}),
    scrollIntoView: () => moved++, click: () => assert.fail('warmup must not click') };
  const list = { childElementCount: 18, lastElementChild: row };
  assert.equal(warmMusicRows(list, 100), 18);
  assert.equal(moved, 1);
  list.childElementCount = 320;
  assert.equal(warmMusicRows(list, 1000), 320);
  row.textContent = '更多作品';
  list.childElementCount = 12;
  assert.equal(warmMusicRows(list, 90), 0);
  assert.equal(moved, 1);
});
