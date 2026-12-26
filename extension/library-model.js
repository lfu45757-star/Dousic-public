export const FAVORITES_URL = 'https://www.douyin.com/user/self?from_tab_name=main&showTab=favorite_collection';
export const MAX_ITEMS = 100_000;
export const MAX_BYTES = 64 * 1024 * 1024;
export class LibraryInputError extends Error {}
const kinds = new Set(['video', 'gallery', 'live-gallery']);
const coverDomains = ['douyinpic.com', 'douyincdn.com', 'douyinstatic.com', 'byteimg.com', 'ibytedtos.com', 'bytecdn.cn', 'pstatp.com'];
const validId = (id) => typeof id === 'string' && /^\d{1,30}$/.test(id);
const isCardMusic = item => item?.kind === 'music' && item.identity === 'visible-card' &&
  typeof item.id === 'string' && /^card:[a-f\d]{64}$/.test(item.id);
const validDuration = seconds => Number.isInteger(seconds) && seconds > 0 && seconds <= 359_999;
const clean = (value, length) => typeof value === 'string' ? value.trim().slice(0, length) : '';

function safeMusicPath(path, id) {
  if (typeof path !== 'string' || /[?#\s\u0000-\u001f]|%2f|%5c|%00/i.test(path)) return null;
  const matched = path.match(/^\/music\/(?:[^/\\]{1,320}-)?(\d{1,30})\/?$/u);
  return matched?.[1] === id ? path.replace(/\/$/, '') : null;
}

export function safeCover(value) {
  if (typeof value !== 'string' || value.length > 16_384) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      coverDomains.some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`))) return url.href;
  } catch { /* Optional metadata. */ }
  return null;
}

export function musicCover(raw) {
  const coverUrl = safeCover(raw?.coverUrl);
  const fallback = safeCover(raw?.coverFallbackUrl);
  const width = raw?.coverWidth;
  return {
    coverUrl: coverUrl || fallback,
    ...(coverUrl && fallback && coverUrl !== fallback && { coverFallbackUrl: fallback }),
    ...(coverUrl && Number.isInteger(width) && width > 0 && width <= 4096 && { coverWidth: width })
  };
}

export function preferMusicCover(previous, current) {
  const old = musicCover(previous);
  const fresh = musicCover(current);
  if (!fresh.coverUrl) return old;
  if (!old.coverUrl || (fresh.coverWidth || 0) >= (old.coverWidth || 0)) {
    const previousFallback = old.coverUrl === fresh.coverUrl ? old.coverFallbackUrl : old.coverUrl;
    return musicCover({ ...fresh, coverFallbackUrl: fresh.coverFallbackUrl || previousFallback });
  }
  // A later sync can refresh the fallback without discarding an explicitly higher-resolution cover.
  return musicCover({ ...old, coverFallbackUrl: fresh.coverUrl !== old.coverUrl ? fresh.coverUrl : old.coverFallbackUrl });
}

export function normalizeItem(raw) {
  const localCard = isCardMusic(raw);
  if ((!validId(raw?.id) && !localCard) || (!kinds.has(raw.kind) && raw.kind !== 'music')) return null;
  if (localCard && (!clean(raw.title, 300) || !clean(raw.author, 150) || !validDuration(raw.durationSeconds))) return null;
  const musicPath = raw.kind === 'music' ? safeMusicPath(raw.musicPath, raw.id) : null;
  if (raw.kind === 'music' && raw.musicPath != null && !musicPath) return null;
  const time = typeof raw.publishedAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(raw.publishedAt)
    ? Date.parse(raw.publishedAt) : NaN;
  return {
    id: raw.id,
    title: clean(raw.title, 1_000),
    author: clean(raw.author, 150),
    kind: raw.kind,
    pathType: raw.pathType === 'note' ? 'note' : 'video',
    ...(localCard && { identity: 'visible-card' }),
    ...(musicPath && { musicPath }),
    ...(raw.kind === 'music' && validDuration(raw.durationSeconds) && { durationSeconds: raw.durationSeconds }),
    publishedAt: Number.isFinite(time) ? new Date(time).toISOString() : null,
    ...(raw.kind === 'music' ? musicCover(raw) : { coverUrl: safeCover(raw.coverUrl) })
  };
}

export function workUrl(item) {
  if (isCardMusic(item)) return null;
  if (!validId(item.id)) throw new LibraryInputError('作品编号无效。');
  if (item.kind === 'music') {
    if (item.musicPath == null) return null;
    const path = safeMusicPath(item.musicPath, item.id);
    if (!path) throw new LibraryInputError('音乐链接无效。');
    return `https://www.douyin.com${path}`;
  }
  return `https://www.douyin.com/${item.pathType === 'note' ? 'note' : 'video'}/${item.id}`;
}

export function importMyLike(raw) {
  if (raw?.format !== 'mylike.library' || raw.version !== 3 || raw.source?.kind !== 'douyin.favorites') {
    throw new LibraryInputError('请选择 MyLike 导出的收藏清单（v3 JSON），不支持「喜欢」清单或 .dylist 备份。');
  }
  if (!Array.isArray(raw.items) || raw.items.length > MAX_ITEMS || !Array.isArray(raw.folders)) {
    throw new LibraryInputError('收藏清单无效：缺少作品或收藏夹数据，或作品超过 10 万件。');
  }
  const items = new Map();
  for (const row of raw.items) {
    const item = normalizeItem(row);
    if (!item || !kinds.has(item.kind)) throw new LibraryInputError('收藏清单中有作品的编号或类型无效。');
    // MyLike's export omits the observed website path; its share links use /video/.
    item.pathType = 'video';
    if (!items.has(item.id)) items.set(item.id, item);
  }
  const folderIds = new Set();
  const folders = [];
  for (const folder of raw.folders) {
    if (!folder || typeof folder.id !== 'string' || !folder.id || folder.id.length > 150 ||
        folderIds.has(folder.id) || !Array.isArray(folder.workIds)) continue;
    folderIds.add(folder.id);
    folders.push({ id: folder.id, title: clean(folder.title, 150) || '未命名收藏夹',
      workIds: [...new Set(folder.workIds.filter(id => items.has(id)))] });
  }
  return { label: clean(raw.source.label, 150) || 'MyLike 收藏清单', items: [...items.values()], folders };
}

export function importLocalLibrary(raw) {
  if (raw?.format === 'mylike.library') return importMyLike(raw);
  if (raw?.app !== 'DouyinShuffle' || raw.format !== 2 || !Array.isArray(raw.items)) {
    throw new LibraryInputError('请选择有效的 .dylist 作品清单，或 MyLike 导出的 v3 收藏 JSON。');
  }
  if (raw.items.length > MAX_ITEMS) throw new LibraryInputError('本地清单超过 10 万件作品。');
  const items = new Map();
  for (const row of raw.items) {
    const time = row?.CreateTime;
    const publishedAt = Number.isSafeInteger(time) && time > 0 && time <= 253402300799
      ? new Date(time * 1000).toISOString() : null;
    const item = normalizeItem({ id: row?.AwemeId, title: row?.Desc, author: row?.AuthorName,
      coverUrl: row?.CoverUrl, kind: row?.Status === 2 ? 'gallery' : 'video', publishedAt });
    if (!item) throw new LibraryInputError('.dylist 中有作品的编号无效。');
    if (!items.has(item.id)) items.set(item.id, item);
  }
  return { label: '本地作品（.dylist）', items: [...items.values()], folders: [] };
}

export function mergePage(library, rows) {
  return mergeRows(library, rows, '抖音作品', item => kinds.has(item.kind));
}

export function mergeMusic(library, rows) {
  return mergeRows(library, rows, '收藏音乐', item => item.kind === 'music');
}

function mergeRows(library, rows, label, accept) {
  const existing = new Map((library?.items ?? []).map(item => [item.id, item]));
  const previousSize = existing.size;
  for (const row of rows) {
    const item = normalizeItem(row);
    if (!item || !accept(item)) continue;
    const previous = existing.get(item.id);
    if (!previous && existing.size >= MAX_ITEMS) throw new LibraryInputError('本地收藏库已达到 10 万件作品的上限。');
    existing.set(item.id, mergeItem(previous, item));
  }
  return { library: { label, items: [...existing.values()], folders: [] }, added: existing.size - previousSize };
}

function mergeItem(previous, item) {
  if (!previous) return item;
  const merged = {
    ...item, title: item.title || previous.title, author: item.author || previous.author,
    publishedAt: previous.publishedAt || item.publishedAt,
    ...(item.kind === 'music' ? preferMusicCover(previous, item) : { coverUrl: item.coverUrl || previous.coverUrl }),
    ...(previous.musicPath && !item.musicPath && { musicPath: previous.musicPath }),
    ...(previous.durationSeconds && !item.durationSeconds && { durationSeconds: previous.durationSeconds })
  };
  return Object.keys(merged).length === Object.keys(previous).length &&
    Object.keys(merged).every(key => merged[key] === previous[key]) ? previous : merged;
}

// Stage only changed rows. Do not mutate the snapshot before IndexedDB commits.
export function musicChanges(index, rows) {
  const changes = new Map();
  let added = 0;
  for (const raw of rows) {
    const item = normalizeItem(raw);
    if (item?.kind !== 'music') continue;
    const previous = changes.get(item.id) || index.get(item.id);
    if (!previous) {
      if (index.size + added >= MAX_ITEMS) throw new LibraryInputError('本地收藏库已达到 10 万件作品的上限。');
      added++;
    }
    const next = mergeItem(previous, item);
    if (next !== previous) changes.set(item.id, next);
  }
  return { changes, added };
}

const byTitle = new Intl.Collator('zh-CN');
const searchIndex = new WeakMap();
const titleOrders = new WeakMap();

export function selectItems(library, { query = '', kind = 'all', order = 'saved', folder = '' } = {}) {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  const selected = library.folders.find(value => value.id === folder);
  const members = selected ? new Set(selected.workIds) : null;
  let items = library.items;
  if (order === 'title') {
    let sorted = titleOrders.get(items);
    if (!sorted) {
      sorted = items.slice().sort((a, b) => byTitle.compare(a.title, b.title));
      titleOrders.set(items, sorted);
    }
    items = sorted;
  }
  if (!members && kind === 'all' && !terms.length && (order === 'saved' || order === 'title')) return items.slice();
  const result = items.filter(item => {
    if (members && !members.has(item.id)) return false;
    if (kind === 'gallery' && item.kind !== 'gallery' && item.kind !== 'live-gallery') return false;
    if (kind !== 'gallery' && kind !== 'all' && item.kind !== kind) return false;
    if (!terms.length) return true;
    let haystack = searchIndex.get(item);
    if (haystack === undefined) {
      haystack = (item.title + ' ' + item.author).toLocaleLowerCase();
      searchIndex.set(item, haystack);
    }
    return terms.every(term => haystack.includes(term));
  });
  if (order === 'newest' || order === 'oldest') {
    const direction = order === 'newest' ? -1 : 1;
    result.sort((a, b) => !a.publishedAt ? Number(Boolean(b.publishedAt)) : !b.publishedAt ? -1 :
      direction * a.publishedAt.localeCompare(b.publishedAt));
  }
  return result;
}

// Current website order first. An incomplete sync must never prune local-only rows.
export function orderMusic(items, ids) {
  if (!ids?.length) return items;
  const unseen = new Map(items.map(item => [item.id, item]));
  const sorted = [];
  for (const id of ids) {
    const item = unseen.get(id);
    if (item) { sorted.push(item); unseen.delete(id); }
  }
  return sorted.concat([...unseen.values()]);
}
