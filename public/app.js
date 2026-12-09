/* 超大图片查看器 —— 前端 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const { t, apply: applyI18n } = window.LIV_I18N;
  let viewer = null;
  let info = null;          // 当前图片信息
  let statusTimer = null;
  let rotation = 0;
  let smoothingOn = true;

  /* ------------------------------ 超频（实验性） ------------------------------
   * 额定显示精度 = 图像原生分辨率（1:1）。超过它之后最近邻插值会把每个源像素
   * 复制成 N×N 方块；非整数倍（1.06×）时方块宽窄不一，观感最差。
   *
   * 超频只在 z > 1.0 时生效，1:1 及以下永远保持原行为（像素级无损）。
   *   off     默认。最近邻，真实像素。
   *   smooth  打开 OSD 的 imageSmoothingEnabled（浏览器双线性），消除栅格不均。
   *   enhance 平滑 + SVG 卷积锐化补偿，抵消双线性的低通效应，边缘保持清晰。
   *
   * 这是观看偏好而非针对单张图的效果：换图不重置，选择记在 localStorage。
   */
  const OC_MODES = ['off', 'smooth', 'enhance'];
  let ocMode = 'off';
  let ocFilterReady = false;
  let ocCompare = false;   // 按住空格：临时看真实像素

  // 浏览器会把 style.filter 里的 url(#id) 规范化成 url("#id")（带引号）。
  // 判断与摘除都必须同时兼容两种写法，否则"是否已挂载"永远判否 —— 每调一次就多叠一份，
  // 锐化被叠加数倍，而且摘除时正则匹配不到、滤镜残留。
  const OC_RE = /url\(["']?#livOcFilter["']?\)/;
  const OC_RE_G = /\s*url\(["']?#livOcFilter["']?\)/g;
  const ADJ_RE_G = /\s*url\(["']?#livAdjFilter["']?\)/g;
  const stripFilter = (s, reG) => (s || '').replace(reG, '').trim();

  function loadOcMode() {
    try {
      const v = localStorage.getItem('liv.oc');
      if (OC_MODES.includes(v)) ocMode = v;
    } catch { /* ignore */ }
    const q = new URLSearchParams(location.search).get('oc');
    if (OC_MODES.includes(q)) ocMode = q;   // 诊断覆盖项：?oc=off|smooth|enhance
  }

  function setOcMode(m) {
    if (!OC_MODES.includes(m)) m = 'off';
    ocMode = m;
    try { localStorage.setItem('liv.oc', m); } catch { /* ignore */ }
    // 插值开关是在 updateZoomInfo 里按 ocActive() 算的：切换模式必须重算一次，
    // 否则"平滑/显示增强"只挂了滤镜、插值却还停在上一状态。
    updateZoomInfo();
    applyOc();
    updateOcUI();
  }

  /** 当前是否处于"超频生效"状态：必须超过额定精度，且用户未在对比原图 */
  function ocActive() {
    if (ocMode === 'off' || ocCompare) return false;
    if (!viewer || !info) return false;
    try {
      return viewer.viewport.viewportToImageZoom(viewer.viewport.getZoom()) > 1.0001;
    } catch { return false; }
  }

  /** 换图时清掉上一张的预览底图。必须在 viewer.open() 之前调用：
   *  状态轮询可能一帧就结束（图片已全部就绪），之后再重置就没人把它打开了。 */
  function resetUnderlay() {
    const ul = $('underlay');
    ul.style.display = 'none';
    ul.style.backgroundImage = '';
    delete ul.dataset.src;
  }

  /** 把预览底图对齐到当前视口（与 OSD 画布里的图像完全重合） */
  function updateUnderlay() {
    const ul = $('underlay');
    if (!viewer || !info || ul.style.display === 'none') return;
    const item = viewer.world.getItemAt(0);
    if (!item) return;
    if (viewer.viewport.getRotation() !== 0) { ul.style.visibility = 'hidden'; return; } // 旋转时不铺底图
    ul.style.visibility = 'visible';
    try {
      const r = viewer.viewport.viewportToViewerElementRectangle(item.getBounds());
      ul.style.backgroundSize = r.width + 'px ' + r.height + 'px';
      ul.style.backgroundPosition = r.x + 'px ' + r.y + 'px';
    } catch { /* ignore */ }
  }


  /* ------------------------------ 工具 ------------------------------ */
  function fmtBytes(n) {
    if (n == null) return '—';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0, v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return (i === 0 ? v : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)) + ' ' + u[i];
  }
  function fmtNum(n) { return Number(n).toLocaleString('en-US'); }

  let toastTimer = null;
  function toast(msg, isErr) {
    const t = $('toast');
    t.textContent = msg;
    t.className = 'show' + (isErr ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = ''; }, isErr ? 5200 : 2600);
  }

  async function api(url, opts) {
    const r = await fetch(url, opts);
    let data = null;
    try { data = await r.json(); } catch { /* 非 JSON */ }
    if (!r.ok) throw new Error((data && data.error) || ('HTTP ' + r.status));
    return data;
  }

  /* ------------------------------ 查看器 ------------------------------ */

  /**
   * 强制画布容器为整数像素尺寸。
   *
   * 这是"清晰度不足"最隐蔽也最主要的原因：如果容器高度出现 .5 像素（例如字体行高
   * 算出来是小数），OSD 会把画布后备缓冲取整成整数，而 CSS 尺寸仍是小数 ——
   * 浏览器合成时就会按非 1:1 比例对整张画布做重采样，画面整体轻微发虚。
   * 实测：把 818.5px 修正为整数后，1:1 画面的平均像素误差从 25.4 降到 0。
   *
   * 注意：每次都必须先清掉上一次写死的尺寸再量。#viewer 是 position:absolute; inset:0，
   * 尺寸本应跟随 main；一旦写成固定 px，clientWidth 就永远停在旧值 —— 窗口缩小后
   * 画布不跟随、右下角导航器跑到可见区域外，窗口变宽则右侧留黑边。
   */
  function lockIntegerCanvasSize() {
    const el = $('viewer');
    if (!el) return;
    el.style.width = '';
    el.style.height = '';
    const w = Math.floor(el.clientWidth);
    const h = Math.floor(el.clientHeight);
    if (w > 0 && h > 0) {
      el.style.width = w + 'px';
      el.style.height = h + 'px';
    }
  }

  function ensureViewer() {
    if (viewer) return viewer;
    lockIntegerCanvasSize();
    // 诊断用覆盖项：?drawer=canvas|webgl  ?smooth=0|1
    const Q = new URLSearchParams(location.search);
    const drawerOverride = Q.get('drawer');
    const smoothOverride = Q.get('smooth');
    const opts = {
      id: 'viewer',
      prefixUrl: '/osd/images/',
      showNavigationControl: false,
      showNavigator: true,
      navigatorPosition: 'BOTTOM_RIGHT',
      navigatorAutoFade: false,     // 桌面应用里常驻显示，不随鼠标淡出
      navigatorHeight: '176px',
      navigatorWidth: '260px',
      navigatorOpacity: 0.96,
      navigatorBorderColor: '#3a4258',
      navigatorDisplayRegionColor: '#ffd400',
      animationTime: 0.5,
      blendTime: 0.12,
      constrainDuringPan: true,
      maxZoomPixelRatio: 8,
      minZoomImageRatio: 0.2,
      visibilityRatio: 0.5,
      zoomPerClick: 2,
      zoomPerScroll: 1.2,
      gestureSettingsMouse: { clickToZoom: false, dblClickToZoom: true, scrollToZoom: true },
      tileLoadTimeout: 0,          // 大图首层可能较慢，不设超时
      immediateRender: false,
      showRotationControl: false,
      // —— 以下几项是"不出现空洞 / 放大后锐利"的关键 ——
      tileRetryMax: 120,            // 层未就绪时服务端返回 503，靠重试补齐
      tileRetryDelay: 250,          // 重试间隔要短，否则空洞会停留很久
      imageLoaderLimit: 16,         // 提高并发，避免大图加载时"一格一格"慢慢补
      maxTilesPerFrame: 4,          // 默认 1：每帧只补 1 块，画面会长时间残缺
      maxImageCacheCount: 2000,     // 默认 400：高倍时会把提供覆盖的低清瓦片挤掉，出现空洞
      smoothTileEdgesMinZoom: 1e9   // 关闭瓦片边缘羽化（放大后边缘发虚）
    };
    if (drawerOverride === 'canvas' || drawerOverride === 'webgl' || drawerOverride === 'html') {
      opts.drawer = drawerOverride;
    }
    if (smoothOverride === '0') opts.imageSmoothingEnabled = false;
    if (smoothOverride === '1') opts.imageSmoothingEnabled = true;
    viewer = OpenSeadragon(opts);
    window.__viewer = viewer;
    hookNavigator();

    viewer.addHandler('animation', updateZoomInfo);
    viewer.addHandler('animation-finish', () => { updateZoomInfo(); snapToPixel(); });
    viewer.addHandler('update-viewport', () => {
      updateZoomInfo();
      updateUnderlay();
    });
    viewer.addHandler('open', () => {
      $('welcome').style.display = 'none';
      $('loading').classList.remove('show');
      applyViewFromQuery();
      updateZoomInfo();
      setTimeout(() => { applyResponsiveNavigator(); fixNavigatorRegion(); }, 60);
      applyAdjust();          // 画布在 open 后才最终就绪，这里重新挂一次滤镜
      applyOc();              // 超频滤镜同理（超频是观看偏好，换图不重置）
    });
    viewer.addHandler('tile-load-failed', (e) => {
      console.warn('瓦片加载失败', e.tile && e.tile.url);
    });

    const el = $('viewer');
    el.addEventListener('mousemove', onMouseMove);
    el.addEventListener('mouseleave', () => {
      $('stPos').textContent = '—';
      $('stPix').innerHTML = '<span id="swatch"></span>—';
    });

    // 键盘平移
    window.addEventListener('keydown', (e) => {
      if (!viewer || !info || isTyping(e)) return;
      const step = 120;
      const map = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
      if (map[e.key]) {
        e.preventDefault();
        const p = viewer.viewport.getCenter();
        const z = viewer.viewport.getZoom();
        const delta = new OpenSeadragon.Point(map[e.key][0] / z, map[e.key][1] / z);
        viewer.viewport.panTo(p.plus(delta));
      }
    });
    return viewer;
  }

  // 窗口尺寸变化后重新锁定整数像素，并让 OSD 按新尺寸重算画布
  /**
   * 窗口尺寸变化后重新锁定整数像素，并让 OSD 按新尺寸重算画布。
   * 拖动窗口边缘时 resize 会连续触发，这里合并到下一帧，避免反复重排；
   * 少掉的不到 1px 由下面的小数尺寸兜底（#viewer 被写成整数 px，剩余部分被 main 裁掉）。
   */
  let resizeRaf = 0;
  function onResize() {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      lockIntegerCanvasSize();
      if (viewer) {
        try { viewer.viewport.resize(); } catch { /* ignore */ }
        applyAdjust();          // 画布可能被重建，重新挂一次滤镜
        applyResponsiveNavigator();
        updateUnderlay();       // 预览底图要跟着新视口重新对齐
        fixNavigatorRegion();   // 取样框按新尺寸重算
      }
      // 窗口变窄到面板会遮住 1/3 以上画面时自动收起（仍可手动打开）
      const p = $('adjustPanel');
      if (p && p.classList.contains('open') && adjPanelCoverage() > 0.34) {
        p.classList.remove('open');
      }
    });
  }
  window.addEventListener('resize', onResize);

  function isTyping(e) {
    const t = e.target;
    return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA');
  }

  /** 支持 URL 参数定位初始视图：?open=路径&x=像素X&y=像素Y&zoom=倍数（zoom=1 即 1:1） */
  function applyViewFromQuery() {
    const q = new URLSearchParams(location.search);
    const zoom = Number(q.get('zoom'));
    const x = Number(q.get('x'));
    const y = Number(q.get('y'));
    if (!viewer || !info) return;
    if (zoom > 0) {
      viewer.viewport.zoomTo(viewer.viewport.imageToViewportZoom(zoom), null, true);
    }
    if (Number.isFinite(x) && Number.isFinite(y) && (q.has('x') || q.has('y'))) {
      viewer.viewport.panTo(viewer.viewport.imageToViewportCoordinates(x, y), true);
    }
    if (zoom > 0 || q.has('x') || q.has('y')) viewer.viewport.applyConstraints(true);
    snapToPixel();
  }

  function makeSource(i) {
    return new OpenSeadragon.TileSource({
      width: i.width,
      height: i.height,
      tileSize: i.tileSize,
      tileOverlap: 0,
      minLevel: 0,
      maxLevel: i.maxLevel,
      // 不上报"理想层级"：OSD 实际选哪一层由它自己的覆盖逻辑决定，
      // 服务端按客户端真实请求过的层来插队构建即可。
      getTileUrl: (level, x, y) => `/api/tile/${i.id}/${level}/${x}/${y}`
    });
  }

  function updateZoomInfo() {
    if (!viewer || !info) return;
    const z = viewer.viewport.viewportToImageZoom(viewer.viewport.getZoom());
    $('stZoom').textContent = (z * 100).toFixed(z >= 10 ? 0 : z >= 1 ? 1 : 2) + '%';
    let lv = Math.round(info.maxLevel + Math.log2(Math.max(z, 1e-9)));
    lv = Math.max(0, Math.min(info.maxLevel, lv));
    const down = Math.pow(2, info.maxLevel - lv);
    $('stLevel').textContent = `L${lv}/${info.maxLevel}` + (down > 1 ? t('status.levelDown', { n: down }) : t('status.levelFull'));

    // 放大到 1:1 及以上时关闭插值平滑，逐像素锐利显示；缩小时保留平滑避免锯齿闪烁。
    // 超频开启且超过额定精度时，用户选择优先 —— 但 1:1 及以下永远不变。
    const forced = new URLSearchParams(location.search).get('smooth');
    const smooth = forced === '0' ? false : forced === '1' ? true
      : (z < 0.999) || ocActive();
    if (smooth !== smoothingOn) {
      smoothingOn = smooth;
      try { viewer.drawer.setImageSmoothingEnabled(smooth); } catch { /* ignore */ }
    }
    applyOc();   // 锐化补偿依赖当前缩放与平滑状态
  }

  /**
   * 像素对齐：当缩放比是整数（1:1、2:1、3:1…）时，把视口微调到让原图像素
   * 正好落在屏幕像素格上。否则会出现半像素偏移，画面发虚或整行错位。
   */
  let snapping = false;
  function snapToPixel() {
    if (!viewer || !info || snapping) return;
    const item = viewer.world.getItemAt(0);
    if (!item) return;
    const ratio = viewer.viewport.viewportToImageZoom(viewer.viewport.getZoom(true));
    if (ratio < 0.98) return;                       // 缩小时本身就要插值，无需对齐
    if (Math.abs(ratio - Math.round(ratio)) > 0.02) return; // 非整数倍不处理
    const tl = viewer.viewport.pointFromPixel(new OpenSeadragon.Point(0, 0), true);
    const ip = item.viewportToImageCoordinates(tl);
    const dx = Math.round(ip.x) - ip.x;
    const dy = Math.round(ip.y) - ip.y;
    if (Math.abs(dx) < 1e-3 && Math.abs(dy) < 1e-3) return;
    const c = viewer.viewport.getCenter(true);
    const w = item.source.dimensions.x, h = item.source.dimensions.y;
    snapping = true;
    try {
      viewer.viewport.panTo(new OpenSeadragon.Point(c.x + dx / w, c.y + dy / h), true);
    } finally { snapping = false; }
  }

  /** 当前应当显示的层级（与状态栏一致） */
  function displayedLevel() {
    if (!viewer || !info) return 0;
    const z = viewer.viewport.viewportToImageZoom(viewer.viewport.getZoom());
    return Math.max(0, Math.min(info.maxLevel, Math.round(info.maxLevel + Math.log2(Math.max(z, 1e-9)))));
  }

  /**
   * 导航缩略图尺寸随窗口自适应。
   * OSD 的 navigatorWidth/Height 是初始化参数，不会跟着窗口变；小窗口或竖屏下
   * 固定 260x176 会遮住画面甚至超出可视区。这里按视口短边等比缩小，并保证不小于
   * 一个可用下限（再小就看不出取样框位置了）。
   */
  function applyResponsiveNavigator() {
    const nav = viewer && viewer.navigator;
    if (!nav || !nav.element) return;
    const vw = window.innerWidth, vh = window.innerHeight;
    // 以短边为基准：短边 900px 以上用原始 260x176，之下等比缩小
    const base = Math.min(vw, vh * 1.6);
    const k = Math.max(0.5, Math.min(1, base / 900));
    const w = Math.round(260 * k), h = Math.round(176 * k);
    if (nav.width === w && nav.height === h) return;
    try {
      nav.width = w; nav.height = h;
      nav.element.style.width = w + 'px';
      nav.element.style.height = h + 'px';
      // 让 OSD 按新尺寸重排取样框与内部画布
      if (nav.drawer && nav.drawer.canvas) {
        nav.drawer.canvas.width = w;
        nav.drawer.canvas.height = h;
      }
      if (typeof nav.update === 'function') nav.update();
      if (typeof nav.updateSize === 'function') nav.updateSize();
      fixNavigatorRegion();
    } catch { /* ignore */ }
  }

  /**
   * 导航取样框。
   * OSD 在每帧 drawWorld 里调用 navigator.update() 写 displayRegion 的位置和大小，
   * 我们的 update-viewport 处理器跑在它之前，会被它覆盖 —— 所以这里直接包一层
   * navigator.update，保证在 OSD 写完之后再修正。
   *
   * 原则：位置与大小保持几何精确（真实反映视口在整图中的相对位置和占比），
   * 只在极端情况下兜一个最小尺寸；可见性交给粗描边 + 外发光 + 十字准星。
   */
  function ensureNavCross() {
    const nav = viewer && viewer.navigator;
    if (!nav || !nav.displayRegionContainer) return null;
    if (nav._cross) return nav._cross;
    const box = nav.displayRegionContainer;
    if (!box.style.position) box.style.position = 'relative';
    const h = document.createElement('div');
    const v = document.createElement('div');
    h.className = 'navcross navcross-h';
    v.className = 'navcross navcross-v';
    box.appendChild(h);
    box.appendChild(v);
    nav._cross = { h, v };
    return nav._cross;
  }

  function fixNavigatorRegion() {
    const nav = viewer && viewer.navigator;
    const dr = nav && nav.displayRegion;
    if (!dr) return;
    const s = dr.style;
    let w = parseFloat(s.width), h = parseFloat(s.height);
    let t = parseFloat(s.top), l = parseFloat(s.left);
    if (!isFinite(w) || !isFinite(h) || !isFinite(t) || !isFinite(l)) return;

    // 兜底：视口极小时取样框可能不足 1px，中心不变地向外扩到 6px，避免完全消失
    const MIN = 6;
    if (w < MIN) { l -= (MIN - w) / 2; w = MIN; }
    if (h < MIN) { t -= (MIN - h) / 2; h = MIN; }
    s.width = w + 'px';
    s.height = h + 'px';
    s.top = t + 'px';
    s.left = l + 'px';

    const cross = ensureNavCross();
    if (cross) {
      cross.h.style.top = (t + h / 2).toFixed(1) + 'px';
      cross.v.style.left = (l + w / 2).toFixed(1) + 'px';
    }
  }

  /** 包一层 navigator.update：OSD 写完取样框后我们再修正 */
  function hookNavigator() {
    const nav = viewer && viewer.navigator;
    if (!nav || nav._hooked) return;
    nav._hooked = true;
    const orig = nav.update.bind(nav);
    nav.update = function (vp) {
      orig(vp);
      try { fixNavigatorRegion(); } catch { /* ignore */ }
    };
  }

  /* ------------------------------ 打开图片 ------------------------------ */
  async function openPath(p, page) {
    if (!p) return;
    $('loadingText').textContent = t('status.opening');
    $('loading').classList.add('show');
    try {
      const data = await api('/api/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p, page: page || 0 })
      });
      info = data;
      rotation = 0;
      resetUnderlay();
      resetAdjust();          // 换图时恢复默认参数（滤镜只作用于当前这张图）
      const v = ensureViewer();
      v.viewport.setRotation(0);
      v.open(makeSource(data));

      renderImageMeta();
      $('pageBox').style.display = data.pages > 1 ? '' : 'none';
      $('pageInfo').textContent = data.pages > 1 ? `${data.page + 1} / ${data.pages}` : '';
      startStatusPoll();
      loadRecent();
    } catch (e) {
      $('loading').classList.remove('show');
      toast(t('msg.openFail', { msg: e.message }), true);
    }
  }

  /** 标题栏与状态栏里的图片信息（语言切换后要重画，所以单独抽出来） */
  function renderImageMeta() {
    if (!info) return;
    $('fileTitle').textContent = info.path;
    $('fileTitle').title = info.path;
    $('stSize').textContent = `${fmtNum(info.width)} × ${fmtNum(info.height)} px` +
      (info.pages > 1 ? ' · ' + t('status.page', { cur: info.page + 1, total: info.pages }) : '');
    $('stFile').textContent = `${(info.format || '').toUpperCase()} · ${fmtBytes(info.size)}` +
      (info.channels ? ' · ' + t('status.channels', { n: info.channels }) : '') + (info.depth ? ` · ${info.depth}bit` : '');
  }

  function startStatusPoll() {
    clearInterval(statusTimer);
    const pill = $('stBuild'), text = $('stBuildText'), bar = $('stBuildBar');
    const tick = async () => {
      if (!info) return;
      try {
        const s = await api('/api/status/' + info.id);
        const px = s.proxy || {};
        let proxyTxt = '';
        if (px.status === 'building') proxyTxt = t('build.proxyBuilding');
        else if (px.status === 'ready') proxyTxt = t('build.proxyReady');
        else if (px.status === 'error') proxyTxt = t('build.proxyError');

        // 预览底图：就绪后铺在画布下层，真实瓦片画上去后自然盖住（不需要任何重置）
        const ul = $('underlay');
        if (s.preview && s.preview.status === 'ready') {
          const want = '/api/preview/' + info.id;
          if (ul.dataset.src !== want) {
            ul.dataset.src = want;
            const im = new Image();
            im.onload = () => {
              ul.style.backgroundImage = `url("${want}")`;
              updateUnderlay();
            };
            im.src = want;
          }
          ul.style.display = 'block';
          updateUnderlay();
        } else {
          ul.style.display = 'none';
        }

        // 还没有任何层级就绪时给出明确提示（而不是让人以为图片坏了）
        const bar = $('previewBar');
        const noLevel = (s.readyLevels || []).length === 0;
        if (noLevel && !s.done) {
          bar.style.display = 'block';
          bar.textContent = s.preview && s.preview.status === 'ready'
            ? t('build.previewCoarse')
            : t('build.previewFirst');
        } else {
          bar.style.display = 'none';
        }

        // 轮询结束条件：金字塔完成、加速缓存不再构建、且预览已经有了结论
        // （预览可能因为缓存被清理而重新生成，不能过早停止轮询）
        const pv = s.preview || {};
        const previewSettled = pv.status === 'ready' || pv.status === 'skipped' || pv.status === 'error';
        if (s.done && px.status !== 'building' && previewSettled) {
          pill.className = 'pill ok';
          text.textContent = (s.failed ? t('build.doneFailed', { n: s.failed }) : t('build.ready')) + proxyTxt;
          bar.style.width = '100%';
          bar.style.background = 'var(--ok)';
          clearInterval(statusTimer);
        } else {
          pill.className = 'pill busy';
          text.textContent = (s.done ? t('build.ready') : t('build.building', { ready: s.ready, total: s.total }) + (s.building != null ? ` · L${s.building}` : '')) + proxyTxt;
          const pct = s.total ? Math.round((s.ready / s.total) * 100) : 100;
          bar.style.width = pct + '%';
          bar.style.background = 'var(--warn)';
        }
        pill.title = px.reason ? t('build.proxyTitle', { reason: px.reason }) : '';
      } catch { /* ignore */ }
    };
    tick();
    statusTimer = setInterval(tick, 900);
  }

  /* ------------------------------ 像素取色 ------------------------------ */
  let probeBusy = false, probeNext = null;
  async function probe(x, y) {
    if (probeBusy) { probeNext = [x, y]; return; }
    probeBusy = true;
    try {
      const p = await api(`/api/pixel/${info.id}?x=${x}&y=${y}`);
      $('stPix').innerHTML = `<span id="swatch" style="background:${p.hex}"></span>${p.hex.toUpperCase()}` +
        (p.channels > 3 ? ` · A${p.a}` : '');
    } catch { $('stPix').innerHTML = '<span id="swatch"></span>—'; }
    finally {
      probeBusy = false;
      if (probeNext) { const n = probeNext; probeNext = null; probe(n[0], n[1]); }
    }
  }

  let moveTimer = null;
  function onMouseMove(e) {
    if (!viewer || !info) return;
    const rect = $('viewer').getBoundingClientRect();
    const px = new OpenSeadragon.Point(e.clientX - rect.left, e.clientY - rect.top);
    const vp = viewer.viewport.pointFromPixel(px, true);
    const img = viewer.viewport.viewportToImageCoordinates(vp);
    const x = Math.floor(img.x), y = Math.floor(img.y);
    if (x < 0 || y < 0 || x >= info.width || y >= info.height) {
      $('stPos').textContent = '—';
      return;
    }
    $('stPos').textContent = `${x}, ${y}`;
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => probe(x, y), 140);
  }

  /* ------------------------------ 最近文件 ------------------------------ */
  async function loadRecent() {
    let list = [];
    try { list = await api('/api/recent'); } catch { /* ignore */ }
    const box = $('recentList');
    if (!list.length) { box.innerHTML = `<div class="empty">${t('welcome.empty')}</div>`; return; }
    box.innerHTML = '';
    for (const it of list) {
      const d = document.createElement('div');
      d.className = 'item' + (it.missing ? ' missing' : '');
      d.title = it.path + (it.missing ? t('recent.missingTitle') : '');
      d.innerHTML = `<div class="nm"></div><div class="meta"></div>`;
      d.querySelector('.nm').textContent = it.name;
      d.querySelector('.meta').textContent = it.missing
        ? t('recent.missing')
        : `${it.width ? fmtNum(it.width) + '×' + fmtNum(it.height) + ' · ' : ''}${fmtBytes(it.size)}`;
      if (!it.missing) d.addEventListener('click', () => openPath(it.path));
      box.appendChild(d);
    }
  }

  /* ------------------------------ 文件浏览器 ------------------------------ */
  const browser = {
    open(dir) { $('browser').classList.add('open'); this.load(dir); },
    close() { $('browser').classList.remove('open'); },
    async load(dir) {
      try {
        const d = await api('/api/browse' + (dir ? '?dir=' + encodeURIComponent(dir) : ''));
        $('bPath').value = d.dir;
        this.dir = d.dir;
        this.parent = d.parent;
        const list = $('bList');
        list.innerHTML = '';
        if (!d.items.length) {
          list.innerHTML = `<div class="empty">${t('browser.empty')}</div>`;
        }
        for (const it of d.items) {
          const el = document.createElement('div');
          el.className = 'ent' + (it.dir ? ' dir' : '');
          el.innerHTML = `<span class="ic">${it.dir ? '📁' : '🖼'}</span><span class="nm"></span><span class="sz"></span>`;
          el.querySelector('.nm').textContent = it.name;
          el.querySelector('.sz').textContent = it.dir ? '' : fmtBytes(it.size);
          el.addEventListener('click', () => {
            if (it.dir) this.load(it.path);
            else { this.close(); openPath(it.path); }
          });
          list.appendChild(el);
        }
        const dr = $('bDrives');
        dr.innerHTML = '';
        for (const dv of d.drives || []) {
          const b = document.createElement('button');
          b.textContent = dv;
          b.style.padding = '2px 8px';
          b.addEventListener('click', () => this.load(dv));
          dr.appendChild(b);
        }
      } catch (e) { toast(t('browser.fail', { msg: e.message }), true); }
    }
  };

  /* ------------------------------ 画面调整 ------------------------------ */
  /**
   * 画面参数调整（亮度 / 对比度 / 饱和度 / 色温 / 曝光 / 伽马 / 色相 / 色调 / 高光 / 阴影）。
   *
   * 全部在浏览器端用一条 SVG 滤镜链实时预览，不修改原文件、也不改动服务端瓦片：
   *   1) feColorMatrix(matrix)      色温 + 色调（逐通道增益）
   *   2) feComponentTransfer(table) 曝光 / 伽马 / 对比度 / 高光 / 阴影 / 亮度
   *                                 —— 六项合并成同一条 256 点查找表，避免多级串联累积误差
   *   3) feColorMatrix(hueRotate)   色相
   *   4) feColorMatrix(saturate)    饱和度
   *
   * 关键点：
   *   - 滤镜必须声明 color-interpolation-filters="sRGB"，否则浏览器会在线性空间运算，
   *     中间调会被明显提亮，颜色与常见修图软件不一致。
   *   - 所有参数都是默认值时**整体摘除滤镜**（filter:none），保证已经修好的
   *     1:1 像素级无损显示不受任何影响。
   *   - 曝光按真实 EV 档位在线性光下计算（2^EV），而不是直接在 sRGB 上乘系数。
   */
  /* label / group 存 i18n key 而不是写死的文字，语言切换时重画面板即可 */
  const ADJ = [
    { key: 'exposure',    label: 'adj.exposure',    min: -100, max: 100, def: 0,   fmt: (v) => (v >= 0 ? '+' : '') + (v / 50).toFixed(2) + ' EV' },
    { key: 'brightness',  label: 'adj.brightness',  min: -100, max: 100, def: 0,   fmt: (v) => (v >= 0 ? '+' : '') + v },
    { key: 'contrast',    label: 'adj.contrast',    min: -100, max: 100, def: 0,   fmt: (v) => (v >= 0 ? '+' : '') + v },
    { key: 'highlights',  label: 'adj.highlights',  min: -100, max: 100, def: 0,   fmt: (v) => (v >= 0 ? '+' : '') + v },
    { key: 'shadows',     label: 'adj.shadows',     min: -100, max: 100, def: 0,   fmt: (v) => (v >= 0 ? '+' : '') + v },
    { key: 'gamma',       label: 'adj.gamma',       min: 20,   max: 300, def: 100, fmt: (v) => (v / 100).toFixed(2) },
    { key: 'temperature', label: 'adj.temperature', min: -100, max: 100, def: 0,   fmt: (v) => (v >= 0 ? '+' : '') + v },
    { key: 'tint',        label: 'adj.tint',        min: -100, max: 100, def: 0,   fmt: (v) => (v >= 0 ? '+' : '') + v },
    { key: 'saturation',  label: 'adj.saturation',  min: -100, max: 100, def: 0,   fmt: (v) => (v >= 0 ? '+' : '') + v },
    { key: 'hue',         label: 'adj.hue',         min: -180, max: 180, def: 0,   fmt: (v) => (v >= 0 ? '+' : '') + v + '°' }
  ];
  const ADJ_GROUPS = [
    { title: 'adj.group.light', keys: ['exposure', 'brightness', 'contrast', 'highlights', 'shadows', 'gamma'] },
    { title: 'adj.group.color', keys: ['temperature', 'tint', 'saturation', 'hue'] }
  ];
  const adjState = {};
  for (const a of ADJ) adjState[a.key] = a.def;
  let adjCompare = false;      // 按住"对比原图"时临时摘掉滤镜
  let adjFilterReady = false;

  const srgb2lin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const lin2srgb = (l) => (l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055);

  function isAdjDefault() {
    return ADJ.every((a) => adjState[a.key] === a.def);
  }

  /** 把六项色调参数合并成一条 256 点查找表（sRGB 空间） */
  function buildToneTable() {
    const N = 256;
    const ev = adjState.exposure / 50;                 // -2 … +2 EV
    const gain = Math.pow(2, ev);
    const gamma = Math.max(0.1, adjState.gamma / 100);
    const slope = Math.max(0, 1 + adjState.contrast / 100);
    const hi = adjState.highlights / 100;
    const sh = adjState.shadows / 100;
    const bright = adjState.brightness / 100 * 0.35;
    const out = new Array(N);
    for (let i = 0; i < N; i++) {
      let x = i / (N - 1);
      // 1) 曝光：在线性光下乘 2^EV，再转回 sRGB
      if (gain !== 1) x = lin2srgb(Math.min(1, srgb2lin(x) * gain));
      // 2) 伽马
      if (gamma !== 1) x = Math.pow(Math.max(0, x), 1 / gamma);
      // 3) 对比度：以中灰 0.5 为支点
      if (slope !== 1) x = (x - 0.5) * slope + 0.5;
      // 4) 高光 / 阴影：分别只影响亮部与暗部，权重随距离平滑衰减
      if (sh !== 0) x += sh * 0.30 * Math.pow(1 - Math.min(1, Math.max(0, x)), 2);
      if (hi !== 0) x += hi * 0.30 * Math.pow(Math.min(1, Math.max(0, x)), 2);
      // 5) 亮度：整体偏移
      if (bright !== 0) x += bright;
      out[i] = Math.min(1, Math.max(0, x)).toFixed(4);
    }
    return out.join(' ');
  }

  function ensureAdjFilter() {
    if (adjFilterReady) return;
    const NS = 'http://www.w3.org/2000/svg';
    const mk = (name, attrs) => {
      const el = document.createElementNS(NS, name);
      for (const k in attrs) el.setAttribute(k, attrs[k]);
      return el;
    };
    const svg = mk('svg', { width: 0, height: 0, 'aria-hidden': 'true' });
    svg.style.position = 'absolute';
    const f = mk('filter', {
      id: 'livAdjFilter',
      'color-interpolation-filters': 'sRGB',   // 关键：默认 linearRGB 会让中间调偏亮
      x: '0', y: '0', width: '100%', height: '100%'
    });
    f.appendChild(mk('feColorMatrix', { id: 'adjWB', type: 'matrix' }));

    const ct = mk('feComponentTransfer', { id: 'adjTone' });
    for (const ch of ['R', 'G', 'B']) ct.appendChild(mk('feFunc' + ch, { type: 'table' }));
    ct.appendChild(mk('feFuncA', { type: 'identity' }));
    f.appendChild(ct);

    f.appendChild(mk('feColorMatrix', { id: 'adjHue', type: 'hueRotate' }));
    f.appendChild(mk('feColorMatrix', { id: 'adjSat', type: 'saturate' }));
    svg.appendChild(f);
    document.body.appendChild(svg);
    adjFilterReady = true;
  }

  /** 把当前参数写进滤镜，并挂到画布与预览底图上 */
  function applyAdjust() {
    const targets = [];
    const ul = $('underlay');
    if (ul) targets.push(ul);
    // 主画布 + 导航缩略图（保持所见一致；导航的黄色取样框是独立元素，不受影响）
    for (const dr of [viewer && viewer.drawer, viewer && viewer.navigator && viewer.navigator.drawer]) {
      try {
        const c = dr && dr.canvas;
        if (c && !targets.includes(c)) targets.push(c);
      } catch { /* ignore */ }
    }

    const btn = $('btnAdjust');
    if (btn) btn.classList.toggle('on', !isAdjDefault());

    // 默认值或"对比原图"时摘除调整滤镜 —— 保证 1:1 像素级无损显示不受影响。
    // 超频滤镜独立挂载（见 applyOc），这里只管自己那一份，摘除后交回 applyOc。
    if (isAdjDefault() || adjCompare) {
      for (const t of targets) t.style.filter = stripFilter(t.style.filter, ADJ_RE_G);
      applyOc();
      return;
    }

    ensureAdjFilter();
    const t = adjState.temperature / 100;   // +暖 / -冷
    const m = adjState.tint / 100;          // +品红 / -绿
    const rG = 1 + 0.20 * t;
    const gG = 1 - 0.12 * m;
    const bG = 1 - 0.20 * t;
    $('adjWB').setAttribute('values',
      `${rG.toFixed(4)} 0 0 0 0  0 ${gG.toFixed(4)} 0 0 0  0 0 ${bG.toFixed(4)} 0 0  0 0 0 1 0`);

    const table = buildToneTable();
    for (const ch of ['R', 'G', 'B']) {
      $('adjTone').querySelector('feFunc' + ch).setAttribute('tableValues', table);
    }

    $('adjHue').setAttribute('values', adjState.hue);
    $('adjSat').setAttribute('values', (1 + adjState.saturation / 100).toFixed(4));

    // 保留可能已挂载的超频滤镜，两者串在同一个 filter 里
    for (const el of targets) {
      const cur = el.style.filter || '';
      const oc = OC_RE.test(cur) ? ' url(#livOcFilter)' : '';
      el.style.filter = 'url(#livAdjFilter)' + oc;
    }
    applyOc();
  }

  function buildAdjPanel() {
    const body = $('adjBody');
    if (!body) return;
    // 用当前语言重建（首次构建，或语言切换后重画）；滑块值从 adjState 恢复，不丢状态
    body.innerHTML = '';
    for (const g of ADJ_GROUPS) {
      const h = document.createElement('div');
      h.className = 'ap-group';
      h.textContent = t(g.title);
      body.appendChild(h);
      for (const key of g.keys) {
        const a = ADJ.find((x) => x.key === key);
        const row = document.createElement('div');
        row.className = 'ap-row';
        row.dataset.key = key;
        const lab = document.createElement('label');
        lab.textContent = t(a.label);
        const inp = document.createElement('input');
        inp.type = 'range';
        inp.min = a.min; inp.max = a.max; inp.step = 1; inp.value = adjState[key];
        inp.title = t('adj.slider.title');
        const out = document.createElement('output');
        out.textContent = a.fmt(adjState[key]);
        row.classList.toggle('changed', adjState[key] !== a.def);
        const sync = () => {
          out.textContent = a.fmt(adjState[key]);
          row.classList.toggle('changed', adjState[key] !== a.def);
        };
        inp.addEventListener('input', () => {
          adjState[key] = Number(inp.value);
          sync();
          if ($('adjLive').checked) applyAdjust();
        });
        // 关闭实时预览时，松手才生效
        inp.addEventListener('change', () => {
          adjState[key] = Number(inp.value);
          sync();
          applyAdjust();
        });
        inp.addEventListener('dblclick', () => {
          adjState[key] = a.def;
          inp.value = a.def;
          sync();
          applyAdjust();
        });
        row.appendChild(lab); row.appendChild(inp); row.appendChild(out);
        body.appendChild(row);
      }
    }
  }

  /* ------------------------------ 超频：锐化补偿 ------------------------------ */

  /**
   * 反锐化掩模（unsharp mask），接在双线性插值后面。
   *
   * 双线性的问题是"低通"：边缘被抹平。卷积核
   *     [ 0  -a   0 ]
   *     [-a  1+4a -a]
   *     [ 0  -a   0 ]
   * 等价于 原图 + a·(原图 - 模糊)，把被抹平的边缘重新提起来，观感接近双三次。
   * a 取 0.6：再大会放大噪点、并在文字边缘产生白边。
   *
   * 注意：feConvolveMatrix 的 kernelMatrix 是"除以 divisor 之后"的值，
   * 这里 divisor=1，核内各值之和正好是 1，平坦区域不会整体变亮或变暗。
   */
  function ensureOcFilter() {
    if (ocFilterReady) return;
    const NS = 'http://www.w3.org/2000/svg';
    const mk = (name, attrs) => {
      const el = document.createElementNS(NS, name);
      for (const k in attrs) el.setAttribute(k, attrs[k]);
      return el;
    };
    const svg = mk('svg', { width: 0, height: 0, 'aria-hidden': 'true' });
    svg.style.position = 'absolute';
    const f = mk('filter', {
      id: 'livOcFilter',
      'color-interpolation-filters': 'sRGB',
      x: '0', y: '0', width: '100%', height: '100%'
    });
    const a = 0.6;
    const c = 1 + 4 * a;
    f.appendChild(mk('feConvolveMatrix', {
      id: 'ocSharp',
      order: '3 3',
      kernelMatrix: `0 ${-a} 0 ${-a} ${c} ${-a} 0 ${-a} 0`,
      divisor: '1',
      bias: '0',
      // 边缘取相邻像素而不是补黑，否则画布四周会镶一圈暗边
      edgeMode: 'duplicate',
      preserveAlpha: 'true'
    }));
    svg.appendChild(f);
    document.body.appendChild(svg);
    ocFilterReady = true;
  }

  /** 超频的滤镜挂载。与调整滤镜共存：两者串在同一个 filter 里，互不覆盖。 */
  function applyOc() {
    // 超频只针对"超过原始分辨率"的主画面。导航缩略图永远是缩小显示，
    // 挂锐化滤镜没有任何意义，只会白白增加合成开销 —— 所以不挂。
    const targets = [];
    const ul = $('underlay');
    if (ul) targets.push(ul);
    try {
      const c = viewer && viewer.drawer && viewer.drawer.canvas;
      if (c && !targets.includes(c)) targets.push(c);
    } catch { /* ignore */ }
    if (!targets.length) return;

    const want = ocActive() && ocMode === 'enhance';
    if (want) ensureOcFilter();
    for (const el of targets) {
      const cur = el.style.filter || '';
      if (want) {
        // 先把可能重复的旧份数清干净再挂一份，保证任何路径下都只有一份
        const base = stripFilter(cur, OC_RE_G);
        el.style.filter = (base ? base + ' ' : '') + 'url(#livOcFilter)';
      } else if (OC_RE.test(cur)) {
        el.style.filter = stripFilter(cur, OC_RE_G);
      }
    }
    updateOcUI();
  }

  /** 工具栏下拉框与状态栏提示 */
  function updateOcUI() {
    const sel = $('ocSel');
    if (sel && sel.value !== ocMode) sel.value = ocMode;
    const btn = $('btnOc');
    if (btn) btn.classList.toggle('on', ocMode !== 'off');
    const st = $('stOc');
    if (st) {
      const on = ocMode !== 'off';
      st.style.display = on ? '' : 'none';
      if (on) {
        const label = ocCompare
          ? t('oc.status.compare')
          : ocActive() ? t('oc.status.' + ocMode) : t('oc.status.standby');
        // 只能写内层 #stOcText：直接写 st.textContent 会把圆点和该容器一起冲掉
        const txt = $('stOcText');
        if (txt) txt.textContent = label; else st.textContent = label;
      }
    }
  }

  function buildOcSelect() {
    const sel = $('ocSel');
    if (!sel) return;
    sel.innerHTML = '';
    for (const m of OC_MODES) {
      const o = document.createElement('option');
      o.value = m;
      o.textContent = t('oc.mode.' + m);
      sel.appendChild(o);
    }
    sel.value = ocMode;
  }

  function resetAdjust() {
    for (const a of ADJ) adjState[a.key] = a.def;
    for (const row of document.querySelectorAll('#adjBody .ap-row')) {
      const a = ADJ.find((x) => x.key === row.dataset.key);
      const inp = row.querySelector('input');
      inp.value = a.def;
      row.querySelector('output').textContent = a.fmt(a.def);
      row.classList.remove('changed');
    }
    applyAdjust();
  }

  /** 面板在当前窗口下会遮住多少画面（0~1） */
  function adjPanelCoverage() {
    const p = $('adjustPanel');
    if (!p) return 0;
    const w = Math.min(336, window.innerWidth - 20);
    const h = Math.min(p.scrollHeight || 420, window.innerHeight - 100);
    return (w * h) / Math.max(1, window.innerWidth * window.innerHeight);
  }

  function toggleAdjPanel(force) {
    buildAdjPanel();
    const p = $('adjustPanel');
    const open = force === undefined ? !p.classList.contains('open') : force;
    p.classList.toggle('open', open);
    if (open) applyAdjust();
  }

  function setAdjCompare(on) {
    adjCompare = !!on;
    const b = $('adjCompare');
    if (b) b.classList.toggle('on', adjCompare);
    applyAdjust();
    // 空格同时也是超频的"看真实像素"键：两个滤镜一起摘掉，插值也要一起关掉
    ocCompare = adjCompare;
    updateZoomInfo();
    applyOc();
  }

  /* ------------------------------ 事件绑定 ------------------------------ */
  function bind() {
    const nativeOpen = async () => {
      try {
        const r = await api('/api/dialog');
        if (r.path) openPath(r.path);
      } catch (e) { toast(t('msg.dialogFail', { msg: e.message }), true); }
    };
    $('btnOpen').addEventListener('click', nativeOpen);
    $('wOpen').addEventListener('click', nativeOpen);
    $('btnBrowse').addEventListener('click', () => browser.open(info ? parentDir(info.path) : null));
    $('wBrowse').addEventListener('click', () => browser.open(null));
    $('wGo').addEventListener('click', () => openPath($('wPath').value.trim()));
    $('wPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') openPath($('wPath').value.trim()); });
    $('wClearRecent').addEventListener('click', async () => { await api('/api/recent', { method: 'DELETE' }); loadRecent(); });

    $('bClose').addEventListener('click', () => browser.close());
    $('bUp').addEventListener('click', () => browser.parent && browser.load(browser.parent));
    $('bGo').addEventListener('click', () => browser.load($('bPath').value.trim()));
    $('bPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') browser.load($('bPath').value.trim()); });
    $('browser').addEventListener('click', (e) => { if (e.target.id === 'browser') browser.close(); });

    const need = () => { if (!viewer || !info) { toast(t('msg.needImage')); return false; } return true; };
    $('btnFit').addEventListener('click', () => need() && viewer.viewport.goHome());
    $('btnOne').addEventListener('click', () => {
      if (!need()) return;
      viewer.viewport.zoomTo(viewer.viewport.imageToViewportZoom(1));
      viewer.viewport.applyConstraints();
    });
    $('btnZoomIn').addEventListener('click', () => need() && viewer.viewport.zoomBy(1.5));
    $('btnZoomOut').addEventListener('click', () => need() && viewer.viewport.zoomBy(1 / 1.5));
    $('btnRotL').addEventListener('click', () => rotate(-90));
    $('btnRotR').addEventListener('click', () => rotate(90));
    $('btnFull').addEventListener('click', () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else document.documentElement.requestFullscreen().catch(() => {});
    });

    $('btnPrevPage').addEventListener('click', () => info && info.page > 0 && openPath(info.path, info.page - 1));
    $('btnNextPage').addEventListener('click', () => info && info.page < info.pages - 1 && openPath(info.path, info.page + 1));

    // 画面调整
    $('btnAdjust').addEventListener('click', () => toggleAdjPanel());
    $('adjClose').addEventListener('click', () => toggleAdjPanel(false));
    $('adjReset').addEventListener('click', () => { resetAdjust(); toast(t('adj.resetDone')); });
    $('adjCompare').addEventListener('click', () => setAdjCompare(!adjCompare));

    const ocSel = $('ocSel');
    if (ocSel) ocSel.addEventListener('change', () => setOcMode(ocSel.value));
    $('adjLive').addEventListener('change', applyAdjust);

    $('btnCache').addEventListener('click', async () => {
      try {
        const c = await api('/api/cache');
        const ok = window.confirm(t('msg.cacheConfirm', { size: fmtBytes(c.bytes), files: c.files, root: c.root }));
        if (!ok) return;
        await api('/api/cache', { method: 'DELETE' });
        toast(t('msg.cacheCleared'));
        if (info) startStatusPoll();
      } catch (e) { toast(t('msg.cacheFail', { msg: e.message }), true); }
    });

    $('btnQuit').addEventListener('click', async () => {
      const ok = window.confirm(t('msg.quitConfirm'));
      if (!ok) return;
      try { await api('/api/quit', { method: 'POST' }); } catch { /* ignore */ }
      document.body.innerHTML = `<div style="display:flex;height:100%;align-items:center;justify-content:center;color:#939bb0">${t('msg.stopped')}</div>`;
    });

    window.addEventListener('keydown', (e) => {
      if (isTyping(e)) return;
      if (e.key === 'Escape') {
        if ($('adjustPanel').classList.contains('open')) { toggleAdjPanel(false); return; }
        browser.close();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); nativeOpen(); return; }
      if (!viewer || !info) return;
      const k = e.key.toLowerCase();
      if (k === 'f') viewer.viewport.goHome();
      else if (k === '1') { viewer.viewport.zoomTo(viewer.viewport.imageToViewportZoom(1)); viewer.viewport.applyConstraints(); }
      else if (k === 'r') rotate(90);
      else if (k === 'a') toggleAdjPanel();
      else if (k === ' ') { e.preventDefault(); setAdjCompare(true); }
      else if (k === '+' || k === '=') viewer.viewport.zoomBy(1.5);
      else if (k === '-' || k === '_') viewer.viewport.zoomBy(1 / 1.5);
    });
    window.addEventListener('keyup', (e) => {
      if (e.key === ' ') setAdjCompare(false);
    });

    // 拖入文件：浏览器拿不到本地路径，提示改用打开按钮
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      toast(t('msg.dropHint'));
    });

    // 语言切换：下拉框改语言后，重画所有由 JS 生成的文案
    const sel = $('langSel');
    if (sel) {
      sel.innerHTML = '';
      for (const l of window.LIV_I18N.langs()) {
        const o = document.createElement('option');
        o.value = l.code;
        o.textContent = l.label;
        sel.appendChild(o);
      }
      sel.value = window.LIV_I18N.getLang();
      sel.addEventListener('change', () => { window.LIV_I18N.setLang(sel.value); buildOcSelect(); updateOcUI(); });
    }
    window.LIV_I18N.onChange(() => {
      buildAdjPanel();          // 调整面板的标签与分组标题
      renderImageMeta();        // 标题栏与状态栏里的图片信息
      updateZoomInfo();         // 层级括号里的"原始 / 1:N"
      loadRecent();             // 最近文件列表
      if (info) startStatusPoll();   // 构建状态与预览提示条
      if (browser.dir) browser.load(browser.dir);
    });
  }

  function rotate(deg) {
    if (!viewer || !info) { toast(t('msg.needImage')); return; }
    rotation = (rotation + deg + 360) % 360;
    viewer.viewport.setRotation(rotation);
  }

  function parentDir(p) {
    const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
    return i > 0 ? p.slice(0, i) : null;
  }

  /* ------------------------------ 启动 ------------------------------ */
  applyI18n();               // i18n.js 已填好静态文案，这里兜底一次（脚本顺序变动也安全）
  loadOcMode();              // 读回超频选择（必须在 buildOcSelect 之前）
  bind();
  buildOcSelect();
  updateOcUI();
  loadRecent();

  // 支持从命令行传入图片路径：/?open=...
  const q = new URLSearchParams(location.search);
  const openArg = q.get('open');
  if (openArg) openPath(openArg);
})();
