import test from 'node:test';
import assert from 'node:assert/strict';
import { readFavoritesPage } from '../extension/douyin-page.js';
import { FAVORITES_URL } from '../extension/library-model.js';

const tabSelector = '[role="tab"][aria-selected="true"], [aria-current="page"], [data-state="active"][role="tab"]';
function node({ href = '', title = '', text = '', controls = '', shown = true, excluded = false } = {}) {
  return {
    innerText: text, getClientRects: () => shown ? [{}] : [],
    closest: selector => excluded && selector.startsWith('header') ? {} : null,
    getAttribute: key => ({ href, title, 'aria-controls': controls })[key], querySelector: () => null
  };
}

function fixture(name, anchors = [], dialogs = []) {
  const panel = { ...node(), querySelectorAll: () => anchors };
  return {
    querySelectorAll: selector => selector === tabSelector ? [node({ text: name, controls: 'saved' })] : dialogs,
    getElementById: id => id === 'saved' ? panel : null,
    defaultView: { getComputedStyle: () => ({ visibility: 'visible', opacity: '1' }) }
  };
}

test('reads visible Douyin videos and notes from the selected Favorites panel only', () => {
  const page = fixture('收藏 3', [
    node({ href: '/video/7000000000000000001?tracking=ignored', title: 'First' }),
    node({ href: '/video/7000000000000000001', title: 'Duplicate' }),
    node({ href: '/note/222', title: 'Gallery' }),
    node({ href: '/video/333', shown: false }),
    node({ href: '/video/444', excluded: true }),
    node({ href: 'https://example.org/video/555' })
  ]);
  const result = readFavoritesPage(page, { href: FAVORITES_URL });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.items.map(({ id, title, kind }) => ({ id, title, kind })), [
    { id: '7000000000000000001', title: 'First', kind: 'video' }, { id: '222', title: 'Gallery', kind: 'gallery' }
  ]);
});

test('stops on unrelated pages, apparent Likes tabs, and verification', () => {
  const loc = { href: FAVORITES_URL };
  assert.equal(readFavoritesPage({}, { href: 'https://www.douyin.com/user/self?showTab=like' }).status, 'wrong-page');
  assert.equal(readFavoritesPage(fixture('喜欢'), loc).status, 'wrong-page');
  assert.equal(readFavoritesPage(fixture('收藏', [], [node({ text: '安全验证' })]), loc).status, 'needs-user');
  assert.equal(readFavoritesPage(fixture('收藏'), loc).status, 'no-works');
});
