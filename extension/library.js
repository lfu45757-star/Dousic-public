import { FAVORITES_URL, LibraryInputError, musicCover, preferMusicCover, selectItems, workUrl } from './library-model.js';
import { emptyLibrary, readLibrary, updateLibrary, readMusicLibrary, saveMusicBatch, saveMusicOrder, clearMusicLibrary } from './storage.js';
import { createMusicQueue, playbackModes, planHandoff } from './music-queue.js';
import { MUSIC_ROW, MUSIC_GAP, musicJumpOffset, musicWindow } from './music-viewport.js';

const $ = selector => document.querySelector(selector);
const extension = typeof globalThis.chrome?.runtime?.getURL === 'function';
const desktop = globalThis.chrome?.webview;
const fmt = new Intl.NumberFormat('zh-CN');
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' });
const size = 24;
let pendingSave = Promise.resolve();
const syncOrder = new Set();
let originalIds;
function reportCounts(items, seen = 0) {
  if (!desktop) return;
  originalIds ??= new Set(items.map(item => item.id));
  const retained = items.reduce((n, item) => n + Number(originalIds.has(item.id)), 0);
  desktop.postMessage('library-counts:' + [items.length, originalIds.size, retained, seen].join(','));
}
const description = {
  music: '同步自己在抖音收藏的音乐。歌曲名称、作者、时长及可用的原页链接保存在本机。',
  browser: extension || desktop ? '在本机浏览从你的抖音收藏页读取的作品。' :
    '可用 Dousic 浏览器扩展读取抖音收藏。'
};
const labels = { music: '收藏音乐', browser: '网页收藏' };
const source = desktop ? 'music' : 'browser';
if (desktop) {
  $('.sidebar').remove();
  const toggle = $('#theme-toggle');
  function applyTheme(light) {
    const theme = light ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
    toggle.title = light ? '切换到夜间模式' : '切换到日间模式';
    toggle.setAttribute('aria-label', toggle.title);
    desktop.postMessage('theme:' + theme);
  }
  let light = false;
  try { light = localStorage.getItem('dousic-theme') === 'light'; } catch { /* Keep the dark default. */ }
  applyTheme(light);
  toggle.addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme !== 'light');
    try { localStorage.setItem('dousic-theme', document.documentElement.dataset.theme); }
    catch { /* The selected theme still works for this session. */ }
  });
} else {
  $('.sidebar').hidden = false;
}
let library = emptyLibrary();
let page = 0;
let loadVersion = 0;
let loaded = false;
let playingState = { phase: 'idle', title: '', message: '' };
let activeTrack = null;
let activeRequest = '';
let visibleItems = [];
let musicView = null;
let musicFrame = 0;
let playQueue = createMusicQueue([]);
let playMode = 'sequential';
let scrubTime = null;
let seekNoticeUntil = 0;
try {
  const saved = localStorage.getItem('dousic-play-mode');
  if (Object.hasOwn(playbackModes, saved)) playMode = saved;
} catch { /* Use the defaults. */ }
const phaseNames = { waiting: '等待登录或加载', running: '同步中', stopping: '正在停止', stopped: '已停止',
  complete: '本次已结束', attention: '需要处理', failed: '同步中断' };
const activity = new Set(['waiting', 'running', 'stopping']);
const sync = { id: null, phase: null, read: 0, added: 0, message: '', storageError: '' };
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('dousic-library');

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function feedback(message) { $('#feedback').textContent = message; }

function showMusicProgress() {
  if (!desktop) return;
  const active = activity.has(sync.phase);
  const panel = $('#sync-progress');
  panel.hidden = source !== 'music' || !sync.phase;
  panel.dataset.phase = sync.phase || '';
  $('#sync-state').textContent = phaseNames[sync.phase] || '';
  $('#sync-read').textContent = `${fmt.format(sync.read)} 首`;
  $('#sync-added').textContent = `${fmt.format(sync.added)} 首`;
  const message = [sync.message, sync.storageError].filter(Boolean).join(' ');
  if ($('#sync-message').textContent !== message) $('#sync-message').textContent = message;
  $('#sync-meter').hidden = sync.phase !== 'running';
  $('#sync-stop').hidden = !active;
  $('#sync-stop').disabled = sync.phase === 'stopping';
  $('#desktop-douyin').disabled = active;
  $('#desktop-douyin').textContent = active ? '同步进行中' : '同步收藏音乐';
  $('#desktop-login').disabled = active;
  if (source === 'music') $('#clear').disabled = active;
}

function restoreCommit(runId) {
  try {
    const saved = JSON.parse(sessionStorage.getItem('dousic-music-commit'));
    if (saved?.runId === runId && Number.isSafeInteger(saved.added)) return saved;
  } catch { /* The main library can operate without session storage. */ }
  return { added: 0, storageError: '' };
}

function saveCommit() {
  try { sessionStorage.setItem('dousic-music-commit', JSON.stringify({ runId: sync.id, added: sync.added, storageError: sync.storageError })); }
  catch { /* Progress is still shown in memory. */ }
}

function updateMusicProgress(data) {
  if (!Object.hasOwn(phaseNames, data.phase) || typeof data.runId !== 'string') return;
  if (sync.id !== data.runId) Object.assign(sync, restoreCommit(data.runId), { id: data.runId });
  const changed = activity.has(sync.phase) !== activity.has(data.phase);
  sync.phase = data.phase;
  if (changed && activeTrack) renderPlayer();
  sync.read = Number.isSafeInteger(data.read) && data.read >= 0 ? data.read : 0;
  const reason = typeof data.reason === 'string' && data.reason ? `（${data.reason}）` : '';
  sync.message = typeof data.message === 'string' ? `${data.message}${reason}` : '';
  showMusicProgress();
  if (source === 'music' && !library.items.length) showEmpty(false);
}

function playerTime(raw) {
  if (!Number.isFinite(raw) || raw < 0) return '--:--';
  const seconds = Math.floor(raw);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function showCover(container, { coverUrl, coverFallbackUrl }, lazy = false) {
  if (!coverUrl) return;
  const image = element('img');
  image.alt = '';
  image.hidden = !lazy;
  if (lazy) { image.loading = 'lazy'; image.decoding = 'async'; image.fetchPriority = 'low'; }
  image.referrerPolicy = 'no-referrer';
  image.addEventListener('load', () => { image.hidden = false; }, { once: true });
  let fallback = coverFallbackUrl;
  image.addEventListener('error', () => {
    if (!image.isConnected || !fallback) { image.remove(); return; }
    const next = fallback;
    fallback = null;
    image.src = next;
  });
  image.src = coverUrl;
  container.append(image);
}

function renderPlayerCover() {
  const artwork = $('#player-cover');
  const cover = preferMusicCover(activeTrack, playingState);
  const key = JSON.stringify([activeRequest, cover.coverUrl, cover.coverFallbackUrl]);
  if (artwork.dataset.key === key) return;
  artwork.dataset.key = key;
  artwork.querySelector('img')?.remove();
  showCover(artwork, cover);
}

function renderTimeline() {
  const seek = $('#player-seek');
  const meter = $('#player-meter');
  const { position, duration, hasPosition, canSeek, phase } = playingState;
  const knownDuration = Number.isFinite(duration) && duration > 0;
  const measured = hasPosition === true && Number.isFinite(position) && position >= 0;
  const enabled = measured && knownDuration && canSeek === true && ['playing', 'paused'].includes(phase);
  if (!enabled) scrubTime = null;
  const elapsed = measured ? (scrubTime ?? position) : null;
  const value = knownDuration && elapsed !== null ? Math.min(elapsed, duration) : 0;
  const timeText = `${playerTime(elapsed)} / ${playerTime(knownDuration ? duration : null)}`;
  meter.hidden = !knownDuration || !measured;
  meter.max = knownDuration ? duration : 1;
  meter.value = value;
  meter.setAttribute('aria-hidden', String(enabled));
  if (seek.disabled === enabled) seek.disabled = !enabled;
  const maximum = knownDuration ? duration : 1;
  if (Number(seek.max) !== maximum) seek.max = maximum;
  if (scrubTime === null) seek.value = value;
  seek.setAttribute('aria-valuetext', timeText);
  $('.inline-timeline').title = enabled ? '点击或拖动进度条跳转' : phase === 'stopped' ? '播放后可查看进度' :
    measured ? '当前音源不支持拖动进度' : '当前未获取到音源进度';
  $('#player-time').textContent = timeText;
}

let lastTrayControls = '';
function publishTrayControls(state) {
  if (!desktop || state === lastTrayControls) return;
  lastTrayControls = state;
  desktop.postMessage('tray-controls:' + state);
}

function renderPlayer() {
  const player = $('#inline-player');
  const show = Boolean(desktop && playingState.phase !== 'idle');
  player.hidden = !show;
  document.body.dataset.player = show ? 'on' : '';
  updatePlayingCards();
  if (!show) { publishTrayControls('000'); return; }
  $('#player-track').textContent = playingState.title || '收藏音乐';
  $('#player-track').title = playingState.title || '';
  const notice = seekNoticeUntil > Date.now() && ['playing', 'paused'].includes(playingState.phase)
    ? '这个位置暂时无法跳转' : playingState.message || '';
  if ($('#player-status').textContent !== notice) $('#player-status').textContent = notice;
  renderPlayerCover();
  renderTimeline();
  const button = $('#player-toggle');
  const resume = ['paused', 'stopped', 'ended', 'finished', 'failed'].includes(playingState.phase);
  const playable = playingState.canPause === true || (resume && playingState.phase !== 'paused' && activeTrack !== null);
  button.setAttribute('aria-label', resume ? '继续' : '暂停');
  $('#player-toggle-icon').setAttribute('d', resume ? 'M7 3.5 21 12 7 20.5z' : 'M6 4h4v16H6zM14 4h4v16h-4z');
  if (button.disabled === playable) button.disabled = !playable;
  button.title = playable ? (resume && playingState.phase !== 'paused' ? '从头播放这首歌' : resume ? '继续' : '暂停') :
    playingState.phase === 'opening' ? '等待歌曲开始播放' : '该音源未提供暂停控制';
  const ready = activeTrack && !activity.has(sync.phase);
  $('#player-prev').disabled = !ready || !playQueue.peekPrevious(activeTrack.id, playMode);
  $('#player-next').disabled = !ready || !playQueue.peekNext(activeTrack.id, playMode, true);
  $('#player-locate').disabled = !activeTrack;
  publishTrayControls(String(Number(!$('#player-prev').disabled)) +
    (!ready || button.disabled ? '0' : resume ? '2' : '1') + Number(!$('#player-next').disabled));
}

function playbackMessage(type, item, requestId, automatic = false) {
  // Never pass CDN signatures, hostnames or query strings into the lookup.
  const cover = item.id.startsWith('card:') && item.title.startsWith('@') && musicCover(item).coverUrl;
  const coverKey = cover ? new URL(cover).pathname.split('~')[0] : undefined;
  return { type, requestId, id: item.id, title: item.title, author: item.author, durationSeconds: item.durationSeconds || 0,
    automatic, coverKey: coverKey?.length <= 512 ? coverKey : undefined };
}

let handoff = null;
function updateHandoff(state) {
  const next = activity.has(sync.phase) ? null : planHandoff(playQueue, playMode, state, handoff);
  if (next === handoff) return;
  if (next) desktop.postMessage(playbackMessage('prepare-douyin-music', next.track, next.requestId));
  else desktop.postMessage('cancel-prepare');
  handoff = next;
}

function requestPlayback(item, keepQueue = false, automatic = false) {
  if (activity.has(sync.phase)) { feedback('请先停止同步，或等同步结束后再播放。'); return; }
  feedback('');
  if (!keepQueue) {
    playQueue = createMusicQueue(visibleItems.some(track => track.id === item.id) ? visibleItems : [item]);
    playQueue.start(item.id);
  }
  handoff = null; // The host validates and consumes the preceding hint on this request.
  activeTrack = item;
  activeRequest = crypto.randomUUID();
  scrubTime = null;
  seekNoticeUntil = 0;
  playingState = { phase: 'opening', requestId: activeRequest, trackId: item.id, title: item.title, duration: item.durationSeconds || 0, message: '正在载入歌曲…' };
  renderPlayer();
  desktop.postMessage(playbackMessage('play-douyin-music', item, activeRequest, automatic));
}

function renderCard(item, index) {
  const card = element('article', 'card');
  const canPlay = desktop && source === 'music' && item.kind === 'music';
  if (canPlay) {
    card.classList.add('music-card');
    const title = item.title || '未命名音乐';
    const media = element('button', `art music-art music-play palette-${index % 6}`);
    media.type = 'button';
    media.dataset.musicIndex = String(index);
    media.setAttribute('aria-label', `在 Dousic 播放《${title}》`);
    media.append(element('span', 'art-shape'));
    showCover(media, musicCover(item), true);
    const marker = element('span', 'music-play-mark', '▶');
    marker.setAttribute('aria-hidden', 'true');
    media.append(marker);
    const text = element('div', 'card-text');
    const heading = element('h3', '', title);
    heading.title = title;
    const author = element('p', 'music-author', item.author || '未知作者');
    const runtime = item.durationSeconds ? playerTime(item.durationSeconds).padStart(5, '0') : '–:––';
    const timer = element('p', 'music-runtime', runtime);
    const markerText = element('span', 'music-current-tag');
    markerText.hidden = true;
    timer.append(markerText);
    text.append(heading, author, timer);
    card.append(media, text);
    return card;
  }
  const href = workUrl(item);
  const media = element(href ? 'a' : 'div', `art palette-${index % 6}`);
  if (href) {
    media.href = href;
    media.target = '_blank';
    media.rel = 'noopener noreferrer';
    media.setAttribute('aria-label', `在抖音打开《${item.title || '未命名作品'}》`);
  }
  const typeLabel = item.kind === 'music' ? '音乐' : item.kind === 'video' ? '视频' : item.kind === 'live-gallery' ? '实况图文' : '图文';
  media.append(element('span', 'art-shape'));
  if ($('#covers').checked) showCover(media, musicCover(item), true);
  media.append(element('span', 'type-tag', typeLabel));
  if (media.tagName === 'A') media.append(element('span', 'open-mark', '↗'));
  const text = element('div', 'card-text');
  text.append(element('h3', '', item.title || '未命名作品'));
  const runtime = item.kind === 'music' && item.durationSeconds
    ? `${Math.floor(item.durationSeconds / 60).toString().padStart(2, '0')}:${String(item.durationSeconds % 60).padStart(2, '0')}` : '';
  text.append(element('p', '', [item.author || '未知作者', runtime, item.publishedAt && date.format(new Date(item.publishedAt))].filter(Boolean).join(' · ')));
  card.append(media, text);
  return card;
}

function refreshMusicWindow() {
  musicFrame = 0;
  if (!musicView) return;
  const grid = $('#grid');
  const bounds = grid.getBoundingClientRect();
  const sticky = $('#results-row').offsetHeight;
  const range = musicWindow(visibleItems.length, bounds.width, sticky - bounds.top, Math.max(1, window.innerHeight - sticky));
  const { columnGrid, top, bottom, cards } = musicView;
  const key = `${range.start},${range.end},${range.columns},${range.before},${range.after}`;
  if (musicView.key !== key) {
    musicView.key = key;
    columnGrid.style.setProperty('--music-columns', range.columns);
    top.style.height = `${range.before}px`;
    bottom.style.height = `${range.after}px`;
    for (const [index, info] of cards) {
      if (index < range.start || index >= range.end || info.item !== visibleItems[index]) {
        info.node.remove();
        cards.delete(index);
      }
    }
    let position = columnGrid.firstChild;
    for (let i = range.start; i < range.end; ++i) {
      if (!cards.has(i)) cards.set(i, { item: visibleItems[i], node: renderCard(visibleItems[i], i) });
      const { node } = cards.get(i);
      if (node !== position) columnGrid.insertBefore(node, position);
      position = node.nextSibling;
    }
    updatePlayingCards();
  }
  const label = range.first ? `第 ${fmt.format(range.first)}–${fmt.format(range.last)} 首 · 共 ${fmt.format(visibleItems.length)} 首` :
    `共 ${fmt.format(visibleItems.length)} 首`;
  if ($('#results').textContent !== label) $('#results').textContent = label;
}

function updatePlayingCards() {
  if (!musicView) return;
  const badge = { playing: '正在播放', paused: '已暂停', opening: '正在切换', buffering: '正在缓冲' }[playingState.phase] || '当前歌曲';
  for (const { item, node } of musicView.cards.values()) {
    const current = item.id === activeTrack?.id;
    if (node.classList.contains('is-current') !== current) {
      node.classList.toggle('is-current', current);
      if (current) node.querySelector('button').setAttribute('aria-current', 'true');
      else node.querySelector('button').removeAttribute('aria-current');
    }
    const tag = node.querySelector('.music-current-tag');
    tag.hidden = !current;
    if (current && tag.textContent !== badge) tag.textContent = badge;
  }
}

function scheduleMusicWindow() {
  if (musicView && !musicFrame) musicFrame = requestAnimationFrame(refreshMusicWindow);
}

function renderMusicWindow() {
  const grid = $('#grid');
  if (!musicView) {
    const top = element('div');
    const bottom = element('div');
    top.setAttribute('aria-hidden', 'true');
    bottom.setAttribute('aria-hidden', 'true');
    const columnGrid = element('div', 'music-window');
    columnGrid.style.setProperty('--music-row', `${MUSIC_ROW}px`);
    columnGrid.style.setProperty('--music-gap', `${MUSIC_GAP}px`);
    grid.classList.add('music-grid');
    grid.replaceChildren(top, columnGrid, bottom);
    musicView = { top, columnGrid, bottom, cards: new Map(), key: '' };
  } else musicView.key = '';
  if (musicFrame) cancelAnimationFrame(musicFrame);
  refreshMusicWindow();
}

function showEmpty(hasItems) {
  const empty = $('#empty');
  let title, copy, action;
  if (!loaded) {
    title = '正在打开收藏库…';
    copy = '正在读取本地数据。';
  } else if (hasItems) {
    title = '未找到匹配的作品';
    copy = '试试其他关键词，或重置筛选条件。';
    action = element('button', 'button', '重置筛选');
    action.type = 'button';
    action.onclick = () => { resetFilters(); render(); };
  } else if (source === 'music') {
    title = '收藏库暂无音乐';
    if (activity.has(sync.phase)) {
      copy = '本次同步的状态见上方；新保存的音乐会出现在这里。';
    } else {
      copy = '先点击「登录抖音」，登录后点「返回收藏库」。已登录可以直接点击「同步收藏音乐」，同步不会切换页面。';
      if (!sync.phase) {
        action = element('button', 'button', '同步收藏音乐');
        action.type = 'button'; action.onclick = startSync;
      }
    }
  } else if (extension) {
    title = '还没有读取抖音收藏';
    copy = '在抖音登录并打开自己的收藏页，然后点击 Dousic 扩展图标读取已加载的作品。';
    action = element('a', 'button', '打开抖音收藏');
    action.href = FAVORITES_URL; action.target = '_blank'; action.rel = 'noopener noreferrer';
  } else {
    title = '尚未同步收藏';
    copy = '请在 Dousic 浏览器扩展或桌面版中打开抖音收藏页，再读取已加载的作品。';
  }
  empty.replaceChildren(element('span', 'empty-mark', '◇'), element('h3', '', title), element('p', '', copy));
  if (action) empty.append(action);
}

function render() {
  const music = source === 'music';
  document.documentElement.dataset.layout = music ? 'music' : 'works';
  $('#heading-text').textContent = music ? '我的音乐收藏' : '我的收藏';
  $('#collection-title').textContent = music ? '收藏歌曲' : '收藏作品';
  $('#kind-control').hidden = music;
  for (const value of ['newest', 'oldest']) $('#order').querySelector(`option[value="${value}"]`).disabled = music;
  const queryLabel = music ? '搜索歌曲或作者' : '搜索标题或作者';
  $('#query').placeholder = queryLabel;
  $('#query').setAttribute('aria-label', queryLabel);
  $('#description').textContent = description[source];
  $('#source-label').textContent = labels[source];
  $('#item-count').textContent = `${fmt.format(library.items.length)} ${music ? '首音乐' : '件作品'}`;
  $('#folder-count').hidden = music;
  $('#folder-count').textContent = `${fmt.format(library.folders.length)} 个收藏夹`;
  $('#clear').hidden = !library.items.length;
  $('#clear').disabled = false;
  $('#filters').hidden = !library.items.length;
  $('#results-row').hidden = !library.items.length;
  $('#covers-control').hidden = music || !library.items.some(item => item.coverUrl);
  const items = selectItems(library, { query: $('#query').value, kind: $('#kind').value, order: $('#order').value, folder: $('#folder').value });
  visibleItems = items;
  $('#results-row').classList.toggle('music-results', music);
  $('#music-jump').hidden = !music || !items.length;
  $('#music-index').max = items.length;
  $('#empty').hidden = Boolean(items.length);
  if (!items.length) showEmpty(Boolean(library.items.length));
  if (music) {
    $('#pages').hidden = true;
    renderMusicWindow();
    showMusicProgress();
    return;
  }
  musicView = null;
  $('#grid').classList.remove('music-grid');
  const pages = Math.max(1, Math.ceil(items.length / size));
  page = Math.min(page, pages - 1);
  $('#results').textContent = `共 ${fmt.format(items.length)} ${music ? '首符合条件的音乐' : '件符合条件的作品'}`;
  $('#grid').replaceChildren(...items.slice(page * size, (page + 1) * size).map((item, index) => renderCard(item, page * size + index)));
  $('#pages').hidden = pages <= 1;
  $('#previous').disabled = page === 0;
  $('#next').disabled = page + 1 >= pages;
  $('#page-label').textContent = `第 ${fmt.format(page + 1)} 页，共 ${fmt.format(pages)} 页`;
  showMusicProgress();
}

function setFolders() {
  const select = $('#folder');
  const previous = select.value;
  select.replaceChildren(new Option('全部收藏夹', ''), ...library.folders.map(folder => new Option(folder.title, folder.id)));
  if (library.folders.some(folder => folder.id === previous)) select.value = previous;
  $('#folder-control').hidden = !library.folders.length;
}

function resetFilters() {
  $('#query').value = '';
  $('#kind').value = 'all';
  $('#order').value = 'saved';
  $('#folder').value = '';
  page = 0;
}

async function refresh() {
  const version = ++loadVersion;
  try {
    let data;
    data = source === 'music' ? await readMusicLibrary() : await readLibrary(source);
    if (version !== loadVersion) return;
    library = data;
    if (source === 'music') reportCounts(data.items);
  } catch {
    if (version !== loadVersion) return;
    feedback('无法读取本地收藏，请确认应用或浏览器允许使用本地存储。');
  }
  loaded = true;
  setFolders();
  render();
}

async function resetLibrary() {
  const url = new URL(location.href);
  url.searchParams.set('source', source);
  history.replaceState(null, '', url);
  for (const button of document.querySelectorAll('[data-source]')) {
    if (button.dataset.source === source) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  library = emptyLibrary();
  loaded = false;
  $('#covers').checked = source === 'music';
  resetFilters();
  setFolders();
  render();
  await refresh();
}

for (const button of document.querySelectorAll('[data-source]')) button.addEventListener('click', () => {
  feedback('');
  void resetLibrary();
});
let searchTimer;
$('#query').addEventListener('input', event => {
  clearTimeout(searchTimer);
  page = 0;
  if (!event.target.value || library.items.length < 1000) render();
  else searchTimer = setTimeout(render, 100);
});
for (const selector of ['#kind', '#folder', '#order']) $(selector).addEventListener('change', () => { page = 0; render(); });
$('#covers').addEventListener('change', render);
for (const [selector, step] of [['#previous', -1], ['#next', 1]]) $(selector).addEventListener('click', () => {
  page += step;
  render();
  $('#collection-title').scrollIntoView({ block: 'start' });
});
window.addEventListener('scroll', scheduleMusicWindow, { passive: true });
window.addEventListener('resize', scheduleMusicWindow);
new ResizeObserver(scheduleMusicWindow).observe($('#grid'));
$('#grid').addEventListener('click', event => {
  const button = event.target.closest('button[data-music-index]');
  if (source === 'music' && button) {
    const item = visibleItems[Number(button.dataset.musicIndex)];
    if (item) requestPlayback(item);
  }
});
function jumpToMusicIndex(index) {
  if (!musicView || !Number.isInteger(index) || index < 1 || index > visibleItems.length) return;
  const bounds = $('#grid').getBoundingClientRect();
  const sticky = $('#results-row').offsetHeight;
  window.scrollTo({ top: window.scrollY + bounds.top + musicJumpOffset(index, bounds.width) - sticky - 4, behavior: 'instant' });
  if (musicFrame) cancelAnimationFrame(musicFrame);
  refreshMusicWindow();
  musicView.cards.get(index - 1)?.node.querySelector('button')?.focus({ preventScroll: true });
}

$('#music-jump').addEventListener('submit', event => {
  event.preventDefault();
  jumpToMusicIndex($('#music-index').valueAsNumber);
});
$('#clear').addEventListener('click', async () => {
  const key = source;
  if (!window.confirm(`要清空本机「${labels[key]}」中的作品吗？这不会取消抖音上的收藏。`)) return;
  try {
    if (key === 'music') {
      await clearMusicLibrary();
      playQueue = createMusicQueue([]);
    }
    else await updateLibrary(key, () => ({ library: emptyLibrary() }));
    channel?.postMessage(key);
    await resetLibrary();
    feedback('已清空本地收藏。');
  } catch { feedback('无法清空本地收藏，请重试。'); }
});
channel?.addEventListener('message', event => { if (event.data === source) void refresh(); });
function startSync() {
  desktop.postMessage('start-douyin-music');
}

if (desktop) {
  $('#desktop-actions').hidden = false;
  $('#desktop-login').addEventListener('click', () => desktop.postMessage('login-douyin'));
  $('#desktop-douyin').addEventListener('click', startSync);
  const mode = $('#player-mode');
  mode.value = playMode;
  mode.addEventListener('change', () => {
    if (!Object.hasOwn(playbackModes, mode.value)) return;
    playMode = mode.value;
    updateHandoff(playingState);
    try { localStorage.setItem('dousic-play-mode', playMode); } catch { /* The selection persists for this run. */ }
    renderPlayer();
  });
  for (const [button, method] of [['#player-prev', 'previous'], ['#player-next', 'next']]) {
    $(button).addEventListener('click', () => {
      if (!activeTrack || activity.has(sync.phase)) return;
      const next = playQueue[method](activeTrack.id, playMode, true);
      if (next) requestPlayback(next, true);
    });
  }
  $('#player-locate').addEventListener('click', async () => {
    const id = activeTrack?.id;
    if (!id) return;
    let index = visibleItems.findIndex(item => item.id === id);
    if (index < 0 && library.items.some(item => item.id === id)) {
      resetFilters();
      render();
      index = visibleItems.findIndex(item => item.id === id);
    }
    if (index < 0) { feedback('当前歌曲已不在本地收藏列表。'); return; }
    $('#music-index').value = index + 1;
    jumpToMusicIndex(index + 1);
  });
  $('#player-toggle').addEventListener('click', () => {
    if (['stopped', 'ended', 'finished', 'failed'].includes(playingState.phase)) {
      if (activeTrack) requestPlayback(activeTrack, true);
    } else if (playingState.canPause && ['playing', 'paused', 'buffering'].includes(playingState.phase)) {
      desktop.postMessage({ type: 'toggle-douyin-player', requestId: activeRequest, resume: playingState.phase === 'paused' });
    }
  });
  const seek = $('#player-seek');
  let scrubPointer = null;
  function previewPointer(event) {
    const bar = seek.getBoundingClientRect();
    const fraction = Math.min(1, Math.max(0, (event.clientX - bar.left - 6.5) / Math.max(1, bar.width - 13)));
    seek.value = fraction * Number(seek.max);
    scrubTime = seek.valueAsNumber;
    renderTimeline();
  }
  function commitSeek() {
    const position = seek.valueAsNumber;
    scrubTime = null;
    if (seek.disabled || !Number.isFinite(position)) return;
    seekNoticeUntil = 0;
    desktop.postMessage({ type: 'seek-douyin-player', requestId: activeRequest, position });
    // Refresh even when a paused or non-seekable source rejects the request without changing state.
    setTimeout(renderPlayer, 1_200);
  }
  seek.addEventListener('pointerdown', event => {
    if (seek.disabled || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    scrubPointer = { id: event.pointerId, requestId: activeRequest };
    seek.focus({ preventScroll: true });
    try { seek.setPointerCapture(event.pointerId); } catch { /* Window listeners still cover the drag. */ }
    previewPointer(event);
  });
  function cancelScrub() {
    scrubPointer = null;
    if (scrubTime === null) return;
    scrubTime = null;
    renderTimeline();
  }
  window.addEventListener('pointerdown', event => {
    if (scrubPointer && event.isPrimary) cancelScrub();
  }, true);
  window.addEventListener('pointermove', event => {
    if (scrubPointer?.id !== event.pointerId) return;
    // WebView2 may interleave a hover move with a captured drag. Only the
    // corresponding up/cancel event should commit or discard the preview.
    if (!(event.buttons & 1)) return;
    if (scrubPointer.requestId === activeRequest && !seek.disabled) previewPointer(event);
  }, true);
  window.addEventListener('pointerup', event => {
    if (scrubPointer?.id !== event.pointerId) return;
    const sameTrack = scrubPointer.requestId === activeRequest;
    scrubPointer = null;
    if (sameTrack && !seek.disabled) {
      previewPointer(event);
      commitSeek();
    }
  }, true);
  seek.addEventListener('input', () => {
    if (seek.disabled || scrubPointer) return;
    scrubTime = seek.valueAsNumber;
    renderTimeline();
  });
  seek.addEventListener('change', () => { if (!scrubPointer) commitSeek(); });
  seek.addEventListener('blur', () => { if (!scrubPointer) cancelScrub(); });
  window.addEventListener('pointercancel', event => { if (scrubPointer?.id === event.pointerId) cancelScrub(); }, true);
  $('#sync-show').addEventListener('click', () => desktop.postMessage('show-douyin-music'));
  $('#sync-stop').addEventListener('click', () => desktop.postMessage('stop-douyin-music'));
  desktop.addEventListener('message', async ({ data }) => {
    if (data?.type === 'dousic-transport') {
      if (activeTrack && data.requestId === activeRequest && !activity.has(sync.phase) &&
          ['prev', 'toggle', 'next'].includes(data.command)) {
        const control = $('#player-' + data.command);
        if (!control.disabled) control.click();
      }
      return;
    }
    if (data?.type === 'dousic-player-state') {
      if (!activeRequest || data.requestId !== activeRequest) return;
      if (data.phase !== 'idle' && data.trackId !== activeTrack?.id) return;
      if (data.phase === 'idle') { activeRequest = ''; activeTrack = null; }
      if (data.phase === 'opening' || data.phase === 'idle') { cancelScrub(); seekNoticeUntil = 0; }
      if (data.phase === 'ended' && !activity.has(sync.phase)) {
        const next = playQueue.next(data.trackId, playMode);
        if (next) { requestPlayback(next, true, true); return; }
      }
      updateHandoff(data);
      const tick = playingState.phase === 'playing' && data.phase === 'playing' &&
        data.canPause === playingState.canPause && data.message === playingState.message &&
        data.coverUrl === playingState.coverUrl && data.coverFallbackUrl === playingState.coverFallbackUrl &&
        data.coverWidth === playingState.coverWidth;
      playingState = data;
      if (tick) renderTimeline();
      else renderPlayer();
      return;
    }
    if (data?.type === 'dousic-seek-unavailable' && data.requestId === activeRequest &&
        ['playing', 'paused'].includes(playingState.phase)) {
      seekNoticeUntil = Date.now() + 2400;
      renderPlayer();
      setTimeout(renderPlayer, 2450);
      return;
    }
    if (data?.type === 'dousic-desktop-error') { feedback(data.message); return; }
    if (data?.type === 'dousic-login-status') {
      const states = { 'signed-in': '已核验登录', 'needs-login': '需要登录', 'verification': '需要验证', checking: '正在核验已保存的会话', 'unconfirmed': '登录状态未核验' };
      $('#desktop-login-state').textContent = Object.hasOwn(states, data.state) ? states[data.state] : states.unconfirmed;
      $('#desktop-login-state').dataset.state = data.state;
      return;
    }
    if (data?.type === 'dousic-music-progress') {
      if (sync.id !== data.runId && activity.has(data.phase)) syncOrder.clear();
      if (!activity.has(data.phase)) {
        const previous = sync.id;
        await pendingSave;
        if (sync.id !== previous && sync.id !== data.runId) return;
        if (data.phase === 'complete' && sync.id === data.runId && !sync.storageError && syncOrder.size) {
          try {
            const ordered = await saveMusicOrder(syncOrder);
            if (sync.id !== data.runId) return;
            reportCounts(ordered.library.items, syncOrder.size);
            if (ordered.reordered) channel?.postMessage('music');
            if (source === 'music' && library !== ordered.library) {
              ++loadVersion;
              library = ordered.library;
              if ($('#order').value === 'saved' && !$('#query').value) window.scrollTo(0, 0);
              render();
            }
          } catch {
            sync.storageError = '歌曲已保存，未能更新收藏顺序。';
            saveCommit();
          }
        }
        syncOrder.clear();
      }
      updateMusicProgress(data);
      return;
    }
    if (data?.type !== 'dousic-music-capture' || !Array.isArray(data.items) ||
        !data.items.length || data.items.length > 5_000) return;
    try {
      const task = pendingSave.then(() => saveMusicBatch(data.items));
      pendingSave = task.catch(() => {});
      const saved = await task;
      const { added } = saved;
      if (typeof data.runId === 'string' && data.runId === sync.id) {
        for (const row of data.items) if (typeof row?.id === 'string') syncOrder.add(row.id);
        sync.added += added;
        saveCommit();
        showMusicProgress();
      }
      if (saved.changed) channel?.postMessage('music');
      if (library !== saved.library) {
        ++loadVersion;
        library = saved.library;
        loaded = true;
        render();
      }
    } catch (error) {
      const message = error instanceof LibraryInputError ? error.message : '有条目未能保存，请确认本地存储可用后重新同步。';
      if (data.runId === sync.id) { sync.storageError = message; saveCommit(); showMusicProgress(); }
      else feedback(message);
    }
  });
  desktop.postMessage('get-douyin-music-progress');
}
void resetLibrary();
