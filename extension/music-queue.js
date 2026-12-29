export const playbackModes = Object.freeze({ sequential: '顺序播放', shuffle: '随机播放', repeat: '单曲循环' });

// One hint per handoff. Looking ahead must not advance the shuffle bag or
// history. When the final ticks arrive, keep the existing hint but don't
// start a new navigation too late to benefit the next track.
export function planHandoff(queue, mode, state, pending) {
  // A temporary buffer stall shouldn't discard a standby already on its way.
  const retaining = state.phase === 'buffering' && pending?.requestId === state.requestId;
  if ((!retaining && state.phase !== 'playing') || !state.hasPosition || !Number.isFinite(state.duration) ||
      !Number.isFinite(state.position) || state.position < 1.5) return null;
  const left = state.duration - state.position;
  if (left > 12 || state.duration <= 0) return null;
  // Media clocks can reach the exact duration one tick before "ended".
  const next = queue.peekNext(state.trackId, mode);
  if (!next || next.id === state.trackId) return null;
  if (pending?.requestId === state.requestId && pending.track.id === next.id) return pending;
  return !retaining && left >= 4 ? { requestId: state.requestId, track: next } : null;
}

export function createMusicQueue(items, random = Math.random) {
  const tracks = new Map(items.filter(item => item.kind === 'music').map(item => [item.id, item]));
  const order = [...tracks.keys()];
  const indexes = new Map(order.map((id, index) => [id, index]));
  let bag = [];
  let trail = [];
  let cursor = -1;

  function start(id) {
    trail = tracks.has(id) ? [id] : [];
    cursor = trail.length - 1;
    bag = [];
  }
  function peekNext(id, mode, manual = false) {
    if (!tracks.has(id)) return null;
    if (mode !== 'shuffle') return tracks.get(mode === 'repeat' && !manual ? id : order[indexes.get(id) + 1]) ?? null;
    if (order.length <= 1) return null;
    if (trail[cursor] !== id) start(id);
    if (trail[cursor + 1]) return tracks.get(trail[cursor + 1]);
    if (!bag.length) {
      bag = order.filter(key => key !== id);
      for (let i = bag.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [bag[i], bag[j]] = [bag[j], bag[i]];
      }
    }
    return tracks.get(bag.at(-1)) ?? null;
  }
  function next(id, mode, manual = false) {
    const item = peekNext(id, mode, manual);
    if (!item) return null;
    if (mode !== 'shuffle') start(item.id);
    else if (trail[cursor + 1] === item.id) cursor++;
    else {
      if (trail.length >= 4096) { trail.shift(); cursor--; }
      trail.push(bag.pop());
      cursor++;
    }
    return item;
  }
  function peekPrevious(id, mode) {
    if (mode === 'shuffle') return trail[cursor] === id && cursor > 0 ? tracks.get(trail[cursor - 1]) : null;
    return tracks.get(order[(indexes.get(id) ?? 0) - 1]) ?? null;
  }
  function previous(id, mode) {
    const item = peekPrevious(id, mode);
    if (item && mode === 'shuffle') cursor--;
    else if (item) start(item.id);
    return item;
  }

  return { start, next, previous, peekNext, peekPrevious };
}
