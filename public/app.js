/* 超大图片查看器 —— 前端 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  let viewer = null;
  let info = null;          // 当前图片信息
  let statusTimer = null;
  let rotation = 0;
  let smoothingOn = true;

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
   */
  function lockIntegerCanvasSize() {
    const el = $('viewer');
    if (!el) return;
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
      setTimeout(fixNavigatorRegion, 60);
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
  window.addEventListener('resize', () => {
    lockIntegerCanvasSize();
    if (viewer) {
      try { viewer.viewport.resize(); } catch { /* ignore */ }
    }
  });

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
    $('stLevel').textContent = `L${lv}/${info.maxLevel}` + (down > 1 ? `（1/${down}）` : '（原始）');

    // 放大到 1:1 及以上时关闭插值平滑，逐像素锐利显示；缩小时保留平滑避免锯齿闪烁
    const forced = new URLSearchParams(location.search).get('smooth');
    const smooth = forced === '0' ? false : forced === '1' ? true : (z < 0.999);
    if (smooth !== smoothingOn) {
      smoothingOn = smooth;
      try { viewer.drawer.setImageSmoothingEnabled(smooth); } catch { /* ignore */ }
    }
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
    $('loadingText').textContent = '正在打开…';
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
      const v = ensureViewer();
      v.viewport.setRotation(0);
      v.open(makeSource(data));

      $('fileTitle').textContent = data.path;
      $('fileTitle').title = data.path;
      $('stSize').textContent = `${fmtNum(data.width)} × ${fmtNum(data.height)} px` +
        (data.pages > 1 ? ` · 第 ${data.page + 1}/${data.pages} 页` : '');
      $('stFile').textContent = `${(data.format || '').toUpperCase()} · ${fmtBytes(data.size)}` +
        (data.channels ? ` · ${data.channels}通道` : '') + (data.depth ? ` · ${data.depth}bit` : '');
      $('pageBox').style.display = data.pages > 1 ? '' : 'none';
      $('pageInfo').textContent = data.pages > 1 ? `${data.page + 1} / ${data.pages}` : '';
      startStatusPoll();
      loadRecent();
    } catch (e) {
      $('loading').classList.remove('show');
      toast('打开失败：' + e.message, true);
    }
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
        if (px.status === 'building') proxyTxt = ' · 1:1 加速缓存构建中';
        else if (px.status === 'ready') proxyTxt = ' · 1:1 加速就绪';
        else if (px.status === 'error') proxyTxt = ' · 加速缓存不可用';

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
            ? '已显示粗预览，正在生成清晰层级…'
            : '正在生成预览（大图首次打开需要几秒）…';
        } else {
          bar.style.display = 'none';
        }

        // 轮询结束条件：金字塔完成、加速缓存不再构建、且预览已经有了结论
        // （预览可能因为缓存被清理而重新生成，不能过早停止轮询）
        const pv = s.preview || {};
        const previewSettled = pv.status === 'ready' || pv.status === 'skipped' || pv.status === 'error';
        if (s.done && px.status !== 'building' && previewSettled) {
          pill.className = 'pill ok';
          text.textContent = (s.failed ? `金字塔完成（${s.failed} 层失败）` : '金字塔就绪') + proxyTxt;
          bar.style.width = '100%';
          bar.style.background = 'var(--ok)';
          clearInterval(statusTimer);
        } else {
          pill.className = 'pill busy';
          text.textContent = (s.done ? '金字塔就绪' : `构建中 ${s.ready}/${s.total}` + (s.building != null ? ` · L${s.building}` : '')) + proxyTxt;
          const pct = s.total ? Math.round((s.ready / s.total) * 100) : 100;
          bar.style.width = pct + '%';
          bar.style.background = 'var(--warn)';
        }
        pill.title = px.reason ? '1:1 加速缓存：' + px.reason : '';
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
    if (!list.length) { box.innerHTML = '<div class="empty">暂无记录</div>'; return; }
    box.innerHTML = '';
    for (const it of list) {
      const d = document.createElement('div');
      d.className = 'item' + (it.missing ? ' missing' : '');
      d.title = it.path + (it.missing ? '（文件不存在）' : '');
      d.innerHTML = `<div class="nm"></div><div class="meta"></div>`;
      d.querySelector('.nm').textContent = it.name;
      d.querySelector('.meta').textContent = it.missing
        ? '文件不存在'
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
          list.innerHTML = '<div class="empty">此文件夹没有可显示的图片</div>';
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
      } catch (e) { toast('无法打开目录：' + e.message, true); }
    }
  };

  /* ------------------------------ 事件绑定 ------------------------------ */
  function bind() {
    const nativeOpen = async () => {
      try {
        const r = await api('/api/dialog');
        if (r.path) openPath(r.path);
      } catch (e) { toast('无法弹出系统文件框：' + e.message, true); }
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

    const need = () => { if (!viewer || !info) { toast('请先打开一张图片'); return false; } return true; };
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

    $('btnCache').addEventListener('click', async () => {
      try {
        const c = await api('/api/cache');
        const ok = window.confirm(`磁盘缓存：${fmtBytes(c.bytes)}（${c.files} 个文件）\n位置：${c.root}\n\n确定要清空吗？清空后再次查看会重新生成。`);
        if (!ok) return;
        await api('/api/cache', { method: 'DELETE' });
        toast('缓存已清空');
        if (info) startStatusPoll();
      } catch (e) { toast('清理失败：' + e.message, true); }
    });

    $('btnQuit').addEventListener('click', async () => {
      const ok = window.confirm('退出后后台服务会停止，下次双击桌面图标可重新启动。\n\n确定退出吗？');
      if (!ok) return;
      try { await api('/api/quit', { method: 'POST' }); } catch { /* ignore */ }
      document.body.innerHTML = '<div style="display:flex;height:100%;align-items:center;justify-content:center;color:#939bb0">服务已停止，可以关闭此窗口。</div>';
    });

    window.addEventListener('keydown', (e) => {
      if (isTyping(e)) return;
      if (e.key === 'Escape') { browser.close(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); nativeOpen(); return; }
      if (!viewer || !info) return;
      const k = e.key.toLowerCase();
      if (k === 'f') viewer.viewport.goHome();
      else if (k === '1') { viewer.viewport.zoomTo(viewer.viewport.imageToViewportZoom(1)); viewer.viewport.applyConstraints(); }
      else if (k === 'r') rotate(90);
      else if (k === '+' || k === '=') viewer.viewport.zoomBy(1.5);
      else if (k === '-' || k === '_') viewer.viewport.zoomBy(1 / 1.5);
    });

    // 拖入文件：浏览器拿不到本地路径，提示改用打开按钮
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      toast('请使用"打开图片"按钮选择文件（拖入无法获取本地路径）');
    });
  }

  function rotate(deg) {
    if (!viewer || !info) { toast('请先打开一张图片'); return; }
    rotation = (rotation + deg + 360) % 360;
    viewer.viewport.setRotation(rotation);
  }

  function parentDir(p) {
    const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
    return i > 0 ? p.slice(0, i) : null;
  }

  /* ------------------------------ 启动 ------------------------------ */
  bind();
  loadRecent();

  // 支持从命令行传入图片路径：/?open=...
  const q = new URLSearchParams(location.search);
  const openArg = q.get('open');
  if (openArg) openPath(openArg);
})();
