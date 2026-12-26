import { FAVORITES_URL, LibraryInputError, mergePage } from './library-model.js';
import { updateLibrary } from './storage.js';
import { readFavoritesPage } from './douyin-page.js';

const button = document.querySelector('#capture');
const status = document.querySelector('#status');
const fmt = new Intl.NumberFormat('zh-CN');
const messages = {
  'wrong-page': '请先打开抖音收藏页，再点击 Dousic 扩展图标。',
  'needs-user': '请在抖音页面完成登录或验证后重试。',
  'no-works': '未找到作品链接。请等收藏列表加载完成，或导入 MyLike 收藏清单。'
};

document.querySelector('#douyin').addEventListener('click', () => chrome.tabs.create({ url: FAVORITES_URL }));
document.querySelector('#library').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('index.html?source=browser') }));
button.addEventListener('click', async () => {
  button.disabled = true;
  status.textContent = '正在读取当前页面…';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    let url;
    try { url = new URL(tab?.url); } catch { /* Unavailable or restricted tab. */ }
    if (!tab?.id || url?.origin !== 'https://www.douyin.com' || url.pathname.replace(/\/$/, '') !== '/user/self' ||
        url.searchParams.get('showTab') !== 'favorite_collection') {
      status.textContent = messages['wrong-page'];
      return;
    }
    const [{ result } = {}] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readFavoritesPage });
    if (result?.status !== 'ok') {
      status.textContent = messages[result?.status] ?? '无法读取页面，请等页面加载完成后重试。';
      return;
    }
    const { library, added } = await updateLibrary('browser', current => mergePage(current, result.items));
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel('dousic-library');
      channel.postMessage('browser');
      channel.close();
    }
    status.textContent = `读取 ${fmt.format(result.items.length)} 件，新增 ${fmt.format(added)} 件，收藏库共 ${fmt.format(library.items.length)} 件。`;
  } catch (error) {
    status.textContent = error instanceof LibraryInputError ? error.message : '无法读取或保存作品，请打开抖音收藏页后重试。';
  } finally { button.disabled = false; }
});
