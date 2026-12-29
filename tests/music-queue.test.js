import assert from 'node:assert/strict';
import test from 'node:test';
import { createMusicQueue, playbackModes, planHandoff } from '../extension/music-queue.js';
import { mergeMusic, preferMusicCover } from '../extension/library-model.js';

const track = id => ({ id, kind: 'music', title: `Track ${id}` });
const tracks = ['1', '2', '3', '4'].map(track);

const nearingEnd = { phase: 'playing', requestId: 'request', trackId: '1', duration: 30, position: 19, hasPosition: true };

test('preparation is bounded, retains the same hint, and never starts playback on its own', () => {
  const queue = createMusicQueue(tracks);
  queue.start('1');
  const hint = planHandoff(queue, 'sequential', nearingEnd);
  assert.equal(hint.track.id, '2');
  for (const position of [20, 26, 29.99, 30])
    assert.equal(planHandoff(queue, 'sequential', { ...nearingEnd, position }, hint), hint);
  for (const changes of [{ position: 0 }, { position: 15 }, { phase: 'paused' }, { phase: 'ended' },
    { duration: Infinity }, { hasPosition: false }, { trackId: '4' }])
    assert.equal(planHandoff(queue, 'sequential', { ...nearingEnd, ...changes }, hint), null);
  assert.equal(planHandoff(queue, 'sequential', { ...nearingEnd, position: 29 }), null);
  assert.equal(planHandoff(queue, 'repeat', nearingEnd, hint), null);
  assert.equal(queue.next('1', 'sequential'), hint.track);
});

test('preparation follows shuffle without consuming history and does not reuse a stale request', () => {
  const queue = createMusicQueue(tracks, () => .23);
  queue.start('1');
  const hint = planHandoff(queue, 'shuffle', nearingEnd);
  assert.notEqual(planHandoff(queue, 'shuffle', { ...nearingEnd, requestId: 'new' }, hint), hint);
  assert.equal(queue.peekPrevious('1', 'shuffle'), null);
  assert.equal(queue.next('1', 'shuffle'), hint.track);
  assert.equal(queue.previous(hint.track.id, 'shuffle').id, '1');
});

test('sequential follows the selected list order and finishes without wrapping', () => {
  const queue = createMusicQueue([tracks[3], tracks[1], { id: '8', kind: 'video' }, tracks[0]]);
  assert.equal(queue.next('4', 'sequential'), tracks[1]);
  assert.equal(queue.next('2', 'sequential'), tracks[0]);
  assert.equal(queue.next('1', 'sequential'), null);
});

test('shuffle consumes a full bag without an immediate repeat across bags', () => {
  const queue = createMusicQueue(tracks, () => .5);
  let current = tracks[0];
  const played = new Set([current.id]);
  for (let n = 0; n < tracks.length - 1; n++) {
    current = queue.next(current.id, 'shuffle');
    assert.equal(played.has(current.id), false);
    played.add(current.id);
  }
  assert.notEqual(queue.next(current.id, 'shuffle').id, current.id);
  assert.equal(createMusicQueue([current]).next(current.id, 'shuffle'), null);
});

test('single-track loop always chooses that track, even after changing modes', () => {
  const queue = createMusicQueue(tracks);
  assert.equal(queue.next('3', 'repeat'), tracks[2]);
  assert.equal(queue.next('3', 'sequential'), tracks[3]);
  assert.equal(queue.next('4', 'repeat'), tracks[3]);
  assert.deepEqual(Object.values(playbackModes), ['顺序播放', '随机播放', '单曲循环']);
});

test('a resync keeps a higher-resolution cover and supplies a safe low-resolution fallback', () => {
  const low = 'https://example.douyinpic.com/thumb-48.webp';
  const high = 'https://example.douyinpic.com/thumb-384.webp';
  const previous = mergeMusic({ items: [] }, [{ ...tracks[0], coverUrl: low, coverWidth: 48 }]).library;
  const synced = mergeMusic(previous, [{ ...tracks[0], coverUrl: high, coverWidth: 384 }]).library;
  assert.equal(synced.items[0].coverUrl, high);
  assert.equal(synced.items[0].coverFallbackUrl, low);
  const newer = mergeMusic(synced, [{ ...tracks[0], coverUrl: low, coverWidth: 48 }]).library;
  assert.equal(newer.items[0].coverWidth, 384);
  assert.equal(newer.items[0].coverUrl, high);
  assert.equal(preferMusicCover(newer.items[0], { coverUrl: 'https://unrelated.test/cover.png', coverWidth: 1024 }).coverUrl, high);
});

test('preview reserves the same shuffle choice and previous/next traverse the actual shuffle history', () => {
  const queue = createMusicQueue(tracks, () => .48);
  queue.start(tracks[0].id);
  assert.equal(queue.peekPrevious(tracks[0].id, 'shuffle'), null);
  const planned = queue.peekNext(tracks[0].id, 'shuffle');
  assert.equal(queue.peekNext(tracks[0].id, 'shuffle'), planned);
  assert.equal(queue.next(tracks[0].id, 'shuffle'), planned);
  assert.equal(queue.previous(planned.id, 'shuffle'), tracks[0]);
  assert.equal(queue.next(tracks[0].id, 'shuffle'), planned);
  assert.equal(queue.next('3', 'repeat', true), tracks[3]);
});

test('a buffer stall keeps only the current prepared target, never starts a fresh one', () => {
  const queue = createMusicQueue(tracks);
  const pending = planHandoff(queue, 'sequential', nearingEnd);
  const stall = { ...nearingEnd, phase: 'buffering' };
  assert.equal(planHandoff(queue, 'sequential', stall, pending), pending);
  assert.equal(planHandoff(queue, 'sequential', stall), null);
  assert.equal(planHandoff(queue, 'sequential', { ...stall, requestId: 'new' }, pending), null);
  assert.equal(planHandoff(queue, 'repeat', stall, pending), null);
  assert.equal(planHandoff(queue, 'sequential', { ...stall, position: 1 }, pending), null);
});
