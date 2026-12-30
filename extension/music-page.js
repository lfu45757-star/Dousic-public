// Runs on the rendered first-party Favorites page for tab warmup, lookup or sync.
// No requests, credentials or page state outside the visible DOM are used.
// One instance per document. A new sync never inherits the previous scroll
// position or deduplication set. Playback always rechecks the live DOM.
export function createMusicReader(page = document, location = window.location) {
  let runId, scan;
  return (options = {}) => {
    if (options.release) {
      if (options.release === runId) { runId = null; scan = null; }
      return;
    }
    if (!options.runId || options.runId !== runId) {
      runId = options.runId;
      scan = runId ? { sent: new Set(), cards: new WeakMap() } : null;
    }
    return readMusicStep(options, page, location, scan);
  };
}

export function readMusicStep(options = {}, page = document, location = window.location, scan = null) {
  const current = new URL(location.href);
  let sessionConfirmed = false;
  const empty = status => ({ status, items: [], moved: false, sessionConfirmed });
  const firstParty = url => url.origin === 'https://www.douyin.com' && !url.username && !url.password;
  const profilePath = url => url.pathname.replace(/\/$/, '');
  const collectionTab = url => ['favorite_collection', 'favorite_music', 'music'].includes(url.searchParams.get('showTab'));
  if (!firstParty(current)) return empty('wrong-page');

  function visualRect(node) {
    const box = node.getBoundingClientRect();
    if (box.width && box.height || page.defaultView.getComputedStyle(node).display !== 'contents') return box;
    const range = page.createRange();
    range.selectNodeContents(node);
    return range.getBoundingClientRect();
  }
  // Computed styles are stable during one synchronous read, not between steps.
  const styles = new WeakMap();
  function visible(node) {
    // aria-hidden affects accessibility, not whether pixels/text are rendered on the page.
    if (!node || node.closest('[hidden]')) return false;
    if (!node.getClientRects().length) {
      const box = visualRect(node);
      if (!box.width || !box.height) return false;
    }
    for (let n = node; n; n = n.parentElement) {
      let style = styles.get(n);
      if (!style) { style = page.defaultView.getComputedStyle(n); styles.set(n, style); }
      if (style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false;
    }
    return true;
  }
  const captcha = '#captcha_container,[data-e2e="captcha-container"],iframe[title*="验证码"],iframe[title*="安全验证"]';
  const dialogs = [...page.querySelectorAll(`[role="dialog"],dialog,[aria-modal="true"],[data-e2e="login-modal"],[data-e2e="login-panel"],${captcha}`)].filter(visible);
  const text = node => (node?.innerText || node?.textContent || '').trim();
  if (dialogs.some(node => node.matches(captcha) ||
      /安全验证|人机验证|访问频繁|请求频繁|滑块|拖动.*验证|captcha|too many requests/i.test(text(node)))) return empty('verification');
  if (dialogs.some(node => /登录|扫码|sign in|log in/i.test(text(node)))) return empty('needs-login');

  const named = node => (node.getAttribute('aria-label') || text(node)).trim()
    .replace(/\s*[（(]?\d+[+＋]?[）)]?\s*$/, '').trim();
  const selected = node => node.matches('[aria-selected="true"],[aria-pressed="true"],[aria-current="page"],[aria-current="true"],[data-state="active"]');
  const isFavorites = node => /^(我的收藏|收藏|Favorites)$/iu.test(named(node));
  const isMusic = node => /^(收藏的音乐|收藏音乐|我的音乐|音乐收藏|音乐|Music|Saved music)$/iu.test(named(node));
  const controlVisible = node => visible(node) && !node.closest('[inert],[aria-hidden="true"]');
  const controls = [...page.querySelectorAll('[role="tab"],[role="button"],button,a[aria-current],a[aria-controls],a[href*="showTab="],a[href*="edit"],[data-e2e="profile-edit-button"],[data-e2e="user-tab"],[data-e2e="favorite-music-tab"]')].filter(controlVisible);
  const ownControl = controls.some(node => /^(编辑资料|编辑个人资料|Edit profile)$/iu.test(named(node)));
  const path = profilePath(current);
  if (!/^\/user\/[\w.-]{1,160}$/u.test(path) || (path !== '/user/self' && !ownControl)) return empty('wrong-page');
  const favoriteTab = controls.find(node => selected(node) && isFavorites(node));
  const directlyControlled = node => {
    const id = node?.getAttribute('aria-controls');
    const panel = id ? page.getElementById(id) : null;
    return visible(panel) ? panel : null;
  };
  const favoritePanel = directlyControlled(favoriteTab);
  const renderedWorks = [...page.querySelectorAll('[data-e2e="favorite-collection-list"]')].some(visible);
  // Some variants put cards outside the ARIA-controlled tab element and render the categories as plain divs.
  // A visible active Music chip, alongside other Favorite categories, provides a bounded fallback scope.
  function findCategoryStrip() {
    const walker = page.createTreeWalker(favoritePanel || page.body, 4);
    const chips = [];
    const categories = /^(收藏夹|视频|音乐|合集|短剧)$/u;
    let node, visited = 0;
    while ((node = walker.nextNode()) && ++visited <= 40_000 && chips.length < 100) {
      const value = node.nodeValue.trim();
      const element = node.parentElement;
      if (!categories.test(value) || !visible(element) || element.closest('nav,aside,footer,[role="dialog"],dialog')) continue;
      const box = visualRect(element);
      if (box.height > 72 || box.width > 215) continue;
      chips.push({ element, value });
    }
    function highlighted(node) {
      for (let n = node, depth = 0; n && depth < 3; n = n.parentElement, depth++) {
        if (selected(n) || n.getAttribute('data-active') === 'true') return true;
      }
      const rgb = page.defaultView.getComputedStyle(node).color.match(/\d+(?:\.\d+)?/g)?.slice(0, 3).map(Number);
      return Boolean(rgb && rgb[0] >= 140 && rgb[0] - rgb[1] > 45 && rgb[0] - rgb[2] > 28);
    }
    for (const chip of chips) {
      if (chip.value !== '音乐') continue;
      for (let strip = chip.element.parentElement, depth = 0; strip && depth < 5; strip = strip.parentElement, depth++) {
        const { height } = strip.getBoundingClientRect();
        if (height > 105) break;
        const related = chips.filter(other => strip.contains(other.element));
        if (new Set(related.map(other => other.value)).size < 3 || !related.some(other => other.value === '收藏夹' || other.value === '视频')) continue;
        return { strip, chip: chip.element, active: highlighted(chip.element) && related.some(other => other.value !== '音乐' && !highlighted(other.element)) };
      }
    }
    return null;
  }
  const musicTabs = controls.filter(node => isMusic(node) &&
    (node.matches('[role="tab"],[aria-controls],[aria-pressed],[data-e2e="favorite-music-tab"]') ||
      favoritePanel?.contains(node) && node.matches('button,[role="button"]') || /^(我的音乐|收藏音乐|收藏的音乐|音乐收藏)$/u.test(named(node))) &&
    (!favoritePanel || favoritePanel.contains(node) || node.matches('[role="tab"]')));

  const inFavorites = Boolean(favoriteTab || collectionTab(current));
  const exactTab = inFavorites && musicTabs.find(node => node.id === 'semiTabmusic');
  const musicTab = exactTab && selected(exactTab) ? exactTab : musicTabs.find(selected);
  const explicitMusicScope = '[data-e2e="favorite-music-list"],[data-e2e="music-collection-list"],[aria-label="收藏音乐"],[aria-label="音乐收藏"]';
  const knownMusicScope = [...page.querySelectorAll(explicitMusicScope)]
    .find(node => visible(node) && !node.matches('a,button,[role="tab"],[role="button"]'));
  sessionConfirmed = Boolean(ownControl || favoriteTab || musicTab || knownMusicScope || renderedWorks);
  if (options.inspectOnly) return empty(sessionConfirmed ? 'signed-in' : 'unconfirmed');

  function choose(tab) {
    if (tab.matches('button[type="submit"],button:disabled,[aria-disabled="true"],a[target="_blank"]') || tab.closest('form')) return false;
    if (tab.matches('a')) {
      let url;
      try { url = new URL(tab.getAttribute('href'), current); } catch { return false; }
      if (!firstParty(url) || !collectionTab(url) || ![path, '/user/self'].includes(profilePath(url))) return false;
    }
    tab.click();
    return true;
  }
  if (!collectionTab(current) && !favoriteTab && !musicTab && !knownMusicScope && !renderedWorks) {
    const candidates = controls.filter(node => isFavorites(node) && node.matches('[role="tab"],[aria-controls],a[href*="showTab="]'));
    if (!options.warmOnly && options.allowFavorites && candidates.length === 1 && choose(candidates[0])) return empty('opening-favorites');
    return empty('not-favorites');
  }
  const tabPanels = musicTab && musicTab.id
    ? [...page.querySelectorAll('[role="tabpanel"][aria-labelledby]')].filter(node => visible(node) && node.getAttribute('aria-labelledby').split(/\s+/).includes(musicTab.id)) : [];
  const exactPanel = exactTab && page.getElementById('semiTabPanelmusic');
  const narrow = (visible(exactPanel) && exactPanel) || directlyControlled(musicTab) || tabPanels[0] || knownMusicScope;
  // The tab can be present before the site's event handlers are attached.
  // Ask again on a later host step, but only for a verified control.
  if (!musicTab && !narrow && exactTab && options.allowOpen && choose(exactTab)) return empty('opening');
  // Semi UI can keep an empty tabpanel and portal the actual list below it.
  // Only widen the scan under a selected favorites music category.
  const strip = inFavorites ? findCategoryStrip() : null;
  const boundary = strip?.active ? strip.strip : (musicTab || (visible(exactPanel) && exactTab) || null);
  const canExpand = Boolean(boundary && inFavorites);
  let scope = narrow;
  if (canExpand) {
    const containing = [visible(exactPanel) ? null : favoritePanel, boundary.closest('main,[role="main"]'), page.body].find(root =>
      root && root.contains(boundary) && (!narrow || root.contains(narrow)));
    scope = containing || narrow;
  }
  if (!scope) {
    if (!musicTab && musicTabs.length === 1 && options.allowOpen && choose(musicTabs[0])) return empty('opening');
    return empty(musicTab ? 'unreadable' : 'no-tab');
  }
  // Warming the verified tab must not read tracks, scroll, play or save anything.
  if (options.warmOnly) return empty('music-tab');
  const retained = canExpand && (strip?.active || musicTab) ? retainedMusicList(boundary, scope) : null;
  if (options.warmRows) {
    const count = retained && visible(retained) ? warmMusicRows(retained, options.warmRows) : 0;
    return { ...empty('warm-rows'), count };
  }
  const chipBounds = canExpand ? visualRect(boundary) : null;
  function inMusicArea(node) {
    if (narrow?.contains(node)) return true;
    if (!canExpand || !node || boundary.contains(node)) return false;
    if (retained?.contains(node)) return true;
    const chip = chipBounds;
    const box = visualRect(node);
    return Boolean(boundary.compareDocumentPosition(node) & 4) && box.top >= chip.bottom - 6 && box.right > chip.left + 15;
  }

  const items = new Map();
  const resolved = new Map();
  const order = new Map();
  const blockedAreas = 'header,footer,nav,aside,dialog,[role="dialog"],section[aria-label*="推荐"],[data-e2e*="music-recommend"]';
  const playback = options.playback;
  const numericPlayback = typeof playback?.id === 'string' && /^\d{1,30}$/.test(playback.id);
  const playRows = new Set();

  function rememberPlayRow(row) {
    for (const previous of playRows) {
      if (previous.contains(row)) return;
      if (row.contains(previous)) playRows.delete(previous);
    }
    playRows.add(row);
  }
  let first = null;
  for (const link of scope.querySelectorAll('a[href*="/music/"]')) {
    if (!inMusicArea(link) || !visible(link) || link.closest(blockedAreas)) continue;
    let url;
    try { url = new URL(link.getAttribute('href'), current); } catch { continue; }
    const route = url.pathname.match(/^\/music\/(?:[^/\\]{1,320}-)?(\d{1,30})\/?$/u);
    if (url.origin !== current.origin || url.username || url.password || !route || /%2f|%5c|%00/i.test(url.pathname)) continue;
    first ??= link;
    const id = route[1];
    if (numericPlayback && id !== playback.id) continue;
    if (scan && (scan.sent.has(id) || items.size > 256)) { resolved.set(link, id); continue; }
    const row = link.closest('[data-e2e="music-item"],[data-music-id],[role="listitem"],li') || link;
    const song = row.querySelector('[data-e2e="music-title"],[data-e2e="music-name"]');
    const artist = row.querySelector('[data-e2e="music-artist"],[data-e2e="music-author"]');
    const image = link.querySelector('img') || row.querySelector('img');
    const title = (visible(song) && text(song)) || link.getAttribute('title') || link.getAttribute('aria-label') || text(link) || image?.getAttribute('alt') || '';
    const author = (visible(artist) && text(artist)) || '';
    const candidate = { id, kind: 'music', musicPath: url.pathname.replace(/\/$/, ''),
      title: title.trim().slice(0, 300), author: author.trim().slice(0, 150),
      ...imageCover(image) };
    if (!items.has(id) || (!items.get(id).title && candidate.title)) items.set(id, candidate);
    if (!order.has(id)) order.set(id, link);
    resolved.set(link, id);
    if (numericPlayback && id === playback.id) rememberPlayRow(row);
  }
  // Some list layouts show a track row instead of a navigable link. Keep only explicit track IDs in the proven music pane.
  for (const row of scope.querySelectorAll('[data-music-id]')) {
    if (!inMusicArea(row) || !visible(row) || row.closest(blockedAreas)) continue;
    const id = row.getAttribute('data-music-id');
    if (!/^\d{1,30}$/.test(id || '')) continue;
    if (numericPlayback && id !== playback.id) { first ??= row; continue; }
    if (scan && (scan.sent.has(id) || items.size > 256)) { first ??= row; resolved.set(row, id); continue; }
    if (items.has(id)) {
      resolved.set(row, id);
      if (numericPlayback && id === playback.id) rememberPlayRow(row);
      continue;
    }
    const song = row.querySelector('[data-e2e="music-title"],[data-e2e="music-name"]');
    const artist = row.querySelector('[data-e2e="music-artist"],[data-e2e="music-author"]');
    const image = row.querySelector('img');
    const title = (visible(song) && text(song)) || row.getAttribute('aria-label') || row.getAttribute('title') || '';
    if (!title.trim()) continue;
    first ??= row;
    items.set(id, { id, kind: 'music', title: title.trim().slice(0, 300),
      author: ((visible(artist) && text(artist)) || '').slice(0, 150),
      ...imageCover(image) });
    order.set(id, row);
    resolved.set(row, id);
    if (numericPlayback && id === playback.id) rememberPlayRow(row);
  }

  // The current web UI can display a cover, title, creator and duration in a grid of non-link cards.
  // Recover only that visible metadata; the desktop host assigns a local key, not a Douyin ID.
  const cardItems = new Map();
  const blocked = `${blockedAreas},[role="menu"],[role="tooltip"],script,style,svg`;
  const clean = value => (value || '').replace(/[\u200b\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  function duration(value) {
    value = value.replace(/\s*[:：]\s*/gu, ':').replace(/^时长[：:]?\s*/u, '');
    if (!/^(?:\d{1,3}:[0-5]\d|\d{1,2}:[0-5]\d:[0-5]\d)$/u.test(value)) return 0;
    const seconds = value.split(':').reduce((total, part) => total * 60 + Number(part), 0);
    return seconds > 0 && seconds <= 359_999 ? seconds : 0;
  }
  function absoluteCover(raw) {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096) return null;
    try {
      const url = new URL(raw, current);
      const domain = /(?:^|\.)(?:douyinpic\.com|douyincdn\.com|douyinstatic\.com|byteimg\.com|ibytedtos\.com|bytecdn\.cn|pstatp\.com)$/i;
      return url.protocol === 'https:' && !url.username && !url.password && !url.port && domain.test(url.hostname) ? url.href : null;
    } catch { return null; }
  }
  function imageCover(image) {
    if (!image) return {};
    const width = Math.max(1, Math.round(image.getBoundingClientRect().width || image.naturalWidth || 96));
    const candidates = new Map();
    const add = (raw, pixels) => {
      const url = absoluteCover(raw);
      if (url && Number.isFinite(pixels)) candidates.set(url, Math.max(candidates.get(url) || 0, Math.min(4096, Math.round(pixels))));
    };
    const fallback = absoluteCover(image.getAttribute('poster') || image.currentSrc || image.getAttribute('src')) ||
      absoluteCover(image.getAttribute('data-src'));
    add(fallback, image.naturalWidth || width);
    add(image.getAttribute('data-src'), width);
    const originImage = absoluteCover(image.getAttribute('data-original') || image.getAttribute('data-original-src'));
    const sources = [image, ...(image.closest('picture')?.querySelectorAll('source') || [])].slice(0, 10);
    for (const source of sources) {
      for (const name of ['srcset', 'data-srcset']) {
        const value = (source.getAttribute(name) || '').slice(0, 16384);
        for (const[, url, size, unit] of value.matchAll(/(?:^|,\s*)(\S+?)\s+(\d+(?:\.\d+)?)(w|x)(?=\s*(?:,|$))/gi)) {
          add(url, Number(size) * (unit.toLowerCase() === 'x' ? width : 1));
        }
      }
    }
    const ranked = [...candidates].sort((a, b) => b[1] - a[1]);
    let [coverUrl, coverWidth] = ranked[0] || [null, 0];
    if (originImage && coverWidth <= Math.max(width, image.naturalWidth || 0) && originImage !== coverUrl) {
      coverUrl = originImage;
      coverWidth = 0; // Don't claim dimensions the page hasn't provided.
    }
    const coverFallbackUrl = [fallback, ...ranked.map(([url]) => url)].find(url => url && url !== coverUrl);
    return { coverUrl, ...(coverFallbackUrl && { coverFallbackUrl }), ...(coverWidth > 0 && { coverWidth }) };
  }
  function coverIn(row) {
    const isCover = node => {
      const { width, height } = node.getBoundingClientRect();
      return width >= 24 && height >= 24 && visible(node);
    };
    const image = [...row.querySelectorAll('img,video[poster]')].find(isCover);
    if (image) return { node: image, metadata: imageCover(image) };
    for (const node of [...row.querySelectorAll('[style*="background"],[role="img"],[data-e2e="music-cover"],div,span')].slice(0, 50)) {
      if (!isCover(node)) continue;
      const value = page.defaultView.getComputedStyle(node).backgroundImage || '';
      const match = value.match(/url\((?:"([^"]*)"|'([^']*)'|([^)]*))\)/u);
      const coverUrl = absoluteCover(match?.[1] || match?.[2] || match?.[3]);
      if (coverUrl) return { node, metadata: { coverUrl } };
    }
    return null;
  }
  function labelsIn(row, marker) {
    const walker = page.createTreeWalker(row, 4); // NodeFilter.SHOW_TEXT
    const range = page.createRange();
    const lines = [];
    const ignored = /^(?:[.·…⋯︙•▶▷►⏵⏸⏯♪♫\s]+|(?:更多(?:选项)?|播放|暂停|取消收藏|分享|复制链接|more options|play|pause))$/iu;
    let node, visited = 0;
    while ((node = walker.nextNode()) && ++visited <= 80) {
      const parent = node.parentElement;
      const part = clean(node.nodeValue);
      if (!part || node === marker || (marker.nodeType === 1 && marker.contains(node)) || duration(part) || ignored.test(part) || parent?.closest(blocked) || !visible(parent)) continue;
      range.selectNodeContents(node);
      const bounds = range.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) continue;
      const mid = (bounds.top + bounds.bottom) / 2;
      let line = lines.find(entry => Math.abs(entry.mid - mid) <= Math.max(4, Math.min(bounds.height, entry.height) * 0.33));
      if (!line) { line = { mid, height: bounds.height, parts: [] }; lines.push(line); }
      line.parts.push({ left: bounds.left, right: bounds.right, raw: node.nodeValue, part });
    }
    return lines.sort((a, b) => a.mid - b.mid).map(line => {
      let previous = null, value = '';
      for (const part of line.parts.sort((a, b) => a.left - b.left)) {
        if (previous && (/\s$/u.test(previous.raw) || /^\s/u.test(part.raw) || part.left - previous.right > 3)) value += ' ';
        value += part.part;
        previous = part;
      }
      return clean(value);
    }).filter(value => value && !ignored.test(value) && !duration(value) && /[\p{L}\p{N}]/u.test(value));
  }

  const timeNodes = [];
  const timeCounts = new WeakMap();
  // A numeric link may sit inside a wider row which owns the play button.
  // Keep resolving its containing card, but skip unrelated rows on lookup.
  if (!numericPlayback || playRows.size || !first) {
    const registerTime = (marker, parent, seconds) => {
      timeNodes.push({ marker, parent, seconds });
      for (let row = parent; row && row !== scope; row = row.parentElement) timeCounts.set(row, (timeCounts.get(row) || 0) + 1);
    };
    const walker = page.createTreeWalker(scope, 4);
    let node;
    while ((node = walker.nextNode())) {
      const seconds = duration(clean(node.nodeValue));
      const parent = node.parentElement;
      if (!seconds || !inMusicArea(parent) || parent?.closest(blocked) || !visible(parent)) continue;
      registerTime(node, parent, seconds);
    }
    for (const node of scope.querySelectorAll('time,[data-e2e="music-duration"],span')) {
      if (timeCounts.has(node) || node.childElementCount < 1 || node.childElementCount > 6) continue;
      const seconds = duration(clean(text(node)));
      if (!seconds || !inMusicArea(node) || node.closest(blocked) || !visible(node)) continue;
      registerTime(node, node, seconds);
    }
    for (const node of scope.querySelectorAll('time,[aria-label],[title],[data-e2e*="duration"]')) {
      if (timeCounts.has(node) || node.childElementCount > 5) continue;
      const seconds = duration(clean(node.getAttribute('aria-label') || node.getAttribute('title') || node.getAttribute('datetime')));
      if (!seconds || !inMusicArea(node) || node.closest(blocked) || !visible(node)) continue;
      registerTime(node, node, seconds);
    }
    const walked = new WeakSet();
    for (const { marker, parent, seconds } of timeNodes) {
      if (scan && items.size + cardItems.size > 256) break;
      if (playback && !numericPlayback && seconds !== playback.durationSeconds) { first ??= parent; continue; }
      for (let row = parent, depth = 0; row && row !== scope && depth < 12; row = row.parentElement, depth++) {
        if (timeCounts.get(row) !== 1 || !inMusicArea(row)) break;
        if (walked.has(row)) break;
        walked.add(row);
        const { width, height } = row.getBoundingClientRect();
        if (width < 100 || height < 34 || height > 460) continue;
        // Recycled virtual rows can change identity without changing nodes.
        // Only skip rows whose text and duration still match a delivered item.
        const cached = scan?.cards.get(row);
        if (cached && cached.seconds === seconds && cached.text === row.textContent && scan.sent.has(cached.key)) {
          first ??= row;
          break;
        }
        const known = [...row.querySelectorAll('a[href*="/music/"],[data-music-id]')].map(node => resolved.get(node)).filter(Boolean);
        const owner = row.closest('a[href*="/music/"],[data-music-id]');
        if (resolved.has(owner)) known.push(resolved.get(owner));
        const ids = [...new Set(known)];
        if (ids.length > 1) break;
        if (numericPlayback && !ids.includes(playback.id)) continue;
        if (ids.length === 1 && !items.has(ids[0])) break;
        const cover = coverIn(row);
        if (!cover) continue;
        if (ids.length === 1) {
          const recognized = items.get(ids[0]);
          recognized.durationSeconds ??= seconds;
          if (!recognized.coverUrl || (recognized.coverWidth || 0) < (cover.metadata.coverWidth || 0)) Object.assign(recognized, cover.metadata);
          if (numericPlayback && ids[0] === playback.id) rememberPlayRow(row);
          if (matchesMusicCard(playback, recognized.title, recognized.author, seconds, recognized)) rememberPlayRow(row);
          break;
        }
        const labels = labelsIn(row, marker);
        const semanticTitle = row.querySelector('[data-e2e="music-title"],[data-e2e="music-name"]');
        const semanticAuthor = row.querySelector('[data-e2e="music-artist"],[data-e2e="music-author"]');
        const title = clean((visible(semanticTitle) && text(semanticTitle)) || labels[0]).slice(0, 300);
        const author = clean((visible(semanticAuthor) && text(semanticAuthor)) || labels.slice(1).at(-1)).slice(0, 150);
        if (!title || !author || labels.length > 5) continue;
        first ??= row;
        const key = JSON.stringify([title.normalize('NFC'), author.normalize('NFC'), seconds]);
        if (!order.has(key)) order.set(key, row);
        if (scan) scan.cards.set(row, { seconds, text: row.textContent, key });
        if (!scan?.sent.has(key) && !cardItems.has(key)) cardItems.set(key, { kind: 'music', identity: 'visible-card', title, author,
          durationSeconds: seconds, ...cover.metadata });
        if (matchesMusicCard(playback, title, author, seconds, cover.metadata)) rememberPlayRow(row);
        break;
      }
    }
  }
  if (playback && playRows.size) {
    if (playRows.size > 1) return empty('play-ambiguous');
    const row = playRows.values().next().value;
    const cover = coverIn(row);
    if (options.highlight) {
      for (const previous of page.querySelectorAll('[data-dousic-play-highlight]')) {
        previous.removeAttribute('data-dousic-play-highlight');
        previous.style.removeProperty('outline');
        previous.style.removeProperty('outline-offset');
      }
      row.setAttribute('data-dousic-play-highlight', '');
      row.style.setProperty('outline', '3px solid #ff2d62', 'important');
      row.style.setProperty('outline-offset', '-3px', 'important');
      row.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      return empty('play-located');
    }
    // Only real, uniquely named Play buttons receive the explicit user-triggered input. No generic cover/menu click.
    const buttons = [...row.querySelectorAll('button,[role="button"]')].filter(node => visible(node) && !node.closest('[inert]') &&
      !node.matches('a,[disabled],[aria-disabled="true"],[aria-haspopup],button[type="submit"]') && !node.closest('a,form') &&
      /^(播放|试听|播放音乐|播放原声|播放此音乐|Play|Play music)$/iu.test(clean(node.getAttribute('aria-label') || node.getAttribute('title') || text(node))));
    if (buttons.length === 1) {
      const button = buttons[0];
      const rect = button.getBoundingClientRect();
      const x = (rect.left + rect.right) / 2, y = (rect.top + rect.bottom) / 2;
      const hit = page.elementFromPoint(x, y);
      if (hit && button.contains(hit)) return { ...empty('play-control'), x, y, ...cover?.metadata };
    }
    // Some versions use an unlabeled filled Play triangle centered over the exact matched track's cover.
    // Verify its shape and hit region; do not click the cover based on position alone.
    if (!buttons.length) {
      const coverNode = cover?.node;
      if (coverNode) {
        const bounds = coverNode.getBoundingClientRect();
        const icons = [...row.querySelectorAll('svg,span,i')].filter(node => {
          if (!visible(node) || node.closest('a,form,[aria-haspopup],[aria-label*="取消收藏"],[title*="取消收藏"]')) return false;
          const rect = node.getBoundingClientRect();
          const x = (rect.left + rect.right) / 2, y = (rect.top + rect.bottom) / 2;
          if (rect.width < 10 || rect.height < 10 || rect.width > 66 || rect.height > 66 ||
              x < bounds.left + bounds.width * .27 || x > bounds.right - bounds.width * .27 ||
              y < bounds.top + bounds.height * .27 || y > bounds.bottom - bounds.height * .27) return false;
          if (node.tagName.toLowerCase() !== 'svg') return node.childElementCount === 0 && /^(▶|►|▷|⏵)$/u.test(text(node));
          const shapes = node.querySelectorAll('path,polygon');
          if (shapes.length !== 1) {
            const name = node.querySelector('use')?.getAttribute('href') || node.querySelector('use')?.getAttribute('xlink:href') || '';
            return /^#(?:icon[-_])?(?:music[-_])?play$/iu.test(name);
          }
          const shape = shapes[0];
          if (typeof shape.isPointInFill !== 'function' || page.defaultView.getComputedStyle(shape).fill === 'none') return false;
          const { x: left, y: top, width, height } = shape.getBBox();
          if (!width || !height) return false;
          const sample = (px, py) => shape.isPointInFill(new page.defaultView.DOMPoint(left + px * width, top + py * height));
          const heights = [.12, .24, .36, .5, .64, .76, .88];
          const leftFill = heights.filter(py => sample(.18, py)).length;
          const rightFill = heights.filter(py => sample(.78, py)).length;
          return sample(.18, .5) && sample(.78, .5) && leftFill >= 4 && rightFill >= 1 && rightFill <= 3 && leftFill >= rightFill + 2;
        });
        if (icons.length === 1) {
          const icon = icons[0];
          const rect = icon.getBoundingClientRect();
          const x = (rect.left + rect.right) / 2, y = (rect.top + rect.bottom) / 2;
          const hit = page.elementFromPoint(x, y);
          const coverHit = hit && (icon.contains(hit) || hit.contains(icon) || coverNode === hit);
          if (coverHit && row.contains(hit) && !hit.closest('a,form,[aria-haspopup],[inert],[disabled],[aria-disabled="true"],[aria-label*="取消收藏"]'))
            return { ...empty('play-control'), x, y, ...cover?.metadata };
        }
      }
    }
    return empty('play-manual');
  }
  if (playback && !first && timeNodes.length) first = timeNodes[0].parent;
  const found = [...items, ...cardItems];
  // Preserve the page's order even when numeric links and linkless cards mix.
  if (items.size && cardItems.size) found.sort(([left], [right]) => {
    const relation = order.get(left)?.compareDocumentPosition?.(order.get(right)) || 0;
    return relation & 4 ? -1 : relation & 2 ? 1 : 0;
  });
  const copy = first ? '' : text(scope).slice(0, 300);
  if (!found.length && /请求频繁|访问频繁|安全验证|人机验证|captcha/i.test(copy)) return empty('verification');
  if (!found.length && /未登录|请登录|登录后查看|扫码登录/i.test(copy)) return empty('needs-login');
  if (!found.length && /暂无(?:收藏的?)?音乐|还没有收藏音乐|未收藏音乐|没有收藏的音乐/i.test(copy)) return empty('empty');
  if (!first && !timeNodes.length && canExpand && options.prime) {
    // Let the already-selected Music area enter the viewport once; some rows mount only after this.
    boundary.scrollIntoView({ block: 'start', behavior: 'instant' });
    return empty('priming');
  }
  if (!first) return { ...empty('no-links'), durationMarkers: timeNodes.length,
    narrowMarkers: timeNodes.filter(({ parent }) => narrow?.contains(parent)).length, scannedAfterCategory: canExpand };

  let moved = false, atStart = false;
  const more = Boolean(scan && found.length > 256);
  if ((options.advance && !more) || options.rewind) {
    let scroll = page.scrollingElement;
    for (let node = first.parentElement; node; node = node.parentElement) {
      const style = page.defaultView.getComputedStyle(node);
      if (node.clientHeight > 40 && node.scrollHeight > node.clientHeight + 4 && /auto|scroll|overlay/i.test(style.overflowY)) {
        scroll = node;
        break;
      }
    }
    atStart = Boolean(scroll && scroll.scrollTop <= 4);
    if (scroll && options.rewind && scroll.scrollTop > 4) {
      scroll.scrollTop = 0;
      if (!playback) return { ...empty('rewound'), moved: true };
      moved = true;
    } else if (options.advance && scroll && scroll.scrollTop + scroll.clientHeight + 4 < scroll.scrollHeight) {
      const before = scroll.scrollTop;
      const height = scroll.clientHeight;
      let step = Math.max(120, height * 0.8);
      // A retained list can expose many screens of cards we've just checked.
      // Walk only contiguous rendered duration markers, leaving overlap.
      // Virtual gaps, ID-only lookup and library sync keep normal steps.
      if (playback && !numericPlayback && timeNodes.length > 1) {
        const edge = scroll === page.scrollingElement ? height : scroll.getBoundingClientRect().bottom;
        let reach = edge;
        for (const { parent } of timeNodes) {
          if (!scroll.contains(parent)) continue;
          const bottom = parent.getBoundingClientRect().bottom;
          if (bottom <= reach) continue;
          if (!Number.isFinite(bottom) || bottom - reach > height * 0.55) break;
          reach = bottom;
          if (reach - edge >= 5 * height) break;
        }
        step = Math.max(step, Math.min(5 * height, reach - edge - height * 0.2));
      }
      scroll.scrollTop = Math.min(scroll.scrollHeight - height, before + step);
      moved = scroll.scrollTop > before;
    }
  }
  if (playback) return { ...empty('play-search'), moved, atStart, durationMarkers: timeNodes.length,
    loading: !moved && (scope.matches('[aria-busy="true"]') ||
      [...scope.querySelectorAll('[aria-busy="true"],[role="progressbar"]')].some(visible)) };
  // Drain the current DOM in bounded messages before advancing the scroll.
  const batch = more ? found.slice(0, 256) : found;
  if (scan) for (const [key] of batch) scan.sent.add(key);
  const loading = !more && !moved && !batch.length && (scope.matches('[aria-busy="true"]') ||
    [...scope.querySelectorAll('[aria-busy="true"],[role="progressbar"]')].some(visible));
  return { status: 'ready', items: batch.map(([, item]) => item), moved, more, loading };
}

// Only a legacy @creator label and the site's full original-sound label
// are interchangeable. Never match arbitrary prefixes or a cover by itself.
export function matchesMusicCard(target, title, author, seconds, cover) {
  const normalized = value => (value || '').replace(/[\u200b\ufeff]/g, '').replace(/\s+/gu, ' ').trim().normalize('NFC');
  if (!target || /^\d{1,30}$/.test(target.id) || seconds !== target.durationSeconds ||
      normalized(author) !== normalized(target.author)) return false;
  const saved = normalized(target.title);
  const live = normalized(title);
  if (saved === live) return true;
  const short = '@' + normalized(author);
  const full = label => label === short + '创作的原声' || label === short + ' 创作的原声';
  if (!author || !((saved === short && full(live)) || (live === short && full(saved)))) return false;
  const key = target.coverKey;
  if (!key || !key.startsWith('/') || key.length < 12) return false;
  return [cover?.coverUrl, cover?.coverFallbackUrl].some(url => {
    if (!url) return false;
    try { return new URL(url).pathname.split('~')[0] === key; }
    catch { return false; }
  });
}

// A sticky category bar can cover earlier rows without unmounting them.
// Only extend the search to the same list in the active category's section.
export function retainedMusicList(boundary, scope) {
  for (let section = boundary.parentElement, depth = 0; section && depth < 8 && section !== scope;
       section = section.parentElement, depth++) {
    const lists = [...section.querySelectorAll('ul')].filter(list =>
      !boundary.contains(list) && !list.contains(boundary) && (boundary.compareDocumentPosition(list) & 4) &&
      !list.parentElement.closest('ul') &&
      !list.closest('header,footer,nav,aside,dialog,[role="dialog"],[data-e2e*="recommend"]') &&
      list.querySelector(':scope > li'));
    if (lists.length) return lists.length === 1 ? lists[0] : null;
  }
  return null;
}

// Move only to an existing row, never to an assumed song index. A virtual
// list that recycles the same number of rows is stopped by the host.
export function warmMusicRows(list, limit) {
  const count = list.childElementCount;
  if (!count || !Number.isInteger(limit) || limit < 1) return 0;
  const last = list.lastElementChild;
  if (!last?.matches('li') || !last.querySelector('img,video[poster],[data-e2e="music-cover"]') ||
      !/\b\d{1,3}[:：][0-5]\d\b/u.test(last.textContent)) return 0;
  if (count < Math.min(limit, 320))
    last.scrollIntoView({ block: 'end', inline: 'nearest', behavior: 'instant' });
  return count;
}
