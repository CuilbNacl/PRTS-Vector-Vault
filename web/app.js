/* ==========================================================================
 * PRTS · 明日方舟矢量图库 — 前端逻辑（纯原生 JS，无依赖）
 * ========================================================================== */
(function () {
  'use strict';

  /* ---------------------------------------------------------------- 常量 */
  var PAGE_SIZE = 60;
  var LS_PREFIX = 'prts-vault:';
  var LS_KEYS = {
    bg: 'previewBg',
    stageBg: 'stageBg',
    density: 'density',
    sort: 'sort',
    dir: 'dir'
  };
  var BG_CLASSES = { checker: 'bg-checker', black: 'bg-black', white: 'bg-white', gray: 'bg-gray' };
  var STAGE_CLASSES = { checker: 'stage-checker', black: 'stage-black', white: 'stage-white', gray: 'stage-gray' };
  var TINT_CLASSES = { none: '', white: 'tint-white', black: 'tint-black', invert: 'tint-invert' };
  var ALT_BG = { checker: 'black', black: 'white', white: 'checker', gray: 'checker' };
  var ICONS = {
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    star: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>',
    broken: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5l14 14M9 5h6l4 4v3M15 19H9l-4-4V9"/></svg>',
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="1.5"/><path d="M15 5H5.5A1.5 1.5 0 0 0 4 6.5V16"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>'
  };

  /* ---------------------------------------------------------------- 工具 */
  function $(id) { return document.getElementById(id); }
  function qs(sel, root) { return (root || document).querySelector(sel); }
  function qsa(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function pad3(n) { var s = String(n); while (s.length < 3) s = '0' + s; return s; }
  function clamp(n, min, max) { return Math.min(max, Math.max(min, n)); }
  function truncate(s, len) {
    s = String(s == null ? '' : s);
    return s.length > len ? s.slice(0, len) + '…' : s;
  }
  function debounce(fn, wait) {
    var timer = null;
    return function () {
      var args = arguments;
      clearTimeout(timer);
      timer = setTimeout(function () { fn.apply(null, args); }, wait);
    };
  }
  function fmtNum(n) {
    var v = Number(n);
    return isFinite(v) ? v.toLocaleString('zh-CN') : '—';
  }
  function fmtSize(bytes) {
    var n = Number(bytes);
    if (!isFinite(n) || n < 0) return '—';
    var units = ['B', 'KB', 'MB', 'GB'];
    var i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    var fixed = i === 0 ? 0 : (n < 10 ? 2 : 1);
    return n.toFixed(fixed) + ' ' + units[i];
  }
  function shortCategory(cat) {
    if (!cat) return '未分类';
    return String(cat).replace(/^\d+[-_.\s]*/, '') || String(cat);
  }

  function storeGet(key) {
    try { return window.localStorage.getItem(LS_PREFIX + key); } catch (e) { return null; }
  }
  function storeSet(key, value) {
    try { window.localStorage.setItem(LS_PREFIX + key, String(value)); } catch (e) { /* 隐私模式等情况下忽略 */ }
  }

  /* ---------------------------------------------------------------- 动态 UI 状态 */
  function loadEnum(key, fallback, allowed) {
    var val = storeGet(key);
    if (val != null && allowed.indexOf(val) >= 0) return val;
    return fallback;
  }

  var ui = {
    ext: 'all', // 格式筛选不跨会话持久化，总是从「全部」开始
    bg: loadEnum(LS_KEYS.bg, 'checker', ['checker', 'black', 'white', 'gray']),
    stageBg: loadEnum(LS_KEYS.stageBg, 'checker', ['checker', 'black', 'white']),
    density: loadEnum(LS_KEYS.density, 'standard', ['compact', 'standard', 'large']),
    sort: loadEnum(LS_KEYS.sort, 'id', ['id', 'name', 'size']),
    dir: loadEnum(LS_KEYS.dir, 'asc', ['asc', 'desc']),
    tint: 'none',
    zoom: 1
  };

  var state = {
    loading: true,
    error: null,
    readOnly: false,
    items: [],
    index: {},
    overrides: {},
    report: {},
    view: 'all',
    category: 'all',
    source: 'all',
    query: '',
    snapshot: null,   // { key, list, total } 过滤结果缓存
    shown: PAGE_SIZE,
    focusId: null     // 从 URL hash 恢复详情时使用
  };

  var gridEl, contentEl;

  /* ================================================================
   * 数据路径 / URL
   * ================================================================ */
  function assetUrl(item, suffix) {
    var rel = String((item.trashed && item.trashPath) ? item.trashPath : (item.relPath || '')).replace(/\\/g, '/');
    var url = './' + rel.split('/').map(encodeURIComponent).join('/');
    if (suffix && !state.readOnly) url += suffix;
    if (item._cacheBust) {
      url += (url.indexOf('?') >= 0 ? '&' : '?') + '_v=' + item._cacheBust;
    }
    return url;
  }

  function previewUrl(item, hd) {
    var ext = itemExt(item);
    if (ext === 'svg') return assetUrl(item);
    if (ext === 'ai') {
      var u = '/api/preview/' + encodeURIComponent(item.id) + '.png' + (hd ? '?size=hd' : '');
      if (item._cacheBust) u += (u.indexOf('?') >= 0 ? '&' : '?') + '_v=' + item._cacheBust;
      return u;
    }
    return null;
  }

  function itemExt(item) {
    var ext = String(item.ext || '').toLowerCase();
    if (!ext) {
      var parts = String(item.fileName || item.relPath || '').split('.');
      ext = parts.length > 1 ? parts.pop().toLowerCase() : '';
    }
    return ext;
  }

  /* ================================================================
   * Toast
   * ================================================================ */
  function toast(message, type) {
    var stack = $('toastStack');
    if (!stack) return;
    var el = document.createElement('div');
    el.className = 'toast' + (type ? ' toast-' + type : '');
    var mark = document.createElement('span');
    mark.className = 'toast-mark';
    var text = document.createElement('span');
    text.className = 'toast-text';
    text.textContent = message;
    el.appendChild(mark);
    el.appendChild(text);
    stack.appendChild(el);
    while (stack.children.length > 4) stack.removeChild(stack.firstChild);
    setTimeout(function () {
      el.classList.add('is-leaving');
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 220);
    }, type === 'error' ? 4200 : 2600);
  }

  /* ================================================================
   * 剪贴板 / 接口
   * ================================================================ */
  function copyText(text) {
    function legacyCopy() {
      return new Promise(function (resolve, reject) {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, text.length);
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        document.body.removeChild(ta);
        ok ? resolve() : reject(new Error('copy failed'));
      });
    }
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).catch(legacyCopy);
    }
    return legacyCopy();
  }

  function postJSON(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok || data.ok === false) {
          throw new Error((data && data.error) || ('HTTP ' + res.status));
        }
        return data;
      });
    });
  }

  function fetchSvgText(item) {
    return fetch(assetUrl(item)).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.text();
    });
  }

  function loadOnlineOverrides() {
    try {
      var raw = window.localStorage.getItem(LS_PREFIX + 'onlineOverrides');
      var obj = raw ? JSON.parse(raw) : {};
      return (obj && typeof obj === 'object') ? obj : {};
    } catch (e) {
      return {};
    }
  }

  function saveOnlineOverrides(obj) {
    try {
      window.localStorage.setItem(LS_PREFIX + 'onlineOverrides', JSON.stringify(obj || {}));
    } catch (e) {}
  }

  function applyReadOnlyMode() {
    var ro = !!state.readOnly;
    document.body.classList.toggle('is-readonly', ro);
    var envBadge = $('envBadge');
    if (envBadge) envBadge.textContent = ro ? 'ONLINE · 在线图库' : 'LOCAL · v1.0';
    var trashNav = qs('.nav-item-trash');
    if (trashNav) trashNav.hidden = ro;
    if ($('addCategoryBtn')) $('addCategoryBtn').hidden = ro;
    var undoGroup = qs('.undo-group');
    if (undoGroup) undoGroup.hidden = ro;
    if ($('batchToggle')) $('batchToggle').hidden = ro;
    if ($('fileMetaSection')) $('fileMetaSection').hidden = ro;
    if ($('tagNoteSection')) $('tagNoteSection').hidden = ro;
    var upBtn = $('openUploadBtn');
    if (upBtn && ro) {
      upBtn.title = '前往 GitHub Issues 投稿你的矢量作品';
      var sp = upBtn.querySelector('span');
      if (sp) sp.textContent = '投稿';
    }
  }

  async function loadCatalog() {
    state.loading = true;
    state.error = null;
    render();
    try {
      var data = null;
      var items = [];
      state.readOnly = false;
      try {
        var res = await fetch('./api/catalog', { cache: 'no-cache' });
        if (res.ok) {
          data = await res.json();
          items = Array.isArray(data.items) ? data.items : [];
        } else {
          state.readOnly = true;
        }
      } catch (e) {
        state.readOnly = true;
      }

      if (state.readOnly || !items.length) {
        var alt = await fetch('./data/catalog.json', { cache: 'no-cache' });
        if (!alt.ok) throw new Error('HTTP ' + alt.status + ' ' + alt.statusText);
        items = await alt.json();
        if (!data) {
          state.readOnly = true;
          data = { items: items, overrides: loadOnlineOverrides(), report: {}, categories: [] };
        }
      }

      items = Array.isArray(items) ? items.filter(Boolean) : [];
      items.forEach(function (it) { normalizeItem(it); });
      items.sort(function (a, b) { return compareId(a, b); });

      state.items = items;
      state.index = {};
      items.forEach(function (it) { state.index[it.id] = it; });
      state.overrides = (data && data.overrides && typeof data.overrides === 'object') ? data.overrides : {};
      state.report = (data && data.report && typeof data.report === 'object') ? data.report : {};
      state.diskCategories = (data && Array.isArray(data.categories)) ? data.categories.map(String) : [];
      state.loading = false;
      state.snapshot = null;
      state.shown = PAGE_SIZE;

      applyReadOnlyMode();

      var hash = parseHash();
      if (hash.id && state.index[hash.id]) {
        state.view = 'all';
        state.focusId = hash.id;
      }
      renderStats();
      renderCategories();
      renderSources();
      render();
      if (state.focusId) openDrawer(state.focusId, false);
    } catch (err) {
      state.loading = false;
      state.error = err && err.message ? err.message : String(err);
      render();
    }
  }

  function normalizeItem(it) {
    it.id = String(it.id == null ? '' : it.id);
    it.fileName = String(it.fileName || it.name || '');
    it.name = String(it.name || it.fileName.replace(/\.[^.]+$/, ''));
    it.ext = itemExt(it);
    it.category = String(it.category || '未分类');
    it.sourceBucket = String(it.sourceBucket || '未知来源');
    it.tags = Array.isArray(it.tags) ? it.tags.map(String) : [];
    it.duplicatePaths = Array.isArray(it.duplicatePaths) ? it.duplicatePaths.map(String) : [];
    it.size = Number(it.size) || 0;
    it.relPath = String(it.relPath || '');
    it.sourcePath = String(it.sourcePath || '');
    it.hash = String(it.hash || '');
    it.author = typeof it.author === 'string' ? it.author.trim() : '';
    it.description = typeof it.description === 'string' ? it.description.trim() : '';
    it.license = typeof it.license === 'string' ? it.license.trim() : '非商用同人授权';
    it.sourceUrl = typeof it.sourceUrl === 'string' ? it.sourceUrl.trim() : '';
    it._search = [it.id, it.name, it.fileName, it.tags.join(' '), it.relPath,
      it.category, it.author, it.description, it.license].join('\n').toLowerCase();
  }

  function idNumber(id) {
    var m = String(id).match(/(\d+)/);
    return m ? parseInt(m[1], 10) : 0;
  }
  function compareId(a, b) {
    var d = idNumber(a.id) - idNumber(b.id);
    return d !== 0 ? d : String(a.id).localeCompare(String(b.id), 'zh-CN');
  }

  function getOverride(id) {
    var o = state.overrides[id];
    return (o && typeof o === 'object') ? o : {};
  }
  function isStarred(id) { return getOverride(id).starred === true; }
  function customTagsOf(id) {
    var t = getOverride(id).customTags;
    return Array.isArray(t) ? t : [];
  }
  function activeCount() {
    return state.items.filter(function (it) { return !it.trashed; }).length;
  }
  function trashedCount() {
    return state.items.filter(function (it) { return !!it.trashed; }).length;
  }
  function starredCount() {
    return state.items.filter(function (it) { return !it.trashed && isStarred(it.id); }).length;
  }

  /* ================================================================
   * 筛选 & 排序
   * ================================================================ */
  function filterKey() {
    return [state.view, state.category, state.source, ui.ext, state.query].join('\u0001');
  }

  function matches(it) {
    var isTrashed = !!it.trashed;
    if (state.view === 'trash') {
      if (!isTrashed) return false;
    } else {
      if (isTrashed) return false;
      if (state.view === 'starred' && !isStarred(it.id)) return false;
    }
    if (ui.ext !== 'all' && it.ext !== ui.ext) return false;
    if (state.category !== 'all' && it.category !== state.category) return false;
    if (state.source !== 'all') {
      var authorKey = it.author || '未署名';
      if (authorKey !== state.source) return false;
    }
    if (state.query && it._search.indexOf(state.query) < 0) return false;
    return true;
  }

  var collator = null;
  try { collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' }); } catch (e) { collator = null; }

  function sortList(list) {
    var sign = ui.dir === 'desc' ? -1 : 1;
    var copy = list.slice();
    copy.sort(function (a, b) {
      var r = 0;
      if (ui.sort === 'name') {
        r = collator ? collator.compare(a.name, b.name) : a.name.localeCompare(b.name, 'zh-CN');
        if (r === 0) r = compareId(a, b);
      } else if (ui.sort === 'size') {
        r = a.size - b.size;
        if (r === 0) r = compareId(a, b);
      } else {
        r = compareId(a, b);
        if (r === 0) r = sign * (a.sourceBucket.localeCompare(b.sourceBucket));
      }
      return r * sign;
    });
    return copy;
  }

  function currentList() {
    var key = filterKey();
    if (state.snapshot && state.snapshot.key === key) return state.snapshot.list;
    var filtered = state.items.filter(matches);
    var list = sortList(filtered);
    state.snapshot = { key: key, list: list, total: list.length };
    return list;
  }

  /* ================================================================
   * 渲染：统计 / 分类 / 来源 / 工具栏
   * ================================================================ */
  function renderStats() {
    var active = state.items.filter(function (it) { return !it.trashed; });
    var svgCnt = 0;
    var aiCnt = 0;
    active.forEach(function (it) {
      if (it.ext === 'svg') svgCnt++;
      else aiCnt++;
    });
    $('statTotal').textContent = fmtNum(active.length);
    $('statUnique').textContent = fmtNum(svgCnt);
    $('statDup').textContent = fmtNum(aiCnt);
    $('navAllCount').textContent = fmtNum(active.length);
    $('navStarCount').textContent = fmtNum(starredCount());
    if ($('navTrashCount')) $('navTrashCount').textContent = fmtNum(trashedCount());
  }

  function renderCategories() {
    var listEl = $('categoryList');
    var counts = {};
    var order = [];
    var totalActive = 0;
    (state.diskCategories || []).forEach(function (c) {
      if (c && !Object.prototype.hasOwnProperty.call(counts, c)) {
        counts[c] = 0;
        order.push(c);
      }
    });
    state.items.forEach(function (it) {
      if (it.trashed) return;
      totalActive++;
      if (!Object.prototype.hasOwnProperty.call(counts, it.category)) {
        counts[it.category] = 0;
        order.push(it.category);
      }
      counts[it.category]++;
    });
    order.sort(function (a, b) {
      return collator ? collator.compare(a, b) : a.localeCompare(b);
    });

    var frag = document.createDocumentFragment();
    var allBtn = makeCategoryRow('all', '全部素材', totalActive, '∎');
    frag.appendChild(allBtn);
    order.forEach(function (cat) {
      var m = String(cat).match(/^(\d+)/);
      frag.appendChild(makeCategoryRow(cat, cat, counts[cat], m ? pad3(m[1]) : '·'));
    });
    listEl.textContent = '';
    listEl.appendChild(frag);
    $('resetCategory').hidden = state.category === 'all';
  }

  function makeCategoryRow(value, label, count, index) {
    var li = document.createElement('li');
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cat-item' + (state.category === value ? ' is-active' : '');
    btn.dataset.category = value;
    btn.title = label + ' · ' + count;

    var total = state.items.length || 1;
    btn.style.setProperty('--ratio', String(clamp(count / total, 0, 1)));

    var idx = document.createElement('span');
    idx.className = 'cat-index';
    idx.style.cssText = 'font-family:var(--mono);font-size:10px;color:var(--text-faint);flex:none;width:22px;';
    idx.textContent = index;

    var name = document.createElement('span');
    name.className = 'cat-name';
    name.textContent = label;

    var cnt = document.createElement('span');
    cnt.className = 'cat-count';
    cnt.textContent = fmtNum(count);

    btn.appendChild(idx);
    btn.appendChild(name);
    btn.appendChild(cnt);
    li.appendChild(btn);
    return li;
  }

  function renderSources() {
    var sel = $('sourceSelect');
    var counts = {};
    var activeTotal = 0;
    state.items.forEach(function (it) {
      if (it.trashed) return;
      activeTotal++;
      var k = it.author || '未署名';
      counts[k] = (counts[k] || 0) + 1;
    });
    var keys = Object.keys(counts).sort(function (a, b) {
      if (a === '未署名') return 1;
      if (b === '未署名') return -1;
      return collator ? collator.compare(a, b) : a.localeCompare(b);
    });
    sel.textContent = '';
    var optAll = document.createElement('option');
    optAll.value = 'all';
    optAll.textContent = '全部作者（' + fmtNum(activeTotal) + '）';
    sel.appendChild(optAll);
    keys.forEach(function (k) {
      var o = document.createElement('option');
      o.value = k;
      o.textContent = k + '（' + fmtNum(counts[k]) + '）';
      sel.appendChild(o);
    });
    sel.value = (state.source !== 'all' && counts[state.source]) ? state.source : 'all';
    if (sel.value === 'all') state.source = 'all';
  }

  function syncToolbar() {
    qsa('#bgSwitch .seg').forEach(function (b) { b.classList.toggle('is-active', b.dataset.bg === ui.bg); });
    qsa('#densitySwitch .seg').forEach(function (b) { b.classList.toggle('is-active', b.dataset.density === ui.density); });
    $('sortSelect').value = ui.sort;
    var dirBtn = $('sortDir');
    dirBtn.classList.toggle('is-desc', ui.dir === 'desc');
    dirBtn.title = ui.dir === 'asc' ? '当前：升序（点击切换降序）' : '当前：降序（点击切换升序）';
    qsa('#extPills .pill').forEach(function (b) { b.classList.toggle('is-active', b.dataset.ext === ui.ext); });
    qsa('#nav .nav-item').forEach(function (b) { b.classList.toggle('is-active', b.dataset.view === state.view); });
    var search = $('searchInput');
    if (search.value !== state.query) search.value = state.query;
  }

  /* ================================================================
   * 渲染：结果条
   * ================================================================ */
  function renderResultBar(list) {
    var total = list ? list.length : 0;
    var status = $('resultCount');
    if (state.loading) {
      status.textContent = '正在连接 PRTS 数据核心…';
    } else if (state.error) {
      status.textContent = '数据连接中断';
    } else {
      status.innerHTML = '共 <strong>' + fmtNum(total) + '</strong> 个素材 · 库内 <strong>' +
        fmtNum(state.items.length) + '</strong> · 收藏 <em>' + fmtNum(starredCount()) + '</em>';
    }

    var filters = $('activeFilters');
    filters.textContent = '';
    var chips = [];
    if (state.view === 'starred') chips.push({ k: '视图', v: '仅看收藏', fn: function () { setView('all'); } });
    if (state.query) chips.push({ k: '搜索', v: state.query, fn: function () { state.query = ''; resetAndRender(); syncToolbar(); } });
    if (state.category !== 'all') chips.push({ k: '分类', v: state.category, fn: function () { setCategory('all'); } });
    if (ui.ext !== 'all') chips.push({ k: '格式', v: ui.ext.toUpperCase(), fn: function () { setExt('all'); } });
    if (state.source !== 'all') chips.push({ k: '来源', v: state.source, fn: function () { setSource('all'); } });

    chips.forEach(function (c) {
      var chip = document.createElement('span');
      chip.className = 'chip';
      var k = document.createElement('span');
      k.className = 'chip-k';
      k.textContent = c.k;
      var v = document.createElement('span');
      v.className = 'chip-v';
      v.textContent = c.v;
      v.title = c.v;
      var x = document.createElement('button');
      x.type = 'button';
      x.className = 'chip-x';
      x.title = '移除该筛选';
      x.setAttribute('aria-label', '移除 ' + c.k + ' 筛选');
      x.innerHTML = ICONS.close;
      x.addEventListener('click', c.fn);
      chip.appendChild(k);
      chip.appendChild(v);
      chip.appendChild(x);
      filters.appendChild(chip);
    });
    $('clearFilters').hidden = chips.length === 0;
  }

  function hasFilters() {
    return state.view !== 'all' || !!state.query || state.category !== 'all' || ui.ext !== 'all' ||
      state.source !== 'all';
  }

  /* ================================================================
   * 渲染：卡片网格
   * ================================================================ */
  function renderGrid(list) {
    var prevScroll = contentEl ? contentEl.scrollTop : 0;
    var limit = Math.min(Math.max(PAGE_SIZE, state.shown), list.length);
    var frag = document.createDocumentFragment();
    for (var i = 0; i < limit; i++) {
      frag.appendChild(buildCard(list[i], i));
    }
    replaceChildren(gridEl, frag);
    if (contentEl && prevScroll > 0) {
      contentEl.scrollTop = prevScroll;
      requestAnimationFrame(function () {
        if (contentEl) contentEl.scrollTop = prevScroll;
      });
    }
  }

  function patchCardInGrid(item, newCategoryAdded) {
    var prevScroll = contentEl ? contentEl.scrollTop : 0;
    var list = currentList();
    renderResultBar(list);
    renderPager(list);
    $('emptyState').hidden = list.length > 0;
    $('grid').hidden = list.length === 0;
    $('clearFilters').hidden = !hasFilters();
    renderStats();
    if ($('restoreAllTrash')) {
      $('restoreAllTrash').hidden = !(state.view === 'trash' && trashedCount() > 0);
    }

    var card = qs('.card[data-id="' + cssEscape(item.id) + '"]');
    var stillVisible = matches(item);
    if (!stillVisible) {
      if (card && card.parentNode) card.parentNode.removeChild(card);
    } else if (card && card.parentNode) {
      var fresh = buildCard(item, 999);
      card.parentNode.replaceChild(fresh, card);
    }

    if (newCategoryAdded) {
      qsa('.card-cat-select').forEach(function (sel) {
        var exists = false;
        for (var i = 0; i < sel.options.length; i++) {
          if (sel.options[i].value === newCategoryAdded) { exists = true; break; }
        }
        if (!exists && sel.options.length > 0) {
          var opt = document.createElement('option');
          opt.value = newCategoryAdded;
          opt.textContent = shortCategory(newCategoryAdded);
          sel.insertBefore(opt, sel.options[sel.options.length - 1]);
        }
      });
    }

    if (contentEl) contentEl.scrollTop = prevScroll;
  }

  function replaceChildren(el, frag) {
    while (el.firstChild) el.removeChild(el.firstChild);
    el.appendChild(frag);
  }

  function buildCard(item, index) {
    var ext = item.ext;
    var starred = isStarred(item.id);
    var extraTags = customTagsOf(item.id);
    var note = getOverride(item.id).note || '';

    var card = document.createElement('article');
    var isTrashed = !!item.trashed;
    var isSel = batchState.selected.has(item.id);
    card.className = 'card' + (starred ? ' is-starred' : '') + (isTrashed ? ' is-trashed' : '') + (isSel ? ' is-selected' : '');
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    card.dataset.id = item.id;
    card.title = item.fileName + '\n' + item.sourcePath;
    card.setAttribute('aria-label', item.fileName + '，' + ext.toUpperCase());
    // 仅前两屏做入场动画，避免滚动时大量重排
    card.style.animationDelay = index < 30 ? (Math.min(index, 30) * 12) + 'ms' : '0ms';
    if (index >= 30) card.style.animation = 'none';

    var preview = document.createElement('div');
    preview.className = 'card-preview ' + (BG_CLASSES[ui.bg] || BG_CLASSES.checker);
    preview.dataset.bg = ui.bg;

    var checkBtn = document.createElement('button');
    checkBtn.type = 'button';
    checkBtn.className = 'card-check';
    checkBtn.title = isSel ? '取消选中' : '选中（按住 Shift 可连选）';
    checkBtn.setAttribute('aria-label', checkBtn.title);
    checkBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 13l4.5 4.5L19 7.5"/></svg>';
    checkBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      toggleCardSelection(item.id, e.shiftKey);
    });
    preview.appendChild(checkBtn);

    var pUrl = previewUrl(item, false);
    if (pUrl) {
      var img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = item.name;
      img.draggable = false;
      img.src = pUrl;
      (function (p, eType, sText) {
        img.addEventListener('error', function () {
          if (eType === 'svg') {
            showCardFallback(p);
          } else {
            img.remove();
            p.appendChild(buildEmblem(eType, sText));
          }
        });
      })(preview, ext, fmtSize(item.size));
      preview.appendChild(img);
    } else {
      preview.appendChild(buildEmblem(ext, fmtSize(item.size)));
    }

    var badges = document.createElement('div');
    badges.className = 'card-badges';

    if (isTrashed) {
      var restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.className = 'restore-btn';
      restoreBtn.title = '还原到原分类';
      restoreBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg><span>还原</span>';
      restoreBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        restoreFromTrash(item.id);
      });
      badges.appendChild(restoreBtn);
    } else {
      var star = document.createElement('button');
      star.type = 'button';
      star.className = 'star-btn' + (starred ? ' is-on' : '');
      star.title = starred ? '取消收藏' : '收藏';
      star.setAttribute('aria-label', star.title);
      star.setAttribute('aria-pressed', starred ? 'true' : 'false');
      star.innerHTML = ICONS.star;
      star.addEventListener('click', function (e) {
        e.stopPropagation();
        toggleStar(item.id);
      });

      var trashBtn = document.createElement('button');
      trashBtn.type = 'button';
      trashBtn.className = 'trash-btn';
      trashBtn.title = '移入垃圾桶（不删除源文件）';
      trashBtn.setAttribute('aria-label', '移入垃圾桶');
      trashBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13M10 11v5.5M14 11v5.5"/></svg>';
      trashBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        moveToTrash(item.id);
      });

      badges.appendChild(star);
      if (!state.readOnly) badges.appendChild(trashBtn);
    }

    var tag = document.createElement('span');
    tag.className = 'ext-tag ext-' + ext;
    tag.textContent = '.' + ext.toUpperCase();
    badges.appendChild(tag);
    preview.appendChild(badges);

    var body = document.createElement('div');
    body.className = 'card-body';

    var nameRow = document.createElement('div');
    nameRow.className = 'card-name-row';

    var name = document.createElement('div');
    name.className = 'card-name';
    name.textContent = item.fileName || item.name;
    name.title = (isTrashed || state.readOnly) ? item.fileName : (item.fileName + '（双击可重命名）');
    nameRow.appendChild(name);

    if (!isTrashed && !state.readOnly) {
      var editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'card-edit-btn';
      editBtn.title = '重命名（同步工作区文件）';
      editBtn.setAttribute('aria-label', '重命名');
      editBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>';
      editBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        startInlineRename(item, nameRow);
      });
      name.addEventListener('dblclick', function (e) {
        e.stopPropagation();
        startInlineRename(item, nameRow);
      });
      nameRow.appendChild(editBtn);
    }

    var meta = document.createElement('div');
    meta.className = 'card-meta';
    if (isTrashed || state.readOnly) {
      var cat = document.createElement('span');
      cat.className = 'card-cat';
      cat.textContent = isTrashed ? ('原分类: ' + shortCategory(item.category)) : shortCategory(item.category);
      cat.title = item.category;
      meta.appendChild(cat);
    } else {
      var catSel = document.createElement('select');
      catSel.className = 'card-cat-select';
      catSel.title = '快速切换分类（自动移动工作区文件）：' + item.category;
      catSel.setAttribute('aria-label', '切换分类');
      var cats = getAllCategories();
      if (item.category && cats.indexOf(item.category) < 0) cats.push(item.category);
      cats.forEach(function (c) {
        var opt = document.createElement('option');
        opt.value = c;
        opt.textContent = shortCategory(c);
        catSel.appendChild(opt);
      });
      var newOpt = document.createElement('option');
      newOpt.value = '__new__';
      newOpt.textContent = '+ 新建分类…';
      catSel.appendChild(newOpt);
      catSel.value = item.category;
      catSel.addEventListener('click', function (e) { e.stopPropagation(); });
      catSel.addEventListener('mousedown', function (e) { e.stopPropagation(); });
      catSel.addEventListener('change', function (e) {
        e.stopPropagation();
        handleInlineCategoryChange(item, catSel);
      });
      meta.appendChild(catSel);
    }

    var size = document.createElement('span');
    size.className = 'card-size';
    size.textContent = fmtSize(item.size);
    meta.appendChild(size);

    body.appendChild(nameRow);
    body.appendChild(meta);

    if (extraTags.length) {
      var tagsWrap = document.createElement('div');
      tagsWrap.className = 'card-tags';
      extraTags.slice(0, 3).forEach(function (t) {
        var ct = document.createElement('span');
        ct.className = 'card-tag';
        ct.textContent = t;
        tagsWrap.appendChild(ct);
      });
      if (extraTags.length > 3) {
        var more = document.createElement('span');
        more.className = 'card-tag';
        more.textContent = '+' + (extraTags.length - 3);
        tagsWrap.appendChild(more);
      }
      body.appendChild(tagsWrap);
    }

    card.appendChild(preview);
    card.appendChild(body);

    card.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('.card-check, .star-btn, .trash-btn, .restore-btn, .card-edit-btn, .card-cat-select, .card-name-input')) return;
      if (!state.readOnly && (batchState.active || batchState.selected.size > 0 || e.ctrlKey || e.metaKey || e.shiftKey)) {
        toggleCardSelection(item.id, e.shiftKey);
        return;
      }
      openDrawer(item.id);
    });
    card.addEventListener('keydown', function (e) {
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT')) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openDrawer(item.id);
      }
    });

    // 备注标记
    if (note) {
      var flag = document.createElement('span');
      flag.className = 'card-note-flag';
      flag.textContent = '▤';
      flag.title = '有备注';
      meta.appendChild(flag);
      card.dataset.hasNote = '1';
    }

    return card;
  }

  function buildEmblem(ext, sizeText) {
    var wrap = document.createElement('div');
    wrap.className = 'format-emblem emblem-' + ext;
    var svgNS = 'http://www.w3.org/2000/svg';
    var art = document.createElementNS(svgNS, 'svg');
    art.setAttribute('class', 'emblem-art');
    art.setAttribute('viewBox', '0 0 96 64');
    art.setAttribute('aria-hidden', 'true');
    art.innerHTML =
      '<path class="ea-frame" d="M8,4 L84,4 L92,12 L92,60 L12,60 L4,52 L4,8 Z"/>' +
      '<path class="ea-cross" d="M12,12 h6 M15,9 v6 M78,52 h6 M81,49 v6"/>' +
      '<line class="ea-handle" x1="22" y1="44" x2="48" y2="18"/>' +
      '<line class="ea-handle" x1="48" y1="18" x2="74" y2="44"/>' +
      '<path class="ea-curve" d="M18,46 C26,18 70,18 78,46"/>' +
      '<circle class="ea-dot" cx="22" cy="44" r="2.2"/>' +
      '<circle class="ea-dot" cx="74" cy="44" r="2.2"/>' +
      '<rect class="ea-node" x="15.5" y="43.5" width="5" height="5"/>' +
      '<rect class="ea-node" x="75.5" y="43.5" width="5" height="5"/>' +
      '<rect class="ea-node ea-node-main" x="45" y="15" width="6" height="6"/>' +
      '<path class="ea-nib" d="M48,26 L53,36 L50.2,42 L45.8,42 L43,36 Z"/>';
    var tag = document.createElement('span');
    tag.className = 'emblem-tag';
    tag.textContent = '.' + ext.toUpperCase();
    var meta = document.createElement('span');
    meta.className = 'emblem-meta';
    meta.textContent = sizeText + ' · VECTOR';
    wrap.appendChild(art);
    wrap.appendChild(tag);
    wrap.appendChild(meta);
    return wrap;
  }

  function showCardFallback(preview) {
    if (!preview || preview.querySelector('.card-fallback')) return;
    qsa('img', preview).forEach(function (img) { img.remove(); });
    var fb = document.createElement('div');
    fb.className = 'card-fallback';
    fb.innerHTML = ICONS.broken;
    var span = document.createElement('span');
    span.textContent = '预览不可用';
    fb.appendChild(span);
    preview.appendChild(fb);
  }

  function updateStarButtons(id, starred) {
    qsa('.card[data-id="' + cssEscape(id) + '"]').forEach(function (card) {
      card.classList.toggle('is-starred', starred);
      var btn = qs('.star-btn', card);
      if (btn) {
        btn.classList.toggle('is-on', starred);
        btn.title = starred ? '取消收藏' : '收藏';
        btn.setAttribute('aria-label', btn.title);
        btn.setAttribute('aria-pressed', starred ? 'true' : 'false');
      }
    });
  }

  function cssEscape(s) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(String(s));
    return String(s).replace(/["\\]/g, '\\$&');
  }

  /* ================================================================
   * 渲染：分页 / 加载更多
   * ================================================================ */
  function renderPager(list) {
    var wrap = $('loadMoreWrap');
    var total = list.length;
    if (state.loading || state.error || total <= PAGE_SIZE) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    var shown = Math.min(Math.max(PAGE_SIZE, state.shown), total);
    var pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    var page = Math.min(pages, Math.max(1, Math.ceil(shown / PAGE_SIZE)));

    var pageInput = $('pageInput');
    pageInput.max = String(pages);
    pageInput.value = String(page);
    $('pageTotal').textContent = '/ ' + pages;
    $('prevPage').disabled = page <= 1;
    $('nextPage').disabled = page >= pages;

    $('loadMoreCount').textContent = shown + ' / ' + total;
    $('loadMoreText').textContent = '加载更多（+' + Math.min(PAGE_SIZE, total - shown) + '）';
    $('loadMore').disabled = shown >= total;
    $('rangeText').textContent = '显示第 1–' + shown + ' 条，共 ' + total + ' 条';
  }

  function goToPage(page) {
    var list = currentList();
    var pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    page = clamp(page, 1, pages);
    state.shown = page * PAGE_SIZE;
    renderGrid(list);
    renderPager(list);
    if (contentEl) contentEl.scrollTo({ top: 0, behavior: 'auto' });
  }

  /* ================================================================
   * 主渲染
   * ================================================================ */
  function render() {
    syncToolbar();
    var list = state.loading || state.error ? [] : currentList();
    renderResultBar(state.loading || state.error ? null : list);

    $('loadingState').hidden = !state.loading;
    $('errorState').hidden = !state.error;
    $('emptyState').hidden = !!(state.loading || state.error) || list.length > 0;
    $('grid').hidden = !!state.loading || !!state.error || list.length === 0;
    if (state.error) {
      $('errorMessage').textContent = '无法从本地服务读取素材目录（' + state.error + '）。请确认已通过 start.bat 启动服务后刷新页面。';
    }

    if (!state.loading && !state.error) {
      renderGrid(list);
      renderPager(list);
    } else {
      replaceChildren(gridEl, document.createDocumentFragment());
      $('loadMoreWrap').hidden = true;
    }
    $('clearFilters').hidden = !hasFilters();
    renderStats();
    if ($('restoreAllTrash')) {
      $('restoreAllTrash').hidden = !(state.view === 'trash' && trashedCount() > 0);
    }
  }

  function resetAndRender() {
    state.shown = PAGE_SIZE;
    state.snapshot = null;
    render();
    if (contentEl && contentEl.scrollTop > 0) contentEl.scrollTo({ top: 0, behavior: 'auto' });
  }

  /* ================================================================
   * 筛选动作
   * ================================================================ */
  function setView(view) {
    state.view = view;
    resetAndRender();
  }
  function setCategory(cat) {
    state.category = (state.category === cat) ? 'all' : cat;
    qsa('.cat-item').forEach(function (b) { b.classList.toggle('is-active', b.dataset.category === state.category); });
    $('resetCategory').hidden = state.category === 'all';
    resetAndRender();
  }
  function setExt(ext) {
    ui.ext = ext;
    resetAndRender();
  }
  function setSource(src) {
    state.source = src;
    $('sourceSelect').value = src;
    resetAndRender();
  }
  function setBg(bg) {
    if (!BG_CLASSES[bg]) return;
    ui.bg = bg;
    storeSet(LS_KEYS.bg, bg);
    qsa('#bgSwitch .seg').forEach(function (b) { b.classList.toggle('is-active', b.dataset.bg === bg); });
    var cls = ['bg-checker', 'bg-black', 'bg-white', 'bg-gray'];
    qsa('.card-preview').forEach(function (p) {
      cls.forEach(function (c) { p.classList.remove(c); });
      p.classList.add(BG_CLASSES[bg]);
      p.dataset.bg = bg;
    });
    toast('预览底色：' + ({ checker: '棋盘格', black: '深黑', white: '纯白', gray: '中灰' })[bg], 'success');
  }
  function setDensity(d) {
    if (['compact', 'standard', 'large'].indexOf(d) < 0) return;
    ui.density = d;
    storeSet(LS_KEYS.density, d);
    gridEl.className = 'grid density-' + d;
    qsa('#densitySwitch .seg').forEach(function (b) { b.classList.toggle('is-active', b.dataset.density === d); });
  }
  function setSort(key) {
    ui.sort = key;
    storeSet(LS_KEYS.sort, key);
    resetAndRender();
  }
  function toggleSortDir() {
    ui.dir = ui.dir === 'asc' ? 'desc' : 'asc';
    storeSet(LS_KEYS.dir, ui.dir);
    resetAndRender();
  }
  function clearFilters() {
    state.view = 'all';
    state.query = '';
    state.category = 'all';
    state.source = 'all';
    ui.ext = 'all';
    $('sourceSelect').value = 'all';
    qsa('.cat-item').forEach(function (b) { b.classList.toggle('is-active', b.dataset.category === 'all'); });
    $('resetCategory').hidden = true;
    resetAndRender();
  }

  /* ================================================================
   * 收藏 / Overrides
   * ================================================================ */
  function applyOverrideLocally(id, saved) {
    var prev = (state.overrides[id] && typeof state.overrides[id] === 'object') ? state.overrides[id] : {};
    state.overrides[id] = Object.assign({}, prev, saved);
  }

  async function toggleStar(id, btn) {
    var item = state.index[id];
    if (!item) return;
    var next = !isStarred(id);
    if (btn) btn.classList.add('is-busy');
    try {
      if (state.readOnly) {
        applyOverrideLocally(id, { starred: next });
        saveOnlineOverrides(state.overrides);
      } else {
        var res = await postJSON('/api/overrides', { id: id, starred: next });
        applyOverrideLocally(id, (res && res.override) || { starred: next });
      }
      updateStarButtons(id, next);
      syncStarButton(id);
      state.snapshot = null;
      renderStats();
      // 视图依赖收藏状态时重排网格
      if (state.view === 'starred') {
        render();
      }
      // 侧栏计数 & 结果条同步
      var starCountEl = $('navStarCount');
      starCountEl.textContent = fmtNum(starredCount());
      toast(next ? '已收藏 ' + item.id : '已取消收藏 ' + item.id, 'success');
    } catch (err) {
      toast('收藏失败：' + err.message, 'error');
    } finally {
      if (btn) btn.classList.remove('is-busy');
    }
  }

  /* ================================================================
   * 详情抽屉
   * ================================================================ */
  var drawerState = {
    open: false,
    id: null,
    pdfOpen: false,
    tags: [],
    note: '',
    dirty: false,
    loadToken: 0
  };
  var lastFocus = null;

  function openDrawer(id, pushHash) {
    var item = state.index[id];
    if (!item) return;
    if (!drawerState.open) lastFocus = document.activeElement;
    drawerState.open = true;
    drawerState.id = id;
    drawerState.pdfOpen = false;
    drawerState.loadToken++;
    resetZoom();
    resetStageImage();

    var drawer = $('drawer');
    drawer.setAttribute('aria-hidden', 'false');
    drawer.classList.add('is-open');
    var backdrop = $('drawerBackdrop');
    backdrop.hidden = false;
    // 强制下一帧再添加 is-open，保证过渡动画生效
    requestAnimationFrame(function () { backdrop.classList.add('is-open'); });
    document.body.classList.add('drawer-open');

    fillDrawer(item);
    setupStageBackground();
    $('drawerBody').scrollTop = 0;
    setTimeout(function () {
      try { $('drawerClose').focus({ preventScroll: true }); } catch (e) { $('drawerClose').focus(); }
    }, 60);
    if (pushHash !== false) setHash(id);
  }

  function closeDrawer(opts) {
    if (!drawerState.open) return;
    var skipHash = opts && opts.skipHash;
    drawerState.open = false;
    drawerState.id = null;
    drawerState.loadToken++;
    var drawer = $('drawer');
    drawer.classList.remove('is-open');
    drawer.setAttribute('aria-hidden', 'true');
    var backdrop = $('drawerBackdrop');
    backdrop.classList.remove('is-open');
    setTimeout(function () { if (!drawerState.open) backdrop.hidden = true; }, 240);
    document.body.classList.remove('drawer-open');
    $('stagePdf').hidden = true;
    $('stagePdf').removeAttribute('src');
    closeExportMenu();
    hidePdf();
    if (lastFocus && typeof lastFocus.focus === 'function') {
      try { lastFocus.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
    }
    if (!skipHash) setHash(null);
  }

  function setHash(id) {
    try {
      var base = location.pathname + location.search;
      history.replaceState(null, '', id ? base + '#item=' + encodeURIComponent(id) : base);
    } catch (e) { /* file:// 等环境下忽略 */ }
  }

  function parseHash() {
    var h = location.hash || '';
    var m = h.match(/#item=([^&]+)/);
    return { id: m ? decodeURIComponent(m[1]) : null };
  }

  function fillDrawer(item) {
    var ext = item.ext;
    var isSvg = ext === 'svg';
    var ov = getOverride(item.id);

    $('drawerId').textContent = item.id;
    $('drawerTitle').textContent = item.fileName;
    $('drawerTitle').title = item.fileName;

    // 头部 chips
    var chips = $('drawerChips');
    replaceChildren(chips, document.createDocumentFragment());
    var extChip = document.createElement('span');
    extChip.className = 'ext-tag ext-' + ext;
    extChip.textContent = '.' + ext.toUpperCase();
    var catChip = document.createElement('span');
    catChip.className = 'chip';
    catChip.style.cssText = 'height:20px;padding:0 8px;font-size:11px;';
    var catV = document.createElement('span');
    catV.className = 'chip-v';
    catV.textContent = item.category;
    catChip.appendChild(catV);
    chips.appendChild(extChip);
    chips.appendChild(catChip);
    if (isStarred(item.id)) {
      var st = document.createElement('span');
      st.className = 'ext-tag';
      st.style.cssText = 'color:var(--yellow);border-color:rgba(245,183,0,.45);';
      st.textContent = '★ 已收藏';
      chips.appendChild(st);
    }

    // 预览
    resetStageImage();
    var img = $('stageImg');
    var placeholder = $('stagePlaceholder');
    var hdUrl = previewUrl(item, true);
    var canImgPreview = !!hdUrl;
    if (canImgPreview) {
      img.hidden = false;
      placeholder.hidden = true;
      var token = drawerState.loadToken;
      img.alt = item.name;
      img.src = hdUrl;
      img.onerror = function () {
        if (token !== drawerState.loadToken) return;
        img.hidden = true;
        placeholder.className = 'format-emblem emblem-' + ext;
        if (isSvg) placeholder.style.setProperty('--accent', 'var(--danger)');
        $('placeholderTag').textContent = '.' + ext.toUpperCase();
        placeholder.hidden = false;
        if (isSvg) toast('SVG 预览加载失败', 'error');
      };
    } else {
      img.hidden = true;
      img.removeAttribute('src');
      placeholder.className = 'format-emblem emblem-' + ext;
      $('placeholderTag').textContent = '.' + ext.toUpperCase();
      placeholder.hidden = false;
    }
    $('stagePdf').hidden = true;
    $('stagePdf').removeAttribute('src');
    $('stageClose').hidden = true;

    // 控件可见性
    $('svgOnlyControls').hidden = !canImgPreview;
    $('zoomControls').hidden = !canImgPreview;
    if ($('stageExpand')) $('stageExpand').hidden = !canImgPreview;
    $('pdfControlRow').hidden = ext !== 'ai';
    $('pdfToggle').hidden = ext !== 'ai';
    $('pdfToggleText').textContent = '尝试 PDF 预览';
    panState.x = 0;
    panState.y = 0;
    ui.zoom = 1;
    applyTint(ui.tint);
    applyZoom();
    applyStageBg();

    // 操作按钮
    var btnStar = $('actStar');
    btnStar.classList.toggle('is-on', isStarred(item.id));
    btnStar.textContent = isStarred(item.id) ? '已收藏 ✓' : '收藏';
    btnStar.title = isStarred(item.id) ? '取消收藏' : '添加收藏';
    $('actCopy').hidden = !isSvg;
    if ($('actCenterCanvas')) $('actCenterCanvas').hidden = state.readOnly || !(isSvg && !item.trashed);
    qs('.export-wrap').hidden = !isSvg;

    var dl = $('actDownload');
    dl.href = assetUrl(item, '?download=1');
    dl.setAttribute('download', item.fileName);
    dl.title = '下载：' + item.fileName;

    $('actRevealSource').hidden = true;
    $('actRevealWorkspace').hidden = state.readOnly;
    $('actRevealWorkspace').disabled = !(item.trashed ? item.trashPath : item.relPath);
    var btnTrash = $('actTrash');
    if (btnTrash) {
      btnTrash.hidden = state.readOnly;
      btnTrash.textContent = item.trashed ? '从垃圾桶还原' : '移入垃圾桶';
      btnTrash.classList.toggle('btn-danger-ghost', !item.trashed);
    }

    // AI 转 SVG 面板可见性
    if ($('aiConvertSection')) {
      $('aiConvertSection').hidden = state.readOnly || !(ext === 'ai' && !item.trashed);
    }

    // 名称与分类（同步文件）
    initFileMetaForm(item);

    // SVG 颜色与渐变编辑器
    initColorEditor(item);

    // 标签 / 备注
    drawerState.tags = customTagsOf(item.id).slice();
    drawerState.note = typeof ov.note === 'string' ? ov.note : '';
    drawerState.dirty = false;
    $('noteInput').value = drawerState.note;
    renderTagEditor(item);
    updateDirtyUI();

    renderMeta(item);
  }

  function setupStageBackground() {
    var stage = $('previewStage');
    Object.keys(STAGE_CLASSES).forEach(function (k) {
      stage.classList.toggle(STAGE_CLASSES[k], k === ui.stageBg);
    });
    qsa('#stageBgSwitch .seg').forEach(function (b) {
      b.classList.toggle('is-active', b.dataset.stagebg === ui.stageBg);
    });
  }

  function applyStageBg() { setupStageBackground(); }

  function resetStageImage() {
    resetZoom();
    var img = $('stageImg');
    img.onerror = null;
    img.style.transform = '';
    var inner = $('stageInner');
    inner.classList.remove('is-pannable');
  }

  function renderMeta(item) {
    var body = $('metaBody');
    replaceChildren(body, document.createDocumentFragment());

    var dims = [];
    if (item.width || item.height) dims.push((item.width || '?') + ' × ' + (item.height || '?'));
    if (item.viewBox) dims.push('viewBox ' + item.viewBox);
    var dimText = dims.length ? dims.join('  ·  ') : '未提供（.AI / .EPS 无尺寸元数据）';

    var rows = [
      ['ID', item.id, 'mono'],
      ['格式', '.' + item.ext.toUpperCase(), 'mono'],
      ['作者 / 署名', item.author || '未署名', ''],
      ['素材简介', item.description || '—', ''],
      ['授权说明', item.license || '非商用同人授权', ''],
      ['尺寸 / viewBox', dimText, item.viewBox || item.width ? 'mono' : ''],
      ['文件大小', fmtSize(item.size) + '（' + fmtNum(item.size) + ' 字节）', ''],
      ['Hash', item.hash || '—', 'mono'],
      ['库内路径', item.relPath || '—', 'mono', { copy: item.relPath, reveal: item.relPath }],
      ['标签', item.tags.length ? item.tags.join('  ·  ') : '—', '']
    ];
    if (item.sourceUrl) {
      rows.splice(5, 0, ['出处链接', item.sourceUrl, 'mono', { copy: item.sourceUrl }]);
    }

    rows.forEach(function (r) {
      var tr = document.createElement('tr');
      var th = document.createElement('th');
      th.textContent = r[0];
      th.scope = 'row';
      var td = document.createElement('td');
      if (r[2]) td.className = r[2];
      var meta = r[3];
      if (meta && r[1] && r[1] !== '—') {
        var wrap = document.createElement('span');
        wrap.style.cssText = 'display:inline-flex;gap:6px;align-items:flex-start;max-width:100%;';
        var copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'copyable';
        copyBtn.title = '点击复制路径';
        copyBtn.innerHTML = ICONS.copy;
        var span = document.createElement('span');
        span.style.wordBreak = 'break-all';
        span.textContent = r[1];
        copyBtn.appendChild(span);
        copyBtn.addEventListener('click', function () {
          copyText(meta.copy).then(function () { toast('路径已复制', 'success'); }, function () { toast('复制失败', 'error'); });
        });
        wrap.appendChild(copyBtn);
        if (meta.reveal && !state.readOnly) {
          var revealBtn = document.createElement('button');
          revealBtn.type = 'button';
          revealBtn.className = 'mini-btn';
          revealBtn.style.flex = 'none';
          revealBtn.textContent = '定位';
          revealBtn.title = '在资源管理器中显示';
          revealBtn.addEventListener('click', function () {
            reveal(meta.abs ? { absPath: meta.reveal } : { relPath: meta.reveal });
          });
          wrap.appendChild(revealBtn);
        }
        td.appendChild(wrap);
      } else {
        td.textContent = r[1];
      }
      tr.appendChild(th);
      tr.appendChild(td);
      body.appendChild(tr);
    });

    // 重复路径列表
    var trDup = document.createElement('tr');
    var thDup = document.createElement('th');
    thDup.scope = 'row';
    thDup.textContent = '重复路径';
    var tdDup = document.createElement('td');
    if (item.duplicatePaths.length) {
      var ul = document.createElement('ul');
      ul.className = 'dup-list';
      item.duplicatePaths.forEach(function (p) {
        var li = document.createElement('li');
        var mark = document.createElement('span');
        mark.textContent = '▪';
        mark.style.color = 'var(--orange)';
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'copyable';
        btn.style.textAlign = 'left';
        btn.title = '点击复制路径';
        btn.textContent = p;
        btn.addEventListener('click', function () {
          copyText(p).then(function () { toast('路径已复制', 'success'); }, function () { toast('复制失败', 'error'); });
        });
        li.appendChild(mark);
        li.appendChild(btn);
        ul.appendChild(li);
      });
      tdDup.appendChild(ul);
      var tagN = document.createElement('div');
      tagN.style.cssText = 'margin-top:6px;';
      var spanN = document.createElement('span');
      spanN.className = 'ext-tag';
      spanN.style.cssText = 'color:var(--orange);border-color:rgba(249,115,22,.45);';
      spanN.textContent = '× ' + item.duplicatePaths.length + ' 个重复副本';
      tagN.appendChild(spanN);
      tdDup.appendChild(tagN);
    } else {
      var empty = document.createElement('span');
      empty.className = 'dup-empty';
      empty.textContent = '无重复副本';
      tdDup.appendChild(empty);
    }
    trDup.appendChild(thDup);
    trDup.appendChild(tdDup);
    body.appendChild(trDup);
  }

  /* ---------------- 标签编辑器 ---------------- */
  function renderTagEditor(item) {
    var editor = $('tagEditor');
    var input = $('tagInput');
    replaceChildren(editor, document.createDocumentFragment());

    drawerState.tags.forEach(function (t, i) {
      var chip = document.createElement('span');
      chip.className = 'tag-chip';
      var label = document.createElement('span');
      label.textContent = t;
      var x = document.createElement('button');
      x.type = 'button';
      x.title = '移除标签';
      x.setAttribute('aria-label', '移除标签 ' + t);
      x.textContent = '×';
      x.addEventListener('click', function () {
        drawerState.tags.splice(i, 1);
        markDirty();
        renderTagEditor(item);
        $('tagInput').focus();
      });
      chip.appendChild(label);
      chip.appendChild(x);
      editor.appendChild(chip);
    });

    // 内置标签建议（点击直接添加）
    var suggestions = (item && item.tags ? item.tags : []).filter(function (t) {
      return drawerState.tags.indexOf(t) < 0;
    }).slice(0, 6);
    if (suggestions.length) {
      var hint = document.createElement('span');
      hint.className = 'suggest-label';
      hint.textContent = '内置标签（点击添加）：';
      editor.appendChild(hint);
      suggestions.forEach(function (t) {
        var s = document.createElement('button');
        s.type = 'button';
        s.className = 'tag-chip is-suggested';
        s.textContent = '+ ' + truncate(t, 18);
        s.title = '添加标签：' + t;
        s.addEventListener('click', function () {
          addTag(t);
        });
        editor.appendChild(s);
      });
    }

    var wrap = document.createElement('span');
    wrap.className = 'tag-input-wrap';
    input.value = '';
    wrap.appendChild(input);
    editor.appendChild(wrap);
  }

  function addTag(raw) {
    var t = String(raw || '').trim().replace(/\s+/g, ' ');
    if (!t) return;
    if (drawerState.tags.indexOf(t) >= 0) {
      toast('标签已存在', 'error');
      return;
    }
    if (drawerState.tags.length >= 30) {
      toast('自定义标签最多 30 个', 'error');
      return;
    }
    drawerState.tags.push(t);
    markDirty();
    renderTagEditor(state.index[drawerState.id]);
    $('tagInput').focus();
  }

  function markDirty() {
    drawerState.dirty = true;
    updateDirtyUI();
  }

  function collectEdits() {
    return {
      tags: drawerState.tags.slice(),
      note: $('noteInput').value
    };
  }

  function updateDirtyUI() {
    var cur = collectEdits();
    var ov = drawerState.id ? getOverride(drawerState.id) : {};
    var savedTags = Array.isArray(ov.customTags) ? ov.customTags : [];
    var savedNote = typeof ov.note === 'string' ? ov.note : '';
    var dirty = cur.note !== savedNote ||
      cur.tags.length !== savedTags.length ||
      cur.tags.some(function (t, i) { return t !== savedTags[i]; });
    drawerState.dirty = dirty;
    $('tagEditor').classList.toggle('is-dirty', dirty);
    $('noteInput').classList.toggle('is-dirty', dirty);
    $('saveEdits').disabled = !dirty;
    qs('.editor-footer').classList.toggle('is-dirty', dirty);
  }

  async function saveEdits() {
    var id = drawerState.id;
    if (!id) return;
    var item = state.index[id];
    var btn = $('saveEdits');
    btn.disabled = true;
    try {
      var res = await postJSON('/api/overrides', { id: id, customTags: drawerState.tags, note: $('noteInput').value });
      applyOverrideLocally(id, (res && res.override) || { customTags: drawerState.tags, note: $('noteInput').value });
      updateDirtyUI();
      state.snapshot = null;
      // 卡片上的自定义标签需要刷新
      var card = qs('.card[data-id="' + cssEscape(id) + '"]');
      if (card && item) {
        var list = currentList();
        var idx = list.indexOf(item);
        if (idx >= 0) {
          var fresh = buildCard(item, idx);
          if (card.parentNode) card.parentNode.replaceChild(fresh, card);
        }
      }
      toast('已保存标签与备注', 'success');
    } catch (err) {
      toast('保存失败：' + err.message, 'error');
      btn.disabled = false;
    }
  }

  /* ---------------- 重命名与手动分类（同步工作区文件） ---------------- */
  function getAllCategories() {
    var seen = {};
    var list = [];
    (state.diskCategories || []).forEach(function (c) {
      if (c && !Object.prototype.hasOwnProperty.call(seen, c)) {
        seen[c] = true;
        list.push(c);
      }
    });
    state.items.forEach(function (it) {
      if (it.category && !Object.prototype.hasOwnProperty.call(seen, it.category)) {
        seen[it.category] = true;
        list.push(it.category);
      }
    });
    list.sort(function (a, b) {
      return collator ? collator.compare(a, b) : a.localeCompare(b);
    });
    return list;
  }

  async function createNewCategoryPrompt() {
    var cats = getAllCategories();
    var maxPrefix = 0;
    cats.forEach(function (c) {
      var m = String(c).match(/^(\d+)/);
      if (m) maxPrefix = Math.max(maxPrefix, parseInt(m[1], 10));
    });
    var nextPrefix = maxPrefix > 0 ? (String(maxPrefix + 1).padStart(2, '0') + '-') : '';
    var input = window.prompt('请输入新分类名称（将自动在 library/ 下创建目录）：', nextPrefix);
    if (!input || !input.trim()) return;
    var name = input.trim();
    try {
      var res = await postJSON('/api/create-category', { name: name });
      var created = (res && res.category) || name;
      state.diskCategories = state.diskCategories || [];
      if (state.diskCategories.indexOf(created) < 0) state.diskCategories.push(created);
      renderCategories();
      // 同步补充到当前网格卡片的下拉框中
      qsa('.card-cat-select').forEach(function (sel) {
        var exists = false;
        for (var i = 0; i < sel.options.length; i++) {
          if (sel.options[i].value === created) { exists = true; break; }
        }
        if (!exists && sel.options.length > 0) {
          var opt = document.createElement('option');
          opt.value = created;
          opt.textContent = shortCategory(created);
          sel.insertBefore(opt, sel.options[sel.options.length - 1]);
        }
      });
      if (drawerState.open && drawerState.id && state.index[drawerState.id]) {
        initFileMetaForm(state.index[drawerState.id]);
      }
      toast('已新建分类：' + created, 'success');
    } catch (err) {
      toast('新建分类失败：' + err.message, 'error');
    }
  }

  function initFileMetaForm(item) {
    var nameInput = $('editNameInput');
    var extBadge = $('editNameExt');
    var catSelect = $('editCategorySelect');
    var newRow = $('newCategoryRow');
    var newInput = $('editNewCategoryInput');
    if (!nameInput || !catSelect) return;

    nameInput.value = item.name || '';
    extBadge.textContent = item.ext ? ('.' + item.ext) : '';

    var cats = getAllCategories();
    if (item.category && cats.indexOf(item.category) < 0) cats.push(item.category);
    catSelect.textContent = '';
    cats.forEach(function (c) {
      var opt = document.createElement('option');
      opt.value = c;
      opt.textContent = c;
      catSelect.appendChild(opt);
    });
    var addOpt = document.createElement('option');
    addOpt.value = '__new__';
    addOpt.textContent = '+ 新建分类目录…';
    catSelect.appendChild(addOpt);

    catSelect.value = item.category || (cats[0] || '');
    newRow.hidden = true;
    newInput.value = '';
    if ($('editAuthorInput')) $('editAuthorInput').value = item.author || '';
    if ($('editDescriptionInput')) $('editDescriptionInput').value = item.description || '';
    if ($('editLicenseInput')) $('editLicenseInput').value = item.license || '非商用同人授权';
    if ($('editSourceUrlInput')) $('editSourceUrlInput').value = item.sourceUrl || '';
    var locked = !!item.trashed;
    nameInput.disabled = locked;
    catSelect.disabled = locked;
    newInput.disabled = locked;
    if ($('editAuthorInput')) $('editAuthorInput').disabled = locked;
    if ($('editDescriptionInput')) $('editDescriptionInput').disabled = locked;
    if ($('editLicenseInput')) $('editLicenseInput').disabled = locked;
    if ($('editSourceUrlInput')) $('editSourceUrlInput').disabled = locked;
    updateFileMetaDirtyUI();
  }

  function getTargetCategoryValue() {
    var catSelect = $('editCategorySelect');
    if (!catSelect) return '';
    if (catSelect.value === '__new__') {
      return ($('editNewCategoryInput').value || '').trim();
    }
    return catSelect.value;
  }

  function updateFileMetaDirtyUI() {
    var item = drawerState.id ? state.index[drawerState.id] : null;
    var saveBtn = $('saveFileMeta');
    var resetBtn = $('resetFileMeta');
    if (!item || !saveBtn || !resetBtn) return;

    var curName = ($('editNameInput').value || '').trim();
    var curCat = getTargetCategoryValue();
    var curAuthor = $('editAuthorInput') ? ($('editAuthorInput').value || '').trim() : (item.author || '');
    var curDesc = $('editDescriptionInput') ? ($('editDescriptionInput').value || '').trim() : (item.description || '');
    var curLicense = $('editLicenseInput') ? ($('editLicenseInput').value || '').trim() : (item.license || '');
    var curSourceUrl = $('editSourceUrlInput') ? ($('editSourceUrlInput').value || '').trim() : (item.sourceUrl || '');
    var dirty = !item.trashed && (
      (curName !== (item.name || '')) ||
      (curCat !== (item.category || '')) ||
      (curAuthor !== (item.author || '')) ||
      (curDesc !== (item.description || '')) ||
      (curLicense !== (item.license || '')) ||
      (curSourceUrl !== (item.sourceUrl || ''))
    );
    var valid = !!curName && !!curCat;
    saveBtn.disabled = !(dirty && valid);
    resetBtn.disabled = !dirty;
  }

  /* ---------------- 网格内联改名 / 改分类 / 垃圾桶 ---------------- */
  function startInlineRename(item, nameRow) {
    if (!item || item.trashed || nameRow.querySelector('.card-name-input')) return;
    var origName = item.name || '';
    var input = document.createElement('input');
    input.type = 'text';
    input.className = 'card-name-input';
    input.value = origName;
    input.maxLength = 160;
    input.title = '按 Enter 保存重命名，按 Esc 取消';

    var savedHtml = [];
    while (nameRow.firstChild) savedHtml.push(nameRow.removeChild(nameRow.firstChild));
    nameRow.appendChild(input);
    input.focus();
    input.select();

    var finished = false;
    function restoreRow() {
      nameRow.textContent = '';
      savedHtml.forEach(function (n) { nameRow.appendChild(n); });
    }
    async function commit() {
      if (finished) return;
      finished = true;
      var nextName = (input.value || '').trim();
      if (!nextName || nextName === origName) {
        restoreRow();
        return;
      }
      input.disabled = true;
      try {
        var prevName = item.name;
        var prevCat = item.category;
        var res = await postJSON('/api/update-item', { id: item.id, name: nextName, category: item.category });
        if (res && res.item) {
          item.name = res.item.name;
          item.fileName = res.item.fileName;
          item.category = res.item.category;
          item.relPath = res.item.relPath;
          normalizeItem(item);
          pushHistory({
            type: 'update-items',
            label: '重命名 ' + item.fileName,
            entries: [{ id: item.id, before: { name: prevName, category: prevCat }, after: { name: item.name, category: item.category } }]
          });
        }
        state.snapshot = null;
        patchCardInGrid(item);
        if (drawerState.open && drawerState.id === item.id) fillDrawer(item);
        toast('已重命名为：' + item.fileName, 'success');
      } catch (err) {
        toast('重命名失败：' + err.message, 'error');
        restoreRow();
      }
    }

    input.addEventListener('click', function (e) { e.stopPropagation(); });
    input.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        commit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finished = true;
        restoreRow();
      }
    });
    input.addEventListener('blur', function () { commit(); });
  }

  async function handleInlineCategoryChange(item, selectEl) {
    if (!item || item.trashed) return;
    var isNewCat = false;
    var targetCat = selectEl.value;
    if (targetCat === '__new__') {
      var created = window.prompt('请输入新的分类目录名（将自动在 library/ 下创建文件夹）：', '');
      if (!created || !created.trim()) {
        selectEl.value = item.category;
        return;
      }
      targetCat = created.trim();
      isNewCat = true;
    }
    if (targetCat === item.category) return;

    selectEl.disabled = true;
    var prevName = item.name;
    var prevCat = item.category;
    try {
      var res = await postJSON('/api/update-item', { id: item.id, name: item.name, category: targetCat });
      if (res && res.item) {
        item.name = res.item.name;
        item.fileName = res.item.fileName;
        item.category = res.item.category;
        item.relPath = res.item.relPath;
        normalizeItem(item);
        pushHistory({
          type: 'update-items',
          label: '移动分类 ' + item.fileName,
          entries: [{ id: item.id, before: { name: prevName, category: prevCat }, after: { name: item.name, category: item.category } }]
        });
      }
      state.snapshot = null;
      renderCategories();
      patchCardInGrid(item, isNewCat ? item.category : null);
      if (drawerState.open && drawerState.id === item.id) fillDrawer(item);
      toast('已移动到分类：' + item.category, 'success');
    } catch (err) {
      toast('切换分类失败：' + err.message, 'error');
      selectEl.value = item.category;
      selectEl.disabled = false;
    }
  }

  async function moveToTrash(id) {
    var item = state.index[id];
    if (!item || item.trashed) return;
    try {
      var res = await postJSON('/api/trash', { id: id });
      if (res && res.item) {
        item.trashed = true;
        item.trashPath = res.item.trashPath;
        item.trashedAt = res.item.trashedAt;
        pushHistory({ type: 'trash', label: '移入垃圾桶 ' + item.fileName, ids: [id] });
      }
      state.snapshot = null;
      renderCategories();
      patchCardInGrid(item);
      if (drawerState.open && drawerState.id === id) closeDrawer();
      toast('已移入垃圾桶（可在左侧垃圾桶随时还原）', 'success');
    } catch (err) {
      toast('移入垃圾桶失败：' + err.message, 'error');
    }
  }

  async function restoreFromTrash(id) {
    var item = state.index[id];
    if (!item || !item.trashed) return;
    try {
      var res = await postJSON('/api/restore', { id: id });
      if (res && res.item) {
        item.name = res.item.name;
        item.fileName = res.item.fileName;
        item.category = res.item.category;
        item.relPath = res.item.relPath;
        delete item.trashed;
        delete item.trashPath;
        delete item.trashedAt;
        normalizeItem(item);
        pushHistory({ type: 'restore', label: '从垃圾桶还原 ' + item.fileName, ids: [id] });
      }
      state.snapshot = null;
      renderCategories();
      patchCardInGrid(item);
      if (drawerState.open && drawerState.id === id) fillDrawer(item);
      toast('已还原到分类：' + item.category, 'success');
    } catch (err) {
      toast('还原失败：' + err.message, 'error');
    }
  }

  async function restoreAllFromTrash() {
    if (!trashedCount()) return;
    try {
      var res = await postJSON('/api/restore', { all: true });
      if (res && Array.isArray(res.items)) {
        res.items.forEach(function (updated) {
          var it = state.index[updated.id];
          if (!it) return;
          it.name = updated.name;
          it.fileName = updated.fileName;
          it.category = updated.category;
          it.relPath = updated.relPath;
          delete it.trashed;
          delete it.trashPath;
          delete it.trashedAt;
          normalizeItem(it);
        });
      }
      state.snapshot = null;
      renderCategories();
      render();
      toast('已全部还原 ' + (res && res.restoredCount ? res.restoredCount : '') + ' 个素材', 'success');
    } catch (err) {
      toast('全部还原失败：' + err.message, 'error');
    }
  }

  async function saveFileMeta() {
    var id = drawerState.id;
    var item = id ? state.index[id] : null;
    if (!item) return;

    var newName = ($('editNameInput').value || '').trim();
    var newCat = getTargetCategoryValue();
    if (!newName || !newCat) {
      toast('请填写有效的文件名称和分类名称', 'error');
      return;
    }

    var btn = $('saveFileMeta');
    var prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '同步中…';
    var prevName = item.name;
    var prevCat = item.category;
    var prevAuthor = item.author || '';
    var prevDesc = item.description || '';
    var prevLicense = item.license || '';
    var prevSourceUrl = item.sourceUrl || '';
    var nextAuthor = $('editAuthorInput') ? ($('editAuthorInput').value || '').trim() : prevAuthor;
    var nextDesc = $('editDescriptionInput') ? ($('editDescriptionInput').value || '').trim() : prevDesc;
    var nextLicense = $('editLicenseInput') ? ($('editLicenseInput').value || '').trim() : prevLicense;
    var nextSourceUrl = $('editSourceUrlInput') ? ($('editSourceUrlInput').value || '').trim() : prevSourceUrl;
    try {
      var res = await postJSON('/api/update-item', {
        id: id,
        name: newName,
        category: newCat,
        author: nextAuthor,
        description: nextDesc,
        license: nextLicense,
        sourceUrl: nextSourceUrl
      });
      if (res && res.item) {
        item.name = res.item.name;
        item.fileName = res.item.fileName;
        item.category = res.item.category;
        item.relPath = res.item.relPath;
        item.author = res.item.author || '';
        item.description = res.item.description || '';
        item.license = res.item.license || '';
        item.sourceUrl = res.item.sourceUrl || '';
        normalizeItem(item);
        renderSources();
        pushHistory({
          type: 'update-items',
          label: '修改信息 ' + item.fileName,
          entries: [{
            id: item.id,
            before: { name: prevName, category: prevCat, author: prevAuthor, description: prevDesc, license: prevLicense, sourceUrl: prevSourceUrl },
            after: { name: item.name, category: item.category, author: item.author, description: item.description, license: item.license, sourceUrl: item.sourceUrl }
          }]
        });
      }
      state.snapshot = null;
      renderCategories();
      patchCardInGrid(item, item.category);
      fillDrawer(item);
      toast('已重命名并同步到工作区文件', 'success');
    } catch (err) {
      toast('同步失败：' + err.message, 'error');
      updateFileMetaDirtyUI();
    } finally {
      btn.textContent = prevText;
    }
  }

  /* ---------------- SVG & AI 颜色与渐变编辑器 ---------------- */
  var colorState = {
    itemId: null,
    ext: '',
    rawSvg: '',
    rawAiImg: null,
    editedSvg: '',
    blobUrl: null,
    mode: 'original',
    solid: '#F5B700',
    gradStart: '#F5B700',
    gradEnd: '#F97316',
    gradAngle: 135,
    removeWhiteBg: false
  };

  function revokeColorBlob() {
    if (colorState.blobUrl) {
      try { URL.revokeObjectURL(colorState.blobUrl); } catch (e) {}
      colorState.blobUrl = null;
    }
  }

  function buildRecoloredSvg(rawSvg, mode, opts) {
    if (!rawSvg || mode === 'original') return rawSvg;
    var parser = new DOMParser();
    var doc = parser.parseFromString(rawSvg, 'image/svg+xml');
    var svg = doc.documentElement;
    if (!svg || svg.nodeName.toLowerCase() !== 'svg') return rawSvg;

    var ns = 'http://www.w3.org/2000/svg';
    var paint = opts.solid;

    var oldGrad = svg.querySelector('#prts-custom-grad');
    if (oldGrad && oldGrad.parentNode) oldGrad.parentNode.removeChild(oldGrad);

    if (mode === 'gradient') {
      var defs = svg.querySelector('defs');
      if (!defs) {
        defs = doc.createElementNS(ns, 'defs');
        svg.insertBefore(defs, svg.firstChild);
      }
      var rad = ((Number(opts.gradAngle) || 0) - 90) * Math.PI / 180;
      var x1 = Math.round((50 - Math.cos(rad) * 50) * 10) / 10;
      var y1 = Math.round((50 - Math.sin(rad) * 50) * 10) / 10;
      var x2 = Math.round((50 + Math.cos(rad) * 50) * 10) / 10;
      var y2 = Math.round((50 + Math.sin(rad) * 50) * 10) / 10;

      var lg = doc.createElementNS(ns, 'linearGradient');
      lg.setAttribute('id', 'prts-custom-grad');
      lg.setAttribute('x1', x1 + '%');
      lg.setAttribute('y1', y1 + '%');
      lg.setAttribute('x2', x2 + '%');
      lg.setAttribute('y2', y2 + '%');

      var s1 = doc.createElementNS(ns, 'stop');
      s1.setAttribute('offset', '0%');
      s1.setAttribute('stop-color', opts.gradStart);
      var s2 = doc.createElementNS(ns, 'stop');
      s2.setAttribute('offset', '100%');
      s2.setAttribute('stop-color', opts.gradEnd);
      lg.appendChild(s1);
      lg.appendChild(s2);
      defs.appendChild(lg);
      paint = 'url(#prts-custom-grad)';
    }

    var styles = svg.querySelectorAll('style');
    styles.forEach(function (st) {
      var css = st.textContent || '';
      css = css.replace(/(fill\s*:\s*)(?!none\b|transparent\b)([^;}\s]+)/gi, '$1' + paint);
      css = css.replace(/(stroke\s*:\s*)(?!none\b|transparent\b)([^;}\s]+)/gi, '$1' + paint);
      st.textContent = css;
    });

    var shapes = svg.querySelectorAll('path,rect,circle,ellipse,polygon,polyline,line,text,tspan,g');
    var touchedFill = false;
    shapes.forEach(function (el) {
      var stAttr = el.getAttribute('style');
      if (stAttr) {
        var nextSt = stAttr
          .replace(/(fill\s*:\s*)(?!none\b|transparent\b)([^;]+)/gi, function (_, p1) { touchedFill = true; return p1 + paint; })
          .replace(/(stroke\s*:\s*)(?!none\b|transparent\b)([^;]+)/gi, '$1' + paint);
        el.setAttribute('style', nextSt);
      }
      var f = el.getAttribute('fill');
      if (f && f.toLowerCase() !== 'none' && f.toLowerCase() !== 'transparent') {
        el.setAttribute('fill', paint);
        touchedFill = true;
      }
      var s = el.getAttribute('stroke');
      if (s && s.toLowerCase() !== 'none' && s.toLowerCase() !== 'transparent') {
        el.setAttribute('stroke', paint);
      }
    });

    if (!touchedFill) {
      svg.setAttribute('fill', paint);
    } else if (svg.getAttribute('fill') && svg.getAttribute('fill').toLowerCase() !== 'none') {
      svg.setAttribute('fill', paint);
    }

    return new XMLSerializer().serializeToString(doc);
  }

  function renderRecoloredAiDataUrl(img, mode, opts) {
    if (!img || !img.naturalWidth || !img.naturalHeight) return null;
    var w = img.naturalWidth;
    var h = img.naturalHeight;
    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);

    if (opts.removeWhiteBg) {
      var imgData = ctx.getImageData(0, 0, w, h);
      var d = imgData.data;
      for (var i = 0; i < d.length; i += 4) {
        var a = d[i + 3];
        if (a === 0) continue;
        var lum = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
        if (lum >= 245) {
          d[i + 3] = 0;
        } else if (lum >= 200) {
          d[i + 3] = Math.round(a * ((245 - lum) / 45));
        }
      }
      ctx.putImageData(imgData, 0, 0);
    }

    ctx.globalCompositeOperation = 'source-in';
    if (mode === 'solid') {
      ctx.fillStyle = opts.solid;
      ctx.fillRect(0, 0, w, h);
    } else if (mode === 'gradient') {
      var rad = ((Number(opts.gradAngle) || 0) - 90) * Math.PI / 180;
      var cx = w / 2;
      var cy = h / 2;
      var half = Math.hypot(w, h) / 2;
      var grad = ctx.createLinearGradient(
        cx - Math.cos(rad) * half,
        cy - Math.sin(rad) * half,
        cx + Math.cos(rad) * half,
        cy + Math.sin(rad) * half
      );
      grad.addColorStop(0, opts.gradStart);
      grad.addColorStop(1, opts.gradEnd);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
    }
    ctx.globalCompositeOperation = 'source-over';
    return canvas.toDataURL('image/png');
  }

  function refreshColorEditorUI() {
    var mode = colorState.mode;
    qsa('#colorModeSwitch .seg').forEach(function (b) {
      b.classList.toggle('is-active', b.dataset.cmode === mode);
    });
    if ($('solidColorPanel')) $('solidColorPanel').hidden = mode !== 'solid';
    if ($('gradColorPanel')) $('gradColorPanel').hidden = mode !== 'gradient';
    var ready = colorState.ext === 'svg' ? !!colorState.rawSvg : !!colorState.rawAiImg;
    if ($('saveSvgColor')) $('saveSvgColor').disabled = (mode === 'original' || !ready);
    var item = colorState.itemId ? state.index[colorState.itemId] : null;
    var hasBackup = false;
    if (item) {
      if (item.ext === 'svg') hasBackup = !!item.hasColorBackup;
      else if (item.ext === 'ai') hasBackup = !!(getOverride(item.id).colorConfig);
    }
    if ($('restoreSvgColor')) {
      $('restoreSvgColor').hidden = !hasBackup;
    }
    if ($('aiRemoveWhiteWrap')) {
      $('aiRemoveWhiteWrap').hidden = !(colorState.ext === 'ai' && mode !== 'original');
    }
  }

  function applyColorPreview() {
    refreshColorEditorUI();
    var item = colorState.itemId ? state.index[colorState.itemId] : null;
    if (!item || (item.ext !== 'svg' && item.ext !== 'ai')) return;

    revokeColorBlob();
    if (colorState.mode === 'original') {
      colorState.editedSvg = '';
      var fallbackUrl = previewUrl(item, true);
      $('stageImg').src = fallbackUrl;
      if (lbState.open) $('lbImg').src = fallbackUrl;
      return;
    }

    if (ui.tint !== 'none') applyTint('none');

    if (item.ext === 'svg') {
      if (!colorState.rawSvg) return;
      colorState.editedSvg = buildRecoloredSvg(colorState.rawSvg, colorState.mode, colorState);
      var blob = new Blob([colorState.editedSvg], { type: 'image/svg+xml;charset=utf-8' });
      colorState.blobUrl = URL.createObjectURL(blob);
      $('stageImg').src = colorState.blobUrl;
      if (lbState.open) $('lbImg').src = colorState.blobUrl;
    } else if (item.ext === 'ai') {
      if (!colorState.rawAiImg) return;
      var dataUrl = renderRecoloredAiDataUrl(colorState.rawAiImg, colorState.mode, colorState);
      if (dataUrl) {
        colorState.blobUrl = dataUrl;
        $('stageImg').src = dataUrl;
        if (lbState.open) $('lbImg').src = dataUrl;
      }
    }
  }

  async function initColorEditor(item) {
    var sec = $('colorEditorSection');
    if (!sec) return;
    revokeColorBlob();
    colorState.itemId = item.id;
    colorState.ext = item.ext;
    colorState.rawSvg = '';
    colorState.rawAiImg = null;
    colorState.editedSvg = '';
    colorState.mode = 'original';
    colorState.removeWhiteBg = false;

    if ((item.ext !== 'svg' && item.ext !== 'ai') || item.trashed) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;

    if ($('colorEditorTitle')) {
      $('colorEditorTitle').textContent = state.readOnly
        ? 'SVG 实时改色与渐变 · 可直接下载'
        : (item.ext === 'svg'
          ? 'SVG 颜色与渐变 · 可保存'
          : 'AI 颜色与渐变 · 保留预览配色');
    }
    if ($('colorEditorHint')) {
      $('colorEditorHint').textContent = state.readOnly
        ? '在线模式：支持实时预览纯色/渐变，并直接下载改色后的 SVG'
        : (item.ext === 'svg'
          ? '保存到工作区 SVG 文件（首次自动备份原色）'
          : '保存配色并同步到网格与详情预览（不动原 .ai 矢量路径）');
    }
    if ($('saveSvgColor')) {
      $('saveSvgColor').textContent = state.readOnly ? '下载改色 SVG' : '保存颜色';
    }

    if (item.ext === 'ai') {
      var savedCfg = getOverride(item.id).colorConfig;
      if (savedCfg && typeof savedCfg === 'object') {
        colorState.solid = savedCfg.solid || colorState.solid;
        colorState.gradStart = savedCfg.gradStart || colorState.gradStart;
        colorState.gradEnd = savedCfg.gradEnd || colorState.gradEnd;
        colorState.gradAngle = savedCfg.gradAngle != null ? savedCfg.gradAngle : colorState.gradAngle;
        colorState.removeWhiteBg = !!savedCfg.removeWhiteBg;
        if ($('solidColorPicker')) $('solidColorPicker').value = colorState.solid;
        if ($('solidColorHex')) $('solidColorHex').value = colorState.solid;
        if ($('gradStartPicker')) $('gradStartPicker').value = colorState.gradStart;
        if ($('gradEndPicker')) $('gradEndPicker').value = colorState.gradEnd;
        if ($('gradAngleRange')) $('gradAngleRange').value = String(colorState.gradAngle);
        if ($('gradAngleVal')) $('gradAngleVal').textContent = colorState.gradAngle + '°';
      }
      if ($('aiRemoveWhiteBg')) $('aiRemoveWhiteBg').checked = colorState.removeWhiteBg;
      refreshColorEditorUI();

      // 加载未染色的原始 AI 透明底渲染图供实时改色
      var rawImg = new Image();
      rawImg.crossOrigin = 'anonymous';
      rawImg.onload = function () {
        if (colorState.itemId !== item.id) return;
        colorState.rawAiImg = rawImg;
        refreshColorEditorUI();
        if (colorState.mode !== 'original') applyColorPreview();
      };
      rawImg.src = '/api/preview/' + encodeURIComponent(item.id) + '.png?size=hd&raw=1';
      return;
    }

    refreshColorEditorUI();
    try {
      var res = await fetch(assetUrl(item), { cache: 'no-store' });
      if (!res.ok) return;
      var text = await res.text();
      if (colorState.itemId !== item.id) return;
      colorState.rawSvg = text;
      refreshColorEditorUI();
    } catch (e) {}
  }

  async function saveSvgColorToFile() {
    var id = colorState.itemId;
    var item = id ? state.index[id] : null;
    if (!item || colorState.mode === 'original') return;
    var btn = $('saveSvgColor');
    var prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '保存中…';
    try {
      if (item.ext === 'svg') {
        if (!colorState.editedSvg) return;
        if (state.readOnly) {
          var blobOut = new Blob([colorState.editedSvg], { type: 'image/svg+xml;charset=utf-8' });
          var baseName = (item.name || 'vector').replace(/[\\/:*?"<>|]+/g, '_');
          triggerDownload(blobOut, baseName + '_recolored.svg');
          toast('已下载改色后的 SVG 文件', 'success');
          return;
        }
        var beforeSvg = colorState.rawSvg;
        var afterSvg = colorState.editedSvg;
        var res = await postJSON('/api/save-svg', { id: id, svgContent: afterSvg });
        if (res && res.item) {
          item.size = res.item.size;
          item.hasColorBackup = !!res.item.hasColorBackup;
        }
        pushHistory({
          type: 'svg-content',
          label: '更改颜色 ' + item.fileName,
          entries: [{ id: id, beforeSvg: beforeSvg, afterSvg: afterSvg }]
        });
        item._cacheBust = Date.now();
        colorState.rawSvg = afterSvg;
        colorState.mode = 'original';
        applyColorPreview();
        patchCardInGrid(item);
        renderMeta(item);
        toast('已保存颜色到工作区 SVG 文件', 'success');
      } else if (item.ext === 'ai') {
        var beforeCfg = getOverride(id).colorConfig ? JSON.parse(JSON.stringify(getOverride(id).colorConfig)) : null;
        var cfg = {
          mode: colorState.mode,
          solid: colorState.solid,
          gradStart: colorState.gradStart,
          gradEnd: colorState.gradEnd,
          gradAngle: colorState.gradAngle,
          removeWhiteBg: colorState.removeWhiteBg
        };
        var resAi = await postJSON('/api/save-ai-color', { id: id, colorConfig: cfg });
        applyOverrideLocally(id, (resAi && resAi.override) || { colorConfig: cfg });
        pushHistory({
          type: 'ai-color',
          label: '更改 AI 配色 ' + item.fileName,
          entries: [{ id: id, beforeCfg: beforeCfg, afterCfg: cfg }]
        });
        item._cacheBust = Date.now();
        colorState.mode = 'original';
        applyColorPreview();
        patchCardInGrid(item);
        toast('已保存 AI 配色并同步到网格与预览', 'success');
      }
    } catch (err) {
      toast('保存颜色失败：' + err.message, 'error');
      refreshColorEditorUI();
    } finally {
      btn.textContent = prevText;
    }
  }

  async function restoreOriginalSvgColor() {
    var id = colorState.itemId;
    var item = id ? state.index[id] : null;
    if (!item) return;
    var btn = $('restoreSvgColor');
    btn.disabled = true;
    try {
      if (item.ext === 'svg') {
        var res = await postJSON('/api/save-svg', { id: id, restoreOriginal: true });
        if (res && res.item) {
          item.size = res.item.size;
          item.hasColorBackup = !!res.item.hasColorBackup;
        }
        item._cacheBust = Date.now();
        await initColorEditor(item);
        $('stageImg').src = assetUrl(item);
        patchCardInGrid(item);
        renderMeta(item);
        toast('已恢复该 SVG 的原始颜色', 'success');
      } else if (item.ext === 'ai') {
        var resAi = await postJSON('/api/save-ai-color', { id: id, restoreOriginal: true });
        applyOverrideLocally(id, (resAi && resAi.override) || {});
        if (state.overrides[id]) delete state.overrides[id].colorConfig;
        item._cacheBust = Date.now();
        await initColorEditor(item);
        $('stageImg').src = previewUrl(item, true);
        patchCardInGrid(item);
        toast('已恢复该 AI 的原始颜色', 'success');
      }
    } catch (err) {
      toast('恢复失败：' + err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async function convertCurrentAiToSvg() {
    var id = drawerState.id;
    var item = id ? state.index[id] : null;
    if (!item || item.ext !== 'ai' || item.trashed) return;
    var keepAi = $('keepAiAfterConvert') ? !!$('keepAiAfterConvert').checked : true;
    var btn = $('btnConvertAiToSvg');
    var prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '转换中…';
    try {
      var res = await postJSON('/api/convert-ai-to-svg', { id: id, keepAi: keepAi });
      if (res && res.svgItem) {
        var newSvg = res.svgItem;
        normalizeItem(newSvg);
        var oldIdx = state.items.indexOf(item);
        if (oldIdx >= 0) state.items.splice(oldIdx + 1, 0, newSvg);
        else state.items.push(newSvg);
        state.index[newSvg.id] = newSvg;

        if (!keepAi && res.aiItem) {
          item.trashed = true;
          item.trashPath = res.aiItem.trashPath;
          item.trashedAt = res.aiItem.trashedAt;
        }
        state.snapshot = null;
        renderCategories();
        render();
        openDrawer(newSvg.id, false);
        var tip = '已转换为纯矢量 ' + newSvg.fileName + '（' + (res.pathCount || 0) + ' 条路径）';
        if (!keepAi) tip += '，原 AI 已移入垃圾桶';
        toast(tip, 'success');
      }
    } catch (err) {
      toast('转换失败：' + err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }

  /* ---------------- 多选与批量更改 ---------------- */
  var batchState = {
    active: false,
    selected: new Set(),
    lastId: null,
    busy: false,
    renameMode: 'affix',
    colorMode: 'solid'
  };

  function getSelectedItems() {
    var out = [];
    batchState.selected.forEach(function (id) {
      var it = state.index[id];
      if (it) out.push(it);
    });
    return out;
  }

  function syncBatchUI() {
    var count = batchState.selected.size;
    var toggleBtn = $('batchToggle');
    if (toggleBtn) {
      var on = batchState.active || count > 0;
      toggleBtn.classList.toggle('is-active', on);
      toggleBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    if (gridEl) {
      gridEl.classList.toggle('is-batch-mode', batchState.active || count > 0);
    }

    var bar = $('batchBar');
    if (!bar) return;
    bar.hidden = count === 0;
    if (count === 0) return;

    $('batchCount').textContent = '已选 ' + count + ' 项';
    var selItems = getSelectedItems();
    var inTrashView = state.view === 'trash';
    var aiCount = selItems.filter(function (it) { return it.ext === 'ai' && !it.trashed; }).length;
    var editableCount = selItems.filter(function (it) { return !it.trashed; }).length;

    if ($('batchCatGroup')) $('batchCatGroup').hidden = inTrashView || editableCount === 0;
    if ($('batchOpenRename')) $('batchOpenRename').hidden = inTrashView || editableCount === 0;
    if ($('batchOpenCredits')) $('batchOpenCredits').hidden = inTrashView || editableCount === 0;
    if ($('batchOpenColor')) $('batchOpenColor').hidden = inTrashView || editableCount === 0;
    var svgSelCount = selItems.filter(function (it) { return it.ext === 'svg' && !it.trashed; }).length;
    if ($('batchOpenCenter')) {
      $('batchOpenCenter').hidden = inTrashView || svgSelCount === 0;
      $('batchOpenCenter').textContent = '统一画布居中 (' + svgSelCount + ')';
    }
    if ($('batchConvertAi')) {
      $('batchConvertAi').hidden = inTrashView || aiCount === 0;
      $('batchConvertAi').textContent = '批量 AI 转 SVG (' + aiCount + ')';
    }
    if ($('batchTrashBtn')) {
      $('batchTrashBtn').textContent = inTrashView ? '批量还原' : '移入垃圾桶';
      $('batchTrashBtn').classList.toggle('btn-danger-ghost', !inTrashView);
    }

    // 刷新批量分类下拉框
    var sel = $('batchCatSelect');
    if (sel) {
      var prev = sel.value;
      var cats = getAllCategories();
      sel.textContent = '';
      cats.forEach(function (c) {
        var opt = document.createElement('option');
        opt.value = c;
        opt.textContent = c;
        sel.appendChild(opt);
      });
      var addOpt = document.createElement('option');
      addOpt.value = '__new__';
      addOpt.textContent = '+ 新建分类目录…';
      sel.appendChild(addOpt);
      if (prev && cats.indexOf(prev) >= 0) sel.value = prev;
    }
  }

  function updateCardSelectionDOM(id) {
    var card = qs('.card[data-id="' + cssEscape(id) + '"]');
    if (!card) return;
    var on = batchState.selected.has(id);
    card.classList.toggle('is-selected', on);
  }

  function toggleCardSelection(id, useShift) {
    if (batchState.busy) return;
    var list = currentList();
    if (useShift && batchState.lastId && batchState.lastId !== id) {
      var i1 = -1, i2 = -1;
      for (var i = 0; i < list.length; i++) {
        if (list[i].id === batchState.lastId) i1 = i;
        if (list[i].id === id) i2 = i;
      }
      if (i1 >= 0 && i2 >= 0) {
        var a = Math.min(i1, i2), b = Math.max(i1, i2);
        var targetState = !batchState.selected.has(id);
        for (var k = a; k <= b; k++) {
          if (targetState) batchState.selected.add(list[k].id);
          else batchState.selected.delete(list[k].id);
          updateCardSelectionDOM(list[k].id);
        }
        batchState.lastId = id;
        syncBatchUI();
        return;
      }
    }
    if (batchState.selected.has(id)) batchState.selected.delete(id);
    else batchState.selected.add(id);
    batchState.lastId = id;
    updateCardSelectionDOM(id);
    syncBatchUI();
  }

  function clearBatchSelection(exitMode) {
    batchState.selected.forEach(function (id) {
      batchState.selected.delete(id);
      updateCardSelectionDOM(id);
    });
    batchState.lastId = null;
    if (exitMode) batchState.active = false;
    syncBatchUI();
  }

  function selectAllVisibleCards() {
    var cards = qsa('#grid .card');
    cards.forEach(function (c) {
      var id = c.dataset.id;
      if (id) {
        batchState.selected.add(id);
        c.classList.add('is-selected');
      }
    });
    syncBatchUI();
  }

  async function runBatchMoveCategory() {
    if (batchState.busy) return;
    var sel = $('batchCatSelect');
    var targetCat = sel ? sel.value : '';
    if (targetCat === '__new__') {
      var created = window.prompt('请输入新的分类目录名（将自动在 library/ 下创建）：', '');
      if (!created || !created.trim()) return;
      targetCat = created.trim();
    }
    if (!targetCat) return;

    var targets = getSelectedItems().filter(function (it) { return !it.trashed && it.category !== targetCat; });
    if (!targets.length) {
      toast('选中的素材已全部在该分类中', 'info');
      return;
    }
    batchState.busy = true;
    var btn = $('batchMoveCat');
    var prevText = btn.textContent;
    var ok = 0, fail = 0;
    var histEntries = [];
    try {
      for (var i = 0; i < targets.length; i++) {
        var it = targets[i];
        var oldN = it.name, oldC = it.category;
        btn.textContent = '移动中 ' + (i + 1) + '/' + targets.length;
        try {
          var res = await postJSON('/api/update-item', { id: it.id, name: it.name, category: targetCat });
          if (res && res.item) {
            it.name = res.item.name;
            it.fileName = res.item.fileName;
            it.category = res.item.category;
            it.relPath = res.item.relPath;
            normalizeItem(it);
            histEntries.push({ id: it.id, before: { name: oldN, category: oldC }, after: { name: it.name, category: it.category } });
          }
          ok++;
        } catch (e) {
          fail++;
        }
      }
      if (histEntries.length) {
        pushHistory({ type: 'update-items', label: '批量改分类 (' + histEntries.length + ' 项)', entries: histEntries });
      }
      state.snapshot = null;
      renderCategories();
      render();
      clearBatchSelection(false);
      toast('批量移动完成：成功 ' + ok + ' 项' + (fail ? '，失败 ' + fail + ' 项' : ''), fail ? 'error' : 'success');
    } finally {
      batchState.busy = false;
      btn.textContent = prevText;
    }
  }

  async function runBatchRename() {
    if (batchState.busy) return;
    var targets = getSelectedItems().filter(function (it) { return !it.trashed; });
    if (!targets.length) return;

    var mode = batchState.renameMode;
    var prefix = ($('rmPrefix').value || '').trim();
    var suffix = ($('rmSuffix').value || '').trim();
    var findStr = $('rmFind').value || '';
    var repStr = $('rmReplaceWith').value || '';
    var seqBase = ($('rmSeqBase').value || '').trim();
    var seqStart = parseInt($('rmSeqStart').value, 10) || 1;

    if (mode === 'affix' && !prefix && !suffix) {
      toast('请至少填写前缀或后缀', 'error');
      return;
    }
    if (mode === 'replace' && !findStr) {
      toast('请填写要查找的文本', 'error');
      return;
    }
    if (mode === 'seq' && !seqBase) {
      toast('请填写统一基础名称', 'error');
      return;
    }

    batchState.busy = true;
    var btn = $('batchRenameApply');
    var prevText = btn.textContent;
    var ok = 0, fail = 0;
    var histEntries = [];
    try {
      for (var i = 0; i < targets.length; i++) {
        var it = targets[i];
        var oldN = it.name, oldC = it.category;
        var nextName = it.name;
        if (mode === 'affix') {
          nextName = prefix + it.name + suffix;
        } else if (mode === 'replace') {
          nextName = it.name.split(findStr).join(repStr);
        } else if (mode === 'seq') {
          var numStr = String(seqStart + i);
          if (numStr.length < 2) numStr = '0' + numStr;
          nextName = seqBase + '_' + numStr;
        }
        nextName = nextName.trim();
        if (!nextName || nextName === it.name) continue;

        btn.textContent = '重命名 ' + (i + 1) + '/' + targets.length;
        try {
          var res = await postJSON('/api/update-item', { id: it.id, name: nextName, category: it.category });
          if (res && res.item) {
            it.name = res.item.name;
            it.fileName = res.item.fileName;
            it.category = res.item.category;
            it.relPath = res.item.relPath;
            normalizeItem(it);
            histEntries.push({ id: it.id, before: { name: oldN, category: oldC }, after: { name: it.name, category: it.category } });
          }
          ok++;
        } catch (e) {
          fail++;
        }
      }
      if (histEntries.length) {
        pushHistory({ type: 'update-items', label: '批量重命名 (' + histEntries.length + ' 项)', entries: histEntries });
      }
      $('batchRenameModal').hidden = true;
      state.snapshot = null;
      render();
      clearBatchSelection(false);
      toast('批量重命名完成：成功 ' + ok + ' 项' + (fail ? '，跳过/失败 ' + fail + ' 项' : ''), fail ? 'error' : 'success');
    } finally {
      batchState.busy = false;
      btn.textContent = prevText;
    }
  }

  async function runBatchColor() {
    if (batchState.busy) return;
    var targets = getSelectedItems().filter(function (it) { return !it.trashed && (it.ext === 'svg' || it.ext === 'ai'); });
    if (!targets.length) return;

    var opts = {
      mode: batchState.colorMode,
      solid: ($('bcSolidPicker').value || '#000000').toUpperCase(),
      gradStart: ($('bcGradStart').value || '#F5B700').toUpperCase(),
      gradEnd: ($('bcGradEnd').value || '#F97316').toUpperCase(),
      gradAngle: parseInt($('bcGradAngle').value, 10) || 135,
      removeWhiteBg: false
    };

    batchState.busy = true;
    var btn = $('batchColorApply');
    var prevText = btn.textContent;
    var ok = 0, fail = 0;
    try {
      for (var i = 0; i < targets.length; i++) {
        var it = targets[i];
        btn.textContent = '上色中 ' + (i + 1) + '/' + targets.length;
        try {
          if (it.ext === 'svg') {
            var r = await fetch(assetUrl(it), { cache: 'no-store' });
            var rawText = await r.text();
            var recolored = buildRecoloredSvg(rawText, opts.mode, opts);
            var res = await postJSON('/api/save-svg', { id: it.id, svgContent: recolored });
            if (res && res.item) {
              it.size = res.item.size;
              it.hasColorBackup = !!res.item.hasColorBackup;
            }
            it._cacheBust = Date.now();
            ok++;
          } else if (it.ext === 'ai') {
            var resAi = await postJSON('/api/save-ai-color', { id: it.id, colorConfig: opts });
            applyOverrideLocally(it.id, (resAi && resAi.override) || { colorConfig: opts });
            it._cacheBust = Date.now();
            ok++;
          }
        } catch (e) {
          fail++;
        }
      }
      $('batchColorModal').hidden = true;
      render();
      clearBatchSelection(false);
      toast('批量改色完成：成功 ' + ok + ' 项' + (fail ? '，失败 ' + fail + ' 项' : ''), fail ? 'error' : 'success');
    } finally {
      batchState.busy = false;
      btn.textContent = prevText;
    }
  }

  async function runBatchConvertAi() {
    if (batchState.busy) return;
    var targets = getSelectedItems().filter(function (it) { return !it.trashed && it.ext === 'ai'; });
    if (!targets.length) return;
    var keepAi = $('keepAiAfterConvert') ? !!$('keepAiAfterConvert').checked : true;

    batchState.busy = true;
    var btn = $('batchConvertAi');
    var prevText = btn.textContent;
    var ok = 0, fail = 0;
    try {
      for (var i = 0; i < targets.length; i++) {
        var it = targets[i];
        btn.textContent = '转换中 ' + (i + 1) + '/' + targets.length;
        try {
          var res = await postJSON('/api/convert-ai-to-svg', { id: it.id, keepAi: keepAi });
          if (res && res.svgItem) {
            var newSvg = res.svgItem;
            normalizeItem(newSvg);
            var idx = state.items.indexOf(it);
            if (idx >= 0) state.items.splice(idx + 1, 0, newSvg);
            else state.items.push(newSvg);
            state.index[newSvg.id] = newSvg;
            if (!keepAi && res.aiItem) {
              it.trashed = true;
              it.trashPath = res.aiItem.trashPath;
              it.trashedAt = res.aiItem.trashedAt;
            }
            ok++;
          }
        } catch (e) {
          fail++;
        }
      }
      state.snapshot = null;
      renderCategories();
      render();
      clearBatchSelection(false);
      toast('批量 AI 转 SVG 完成：成功 ' + ok + ' 项' + (fail ? '，失败 ' + fail + ' 项' : ''), fail ? 'error' : 'success');
    } finally {
      batchState.busy = false;
      btn.textContent = prevText;
    }
  }

  async function runBatchTrashOrRestore() {
    if (batchState.busy) return;
    var inTrashView = state.view === 'trash';
    var targets = getSelectedItems().filter(function (it) { return inTrashView ? !!it.trashed : !it.trashed; });
    if (!targets.length) return;

    batchState.busy = true;
    var btn = $('batchTrashBtn');
    var prevText = btn.textContent;
    var ok = 0, fail = 0;
    var doneIds = [];
    try {
      for (var i = 0; i < targets.length; i++) {
        var it = targets[i];
        btn.textContent = (inTrashView ? '还原中 ' : '移入中 ') + (i + 1) + '/' + targets.length;
        try {
          if (inTrashView) {
            var r1 = await postJSON('/api/restore', { id: it.id });
            if (r1 && r1.item) {
              it.name = r1.item.name;
              it.fileName = r1.item.fileName;
              it.category = r1.item.category;
              it.relPath = r1.item.relPath;
              delete it.trashed;
              delete it.trashPath;
              delete it.trashedAt;
              normalizeItem(it);
              doneIds.push(it.id);
            }
          } else {
            var r2 = await postJSON('/api/trash', { id: it.id });
            if (r2 && r2.item) {
              it.trashed = true;
              it.trashPath = r2.item.trashPath;
              it.trashedAt = r2.item.trashedAt;
              doneIds.push(it.id);
            }
          }
          ok++;
        } catch (e) {
          fail++;
        }
      }
      if (doneIds.length) {
        pushHistory({
          type: inTrashView ? 'restore' : 'trash',
          label: (inTrashView ? '批量还原' : '批量移入垃圾桶') + ' (' + doneIds.length + ' 项)',
          ids: doneIds
        });
      }
      state.snapshot = null;
      renderCategories();
      render();
      clearBatchSelection(false);
      toast((inTrashView ? '批量还原完成：' : '已批量移入垃圾桶：') + ok + ' 项' + (fail ? '，失败 ' + fail + ' 项' : ''), fail ? 'error' : 'success');
    } finally {
      batchState.busy = false;
      btn.textContent = prevText;
    }
  }

  /* ---------------- 上传素材 & 统一透明底画布居中 ---------------- */
  var uploadFilesQueue = [];
  var centerTargets = [];

  function openUploadModal() {
    uploadFilesQueue = [];
    var sel = $('uploadCatSelect');
    if (sel) {
      var cats = getAllCategories();
      sel.textContent = '';
      cats.forEach(function (c) {
        var opt = document.createElement('option');
        opt.value = c;
        opt.textContent = c;
        sel.appendChild(opt);
      });
      var addOpt = document.createElement('option');
      addOpt.value = '__new__';
      addOpt.textContent = '+ 新建分类目录…';
      sel.appendChild(addOpt);
      if (state.category && state.category !== 'all' && cats.indexOf(state.category) >= 0) {
        sel.value = state.category;
      } else if (cats.length) {
        sel.value = cats[0];
      }
    }
    if ($('uploadNewCatRow')) $('uploadNewCatRow').hidden = true;
    if ($('uploadNewCatInput')) $('uploadNewCatInput').value = '';
    if ($('uploadFileInput')) $('uploadFileInput').value = '';
    renderUploadFileList();
    $('uploadModal').hidden = false;
  }

  function renderUploadFileList() {
    var listEl = $('uploadFileList');
    var submitBtn = $('uploadSubmit');
    if (!listEl || !submitBtn) return;
    listEl.textContent = '';
    if (!uploadFilesQueue.length) {
      listEl.hidden = true;
      submitBtn.disabled = true;
      submitBtn.textContent = '开始上传';
      return;
    }
    listEl.hidden = false;
    uploadFilesQueue.forEach(function (f) {
      var row = document.createElement('div');
      row.className = 'upload-file-row';
      var n = document.createElement('span');
      n.textContent = f.name;
      var s = document.createElement('span');
      s.textContent = fmtSize(f.size);
      row.appendChild(n);
      row.appendChild(s);
      listEl.appendChild(row);
    });
    submitBtn.disabled = false;
    submitBtn.textContent = '开始上传 (' + uploadFilesQueue.length + ')';
  }

  function setUploadFiles(fileList) {
    var arr = Array.prototype.slice.call(fileList || []);
    var valid = arr.filter(function (f) {
      return /\.(svg|ai|eps)$/i.test(f.name || '');
    });
    if (valid.length < arr.length) {
      toast('已自动忽略非 SVG / AI / EPS 格式文件', 'info');
    }
    uploadFilesQueue = valid;
    renderUploadFileList();
  }

  function fileToBase64(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var s = String(reader.result || '');
        var idx = s.indexOf(',');
        resolve(idx >= 0 ? s.slice(idx + 1) : s);
      };
      reader.onerror = function () { reject(new Error('读取文件失败: ' + file.name)); };
      reader.readAsDataURL(file);
    });
  }

  async function submitUploadFiles() {
    if (!uploadFilesQueue.length) return;
    var sel = $('uploadCatSelect');
    var cat = sel ? sel.value : '';
    if (cat === '__new__') {
      cat = ($('uploadNewCatInput').value || '').trim();
    }
    if (!cat) {
      toast('请选择或输入目标分类目录', 'error');
      return;
    }

    var btn = $('uploadSubmit');
    var prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '上传中…';
    try {
      var payloadFiles = [];
      for (var i = 0; i < uploadFilesQueue.length; i++) {
        var f = uploadFilesQueue[i];
        var b64 = await fileToBase64(f);
        payloadFiles.push({ fileName: f.name, contentBase64: b64 });
      }
      var res = await postJSON('/api/upload', { category: cat, files: payloadFiles });
      var added = (res && Array.isArray(res.items)) ? res.items : [];
      added.forEach(function (it) {
        normalizeItem(it);
        state.items.unshift(it);
        state.index[it.id] = it;
      });
      $('uploadModal').hidden = true;
      state.snapshot = null;
      renderStats();
      renderCategories();
      renderSources();
      render();
      var errCount = (res && Array.isArray(res.errors)) ? res.errors.length : 0;
      toast('已上传 ' + added.length + ' 个素材到「' + cat + '」' + (errCount ? '（失败 ' + errCount + ' 个）' : ''), errCount ? 'error' : 'success');
    } catch (err) {
      toast('上传失败：' + err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }

  function centerSvgToCanvas(rawSvg, targetW, targetH, padPct) {
    var parser = new DOMParser();
    var doc = parser.parseFromString(rawSvg, 'image/svg+xml');
    var svg = doc.documentElement;
    if (!svg || svg.nodeName.toLowerCase() !== 'svg') {
      throw new Error('SVG 格式无效');
    }

    // 挂载到离屏容器，用浏览器原生 getBBox() 获取 100% 精确视觉边界
    var ns = 'http://www.w3.org/2000/svg';
    var host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-99999px;top:-99999px;width:2048px;height:2048px;visibility:hidden;pointer-events:none;overflow:visible;';
    var clone = document.importNode(svg, true);
    host.appendChild(clone);
    document.body.appendChild(host);

    var bbox = null;
    try {
      // 尽量仅测量实际图形节点，避免 defs/metadata 干扰
      var visualWrapper = document.createElementNS(ns, 'g');
      var nonVisual = { defs: 1, style: 1, title: 1, desc: 1, metadata: 1, script: 1 };
      var children = Array.prototype.slice.call(clone.childNodes);
      children.forEach(function (ch) {
        if (ch.nodeType === 1 && !nonVisual[ch.nodeName.toLowerCase()]) {
          visualWrapper.appendChild(ch);
        }
      });
      clone.appendChild(visualWrapper);
      bbox = visualWrapper.getBBox();
    } finally {
      document.body.removeChild(host);
    }

    if (!bbox || bbox.width <= 0 || bbox.height <= 0 || !isFinite(bbox.width) || !isFinite(bbox.height)) {
      throw new Error('未能检测到有效矢量内容边界');
    }

    var pad = clamp(Number(padPct) || 0, 0, 40) / 100;
    var availW = Math.max(1, targetW * (1 - pad * 2));
    var availH = Math.max(1, targetH * (1 - pad * 2));
    var scale = Math.min(availW / bbox.width, availH / bbox.height);
    var tx = (targetW - bbox.width * scale) / 2 - bbox.x * scale;
    var ty = (targetH - bbox.height * scale) / 2 - bbox.y * scale;

    var g = doc.createElementNS(ns, 'g');
    g.setAttribute('transform', 'translate(' + tx.toFixed(3) + ' ' + ty.toFixed(3) + ') scale(' + scale.toFixed(6) + ')');

    var nonVisualSet = { defs: 1, style: 1, title: 1, desc: 1, metadata: 1, script: 1 };
    var origChildren = Array.prototype.slice.call(svg.childNodes);
    origChildren.forEach(function (ch) {
      if (ch.nodeType === 1 && !nonVisualSet[ch.nodeName.toLowerCase()]) {
        g.appendChild(ch);
      }
    });
    svg.appendChild(g);
    svg.setAttribute('viewBox', '0 0 ' + targetW + ' ' + targetH);
    svg.setAttribute('width', String(targetW));
    svg.setAttribute('height', String(targetH));
    // 确保画布为透明底
    if (svg.style && svg.style.background) svg.style.background = '';

    return new XMLSerializer().serializeToString(doc);
  }

  function openCenterCanvasModal(items) {
    var svgs = (items || []).filter(function (it) { return it && it.ext === 'svg' && !it.trashed; });
    if (!svgs.length) {
      toast('请先选择至少一个 SVG 文件（AI 文件可先转为 SVG）', 'info');
      return;
    }
    centerTargets = svgs;
    if ($('centerCanvasTitle')) {
      $('centerCanvasTitle').textContent = svgs.length === 1
        ? ('统一画布居中 · ' + svgs[0].fileName)
        : ('批量统一画布居中（共 ' + svgs.length + ' 个 SVG）');
    }
    $('centerCanvasModal').hidden = false;
  }

  async function applyCenterCanvas() {
    if (!centerTargets.length) return;
    var targetW = clamp(parseInt($('ccWidth').value, 10) || 1024, 64, 8192);
    var targetH = clamp(parseInt($('ccHeight').value, 10) || 1024, 64, 8192);
    var padPct = clamp(parseInt($('ccPadRange').value, 10) || 10, 0, 40);

    var btn = $('centerCanvasApply');
    var prevText = btn.textContent;
    btn.disabled = true;
    var ok = 0, fail = 0;
    var histEntries = [];
    try {
      for (var i = 0; i < centerTargets.length; i++) {
        var it = centerTargets[i];
        btn.textContent = '居中处理 ' + (i + 1) + '/' + centerTargets.length;
        try {
          var r = await fetch(assetUrl(it), { cache: 'no-store' });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          var rawText = await r.text();
          var centered = centerSvgToCanvas(rawText, targetW, targetH, padPct);
          var res = await postJSON('/api/save-svg', { id: it.id, svgContent: centered });
          if (res && res.item) {
            it.size = res.item.size;
            it.hasColorBackup = !!res.item.hasColorBackup;
          }
          histEntries.push({ id: it.id, beforeSvg: rawText, afterSvg: centered });
          it.viewBox = '0 0 ' + targetW + ' ' + targetH;
          it.width = String(targetW);
          it.height = String(targetH);
          it._cacheBust = Date.now();
          patchCardInGrid(it);
          if (drawerState.open && drawerState.id === it.id) {
            fillDrawer(it);
          }
          ok++;
        } catch (e) {
          fail++;
        }
      }
      if (histEntries.length) {
        pushHistory({
          type: 'svg-content',
          label: '统一画布居中 (' + histEntries.length + ' 项)',
          entries: histEntries
        });
      }
      $('centerCanvasModal').hidden = true;
      if (batchState.selected.size > 0) clearBatchSelection(false);
      toast('已居中到 ' + targetW + '×' + targetH + ' 透明画布：成功 ' + ok + ' 项' + (fail ? '，失败 ' + fail + ' 项' : ''), fail ? 'error' : 'success');
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }

  /* ---------------- 撤回 (Undo) & 恢复 (Redo) ---------------- */
  var historyState = {
    undoStack: [],
    redoStack: [],
    maxSteps: 40,
    busy: false
  };

  function syncUndoRedoUI() {
    var uBtn = $('btnUndo');
    var rBtn = $('btnRedo');
    if (uBtn) {
      var uTop = historyState.undoStack.length ? historyState.undoStack[historyState.undoStack.length - 1] : null;
      uBtn.disabled = historyState.busy || !uTop;
      uBtn.title = uTop ? ('撤回：' + uTop.label + ' (Ctrl+Z)') : '撤回 (Ctrl+Z)';
    }
    if (rBtn) {
      var rTop = historyState.redoStack.length ? historyState.redoStack[historyState.redoStack.length - 1] : null;
      rBtn.disabled = historyState.busy || !rTop;
      rBtn.title = rTop ? ('恢复：' + rTop.label + ' (Ctrl+Y)') : '恢复 (Ctrl+Y)';
    }
  }

  function pushHistory(action) {
    if (!action) return;
    historyState.undoStack.push(action);
    if (historyState.undoStack.length > historyState.maxSteps) {
      historyState.undoStack.shift();
    }
    historyState.redoStack.length = 0;
    syncUndoRedoUI();
  }

  async function executeHistoryAction(action, isUndo) {
    var ok = 0, fail = 0;
    if (action.type === 'update-items') {
      var list = isUndo ? action.entries.slice().reverse() : action.entries;
      for (var i = 0; i < list.length; i++) {
        var e = list[i];
        var it = state.index[e.id];
        if (!it) continue;
        var tgt = isUndo ? e.before : e.after;
        var reqBody = { id: it.id, name: tgt.name, category: tgt.category };
        if (typeof tgt.author === 'string') reqBody.author = tgt.author;
        if (typeof tgt.description === 'string') reqBody.description = tgt.description;
        if (typeof tgt.license === 'string') reqBody.license = tgt.license;
        if (typeof tgt.sourceUrl === 'string') reqBody.sourceUrl = tgt.sourceUrl;
        try {
          var res = await postJSON('/api/update-item', reqBody);
          if (res && res.item) {
            it.name = res.item.name;
            it.fileName = res.item.fileName;
            it.category = res.item.category;
            it.relPath = res.item.relPath;
            if (typeof res.item.author === 'string') it.author = res.item.author;
            if (typeof res.item.description === 'string') it.description = res.item.description;
            if (typeof res.item.license === 'string') it.license = res.item.license;
            if (typeof res.item.sourceUrl === 'string') it.sourceUrl = res.item.sourceUrl;
            normalizeItem(it);
          }
          ok++;
        } catch (err) { fail++; }
      }
      state.snapshot = null;
      renderCategories();
      renderSources();
      render();
    } else if (action.type === 'batch-meta') {
      var metaEntries = action.entries.map(function (ent) {
        var tgt = isUndo ? ent.before : ent.after;
        return {
          id: ent.id,
          author: tgt.author,
          description: tgt.description,
          license: tgt.license,
          sourceUrl: tgt.sourceUrl
        };
      });
      try {
        var bmRes = await postJSON('/api/batch-update-meta', { entries: metaEntries });
        if (bmRes && Array.isArray(bmRes.items)) {
          bmRes.items.forEach(function (updated) {
            var it = state.index[updated.id];
            if (!it) return;
            it.author = updated.author || '';
            it.description = updated.description || '';
            it.license = updated.license || '';
            it.sourceUrl = updated.sourceUrl || '';
            normalizeItem(it);
            ok++;
          });
        }
      } catch (err) {
        fail = metaEntries.length;
      }
      state.snapshot = null;
      renderSources();
      if (state.source !== 'all' || state.query) render();
    } else if (action.type === 'trash' || action.type === 'restore') {
      var doTrash = (action.type === 'trash') ? !isUndo : isUndo;
      for (var j = 0; j < action.ids.length; j++) {
        var id = action.ids[j];
        var item = state.index[id];
        if (!item) continue;
        try {
          if (doTrash) {
            var rt = await postJSON('/api/trash', { id: id });
            if (rt && rt.item) {
              item.trashed = true;
              item.trashPath = rt.item.trashPath;
              item.trashedAt = rt.item.trashedAt;
            }
          } else {
            var rr = await postJSON('/api/restore', { id: id });
            if (rr && rr.item) {
              item.name = rr.item.name;
              item.fileName = rr.item.fileName;
              item.category = rr.item.category;
              item.relPath = rr.item.relPath;
              delete item.trashed;
              delete item.trashPath;
              delete item.trashedAt;
              normalizeItem(item);
            }
          }
          ok++;
        } catch (err) { fail++; }
      }
      state.snapshot = null;
      renderCategories();
      render();
    } else if (action.type === 'svg-content') {
      for (var k = 0; k < action.entries.length; k++) {
        var se = action.entries[k];
        var sit = state.index[se.id];
        if (!sit) continue;
        var content = isUndo ? se.beforeSvg : se.afterSvg;
        try {
          var rs = await postJSON('/api/save-svg', { id: sit.id, svgContent: content });
          if (rs && rs.item) {
            sit.size = rs.item.size;
            sit.hasColorBackup = !!rs.item.hasColorBackup;
          }
          sit._cacheBust = Date.now();
          patchCardInGrid(sit);
          ok++;
        } catch (err) { fail++; }
      }
    } else if (action.type === 'ai-color') {
      for (var m = 0; m < action.entries.length; m++) {
        var ae = action.entries[m];
        var ait = state.index[ae.id];
        if (!ait) continue;
        var cfg = isUndo ? ae.beforeCfg : ae.afterCfg;
        try {
          if (cfg) {
            var ra = await postJSON('/api/save-ai-color', { id: ait.id, colorConfig: cfg });
            applyOverrideLocally(ait.id, (ra && ra.override) || { colorConfig: cfg });
          } else {
            var rb = await postJSON('/api/save-ai-color', { id: ait.id, restoreOriginal: true });
            applyOverrideLocally(ait.id, (rb && rb.override) || {});
            if (state.overrides[ait.id]) delete state.overrides[ait.id].colorConfig;
          }
          ait._cacheBust = Date.now();
          patchCardInGrid(ait);
          ok++;
        } catch (err) { fail++; }
      }
    }

    if (drawerState.open && drawerState.id && state.index[drawerState.id]) {
      fillDrawer(state.index[drawerState.id]);
    }
    return { ok: ok, fail: fail };
  }

  async function performUndo() {
    if (historyState.busy || !historyState.undoStack.length) return;
    var action = historyState.undoStack.pop();
    historyState.busy = true;
    syncUndoRedoUI();
    try {
      var res = await executeHistoryAction(action, true);
      historyState.redoStack.push(action);
      toast('已撤回：' + action.label + (res.fail ? '（部分失败）' : ''), res.fail ? 'error' : 'info');
    } finally {
      historyState.busy = false;
      syncUndoRedoUI();
    }
  }

  async function performRedo() {
    if (historyState.busy || !historyState.redoStack.length) return;
    var action = historyState.redoStack.pop();
    historyState.busy = true;
    syncUndoRedoUI();
    try {
      var res = await executeHistoryAction(action, false);
      historyState.undoStack.push(action);
      toast('已恢复：' + action.label + (res.fail ? '（部分失败）' : ''), res.fail ? 'error' : 'success');
    } finally {
      historyState.busy = false;
      syncUndoRedoUI();
    }
  }

  function syncStarButton(id) {
    if (drawerState.id !== id) return;
    var on = isStarred(id);
    var btn = $('actStar');
    btn.classList.toggle('is-on', on);
    btn.textContent = on ? '已收藏 ✓' : '收藏';
    btn.title = on ? '取消收藏' : '添加收藏';
  }

  /* ---------------- 预览：底色 / 着色 / 缩放 ---------------- */
  function applyTint(tint) {
    if (!TINT_CLASSES.hasOwnProperty(tint)) tint = 'none';
    ui.tint = tint;
    var img = $('stageImg');
    Object.keys(TINT_CLASSES).forEach(function (k) {
      if (TINT_CLASSES[k]) img.classList.remove(TINT_CLASSES[k]);
    });
    if (TINT_CLASSES[tint]) img.classList.add(TINT_CLASSES[tint]);
    qsa('#tintSwitch .seg').forEach(function (b) { b.classList.toggle('is-active', b.dataset.tint === tint); });
  }

  var panState = { x: 0, y: 0, dragging: false, sx: 0, sy: 0, ox: 0, oy: 0 };
  var lbState = { open: false, zoom: 1, x: 0, y: 0, bg: 'checker', tint: 'none', dragging: false, sx: 0, sy: 0, ox: 0, oy: 0 };

  function applyZoom() {
    var img = $('stageImg');
    if (!img || img.hidden) { $('zoomValue').textContent = Math.round(ui.zoom * 100) + '%'; return; }
    if (ui.zoom === 1 && panState.x === 0 && panState.y === 0) {
      img.style.transform = '';
    } else {
      img.style.transform = 'translate(' + panState.x + 'px, ' + panState.y + 'px) scale(' + ui.zoom + ')';
    }
    $('zoomValue').textContent = Math.round(ui.zoom * 100) + '%';
  }

  function setZoom(z) {
    ui.zoom = clamp(Math.round(z * 100) / 100, 0.25, 10);
    if (ui.zoom <= 1) { panState.x = 0; panState.y = 0; }
    applyZoom();
  }

  function resetZoom() {
    ui.zoom = 1;
    panState.x = 0;
    panState.y = 0;
    applyZoom();
  }

  /* ---------------- 全屏放大灯箱 ---------------- */
  function applyLightboxTransform() {
    var img = $('lbImg');
    if (!img) return;
    img.style.transform = (lbState.zoom === 1 && lbState.x === 0 && lbState.y === 0)
      ? ''
      : 'translate(' + lbState.x + 'px, ' + lbState.y + 'px) scale(' + lbState.zoom + ')';
    if ($('lbZoomValue')) $('lbZoomValue').textContent = Math.round(lbState.zoom * 100) + '%';
  }

  function applyLightboxBg(bg) {
    lbState.bg = bg || 'checker';
    var st = $('lbStage');
    if (!st) return;
    Object.keys(STAGE_CLASSES).forEach(function (k) {
      st.classList.toggle(STAGE_CLASSES[k], k === lbState.bg);
    });
    qsa('#lbBgSwitch .seg').forEach(function (b) { b.classList.toggle('is-active', b.dataset.lbbg === lbState.bg); });
  }

  function applyLightboxTint(tint) {
    lbState.tint = TINT_CLASSES.hasOwnProperty(tint) ? tint : 'none';
    var img = $('lbImg');
    if (!img) return;
    Object.keys(TINT_CLASSES).forEach(function (k) {
      if (TINT_CLASSES[k]) img.classList.remove(TINT_CLASSES[k]);
    });
    if (TINT_CLASSES[lbState.tint]) img.classList.add(TINT_CLASSES[lbState.tint]);
    qsa('#lbTintSwitch .seg').forEach(function (b) { b.classList.toggle('is-active', b.dataset.lbtint === lbState.tint); });
  }

  function openLightbox() {
    var item = drawerState.id ? state.index[drawerState.id] : null;
    var hdUrl = (colorState.blobUrl && item && colorState.itemId === item.id)
      ? colorState.blobUrl
      : (item ? previewUrl(item, true) : null);
    if (!item || !hdUrl) return;
    var lb = $('lightbox');
    if (!lb) return;
    lbState.open = true;
    lbState.zoom = 1;
    lbState.x = 0;
    lbState.y = 0;
    $('lightboxTitle').textContent = item.fileName || item.name;
    var img = $('lbImg');
    img.src = hdUrl;
    img.alt = item.name || '';
    applyLightboxBg(ui.stageBg);
    applyLightboxTint(ui.tint);
    applyLightboxTransform();
    lb.hidden = false;
  }

  function closeLightbox() {
    var lb = $('lightbox');
    if (!lb || lb.hidden) return;
    lbState.open = false;
    lb.hidden = true;
  }

  /* ---------------- AI PDF 预览 ---------------- */
  function showPdf() {
    var item = state.index[drawerState.id];
    if (!item || item.ext !== 'ai') return;
    var frame = $('stagePdf');
    drawerState.pdfOpen = true;
    $('stageImg').hidden = true;
    $('stagePlaceholder').hidden = true;
    frame.hidden = false;
    frame.src = assetUrl(item, '?as_pdf=1');
    $('stageClose').hidden = false;
    $('pdfToggleText').textContent = '重新加载 PDF';
    toast('正在尝试 PDF 内嵌预览（部分 AI 文件为私有格式，无法显示时请下载后查看）');
  }

  function hidePdf() {
    drawerState.pdfOpen = false;
    var frame = $('stagePdf');
    frame.hidden = true;
    frame.removeAttribute('src');
    $('stageClose').hidden = true;
    var item = drawerState.id ? state.index[drawerState.id] : null;
    if (item) {
      $('stageImg').hidden = item.ext !== 'svg';
      $('stagePlaceholder').hidden = item.ext === 'svg';
    }
    $('pdfToggleText').textContent = '尝试 PDF 预览';
  }

  /* ---------------- 导出菜单 ---------------- */
  function closeExportMenu() {
    $('exportMenu').hidden = true;
  }

  /* ---------------- 操作：复制 / PNG / reveal ---------------- */
  async function copySvg() {
    var item = state.index[drawerState.id];
    if (!item || item.ext !== 'svg') return;
    try {
      var text = await fetchSvgText(item);
      await copyText(text);
      toast('SVG 代码已复制到剪贴板（' + fmtSize(text.length) + ' 文本）', 'success');
    } catch (err) {
      toast('复制失败：' + (err && err.message ? err.message : '未知错误'), 'error');
    }
  }

  function parseSvgLength(value) {
    if (value == null) return NaN;
    var s = String(value).trim();
    if (!s) return NaN;
    if (/%$/.test(s)) return NaN;
    var m = s.match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z]*)$/i);
    if (!m) return NaN;
    var n = parseFloat(m[1]);
    if (!isFinite(n) || n <= 0) return NaN;
    var unit = (m[2] || '').toLowerCase();
    var factor = { '': 1, px: 1, pt: 4 / 3, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96, em: 16, ex: 8 }[unit];
    return factor ? n * factor : NaN;
  }

  function rasterize(svgText, size) {
    return new Promise(function (resolve, reject) {
      var doc;
      try {
        doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
      } catch (e) {
        reject(new Error('SVG 解析失败'));
        return;
      }
      if (doc.getElementsByTagName('parsererror').length) {
        reject(new Error('SVG 语法错误'));
        return;
      }
      var root = doc.documentElement;
      if (!root || root.nodeName.toLowerCase() !== 'svg') {
        reject(new Error('不是有效的 SVG 文件'));
        return;
      }

      var w = parseSvgLength(root.getAttribute('width'));
      var h = parseSvgLength(root.getAttribute('height'));
      var vb = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(parseFloat);
      var hasVb = vb.length === 4 && vb.every(function (v) { return isFinite(v); }) && vb[2] > 0 && vb[3] > 0;
      if (!(w > 0) || !(h > 0)) {
        if (hasVb) { w = vb[2]; h = vb[3]; } else { w = size; h = size; }
      }
      if (hasVb && (!root.getAttribute('viewBox'))) {
        root.setAttribute('viewBox', vb.join(' '));
      }

      var maxSide = Math.max(w, h);
      var k = size / maxSide;
      var outW = Math.max(1, Math.round(w * k));
      var outH = Math.max(1, Math.round(h * k));

      var clone = root.cloneNode(true);
      clone.setAttribute('width', String(outW));
      clone.setAttribute('height', String(outH));
      if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      if (!clone.getAttribute('xmlns:xlink')) clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
      var serialized = new XMLSerializer().serializeToString(clone);

      var blob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.decoding = 'async';
      img.onload = function () {
        try {
          var canvas = document.createElement('canvas');
          canvas.width = outW;
          canvas.height = outH;
          var ctx = canvas.getContext('2d');
          ctx.clearRect(0, 0, outW, outH);
          ctx.drawImage(img, 0, 0, outW, outH);
          URL.revokeObjectURL(url);
          canvas.toBlob(function (out) {
            if (out) resolve({ blob: out, width: outW, height: outH });
            else reject(new Error('PNG 编码失败'));
          }, 'image/png');
        } catch (e) {
          URL.revokeObjectURL(url);
          reject(e);
        }
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('SVG 无法渲染（可能引用了外部资源或含无效脚本）'));
      };
      img.src = url;
    });
  }

  function triggerDownload(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(url);
      if (a.parentNode) a.parentNode.removeChild(a);
    }, 1500);
  }

  async function exportPng(px) {
    var item = state.index[drawerState.id];
    if (!item || item.ext !== 'svg') return;
    var btn = $('actPng');
    btn.disabled = true;
    closeExportMenu();
    toast('正在渲染 ' + px + 'px PNG…');
    try {
      var text = await fetchSvgText(item);
      var result = await rasterize(text, px);
      var base = (item.name || 'vector').replace(/[\\/:*?"<>|]+/g, '_');
      triggerDownload(result.blob, base + '_' + px + 'px.png');
      toast('PNG 已导出：' + result.width + ' × ' + result.height + ' 透明底', 'success');
    } catch (err) {
      toast('PNG 导出失败：' + (err && err.message ? err.message : '未知错误'), 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async function reveal(payload) {
    try {
      await postJSON('/api/reveal', payload);
      toast('已在资源管理器中定位：' + (payload.relPath || payload.absPath), 'success');
    } catch (err) {
      toast('打开位置失败：' + err.message, 'error');
    }
  }

  /* ================================================================
   * 事件绑定
   * ================================================================ */
  function bindEvents() {
    // 搜索
    var search = $('searchInput');
    var applySearch = debounce(function () {
      state.query = search.value.trim().toLowerCase();
      resetAndRender();
    }, 160);
    search.addEventListener('input', applySearch);
    search.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (search.value) {
          search.value = '';
          state.query = '';
          resetAndRender();
        } else {
          search.blur();
        }
      } else if (e.key === 'Enter') {
        state.query = search.value.trim().toLowerCase();
        resetAndRender();
      }
    });

    // 侧栏视图
    qsa('#nav .nav-item').forEach(function (b) {
      b.addEventListener('click', function () { setView(b.dataset.view); });
    });

    // 分类（事件委托）
    $('categoryList').addEventListener('click', function (e) {
      var btn = e.target.closest('.cat-item');
      if (!btn) return;
      setCategory(btn.dataset.category);
      closeSidebarOnMobile();
    });
    $('resetCategory').addEventListener('click', function () { setCategory('all'); });

    // 格式
    qsa('#extPills .pill').forEach(function (b) {
      b.addEventListener('click', function () { setExt(b.dataset.ext); });
    });

    // 来源
    $('sourceSelect').addEventListener('change', function () {
      setSource(this.value);
    });

    // 预览底色
    qsa('#bgSwitch .seg').forEach(function (b) {
      b.addEventListener('click', function () { setBg(b.dataset.bg); });
    });

    // 排序
    $('sortSelect').addEventListener('change', function () { setSort(this.value); });
    $('sortDir').addEventListener('click', toggleSortDir);

    // 密度
    qsa('#densitySwitch .seg').forEach(function (b) {
      b.addEventListener('click', function () { setDensity(b.dataset.density); });
    });

    // 清除筛选
    $('clearFilters').addEventListener('click', clearFilters);
    $('emptyReset').addEventListener('click', clearFilters);
    $('retryBtn').addEventListener('click', loadCatalog);

    // 分页
    $('loadMore').addEventListener('click', function () {
      var list = currentList();
      state.shown = Math.min(list.length, Math.max(PAGE_SIZE, state.shown) + PAGE_SIZE);
      var frag = document.createDocumentFragment();
      var from = Math.max(PAGE_SIZE, state.shown - PAGE_SIZE);
      var to = state.shown;
      for (var i = from; i < to; i++) frag.appendChild(buildCard(list[i], i));
      gridEl.appendChild(frag);
      renderPager(list);
    });
    $('prevPage').addEventListener('click', function () {
      var list = currentList();
      var page = Math.ceil(Math.max(PAGE_SIZE, state.shown) / PAGE_SIZE);
      goToPage(page - 1);
    });
    $('nextPage').addEventListener('click', function () {
      var list = currentList();
      var page = Math.ceil(Math.max(PAGE_SIZE, state.shown) / PAGE_SIZE);
      goToPage(page + 1);
    });
    $('pageInput').addEventListener('change', function () {
      var list = currentList();
      var pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
      var v = parseInt(this.value, 10);
      goToPage(isFinite(v) ? clamp(v, 1, pages) : 1);
    });
    $('pageInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); this.blur(); }
    });

    // 侧栏折叠
    $('menuBtn').addEventListener('click', openSidebar);
    $('sidebarClose').addEventListener('click', closeSidebar);
    $('scrim').addEventListener('click', closeSidebar);

    // 抽屉关闭
    $('drawerClose').addEventListener('click', function () { closeDrawer(); });
    $('drawerBackdrop').addEventListener('click', function () { closeDrawer(); });

    // 抽屉预览控制
    qsa('#stageBgSwitch .seg').forEach(function (b) {
      b.addEventListener('click', function () {
        ui.stageBg = b.dataset.stagebg;
        storeSet(LS_KEYS.stageBg, ui.stageBg);
        applyStageBg();
      });
    });
    qsa('#tintSwitch .seg').forEach(function (b) {
      b.addEventListener('click', function () { applyTint(b.dataset.tint); });
    });
    $('zoomIn').addEventListener('click', function () { setZoom(ui.zoom + 0.25); });
    $('zoomOut').addEventListener('click', function () { setZoom(ui.zoom - 0.25); });
    $('zoomFit').addEventListener('click', resetZoom);
    $('stageInner').addEventListener('wheel', function (e) {
      if (!e.ctrlKey) return;
      e.preventDefault();
      setZoom(ui.zoom + (e.deltaY < 0 ? 0.15 : -0.15));
    }, { passive: false });

    // AI PDF
    $('pdfToggle').addEventListener('click', function () {
      if (drawerState.pdfOpen) hidePdf(); else showPdf();
    });
    $('stageClose').addEventListener('click', hidePdf);

    // 操作
    $('actStar').addEventListener('click', function () { toggleStar(drawerState.id); });
    $('actCopy').addEventListener('click', copySvg);
    $('actPng').addEventListener('click', function (e) {
      e.stopPropagation();
      var menu = $('exportMenu');
      menu.hidden = !menu.hidden;
    });
    qsa('#exportMenu button').forEach(function (b) {
      b.addEventListener('click', function () { exportPng(parseInt(b.dataset.px, 10)); });
    });
    document.addEventListener('click', function (e) {
      if (!e.target.closest || !e.target.closest('.export-wrap')) closeExportMenu();
    });
    $('actRevealWorkspace').addEventListener('click', function () {
      var item = state.index[drawerState.id];
      if (item) reveal({ relPath: item.trashed ? item.trashPath : item.relPath });
    });
    $('actRevealSource').addEventListener('click', function () {
      var item = state.index[drawerState.id];
      if (item && item.sourcePath) reveal({ absPath: item.sourcePath });
    });
    if ($('actTrash')) {
      $('actTrash').addEventListener('click', function () {
        var item = state.index[drawerState.id];
        if (!item) return;
        if (item.trashed) restoreFromTrash(item.id);
        else moveToTrash(item.id);
      });
    }
    if ($('restoreAllTrash')) {
      $('restoreAllTrash').addEventListener('click', restoreAllFromTrash);
    }

    // 亮色 / 暗色主题切换
    function applyTheme(theme) {
      var mode = theme === 'light' ? 'light' : 'dark';
      document.documentElement.dataset.theme = mode;
      var label = $('themeToggleLabel');
      if (label) label.textContent = mode === 'light' ? '暗色' : '亮色';
      var meta = $('metaThemeColor');
      if (meta) meta.setAttribute('content', mode === 'light' ? '#ECEFF4' : '#0D0F13');
      try { localStorage.setItem('prts_theme', mode); } catch (e) {}
    }
    applyTheme(document.documentElement.dataset.theme || 'dark');
    if ($('themeToggle')) {
      $('themeToggle').addEventListener('click', function () {
        var cur = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
        applyTheme(cur === 'light' ? 'dark' : 'light');
      });
    }

    // 详情画布：滚轮缩放 / 拖拽平移 / 双击放大 / 全屏灯箱
    var stageInner = $('stageInner');
    if (stageInner) {
      stageInner.addEventListener('wheel', function (e) {
        if ($('stageImg').hidden) return;
        e.preventDefault();
        var factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
        setZoom(ui.zoom * factor);
      }, { passive: false });

      stageInner.addEventListener('dblclick', function () {
        if ($('stageImg').hidden) return;
        if (ui.zoom > 1.05) resetZoom();
        else setZoom(2.5);
      });

      stageInner.addEventListener('pointerdown', function (e) {
        if ($('stageImg').hidden || e.button !== 0) return;
        panState.dragging = true;
        panState.sx = e.clientX;
        panState.sy = e.clientY;
        panState.ox = panState.x;
        panState.oy = panState.y;
        stageInner.classList.add('is-dragging');
        if (stageInner.setPointerCapture) stageInner.setPointerCapture(e.pointerId);
      });
      stageInner.addEventListener('pointermove', function (e) {
        if (!panState.dragging) return;
        panState.x = panState.ox + (e.clientX - panState.sx);
        panState.y = panState.oy + (e.clientY - panState.sy);
        applyZoom();
      });
      var endStageDrag = function () {
        if (!panState.dragging) return;
        panState.dragging = false;
        stageInner.classList.remove('is-dragging');
      };
      stageInner.addEventListener('pointerup', endStageDrag);
      stageInner.addEventListener('pointercancel', endStageDrag);
    }

    if ($('stageExpand')) $('stageExpand').addEventListener('click', openLightbox);
    if ($('zoomFullscreen')) $('zoomFullscreen').addEventListener('click', openLightbox);
    if ($('lbClose')) $('lbClose').addEventListener('click', closeLightbox);
    if ($('lbZoomIn')) $('lbZoomIn').addEventListener('click', function () {
      lbState.zoom = clamp(Math.round(lbState.zoom * 1.25 * 100) / 100, 0.25, 16);
      applyLightboxTransform();
    });
    if ($('lbZoomOut')) $('lbZoomOut').addEventListener('click', function () {
      lbState.zoom = clamp(Math.round((lbState.zoom / 1.25) * 100) / 100, 0.25, 16);
      if (lbState.zoom <= 1) { lbState.x = 0; lbState.y = 0; }
      applyLightboxTransform();
    });
    if ($('lbZoomReset')) $('lbZoomReset').addEventListener('click', function () {
      lbState.zoom = 1; lbState.x = 0; lbState.y = 0;
      applyLightboxTransform();
    });
    qsa('#lbBgSwitch .seg').forEach(function (b) {
      b.addEventListener('click', function () { applyLightboxBg(b.dataset.lbbg); });
    });
    qsa('#lbTintSwitch .seg').forEach(function (b) {
      b.addEventListener('click', function () { applyLightboxTint(b.dataset.lbtint); });
    });

    var lbStage = $('lbStage');
    if (lbStage) {
      lbStage.addEventListener('wheel', function (e) {
        e.preventDefault();
        var factor = e.deltaY < 0 ? 1.2 : 1 / 1.2;
        lbState.zoom = clamp(Math.round(lbState.zoom * factor * 100) / 100, 0.25, 16);
        if (lbState.zoom <= 1) { lbState.x = 0; lbState.y = 0; }
        applyLightboxTransform();
      }, { passive: false });

      lbStage.addEventListener('dblclick', function () {
        if (lbState.zoom > 1.05) { lbState.zoom = 1; lbState.x = 0; lbState.y = 0; }
        else { lbState.zoom = 2.5; }
        applyLightboxTransform();
      });

      lbStage.addEventListener('pointerdown', function (e) {
        if (e.button !== 0) return;
        lbState.dragging = true;
        lbState.sx = e.clientX;
        lbState.sy = e.clientY;
        lbState.ox = lbState.x;
        lbState.oy = lbState.y;
        lbStage.classList.add('is-dragging');
        if (lbStage.setPointerCapture) lbStage.setPointerCapture(e.pointerId);
      });
      lbStage.addEventListener('pointermove', function (e) {
        if (!lbState.dragging) return;
        lbState.x = lbState.ox + (e.clientX - lbState.sx);
        lbState.y = lbState.oy + (e.clientY - lbState.sy);
        applyLightboxTransform();
      });
      var endLbDrag = function () {
        if (!lbState.dragging) return;
        lbState.dragging = false;
        lbStage.classList.remove('is-dragging');
      };
      lbStage.addEventListener('pointerup', endLbDrag);
      lbStage.addEventListener('pointercancel', endLbDrag);
    }

    if ($('btnConvertAiToSvg')) {
      $('btnConvertAiToSvg').addEventListener('click', convertCurrentAiToSvg);
    }

    // 多选与批量操作事件
    if ($('batchToggle')) {
      $('batchToggle').addEventListener('click', function () {
        if (batchState.active || batchState.selected.size > 0) {
          clearBatchSelection(true);
        } else {
          batchState.active = true;
          syncBatchUI();
          toast('已开启多选模式：点击卡片选中，Shift+点击可范围连选', 'info');
        }
      });
    }
    if ($('batchSelectVisible')) $('batchSelectVisible').addEventListener('click', selectAllVisibleCards);
    if ($('batchClear')) $('batchClear').addEventListener('click', function () { clearBatchSelection(true); });
    if ($('batchMoveCat')) $('batchMoveCat').addEventListener('click', runBatchMoveCategory);
    if ($('batchOpenCenter')) {
      $('batchOpenCenter').addEventListener('click', function () {
        openCenterCanvasModal(getSelectedItems());
      });
    }
    if ($('actCenterCanvas')) {
      $('actCenterCanvas').addEventListener('click', function () {
        var item = state.index[drawerState.id];
        if (item) openCenterCanvasModal([item]);
      });
    }

    // 撤回 / 恢复按钮
    if ($('btnUndo')) $('btnUndo').addEventListener('click', performUndo);
    if ($('btnRedo')) $('btnRedo').addEventListener('click', performRedo);
    syncUndoRedoUI();

    // 版权与致谢弹窗
    function openCreditsModal() {
      var listEl = $('creditsAuthorList');
      if (listEl) {
        var authorMap = {};
        state.items.forEach(function (it) {
          if (it.trashed || !it.author) return;
          if (!authorMap[it.author]) authorMap[it.author] = { count: 0, url: it.sourceUrl || '' };
          authorMap[it.author].count++;
          if (!authorMap[it.author].url && it.sourceUrl) authorMap[it.author].url = it.sourceUrl;
        });
        var names = Object.keys(authorMap).sort();
        listEl.textContent = '';
        if (!names.length) {
          var emptyRow = document.createElement('div');
          emptyRow.textContent = '暂未填写独立署名作者（可在任意素材详情抽屉中编辑“作者 / 重绘署名”）。';
          listEl.appendChild(emptyRow);
        } else {
          names.forEach(function (name) {
            var row = document.createElement('div');
            row.className = 'upload-file-row';
            var left = document.createElement('span');
            left.textContent = name + (authorMap[name].url ? ' (' + authorMap[name].url + ')' : '');
            var right = document.createElement('span');
            right.textContent = authorMap[name].count + ' 项';
            row.appendChild(left);
            row.appendChild(right);
            listEl.appendChild(row);
          });
        }
      }
      if ($('creditsModal')) $('creditsModal').hidden = false;
    }
    if ($('openCreditsBtn')) $('openCreditsBtn').addEventListener('click', openCreditsModal);
    if ($('addCategoryBtn')) $('addCategoryBtn').addEventListener('click', createNewCategoryPrompt);
    if ($('creditsClose')) $('creditsClose').addEventListener('click', function () { $('creditsModal').hidden = true; });
    if ($('creditsOk')) $('creditsOk').addEventListener('click', function () { $('creditsModal').hidden = true; });
    if ($('editAuthorInput')) $('editAuthorInput').addEventListener('input', updateFileMetaDirtyUI);
    if ($('editDescriptionInput')) $('editDescriptionInput').addEventListener('input', updateFileMetaDirtyUI);
    if ($('editLicenseInput')) $('editLicenseInput').addEventListener('input', updateFileMetaDirtyUI);
    if ($('editSourceUrlInput')) $('editSourceUrlInput').addEventListener('input', updateFileMetaDirtyUI);

    // 上传弹窗事件（在线模式直达 GitHub 投稿表单）
    if ($('openUploadBtn')) {
      $('openUploadBtn').addEventListener('click', function () {
        if (state.readOnly) {
          window.open('https://github.com/CuilbNacl/PRTS-Vector-Vault/issues/new?template=submit-vector.yml', '_blank', 'noopener');
          return;
        }
        openUploadModal();
      });
    }
    if ($('uploadClose')) $('uploadClose').addEventListener('click', function () { $('uploadModal').hidden = true; });
    if ($('uploadCancel')) $('uploadCancel').addEventListener('click', function () { $('uploadModal').hidden = true; });
    if ($('uploadSubmit')) $('uploadSubmit').addEventListener('click', submitUploadFiles);
    if ($('uploadCatSelect')) {
      $('uploadCatSelect').addEventListener('change', function () {
        var isNew = $('uploadCatSelect').value === '__new__';
        if ($('uploadNewCatRow')) $('uploadNewCatRow').hidden = !isNew;
        if (isNew && $('uploadNewCatInput')) $('uploadNewCatInput').focus();
      });
    }
    var dz = $('uploadDropzone');
    var fi = $('uploadFileInput');
    if (dz && fi) {
      dz.addEventListener('click', function () { fi.click(); });
      fi.addEventListener('change', function () { setUploadFiles(fi.files); });
      dz.addEventListener('dragover', function (e) { e.preventDefault(); dz.classList.add('is-dragover'); });
      dz.addEventListener('dragleave', function () { dz.classList.remove('is-dragover'); });
      dz.addEventListener('drop', function (e) {
        e.preventDefault();
        dz.classList.remove('is-dragover');
        if (e.dataTransfer && e.dataTransfer.files) setUploadFiles(e.dataTransfer.files);
      });
    }

    // 统一画布居中弹窗事件
    if ($('centerCanvasClose')) $('centerCanvasClose').addEventListener('click', function () { $('centerCanvasModal').hidden = true; });
    if ($('centerCanvasCancel')) $('centerCanvasCancel').addEventListener('click', function () { $('centerCanvasModal').hidden = true; });
    if ($('centerCanvasApply')) $('centerCanvasApply').addEventListener('click', applyCenterCanvas);
    qsa('#ccSizePresets .seg').forEach(function (b) {
      b.addEventListener('click', function () {
        var sz = b.dataset.ccsize || '1024';
        qsa('#ccSizePresets .seg').forEach(function (x) { x.classList.toggle('is-active', x === b); });
        if ($('ccWidth')) $('ccWidth').value = sz;
        if ($('ccHeight')) $('ccHeight').value = sz;
      });
    });
    if ($('ccPadRange')) {
      $('ccPadRange').addEventListener('input', function () {
        if ($('ccPadVal')) $('ccPadVal').textContent = $('ccPadRange').value + '%';
      });
    }
    if ($('batchConvertAi')) $('batchConvertAi').addEventListener('click', runBatchConvertAi);
    if ($('batchTrashBtn')) $('batchTrashBtn').addEventListener('click', runBatchTrashOrRestore);

    // 批量重命名弹窗
    if ($('batchOpenRename')) {
      $('batchOpenRename').addEventListener('click', function () { $('batchRenameModal').hidden = false; });
    }
    if ($('batchRenameClose')) $('batchRenameClose').addEventListener('click', function () { $('batchRenameModal').hidden = true; });
    if ($('batchRenameCancel')) $('batchRenameCancel').addEventListener('click', function () { $('batchRenameModal').hidden = true; });
    if ($('batchRenameApply')) $('batchRenameApply').addEventListener('click', runBatchRename);
    qsa('#batchRenameMode .seg').forEach(function (b) {
      b.addEventListener('click', function () {
        batchState.renameMode = b.dataset.rmode || 'affix';
        qsa('#batchRenameMode .seg').forEach(function (x) { x.classList.toggle('is-active', x === b); });
        $('rmAffixPanel').hidden = batchState.renameMode !== 'affix';
        $('rmReplacePanel').hidden = batchState.renameMode !== 'replace';
        $('rmSeqPanel').hidden = batchState.renameMode !== 'seq';
      });
    });

    // 批量修改署名与简介弹窗
    function openBatchCreditsModal() {
      var targets = getSelectedItems().filter(function (it) { return !it.trashed; });
      if (!targets.length) return;
      if ($('batchCreditsTitle')) {
        $('batchCreditsTitle').textContent = '批量修改署名作者与简介（已选 ' + targets.length + ' 项）';
      }
      if ($('bcAuthorInput')) $('bcAuthorInput').value = '';
      if ($('bcDescInput')) $('bcDescInput').value = '';
      if ($('bcLicenseInput')) $('bcLicenseInput').value = '';
      if ($('bcSourceUrlInput')) $('bcSourceUrlInput').value = '';
      if ($('bcAllowClear')) $('bcAllowClear').checked = false;
      $('batchCreditsModal').hidden = false;
      if ($('bcAuthorInput')) $('bcAuthorInput').focus();
    }

    async function runBatchCredits() {
      if (batchState.busy) return;
      var targets = getSelectedItems().filter(function (it) { return !it.trashed; });
      if (!targets.length) return;

      var allowClear = !!($('bcAllowClear') && $('bcAllowClear').checked);
      var rawAuthor = ($('bcAuthorInput') ? $('bcAuthorInput').value : '').trim();
      var rawDesc = ($('bcDescInput') ? $('bcDescInput').value : '').trim();
      var rawLicense = ($('bcLicenseInput') ? $('bcLicenseInput').value : '').trim();
      var rawUrl = ($('bcSourceUrlInput') ? $('bcSourceUrlInput').value : '').trim();

      var fields = {};
      if (allowClear || rawAuthor) fields.author = rawAuthor;
      if (allowClear || rawDesc) fields.description = rawDesc;
      if (allowClear || rawLicense) fields.license = rawLicense;
      if (allowClear || rawUrl) fields.sourceUrl = rawUrl;

      if (!Object.keys(fields).length) {
        toast('请至少填写一项要修改的内容（或勾选“允许清空覆盖”）', 'error');
        return;
      }

      batchState.busy = true;
      var btn = $('batchCreditsApply');
      var prevText = btn ? btn.textContent : '';
      if (btn) {
        btn.disabled = true;
        btn.textContent = '保存中…';
      }
      var beforeMap = {};
      targets.forEach(function (it) {
        beforeMap[it.id] = {
          author: it.author || '',
          description: it.description || '',
          license: it.license || '',
          sourceUrl: it.sourceUrl || ''
        };
      });

      try {
        var res = await postJSON('/api/batch-update-meta', {
          ids: targets.map(function (it) { return it.id; }),
          fields: fields
        });
        var updatedList = (res && Array.isArray(res.items)) ? res.items : [];
        var histEntries = [];
        updatedList.forEach(function (updated) {
          var it = state.index[updated.id];
          if (!it) return;
          it.author = updated.author || '';
          it.description = updated.description || '';
          it.license = updated.license || '';
          it.sourceUrl = updated.sourceUrl || '';
          normalizeItem(it);
          histEntries.push({
            id: it.id,
            before: beforeMap[it.id],
            after: {
              author: it.author,
              description: it.description,
              license: it.license,
              sourceUrl: it.sourceUrl
            }
          });
        });
        if (histEntries.length) {
          pushHistory({
            type: 'batch-meta',
            label: '批量修改署名/简介 (' + histEntries.length + ' 项)',
            entries: histEntries
          });
        }
        $('batchCreditsModal').hidden = true;
        state.snapshot = null;
        renderSources();
        if (state.source !== 'all' || state.query) render();
        if (drawerState.open && drawerState.id && state.index[drawerState.id]) {
          fillDrawer(state.index[drawerState.id]);
        }
        clearBatchSelection(false);
        toast('已批量更新 ' + updatedList.length + ' 个素材的署名与简介', 'success');
      } catch (err) {
        toast('批量修改失败：' + err.message, 'error');
      } finally {
        batchState.busy = false;
        if (btn) {
          btn.disabled = false;
          btn.textContent = prevText;
        }
      }
    }

    if ($('batchOpenCredits')) $('batchOpenCredits').addEventListener('click', openBatchCreditsModal);
    if ($('batchCreditsClose')) $('batchCreditsClose').addEventListener('click', function () { $('batchCreditsModal').hidden = true; });
    if ($('batchCreditsCancel')) $('batchCreditsCancel').addEventListener('click', function () { $('batchCreditsModal').hidden = true; });
    if ($('batchCreditsApply')) $('batchCreditsApply').addEventListener('click', runBatchCredits);

    // 批量改色弹窗
    if ($('batchOpenColor')) {
      $('batchOpenColor').addEventListener('click', function () { $('batchColorModal').hidden = false; });
    }
    if ($('batchColorClose')) $('batchColorClose').addEventListener('click', function () { $('batchColorModal').hidden = true; });
    if ($('batchColorCancel')) $('batchColorCancel').addEventListener('click', function () { $('batchColorModal').hidden = true; });
    if ($('batchColorApply')) $('batchColorApply').addEventListener('click', runBatchColor);
    qsa('#batchColorMode .seg').forEach(function (b) {
      b.addEventListener('click', function () {
        batchState.colorMode = b.dataset.bcmode || 'solid';
        qsa('#batchColorMode .seg').forEach(function (x) { x.classList.toggle('is-active', x === b); });
        $('bcSolidPanel').hidden = batchState.colorMode !== 'solid';
        $('bcGradPanel').hidden = batchState.colorMode !== 'gradient';
      });
    });
    if ($('bcSolidPicker') && $('bcSolidHex')) {
      $('bcSolidPicker').addEventListener('input', function () { $('bcSolidHex').value = $('bcSolidPicker').value.toUpperCase(); });
      $('bcSolidHex').addEventListener('input', function () {
        var v = $('bcSolidHex').value.trim();
        if (/^#[0-9a-fA-F]{6}$/.test(v)) $('bcSolidPicker').value = v.toUpperCase();
      });
    }
    qsa('#bcSwatches .swatch').forEach(function (sw) {
      sw.addEventListener('click', function () {
        var c = sw.dataset.color;
        if (!c) return;
        $('bcSolidPicker').value = c;
        $('bcSolidHex').value = c.toUpperCase();
      });
    });
    if ($('bcGradAngle')) {
      $('bcGradAngle').addEventListener('input', function () {
        $('bcGradAngleVal').textContent = $('bcGradAngle').value + '°';
      });
    }
    if ($('keepAiAfterConvert')) {
      try {
        var savedKeep = localStorage.getItem('prts_keep_ai_after_convert');
        if (savedKeep === '0') $('keepAiAfterConvert').checked = false;
      } catch (e) {}
      $('keepAiAfterConvert').addEventListener('change', function () {
        try { localStorage.setItem('prts_keep_ai_after_convert', $('keepAiAfterConvert').checked ? '1' : '0'); } catch (e) {}
      });
    }

    // SVG 颜色与渐变编辑器事件
    qsa('#colorModeSwitch .seg').forEach(function (b) {
      b.addEventListener('click', function () {
        colorState.mode = b.dataset.cmode || 'original';
        applyColorPreview();
      });
    });
    if ($('solidColorPicker') && $('solidColorHex')) {
      $('solidColorPicker').addEventListener('input', function () {
        colorState.solid = $('solidColorPicker').value.toUpperCase();
        $('solidColorHex').value = colorState.solid;
        if (colorState.mode !== 'solid') colorState.mode = 'solid';
        applyColorPreview();
      });
      $('solidColorHex').addEventListener('input', function () {
        var v = $('solidColorHex').value.trim();
        if (/^#[0-9a-fA-F]{6}$/.test(v)) {
          colorState.solid = v.toUpperCase();
          $('solidColorPicker').value = colorState.solid;
          if (colorState.mode !== 'solid') colorState.mode = 'solid';
          applyColorPreview();
        }
      });
    }
    qsa('#solidSwatches .swatch').forEach(function (sw) {
      sw.addEventListener('click', function () {
        var c = sw.dataset.color;
        if (!c) return;
        colorState.solid = c.toUpperCase();
        if ($('solidColorPicker')) $('solidColorPicker').value = colorState.solid;
        if ($('solidColorHex')) $('solidColorHex').value = colorState.solid;
        colorState.mode = 'solid';
        applyColorPreview();
      });
    });
    if ($('gradStartPicker')) {
      $('gradStartPicker').addEventListener('input', function () {
        colorState.gradStart = $('gradStartPicker').value.toUpperCase();
        colorState.mode = 'gradient';
        applyColorPreview();
      });
    }
    if ($('gradEndPicker')) {
      $('gradEndPicker').addEventListener('input', function () {
        colorState.gradEnd = $('gradEndPicker').value.toUpperCase();
        colorState.mode = 'gradient';
        applyColorPreview();
      });
    }
    if ($('gradAngleRange')) {
      $('gradAngleRange').addEventListener('input', function () {
        colorState.gradAngle = parseInt($('gradAngleRange').value, 10) || 0;
        if ($('gradAngleVal')) $('gradAngleVal').textContent = colorState.gradAngle + '°';
        colorState.mode = 'gradient';
        applyColorPreview();
      });
    }
    qsa('#gradPresets .grad-chip').forEach(function (chip) {
      chip.addEventListener('click', function () {
        colorState.gradStart = chip.dataset.start || '#F5B700';
        colorState.gradEnd = chip.dataset.end || '#F97316';
        colorState.gradAngle = parseInt(chip.dataset.angle, 10) || 135;
        if ($('gradStartPicker')) $('gradStartPicker').value = colorState.gradStart;
        if ($('gradEndPicker')) $('gradEndPicker').value = colorState.gradEnd;
        if ($('gradAngleRange')) $('gradAngleRange').value = String(colorState.gradAngle);
        if ($('gradAngleVal')) $('gradAngleVal').textContent = colorState.gradAngle + '°';
        colorState.mode = 'gradient';
        applyColorPreview();
      });
    });
    if ($('saveSvgColor')) $('saveSvgColor').addEventListener('click', saveSvgColorToFile);
    if ($('restoreSvgColor')) $('restoreSvgColor').addEventListener('click', restoreOriginalSvgColor);
    if ($('aiRemoveWhiteBg')) {
      $('aiRemoveWhiteBg').addEventListener('change', function () {
        colorState.removeWhiteBg = !!$('aiRemoveWhiteBg').checked;
        if (colorState.mode !== 'original') applyColorPreview();
      });
    }

    // 名称与分类（同步文件）
    var editNameInput = $('editNameInput');
    var editCatSelect = $('editCategorySelect');
    var editNewCatInput = $('editNewCategoryInput');
    if (editNameInput && editCatSelect) {
      editNameInput.addEventListener('input', updateFileMetaDirtyUI);
      editNameInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !$('saveFileMeta').disabled) {
          e.preventDefault();
          saveFileMeta();
        }
      });
      editCatSelect.addEventListener('change', function () {
        var isNew = editCatSelect.value === '__new__';
        $('newCategoryRow').hidden = !isNew;
        if (isNew) {
          editNewCatInput.focus();
        }
        updateFileMetaDirtyUI();
      });
      editNewCatInput.addEventListener('input', updateFileMetaDirtyUI);
      editNewCatInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !$('saveFileMeta').disabled) {
          e.preventDefault();
          saveFileMeta();
        }
      });
      $('saveFileMeta').addEventListener('click', saveFileMeta);
      $('resetFileMeta').addEventListener('click', function () {
        var item = state.index[drawerState.id];
        if (item) initFileMetaForm(item);
      });
    }

    // 标签 / 备注
    var tagInput = $('tagInput');
    tagInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
        e.preventDefault();
        if (tagInput.value.trim()) addTag(tagInput.value);
      } else if (e.key === 'Backspace' && !tagInput.value && drawerState.tags.length) {
        drawerState.tags.pop();
        markDirty();
        renderTagEditor(state.index[drawerState.id]);
      }
    });
    tagInput.addEventListener('blur', function () {
      if (tagInput.value.trim()) addTag(tagInput.value);
    });
    $('noteInput').addEventListener('input', updateDirtyUI);
    $('saveEdits').addEventListener('click', saveEdits);
    $('discardEdits').addEventListener('click', function () {
      var item = state.index[drawerState.id];
      if (!item) return;
      drawerState.tags = customTagsOf(item.id).slice();
      $('noteInput').value = typeof getOverride(item.id).note === 'string' ? getOverride(item.id).note : '';
      renderTagEditor(item);
      updateDirtyUI();
    });

    // 键盘
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('hashchange', function () {
      var id = parseHash().id;
      if (id && state.index[id] && drawerState.id !== id) openDrawer(id, false);
      else if (!id && drawerState.open) closeDrawer({ skipHash: true });
    });
  }

  function onKeyDown(e) {
    var tag = (e.target && e.target.tagName) || '';
    var typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable);

    if (!typing && (e.ctrlKey || e.metaKey)) {
      var k = (e.key || '').toLowerCase();
      if (k === 'z' && !e.shiftKey) {
        e.preventDefault();
        performUndo();
        return;
      }
      if (k === 'y' || (k === 'z' && e.shiftKey)) {
        e.preventDefault();
        performRedo();
        return;
      }
    }

    if (e.key === 'Escape') {
      if ($('uploadModal') && !$('uploadModal').hidden) {
        e.preventDefault();
        $('uploadModal').hidden = true;
        return;
      }
      if ($('centerCanvasModal') && !$('centerCanvasModal').hidden) {
        e.preventDefault();
        $('centerCanvasModal').hidden = true;
        return;
      }
      if ($('batchRenameModal') && !$('batchRenameModal').hidden) {
        e.preventDefault();
        $('batchRenameModal').hidden = true;
        return;
      }
      if ($('batchCreditsModal') && !$('batchCreditsModal').hidden) {
        e.preventDefault();
        $('batchCreditsModal').hidden = true;
        return;
      }
      if ($('creditsModal') && !$('creditsModal').hidden) {
        e.preventDefault();
        $('creditsModal').hidden = true;
        return;
      }
      if ($('batchColorModal') && !$('batchColorModal').hidden) {
        e.preventDefault();
        $('batchColorModal').hidden = true;
        return;
      }
      if (lbState.open) {
        e.preventDefault();
        closeLightbox();
        return;
      }
      // 输入框内的 Esc 由输入框自身处理（清空搜索 / 取消输入），其余边界在此统一收口
      if (drawerState.pdfOpen) {
        hidePdf();
        return;
      }
      if (!qs('#exportMenu').hidden) { closeExportMenu(); return; }
      if (drawerState.open) {
        e.preventDefault();
        closeDrawer();
        return;
      }
      if (document.body.classList.contains('sidebar-open')) closeSidebar();
      return;
    }

    if (typing) return;

    if (e.key === '/' || (e.key === 'k' && (e.ctrlKey || e.metaKey))) {
      if (drawerState.open) return;
      e.preventDefault();
      $('searchInput').focus();
      $('searchInput').select();
      return;
    }

    if (e.key === 'b' || e.key === 'B') {
      // 快速切换预览底色（跳过无效组合键）
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      setBg(ALT_BG[ui.bg] || 'checker');
      return;
    }

    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && drawerState.open && state.index[drawerState.id]) {
      var list = currentList();
      var idx = -1;
      for (var i = 0; i < list.length; i++) { if (list[i].id === drawerState.id) { idx = i; break; } }
      if (idx < 0) return;
      var nextIdx = e.key === 'ArrowRight' ? idx + 1 : idx - 1;
      if (nextIdx >= 0 && nextIdx < list.length) {
        e.preventDefault();
        if (nextIdx >= Math.max(PAGE_SIZE, state.shown)) state.shown = (Math.floor(nextIdx / PAGE_SIZE) + 1) * PAGE_SIZE;
        openDrawer(list[nextIdx].id);
      }
    }
  }

  function openSidebar() {
    $('sidebar').classList.add('is-open');
    $('scrim').hidden = false;
    document.body.classList.add('sidebar-open');
  }
  function closeSidebar() {
    $('sidebar').classList.remove('is-open');
    $('scrim').hidden = true;
    document.body.classList.remove('sidebar-open');
  }
  function closeSidebarOnMobile() {
    if (window.matchMedia && window.matchMedia('(max-width: 860px)').matches) closeSidebar();
  }

  /* ================================================================
   * 初始化
   * ================================================================ */
  function init() {
    gridEl = $('grid');
    contentEl = $('content');
    gridEl.className = 'grid density-' + ui.density;
    bindEvents();
    render();
    loadCatalog();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
