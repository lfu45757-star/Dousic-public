import assert from 'node:assert/strict';
import test from 'node:test';
import { MUSIC_GAP, MUSIC_STRIDE, musicColumns, musicWindow, musicJumpOffset } from '../extension/music-viewport.js';

test('compact music cards use one to three columns depending on room', () => {
  assert.equal(musicColumns(380), 1);
  assert.equal(musicColumns(600), 2);
  assert.equal(musicColumns(750), 3);
  assert.equal(musicColumns(1600), 3);
});

test('jump goes directly to the desired row without mounting the preceding tracks', () => {
  const width = 950;
  const row = musicJumpOffset(260, width);
  const range = musicWindow(302, width, row, 700);
  assert.equal(range.first, 259);
  assert.ok(range.start > 200 && range.end - range.start < 50);
  assert.ok(259 >= range.start && 259 < range.end);
});

test('a 100k-track list keeps total scroll space while only mounting a small window at either end', () => {
  const count = 100_000;
  for (const offset of [-400, 4000, musicJumpOffset(count, 1100)]) {
    const range = musicWindow(count, 1100, offset, 780);
    const innerRows = Math.ceil((range.end - range.start) / range.columns);
    assert.equal(range.before + innerRows * MUSIC_STRIDE - MUSIC_GAP + range.after,
      Math.ceil(count / range.columns) * MUSIC_STRIDE - MUSIC_GAP);
    assert.ok(range.end - range.start < 50);
  }
  const empty = musicWindow(0, 1100, 0, 780);
  assert.equal(empty.end, 0);
  assert.equal(empty.after, 0);
});
