// Executed in an isolated browser world after the user clicks Capture.
// Keep this function self-contained: Chrome serializes its body into the tab.
export function readFavoritesPage(page = document, location = window.location) {
  const current = new URL(location.href);
  if (current.origin !== 'https://www.douyin.com' || current.pathname.replace(/\/$/, '') !== '/user/self' ||
      current.searchParams.get('showTab') !== 'favorite_collection') return { status: 'wrong-page', items: [] };

  function visible(node) {
    if (!node?.getClientRects().length || node.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    // Opacity/visibility can hide a rendered ancestor without changing its layout.
    for (let entry = node; entry; entry = entry.parentElement) {
      const style = page.defaultView.getComputedStyle(entry);
      if (style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false;
    }
    return true;
  }

  for (const dialog of page.querySelectorAll('[role="dialog"],dialog,[aria-modal="true"]')) {
    if (visible(dialog) && /登录|扫码|安全验证|验证码|captcha|verification|sign in|log in/i.test(dialog.innerText || dialog.textContent)) {
      return { status: 'needs-user', items: [] };
    }
  }
  const favoriteText = /^(?:我的收藏|收藏|(?:my )?favorites)(?:\s*\(?\d+\+?\)?)?$/i;
  const selected = [...page.querySelectorAll('[role="tab"][aria-selected="true"], [aria-current="page"], [data-state="active"][role="tab"]')]
    .filter(visible);
  const favoriteTab = selected.find(tab => favoriteText.test((tab.innerText || tab.textContent).trim()));
  if (!favoriteTab && selected.some(tab => /^(作品|喜欢|点赞|推荐|posts|likes|liked)(?:\s*\(?\d+\+?\)?)?$/i.test((tab.innerText || tab.textContent).trim()))) {
    return { status: 'wrong-page', items: [] };
  }
  const panelId = favoriteTab?.getAttribute('aria-controls');
  const panel = panelId && page.getElementById(panelId);
  if (panel && !visible(panel)) return { status: 'no-works', items: [] };
  const grid = [...page.querySelectorAll('[data-e2e="favorite-collection-list"], [data-e2e="user-post-list"]')].find(visible);
  const scope = panel || grid || (favoriteTab && [...page.querySelectorAll('main, [role="main"]')].find(visible));
  if (!scope) return { status: 'no-works', items: [] };
  const items = new Map();
  for (const anchor of scope.querySelectorAll('a[href*="/video/"], a[href*="/note/"]')) {
    if (!visible(anchor) || anchor.closest('header,footer,nav,aside,[role="dialog"],dialog')) continue;
    let url;
    try { url = new URL(anchor.getAttribute('href'), current); } catch { continue; }
    const match = url.pathname.match(/^\/(video|note)\/(\d{1,30})\/?$/);
    if (url.origin !== current.origin || !match || url.username || url.password) continue;
    const [, type, id] = match;
    const image = anchor.querySelector('img');
    const title = (anchor.querySelector('[data-e2e="video-desc"],[data-e2e="video-title"]')?.textContent ||
      anchor.getAttribute('title') || anchor.getAttribute('aria-label') || image?.getAttribute('alt') || anchor.innerText || '').trim();
    const author = anchor.querySelector('[data-e2e="video-author"],[data-e2e="video-nickname"]')?.textContent?.trim() || '';
    const candidate = { id, pathType: type, kind: type === 'video' ? 'video' : 'gallery', title: title.slice(0, 1000),
      author: author.slice(0, 150), publishedAt: null, coverUrl: image?.currentSrc || image?.src || null };
    if (!items.has(id) || (!items.get(id).title && candidate.title)) items.set(id, candidate);
    if (items.size >= 5_000) break;
  }
  return { status: items.size ? 'ok' : 'no-works', items: [...items.values()] };
}
