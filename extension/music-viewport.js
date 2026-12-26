export const MUSIC_ROW = 100;
export const MUSIC_GAP = 12;
export const MUSIC_STRIDE = MUSIC_ROW + MUSIC_GAP;

export function musicColumns(width) {
  return Math.max(1, Math.min(3, Math.floor((width + MUSIC_GAP) / (228 + MUSIC_GAP))));
}

export function musicWindow(count, width, offset, height, overscan = 3) {
  const columns = musicColumns(width);
  const rows = Math.ceil(count / columns);
  const first = Math.min(Math.max(0, rows - 1), Math.max(0, Math.floor(offset / MUSIC_STRIDE)));
  const last = Math.min(rows, Math.max(first + 1, Math.ceil((offset + height) / MUSIC_STRIDE)));
  const from = Math.max(0, first - overscan);
  const to = Math.min(rows, last + overscan);
  return {
    columns, start: from * columns, end: Math.min(count, to * columns),
    first: count ? first * columns + 1 : 0, last: Math.min(count, last * columns),
    before: from * MUSIC_STRIDE, after: (rows - to) * MUSIC_STRIDE
  };
}

export function musicJumpOffset(index, width) {
  return Math.floor((index - 1) / musicColumns(width)) * MUSIC_STRIDE;
}
