/* 超大图片查看器 —— 国际化（i18n）
 *
 * 用法：
 *   1) HTML 元素上打标记，由 apply() 自动填充：
 *        data-i18n="key"              -> textContent
 *        data-i18n-html="key"         -> innerHTML（仅用于含 <kbd> 的静态常量）
 *        data-i18n-title="key"        -> title 属性（悬停提示）
 *        data-i18n-placeholder="key"  -> placeholder 属性
 *        data-i18n-aria="key"         -> aria-label 属性
 *   2) JS 里动态拼文案用 t('key', { name: value })，占位符写成 {name}。
 *   3) 语言选择优先级：URL 参数 ?lang= > localStorage > 浏览器语言 > zh-CN。
 *
 * 新增一门语言：在 LANGS 里加一项，并在 MESSAGES 里补一份同 key 的词条即可，
 * 缺失的 key 会回退到 zh-CN（并在控制台提示），不会让界面出现空白。
 */
(function () {
  'use strict';

  const STORE_KEY = 'liv.lang';

  /* ------------------------------ 词条 ------------------------------ */
  const MESSAGES = {
    'zh-CN': {
      'app.title': '超大图片查看器',
      'app.brand.a': '超大图片',
      'app.brand.b': '查看器',

      'tool.open': '打开图片',
      'tool.open.title': '打开图片 (Ctrl+O)',
      'tool.browse': '浏览…',
      'tool.browse.title': '在窗口内浏览文件夹',
      'tool.fit': '适应窗口',
      'tool.fit.title': '适应窗口 (F)',
      'tool.one': '1:1',
      'tool.one.title': '1:1 原始像素 (1)',
      'tool.zoomIn.title': '放大 (+)',
      'tool.zoomOut.title': '缩小 (-)',
      'tool.rotL.title': '向左旋转 90°',
      'tool.rotR.title': '向右旋转 90°',
      'tool.full': '全屏',
      'tool.full.title': '全屏 (F11)',
      'tool.adjust': '调整',
      'tool.adjust.title': '调整画面参数 (A)',
      'tool.prevPage.title': '上一页',
      'tool.nextPage.title': '下一页',
      'tool.cache': '缓存',
      'tool.cache.title': '查看/清理磁盘缓存',
      'tool.quit': '退出',
      'tool.quit.title': '退出并关闭后台服务',
      'tool.lang.title': '切换界面语言',

      'status.opening': '正在打开…',
      'status.previewBar': '正在生成预览…',
      'status.idle': '空闲',
      'status.size': '尺寸',
      'status.file': '文件',
      'status.zoom': '缩放',
      'status.level': '层级',
      'status.pos': '坐标',
      'status.pixel': '像素',
      'status.page': '第 {cur}/{total} 页',
      'status.channels': '{n}通道',
      'status.levelDown': '（1/{n}）',
      'status.levelFull': '（原始）',

      'build.ready': '金字塔就绪',
      'build.doneFailed': '金字塔完成（{n} 层失败）',
      'build.building': '构建中 {ready}/{total}',
      'build.proxyBuilding': ' · 1:1 加速缓存构建中',
      'build.proxyReady': ' · 1:1 加速就绪',
      'build.proxyError': ' · 加速缓存不可用',
      'build.proxyTitle': '1:1 加速缓存：{reason}',
      'build.previewCoarse': '已显示粗预览，正在生成清晰层级…',
      'build.previewFirst': '正在生成预览（大图首次打开需要几秒）…',

      'welcome.sub': '支持 10GB 以内的 JPG / PNG / TIFF / WebP / AVIF 等高清大图，按需加载，秒开不卡。',
      'welcome.pick': '选择图片…',
      'welcome.browse': '浏览文件夹…',
      'welcome.pathPlaceholder': '或直接粘贴图片完整路径，例如 D:\\photos\\big.tif',
      'welcome.go': '打开',
      'welcome.hint': '大图不会整张读入内存：打开时只读取尺寸信息，画面按 512×512 瓦片逐块加载。',
      'welcome.recent': '最近打开',
      'welcome.clear': '清空',
      'welcome.empty': '暂无记录',
      'welcome.keys': '<kbd>Ctrl</kbd>+<kbd>O</kbd> 打开　<kbd>F</kbd> 适应窗口　<kbd>1</kbd> 原始像素　<kbd>+</kbd>/<kbd>-</kbd> 缩放　<kbd>R</kbd> 旋转　<kbd>方向键</kbd> 平移　<kbd>双击</kbd> 放大　鼠标滚轮缩放，按住左键拖动',

      'recent.missing': '文件不存在',
      'recent.missingTitle': '（文件不存在）',

      'browser.up': '↑ 上级',
      'browser.go': '前往',
      'browser.close': '关闭',
      'browser.empty': '此文件夹没有可显示的图片',
      'browser.fail': '无法打开目录：{msg}',

      'adj.title': '画面调整',
      'adj.reset': '重置',
      'adj.reset.title': '全部恢复默认值',
      'adj.close.title': '关闭 (A)',
      'adj.live': '实时预览',
      'adj.live.title': '拖动滑块时即时生效',
      'adj.compare': '对比原图',
      'adj.compare.title': '临时显示未调整的原图 (按住空格)',
      'adj.slider.title': '双击恢复默认值',
      'adj.group.light': '光线',
      'adj.group.color': '色彩',
      'adj.exposure': '曝光',
      'adj.brightness': '亮度',
      'adj.contrast': '对比度',
      'adj.highlights': '高光',
      'adj.shadows': '阴影',
      'adj.gamma': '伽马',
      'adj.temperature': '色温',
      'adj.tint': '色调',
      'adj.saturation': '饱和度',
      'adj.hue': '色相',
      'adj.resetDone': '画面参数已重置',

      'msg.openFail': '打开失败：{msg}',
      'msg.dialogFail': '无法弹出系统文件框：{msg}',
      'msg.needImage': '请先打开一张图片',
      'msg.dropHint': '请使用“打开图片”按钮选择文件（拖入无法获取本地路径）',
      'msg.cacheConfirm': '磁盘缓存：{size}（{files} 个文件）\n位置：{root}\n\n确定要清空吗？清空后再次查看会重新生成。',
      'msg.cacheCleared': '缓存已清空',
      'msg.cacheFail': '清理失败：{msg}',
      'msg.quitConfirm': '退出后后台服务会停止，下次双击桌面图标可重新启动。\n\n确定退出吗？',
      'msg.stopped': '服务已停止，可以关闭此窗口。',

      'oc.sel.title': '超频：超过原始分辨率后的显示方式（实验性）',
      'oc.mode.off': '超频：关',
      'oc.mode.smooth': '超频：平滑',
      'oc.mode.enhance': '超频：显示增强',
      'oc.status.smooth': '超频 · 平滑',
      'oc.status.enhance': '超频 · 显示增强',
      'oc.status.standby': '超频待命（1:1 以内不生效）',
      'oc.status.compare': '对比原始像素'
    },

    'en-US': {
      'app.title': 'Extra-large Image Viewer',
      'app.brand.a': 'Extra-large',
      'app.brand.b': 'Image Viewer',

      'tool.open': 'Open Image',
      'tool.open.title': 'Open image (Ctrl+O)',
      'tool.browse': 'Browse…',
      'tool.browse.title': 'Browse folders inside the window',
      'tool.fit': 'Fit',
      'tool.fit.title': 'Fit to window (F)',
      'tool.one': '1:1',
      'tool.one.title': '1:1 original pixels (1)',
      'tool.zoomIn.title': 'Zoom in (+)',
      'tool.zoomOut.title': 'Zoom out (-)',
      'tool.rotL.title': 'Rotate 90° left',
      'tool.rotR.title': 'Rotate 90° right',
      'tool.full': 'Fullscreen',
      'tool.full.title': 'Fullscreen (F11)',
      'tool.adjust': 'Adjust',
      'tool.adjust.title': 'Adjust image parameters (A)',
      'tool.prevPage.title': 'Previous page',
      'tool.nextPage.title': 'Next page',
      'tool.cache': 'Cache',
      'tool.cache.title': 'Inspect / clear the disk cache',
      'tool.quit': 'Quit',
      'tool.quit.title': 'Quit and stop the background service',
      'tool.lang.title': 'Switch interface language',

      'status.opening': 'Opening…',
      'status.previewBar': 'Generating preview…',
      'status.idle': 'Idle',
      'status.size': 'Size',
      'status.file': 'File',
      'status.zoom': 'Zoom',
      'status.level': 'Level',
      'status.pos': 'Pos',
      'status.pixel': 'Pixel',
      'status.page': 'Page {cur}/{total}',
      'status.channels': '{n} ch',
      'status.levelDown': ' (1/{n})',
      'status.levelFull': ' (full)',

      'build.ready': 'Pyramid ready',
      'build.doneFailed': 'Pyramid done ({n} levels failed)',
      'build.building': 'Building {ready}/{total}',
      'build.proxyBuilding': ' · 1:1 boost cache building',
      'build.proxyReady': ' · 1:1 boost ready',
      'build.proxyError': ' · boost cache unavailable',
      'build.proxyTitle': '1:1 boost cache: {reason}',
      'build.previewCoarse': 'Coarse preview shown, generating sharp levels…',
      'build.previewFirst': 'Generating preview (the first open of a large image takes a few seconds)…',

      'welcome.sub': 'Handles JPG / PNG / TIFF / WebP / AVIF images up to 10 GB. Loaded on demand, opens instantly.',
      'welcome.pick': 'Choose Image…',
      'welcome.browse': 'Browse Folders…',
      'welcome.pathPlaceholder': 'Or paste the full image path, e.g. D:\\photos\\big.tif',
      'welcome.go': 'Open',
      'welcome.hint': 'Large images are never read into memory in full: only the dimensions are read on open, and the picture is streamed as 512×512 tiles.',
      'welcome.recent': 'Recent',
      'welcome.clear': 'Clear',
      'welcome.empty': 'No history yet',
      'welcome.keys': '<kbd>Ctrl</kbd>+<kbd>O</kbd> Open　<kbd>F</kbd> Fit　<kbd>1</kbd> Original pixels　<kbd>+</kbd>/<kbd>-</kbd> Zoom　<kbd>R</kbd> Rotate　<kbd>Arrows</kbd> Pan　<kbd>Double-click</kbd> Zoom in　Mouse wheel to zoom, hold left button to drag',

      'recent.missing': 'File not found',
      'recent.missingTitle': ' (file not found)',

      'browser.up': '↑ Up',
      'browser.go': 'Go',
      'browser.close': 'Close',
      'browser.empty': 'No displayable images in this folder',
      'browser.fail': 'Cannot open folder: {msg}',

      'adj.title': 'Adjustments',
      'adj.reset': 'Reset',
      'adj.reset.title': 'Restore all defaults',
      'adj.close.title': 'Close (A)',
      'adj.live': 'Live preview',
      'adj.live.title': 'Apply while dragging the slider',
      'adj.compare': 'Compare',
      'adj.compare.title': 'Temporarily show the unadjusted original (hold Space)',
      'adj.slider.title': 'Double-click to restore the default',
      'adj.group.light': 'Light',
      'adj.group.color': 'Colour',
      'adj.exposure': 'Exposure',
      'adj.brightness': 'Brightness',
      'adj.contrast': 'Contrast',
      'adj.highlights': 'Highlights',
      'adj.shadows': 'Shadows',
      'adj.gamma': 'Gamma',
      'adj.temperature': 'Temperature',
      'adj.tint': 'Tint',
      'adj.saturation': 'Saturation',
      'adj.hue': 'Hue',
      'adj.resetDone': 'Adjustments reset',

      'msg.openFail': 'Failed to open: {msg}',
      'msg.dialogFail': 'Cannot show the system file dialog: {msg}',
      'msg.needImage': 'Open an image first',
      'msg.dropHint': 'Use the “Open Image” button to pick a file (dragging cannot provide the local path)',
      'msg.cacheConfirm': 'Disk cache: {size} ({files} files)\nLocation: {root}\n\nClear it now? Everything will be regenerated the next time you view an image.',
      'msg.cacheCleared': 'Cache cleared',
      'msg.cacheFail': 'Failed to clear: {msg}',
      'msg.quitConfirm': 'The background service will stop after quitting. Double-click the desktop icon to start it again.\n\nQuit now?',
      'msg.stopped': 'Service stopped. You can close this window.',

      'oc.sel.title': 'Overclock: how to display beyond the original resolution (experimental)',
      'oc.mode.off': 'Overclock: off',
      'oc.mode.smooth': 'Overclock: smooth',
      'oc.mode.enhance': 'Overclock: enhance',
      'oc.status.smooth': 'Overclock · smooth',
      'oc.status.enhance': 'Overclock · enhance',
      'oc.status.standby': 'Overclock idle (inactive at 1:1 and below)',
      'oc.status.compare': 'Comparing original pixels'
    }
  };

  /* 界面里可选的语言；label 用该语言自己的写法 */
  const LANGS = [
    { code: 'zh-CN', label: '简体中文' },
    { code: 'en-US', label: 'English' }
  ];

  const FALLBACK = 'zh-CN';

  /* ------------------------------ 语言选择 ------------------------------ */
  function normalize(raw) {
    if (!raw) return null;
    const s = String(raw).trim().toLowerCase().replace(/_/g, '-');
    if (MESSAGES[s]) return s;
    if (s.startsWith('zh')) return 'zh-CN';
    if (s.startsWith('en')) return 'en-US';
    return null;
  }

  function detect() {
    try {
      const q = new URLSearchParams(location.search).get('lang');
      const fromQuery = normalize(q);
      if (fromQuery) return fromQuery;
    } catch { /* ignore */ }
    try {
      const saved = normalize(localStorage.getItem(STORE_KEY));
      if (saved) return saved;
    } catch { /* ignore */ }
    const nav = (navigator.languages && navigator.languages.length ? navigator.languages[0] : navigator.language);
    return normalize(nav) || FALLBACK;
  }

  let current = detect();

  /* ------------------------------ 取词 ------------------------------ */
  function t(key, vars) {
    let s = (MESSAGES[current] && MESSAGES[current][key]);
    if (s == null) {
      s = MESSAGES[FALLBACK][key];
      if (s == null) {
        console.warn('[i18n] missing key:', key);
        return key;
      }
      console.warn('[i18n] missing translation for', current, '->', key);
    }
    if (vars) {
      s = s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
    }
    return s;
  }

  /* ------------------------------ 应用到 DOM ------------------------------ */
  const ATTRS = [
    ['data-i18n', 'textContent'],
    ['data-i18n-html', 'innerHTML'],
    ['data-i18n-title', 'title'],
    ['data-i18n-placeholder', 'placeholder'],
    ['data-i18n-aria', 'aria-label']
  ];

  function apply(root) {
    const scope = root || document;
    for (const [attr, prop] of ATTRS) {
      const nodes = scope.querySelectorAll('[' + attr + ']');
      for (const el of nodes) {
        const v = t(el.getAttribute(attr));
        if (prop === 'title' || prop === 'placeholder' || prop === 'aria-label') el.setAttribute(prop, v);
        else el[prop] = v;
      }
    }
    if (!root || root === document) {
      document.documentElement.lang = current;
      document.title = t('app.title');
    }
  }

  /* ------------------------------ 切换 ------------------------------ */
  const listeners = [];

  function setLang(code, opts) {
    const next = normalize(code) || FALLBACK;
    const changed = next !== current;
    current = next;
    if (!(opts && opts.noPersist)) {
      try { localStorage.setItem(STORE_KEY, current); } catch { /* ignore */ }
    }
    apply();
    if (changed) for (const fn of listeners) { try { fn(current); } catch (e) { console.error(e); } }
    return current;
  }

  window.LIV_I18N = {
    t,
    apply,
    setLang,
    getLang: () => current,
    langs: () => LANGS.slice(),
    has: (code) => !!normalize(code),
    onChange: (fn) => { if (typeof fn === 'function') listeners.push(fn); }
  };

  // 语言包就绪后立刻把静态文案填上，避免首屏闪一下中文再变英文
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => apply());
  else apply();
})();
