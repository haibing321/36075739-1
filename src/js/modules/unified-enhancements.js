// ============================================================
// src/js/modules/unified-enhancements.js
// 全域统一升级 – Tier 1 + Tier 2（适配本项目真实 API 的增量版本）
// 功能：上下文注入 / 电话AI工具 / 卡片渲染 / 语义缓存 / 预聚合 / 通话日志联动
// 设计原则：纯增量、自带降级开关、不破坏现有逻辑、XSS 安全（DOMPurify + 事件委托）
// ============================================================
(function () {
  'use strict';

  // ---------- 全局开关（紧急降级） ----------
  window.ENABLE_UNIFIED = true; // 设为 false 可瞬间关闭所有新功能（控制台执行 window.ENABLE_UNIFIED=false）

  const log = (m, d) => { if (window.ENABLE_UNIFIED && window.console) try { console.log('[Unified]', m, d || ''); } catch (e) {} };

  // ---------- 1. 数据总线（注册模块查询函数，使用本项目真实字段） ----------
  window.AppRegistry = window.AppRegistry || {};

  // 电话：真实字段为 站名/单位/线名/路电/市电（非模板假设的 station/phone）
  window.AppRegistry.phone = {
    search: (kw) => {
      const data = (typeof window.getPhoneData === 'function') ? window.getPhoneData() : [];
      if (!kw) return [];
      const q = String(kw).toLowerCase();
      return data.filter(it =>
        (it.站名 && it.站名.toLowerCase().indexOf(q) !== -1) ||
        (it.单位 && it.单位.toLowerCase().indexOf(q) !== -1) ||
        (it.线名 && it.线名.toLowerCase().indexOf(q) !== -1)
      );
    }
  };
  // 【v3.74 清理】原 AppRegistry.rule / AppRegistry.issue 已删除：整表 indexOf 的第三套检索实现，
  // 全仓无调用点（仅 AppRegistry.phone.search 在用）。规章/检查信息统一走 KB（knowledge.js）。

  // ---------- 2. 智能上下文注入（自动感知当前 Tab，使用真实 API） ----------
  // 【修复·模块上下文恒空】两级原因：① 下面的 switch 只覆盖 5 个业务 panel，而对话面板是
  //   panel-doubao ⇒ 在对话页永远拿到 ''；② 该函数原来只在页面加载时调用一次（见文件末尾），
  //   之后切 Tab 不再刷新 ⇒ 即便在业务页也拿的是加载时那个面板。
  //   这里：记住"最近访问的业务模块"，对话页复用它的语境（用户常问"这条/这个怎么处理"），
  //   并由 utils.js 的 switchTab 在每次切换后刷新（window.__dsGetTabContext）。
  var _lastBizPanelId = '';
  function getTabContext() {
    if (!window.ENABLE_UNIFIED) return '';
    let active = null;
    try { active = document.querySelector('.panel.active'); } catch (e) { active = null; }
    if (!active) return '';
    let id = active.id;
    let _fromChat = false;
    if (!id || id === 'panel-doubao') {
      if (!_lastBizPanelId) return '';       // 从没进过业务模块：无语境可注入
      id = _lastBizPanelId;
      _fromChat = true;
    } else {
      _lastBizPanelId = id;
    }
    const parts = [];
    // 每个模块独立 try-catch：单个模块未加载/抛错只跳过该模块，不拖垮整个上下文注入
    function safePart(label, fn) {
      try {
        const s = fn();
        if (s) parts.push(s);
      } catch (e) {
        log('tab context [' + label + '] 构建失败，已跳过', (e && e.message) || e);
      }
    }
    switch (id) {
      case 'panel-issue':
        safePart('issue', () => {
          const data = (typeof window.getIssueData === 'function') ? window.getIssueData() : [];
          const recent = data.slice(-3).map(i => `${i.datetime || ''} ${i.category || ''} ${(i.content || '').slice(0, 40)}`).join('；');
          return `当前在【检查信息】模块，共 ${data.length} 条记录，最近：${recent}`;
        });
        break;
      case 'panel-rule':
        safePart('rule', () => {
          const data = (typeof window.getRulesData === 'function') ? window.getRulesData() : [];
          const trades = [...new Set(data.map(r => r.trade).filter(Boolean))];
          return `当前在【规章制度】模块，共 ${data.length} 条，专业：${trades.join('、')}`;
        });
        break;
      case 'panel-handbook':
        safePart('handbook', () => {
          // 原实现从 #handbook-total 读，但该元素已随改版移除，取到的恒为 '0'，
          // 导致智能体在手册模块时始终认为「共 0 条目」。改为直接读数据源。
          const data = (typeof window.getHandbookData === 'function') ? window.getHandbookData() : [];
          return `当前在【检查手册】模块，共 ${data.length} 条目`;
        });
        break;
      case 'panel-diary':
        safePart('diary', () => {
          // 同上：#diary-count 不存在，恒为 '0'
          const diary = (typeof window.getDiaryData === 'function') ? window.getDiaryData() : [];
          return `当前在【工作日志】模块，已有 ${diary.length} 条日志`;
        });
        break;
      case 'panel-phone':
        safePart('phone', () => {
          // 同上：#phone-recordCount 不存在，恒为 '0'
          const phones = (typeof window.getPhoneData === 'function') ? window.getPhoneData() : [];
          return `当前在【应急电话】模块，共 ${phones.length} 条通讯录`;
        });
        break;
    }
    const summary = parts.join('｜');
    if (!summary) return '';
    return _fromChat
      ? `【当前模块上下文】用户刚从该模块转到对话提问，语境如下：${summary}`
      : `【当前模块上下文】${summary}`;
  }
  // 供 utils.js 的 switchTab 在每次切换后刷新（否则只在加载时算一次，切 Tab 后上下文不更新）
  window.__dsGetTabContext = getTabContext;
  function refreshTabContext() {
    window.UNIFIED_TAB_CONTEXT = getTabContext();
    log('context updated', window.UNIFIED_TAB_CONTEXT);
  }

  // 包装 switchTab 以触发上下文更新 + 派发 tabChanged 事件（补丁，不破坏原逻辑）
  const _origSwitchTab = window.switchTab;
  if (typeof _origSwitchTab === 'function') {
    window.switchTab = function (tab, fromSwipe) {
      const r = _origSwitchTab(tab, fromSwipe);
      try { refreshTabContext(); } catch (e) {}
      try { document.dispatchEvent(new CustomEvent('tabChanged', { detail: { tab: tab } })); } catch (e) {}
      return r;
    };
  }
  document.addEventListener('tabChanged', (e) => { log('tab switched', e.detail && e.detail.tab); });
  if (document.readyState !== 'loading') refreshTabContext();
  else document.addEventListener('DOMContentLoaded', refreshTabContext);

  // ---------- 3. 语义缓存（基于问题+上下文指纹，1 小时 TTL，持久化到 localStorage） ----------
  const _cache = new Map();
  // 【2026-09-21】TTL 1 小时 → **15 分钟**：数据指纹只能感知"条数变化"，而**就地编辑**
  //   （改一条规章内容、改一条台账性质）条数不变 → 键不变，旧结论仍会命中。缩短 TTL 兜住这类场景。
  //   可用 localStorage：`ds_sem_cache_ttl_min`（分钟，0 = 关闭缓存）覆盖。
  const CACHE_TTL = (function () {
    try {
      const v = localStorage.getItem('ds_sem_cache_ttl_min');
      if (v !== null) {
        const n = parseInt(v, 10);
        if (!isNaN(n) && n >= 0) return n * 60000;
      }
    } catch (e) {}
    return 15 * 60000;
  })();
  const _CACHE_KEY = 'unified_semantic_cache_v1';
  const _CACHE_MAX = 80;
  function _hash(s) { let h = 0; for (let i = 0; i < s.length; i++) { h = ((h << 5) - h) + s.charCodeAt(i); h |= 0; } return 'u_' + h; }
  // 【2026-09-21】缓存键加入「数据指纹 + 当前模型」，并提供全局失效入口：
  //   原键只有 `hash(问题 + 上下文前 50 字)` → ① 导入/删除数据后 1 小时内仍复读旧结论；
  //   ② 换模型或改数据源后仍命中旧答案（用户会以为"没生效"）。现在数据条数或模型一变，键就变，
  //   旧条目自然不再命中；同时暴露 window.__dsSemCacheClear 供"数据导入/清空"时主动清空。
  function _dataSig() {
    try {
      const n = function (f) { try { return (typeof window[f] === 'function' ? (window[f]() || []).length : 0); } catch (e) { return 0; } };
      return n('getIssueData') + '-' + n('getRulesData') + '-' + n('getHandbookData') + '-' + n('getPhoneData') + '-' + n('getDiaryData')
        + '-' + (localStorage.getItem('ds_model_v1') || '');
    } catch (e) { return 'na'; }
  }
  // 【修复·附件绕过缓存】键原来只含 问题+上下文+数据条数+模型，**不看附件**：
  //   15 分钟内"换一张现场照片、问同样一句话"会直接命中旧答案 —— 图片根本没发出去，答案却是上一张图的。
  //   现在：① 附件指纹并入键（换附件即换键）；② 带附件的一律不读也不写缓存（最稳妥：
  //   附件问答通常是一次性的现场判断，缓存收益本就小，宁可少命中也不能给错答案）。
  function _attSig() {
    try {
      var arr = (window._dsAttachments && window._dsAttachments.length) ? window._dsAttachments : null;
      if (!arr) return '';
      var h = 0, n = 0;
      for (var i = 0; i < arr.length; i++) {
        var a = arr[i] || {};
        var s = String(a.name || a.fileName || '') + ':' + String(a.size || (a.dataUrl ? a.dataUrl.length : 0));
        for (var j = 0; j < s.length; j++) { h = ((h << 5) - h) + s.charCodeAt(j); h |= 0; }
        n++;
      }
      return 'att' + n + '_' + (h >>> 0);
    } catch (e) { return ''; }
  }
  // 【2026-12-16 防串答案】缓存键补上“角色 / 数据源 / 联网开关 / 思考档 / 安全等级”这些会改变回答口径的设置：
  //   原键只有 问题+模块上下文+数据条数+模型 —— 同一问题换角色/关闭联网后仍复读旧答案。
  function _chatEnvSig() {
    try {
      return [
        localStorage.getItem('ds_role_v1') || '',
        String(localStorage.getItem('ds_datasource_v1') || '').slice(0, 200),
        localStorage.getItem('ds_web_search') || '0',
        localStorage.getItem('ds_thinking') || '',
        localStorage.getItem('ds_safety_level') || ''
      ].join('~');
    } catch (e) { return ''; }
  }
  function _cacheKey(q, ctx, attSig) {
    return _hash(q + '|' + (ctx || '').slice(0, 50) + '|' + _dataSig() + '|' + (attSig != null ? attSig : _attSig()) + '|' + _chatEnvSig());
  }
  // 启动时从 localStorage 载入未过期项（并回写裁剪，清除已过期项避免存储膨胀）
  function _loadCache() {
    try {
      const raw = localStorage.getItem(_CACHE_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw);
      const now = Date.now();
      for (const k in obj) {
        if (obj[k] && (now - obj[k].t) < CACHE_TTL) _cache.set(k, obj[k]);
      }
      _saveCache();
      log('cache loaded', _cache.size);
    } catch (e) {}
  }
  // 将内存缓存落盘（裁剪超量项）
  function _saveCache() {
    try {
      if (_cache.size > _CACHE_MAX) {
        const arr = Array.from(_cache.entries()).sort((a, b) => a[1].t - b[1].t);
        arr.slice(0, _cache.size - _CACHE_MAX).forEach(e => _cache.delete(e[0]));
      }
      const now = Date.now();
      const obj = {};
      _cache.forEach(function (v, k) { if ((now - v.t) < CACHE_TTL) obj[k] = v; });
      localStorage.setItem(_CACHE_KEY, JSON.stringify(obj));
    } catch (e) {}
  }
  function getCachedAnswer(q, ctx, attSig) {
    if (!window.ENABLE_UNIFIED) return null;
    var _as = (attSig != null) ? attSig : _attSig();
    if (_as) return null;                // 【修复】带附件不读缓存（换图/换附件问同一句不能返回旧答案）
    const e = _cache.get(_cacheKey(q, ctx, _as));
    if (e && (Date.now() - e.t) < CACHE_TTL) { log('cache hit'); return e.a; }
    return null;
  }
  function setCachedAnswer(q, ctx, a, attSig) {
    if (!window.ENABLE_UNIFIED || !a) return;
    var _as = (attSig != null) ? attSig : _attSig();
    // 【修复】附件指纹必须用**发送前**的快照：发送完成后 doubao.js 会清空 _dsAttachments，
    //   若在写入时现取会得到空串 ⇒ 带附件的回答被缓存成“无附件答案”，之后纯文本同问会命中它。
    if (_as) return;
    _cache.set(_cacheKey(q, ctx, _as), { a: a, t: Date.now() });
    _saveCache();
  }
  /** 主动清空语义缓存（数据导入/清空/编辑后调用；也可在控制台手动执行） */
  window.__dsSemCacheClear = function () {
    try { _cache.clear(); localStorage.removeItem(_CACHE_KEY); log('cache cleared'); return true; } catch (e) { return false; }
  };
  // 【2026-09-21】把"数据变更"与"缓存失效"接起来：各模块导入/编辑/清空数据时都会调
  //   window.dsInvalidateRagCache(key)（统一收口点）→ 顺手清掉语义缓存，避免复读旧结论。
  (function () {
    var orig = window.dsInvalidateRagCache;
    if (typeof orig === 'function' && !orig.__semHooked) {
      var wrapped = function () {
        try { window.__dsSemCacheClear(); } catch (e) {}
        try { if (typeof window.__agentToolCacheClear === 'function') window.__agentToolCacheClear(); } catch (e) {}
        return orig.apply(this, arguments);
      };
      wrapped.__semHooked = true;
      window.dsInvalidateRagCache = wrapped;
    }
  })();
  _loadCache();

  // ---------- 4. 输出卡片化渲染（XSS 安全：先 DOMPurify，再安全增强；用 data-* + 事件委托避免内联 onclick） ----------
  function renderCard(html) {
    if (!window.ENABLE_UNIFIED) return html;
    if (!html) return html;

    // 0a) 先抽离媒体块（ds-media-*）—— **绕开 DOMPurify 的解析触发二次 fetch**
    // (2026-09-12 实测定位：DOMPurify.sanitize 内部 setAttribute('src', …) 会让同 URL 被请求 2 次)
    // 媒体块的 src 已在 dsMediaBlock 里做过协议白名单（dsSafeUrl），再次净化收益有限、代价是双倍下载。
    // 用 DOMParser 抽取顶层 .ds-media 元素，留在占位符位，还原时按位置插回。
    var _mediaArr = [];
    if (/<(?:figure|div)\s+[^>]*class=["'][^"']*\bds-media\b/.test(html)) {
      try {
        var _doc = new DOMParser().parseFromString('<div id="__root__">' + html + '</div>', 'text/html');
        var _root = _doc.getElementById('__root__');
        var _nodes = _root ? _root.querySelectorAll('.ds-media') : [];
        // 反向遍历（先处理深层后处理浅层），避免 replaceChild 让 querySelectorAll 索引漂移
        for (var _i = _nodes.length - 1; _i >= 0; _i--) {
          var _el = _nodes[_i];
          var _ph = _doc.createElement('span');
          // ⚠️ 占位符编号必须用「文档顺序下标 _i」，不能写 _mediaArr.length：
          // 本循环是倒序遍历 + unshift，mediaArr 要到循环结束才排成文档顺序，
          // 边遍历边取长度得到的是**反序下标**，还原时媒体块整体颠倒
          //（实测：回复里 clip_a 在前，渲染成 clip_b 在前，播放器落到错误的段落下面）。
          _ph.setAttribute('data-ds-media', String(_i));
          _mediaArr.unshift(_el.outerHTML);
          _el.parentNode.replaceChild(_ph, _el);
        }
        html = _root.innerHTML;
      } catch (e) { /* DOMParser 失败就退回原路径 —— 安全仍由下方 DOMPurify 兜底 */ }
    }

    // 0b) 再保护媒体/链接 URL：URL 中可能含 11 位连续数字，会被下方"电话自动拨号"规则误伤
    var _urls = [];
    html = html.replace(/(https?:\/\/[^\s"'`<]+)/g, function (u) {
      _urls.push(u);
      return '@@DSURL@@' + (_urls.length - 1) + '@@';
    });
    // 1) 规章引用《xxx》转为可点击卡片
    // 注意顺序：净化必须放在【所有字符串拼接之后】。data-rule / data-phone 的值直接来自
    // 正则捕获组（未转义），若先净化再拼接，值里的引号会提前闭合属性，
    // 例如 《"><img src=x onerror=alert(1)》 会注入可执行标签，净化形同虚设。
    html = html.replace(/《([^》]+)》/g, '<span class="rule-ref" data-rule="$1">《$1》</span>');
    // 3) 风险等级加图标
    const riskMap = { '高风险': '🔴', '中风险': '🟡', '低风险': '🟢', '橙色': '🔴', '黄色': '🟡', '蓝色': '🟢' };
    for (const k in riskMap) {
      if (!Object.prototype.hasOwnProperty.call(riskMap, k)) continue;
      const repl = riskMap[k] + ' ' + k;
      let idx = html.indexOf(k);
      while (idx !== -1) { html = html.slice(0, idx) + repl + html.slice(idx + k.length); idx = html.indexOf(k, idx + repl.length); }
    }
    // 4) 电话号码自动加拨号按钮（不使用内联 onclick，改用事件委托）
    html = html.replace(/(\d{3,4}-\d{7,8}|\d{11})/g,
      '<span class="phone-number" data-phone="$1">$1 <button type="button" class="btn-call" data-phone="$1">📞 拨号</button></span>');
    // 6) 还原被保护的 URL
    html = html.replace(/@@DSURL@@(\d+)@@/g, function (m, i) { return (_urls[+i] != null) ? _urls[+i] : ''; });
    // 5) 最后统一净化 AI 产出（媒体块已抽走，无需放行 media 标签）
    if (typeof DOMPurify !== 'undefined' && DOMPurify.sanitize) {
      try {
        html = DOMPurify.sanitize(html);
      } catch (e) {}
    }
    // 7) 还原媒体块到原位置
    if (_mediaArr.length) {
      html = html.replace(/<span\s+[^>]*data-ds-media=["'](\d+)["'][^>]*>\s*<\/span>/g, function (m, i) {
        var n = parseInt(i, 10);
        return (n >= 0 && n < _mediaArr.length) ? _mediaArr[n] : '';
      });
    }
    return html;
  }

  // 卡片渲染通过 MutationObserver 应用到 #ds-chat-box 中的每条助手气泡，
  // 从 dsHistory 原始 markdown 重渲染（流式/重渲染均幂等），并保留反馈按钮。
  let _enhancing = false;
  function enhanceBubbles() {
    if (!window.ENABLE_UNIFIED) return;
    const box = document.getElementById('ds-chat-box');
    if (!box) return;
    const md = (typeof window.dsMarkdown === 'function') ? window.dsMarkdown : null;
    const hist = (typeof window.getDsHistory === 'function') ? window.getDsHistory() : [];
    if (!md) return;
    const bubbles = box.querySelectorAll('.ds-bubble-assistant[data-ds-idx]');
    bubbles.forEach((bubble) => {
      const idx = parseInt(bubble.getAttribute('data-ds-idx'), 10);
      const entry = (idx >= 0 && hist[idx]) ? hist[idx] : null;
      if (!entry || !entry.content) return;
      // 跳过判定必须把「联网检索证据」和「智能体执行步骤」也算进去：
      //   否则同一段正文在检索状态/步骤变化时不会重绘（v3.76 新增 agentSteps）
      const _enhKey = entry.content + '||' + (entry.web ? JSON.stringify(entry.web) : '') + '||' + ((entry.agentSteps && entry.agentSteps.length) || 0);
      if (bubble._enhContent === _enhKey) return; // 内容未变，跳过（防循环）
      _enhancing = true;
      try {
        // 思考过程（reasoning_content）折叠块：保留 DeepSeek V4 思考模式产出，
        // 避免卡片化重渲染只取 entry.content 而把思考过程丢弃。
        var reasoningHtml = '';
        if (entry.reasoning) {
          var _esc = (typeof window.dsEsc === 'function') ? window.dsEsc : function(s){ return String(s).replace(/</g, '&lt;'); };
          reasoningHtml = '<details class="ds-reasoning" open><summary>💭 思考过程</summary><div class="ds-reasoning-body">' + _esc(entry.reasoning) + '</div></details>';
        }
        // 联网检索证据条（是否真的联网/检索了几次）：同样必须在这里重建，
        // 否则本函数会把 dsBubbleInner 刚渲染好的证据条覆盖掉。
        var webHtml = '';
        try { if (typeof window.dsWebChip === 'function') webHtml = window.dsWebChip(entry) || ''; } catch (e) {}
        // 【v3.76】智能体执行步骤（计划/工具卡片）：与 reasoning、webHtml 同理 —— 本函数是从
        //   entry.content 重新建 HTML 的，凡 dsBubbleInner 会渲染的字段这里都必须一并还原，
        //   否则 /agent 的执行过程卡片会被这里覆盖掉（本函数正是"卡片存消息对象上"之外的第二道关）。
        var agentHtml = '';
        try { if (typeof window.dsAgentStepsHtml === 'function') agentHtml = window.dsAgentStepsHtml(entry.agentSteps) || ''; } catch (e) {}
        // 关键：写入用媒体块复用（doubao.js 的 dsSetHtmlKeepMedia）—— 否则此处的 innerHTML
        // 覆盖会把流式渲染好的播放器/图片销毁，导致浏览器重新发起请求（同 URL 重复下载）。
        // 老 PWA 里没有媒体时直接 innerHTML 即可，性能也最快；这里只在有媒体时多走一次遍历。
        var _dsSet = (typeof window.dsSetHtmlKeepMedia === 'function') ? window.dsSetHtmlKeepMedia : null;
        var _nextHtml = reasoningHtml + agentHtml + webHtml + renderCard(md(entry.content));
        if (_dsSet) _dsSet(bubble, _nextHtml);
        else bubble.innerHTML = _nextHtml;
        bubble._enhContent = _enhKey;
        // 重新挂载反馈按钮（复制/下载/有用/无用/重生成/朗读）
        // 必须带上本轮下标，否则「重生成」会退化成重生成最后一轮
        if (typeof window._addFeedbackButtons === 'function') {
          try { window._addFeedbackButtons(bubble, entry.content, idx); } catch (e) {}
        }
      } catch (e) {}
      _enhancing = false;
    });
  }
  let _enhTimer = null;
  function scheduleEnhance() {
    if (_enhTimer) clearTimeout(_enhTimer);
    _enhTimer = setTimeout(enhanceBubbles, 200);
  }
  function initObserver() {
    const box = document.getElementById('ds-chat-box');
    if (!box) { document.addEventListener('DOMContentLoaded', initObserver); return; }
    const obs = new MutationObserver(function () {
      if (_enhancing) return; // 自身重渲染期间不递归
      scheduleEnhance();
    });
    obs.observe(box, { childList: true, subtree: true, characterData: true });
    enhanceBubbles();
  }
  initObserver();

  // 事件委托：拨号按钮（避免内联 onclick — 项目铁律，且防止 JSON 引号提前闭合属性）
  document.addEventListener('click', function (ev) {
    const t = ev.target;
    if (!t || !t.closest) return;
    const callBtn = t.closest('.btn-call[data-phone]');
    if (callBtn) { ev.preventDefault(); window.dialPhone(callBtn.getAttribute('data-phone')); }
  }, true);

  // ---------- 4.x 拨号工具（同时联动工作日志） ----------
  window.dialPhone = function (number) {
    if (!number) return;
    number = String(number).trim();
    if (!number) return;
    // 原生拨号
    try { window.location.href = 'tel:' + number; } catch (e) {}
    // 联动日志：弹出询问
    if (window.ENABLE_UNIFIED && window.confirm('是否将本次通话记录到工作日志？')) {
      try {
        const now = new Date().toLocaleString();
        const ta = document.getElementById('diary-work');
        if (ta) {
          ta.value = (ta.value ? ta.value + '\n' : '') + `[${now}] 拨打 ${number}`;
          ta.dispatchEvent(new Event('input'));
          window.alert('已记录到工作日志');
        }
      } catch (e) {}
    }
  };

  // 【v3.74 清理】原 preAggregateIssueData / enrichRiskPrompt 已删除：全仓无调用点，
  // 且其统计口径与风险研判自身的 _buildRiskDataSummary（doubao.js）重复。

  // ---------- 5.x 自然语言站台提取（最长子串匹配，规避"删字抠词"失效） ----------
  function _matchLongest(q, fields) {
    const ql = String(q || '').toLowerCase();
    const seen = {};
    const uniq = (fields || []).filter(f => f).map(String).filter(f => {
      if (seen[f]) return false; seen[f] = 1; return true;
    }).sort((a, b) => b.length - a.length);
    for (const c of uniq) { if (ql.indexOf(c.toLowerCase()) !== -1) return c; }
    return null;
  }
  function extractPhoneKeyword(q) {
    const data = (typeof window.getPhoneData === 'function') ? window.getPhoneData() : [];
    const fields = [];
    data.forEach(it => { [it.站名, it.单位, it.线名].forEach(f => { if (f) fields.push(f); }); });
    return _matchLongest(q, fields);
  }
  function extractWeatherStation(q) {
    const fields = [];
    const data = (typeof window.getPhoneData === 'function') ? window.getPhoneData() : [];
    data.forEach(it => { [it.站名, it.单位, it.线名].forEach(f => { if (f) fields.push(f); }); });
    if (Array.isArray(window.queryWeatherStations)) fields.push.apply(fields, window.queryWeatherStations);
    const hit = _matchLongest(q, fields);
    if (hit) return hit;
    // 【2026-09-23】电话簿与内置字典都没有的站名（县/镇级站，如"榆中"）原来直接返回 null，
    //   于是"榆中今天天气"压根进不了天气链（只能靠模型自由发挥）。
    //   这里在**确认是天气问句**的前提下，做一次保守的启发式抽取：
    //   去掉口语前缀与时间词 → 取到天气关键词为止的 2~8 字地名 → 去掉"的/站"等尾巴。
    //   抽得不准也无妨：后面查不到会原样退回普通对话（并强制联网），不会"抢答"。
    if (!/天气|气温|温度|气象|多少度|下雨|下雪|有雨|有雪|降雨|降水|降雪|雨雪|风力|湿度/.test(String(q))) return null;
    let s = String(q).replace(/^[\s，。、,.\u3000]*(?:帮我|请|麻烦|查一下|查查|查询|查|看看|看一下|看下|搜一下|搜索|我想知道|我要查|问一下|请问|今天|明天|后天|大后天|现在|目前|今日)+/, '');
    const m = s.match(/^([^\s，。、,.\u3000]{2,8}?)(?:今天|明天|后天|大后天|现在|目前|今日|当天|的|当地|地区|一带|附近|站|车站)*(?:天气|气温|温度|气象|多少度|下雨|下雪|有雨|有雪|降雨|降水|降雪|雨雪|风力|湿度)/);
    if (m && m[1]) {
      const cand = m[1].replace(/(的|站|车站|地区|一带|附近)$/g, '').trim();
      if (cand.length >= 2 && cand.length <= 8) return cand;
    }
    return null;
  }

  // 将 get_weather 返回的 7 天预报格式化为 Markdown 卡片（dsMarkdown 渲染为表格）
  const _WMO_TEXT = { 0:'晴',1:'少云',2:'多云',3:'阴',45:'雾',48:'雾凇',51:'毛毛雨',53:'小雨',55:'中雨',56:'冻毛雨',57:'冻雨',61:'小雨',63:'中雨',65:'大雨',66:'冻小雨',67:'冻中雨',71:'小雪',73:'中雪',75:'大雪',77:'雪粒',80:'阵雨',81:'强阵雨',82:'暴雨',85:'阵雪',86:'强阵雪',95:'雷暴',96:'雷暴伴冰雹',99:'强雷暴伴冰雹' };
  const _WMO_EMOJI = { 0:'☀️',1:'🌤️',2:'⛅',3:'☁️',45:'🌫️',48:'🌫️',51:'🌦️',53:'🌦️',55:'🌧️',56:'🌧️',57:'🌧️',61:'🌦️',63:'🌧️',65:'🌧️',66:'🌧️',67:'🌧️',71:'🌨️',73:'🌨️',75:'❄️',77:'🌨️',80:'🌦️',81:'🌧️',82:'⛈️',85:'🌨️',86:'🌨️',95:'⛈️',96:'⛈️',99:'⛈️' };
  // 【2026-09-27】来源/降级文案：degraded = "先联网后降级到免费"的原因；
  //   escalated = "先本地/免费、失败后联网"的原因（当前默认顺序）。两条都如实写给用户看。
  const _WS_DEGRADE = {
    'no-key': '未接 API', 'no-websearch-api': '当前配置不可用', 'timeout': '超时',
    'llm-not-found': '未查到该车站', 'llm-unparsed': '返回无法解析', 'llm-empty': '返回为空',
    'network': '网络不可达', 'llm-skipped': '已关闭',
    // 2026-09-27：取值顺序改为"先本地/免费、后联网"后新增的升级原因
    'free-failed': '未取到', 'free-skipped': '已跳过'
  };
  /** 数值兜底：null/NaN 一律 '—'（大模型路径个别字段可能没给） */
  const _numOr = (v, suf) => (v == null || v === '' || !isFinite(Number(v))) ? '—' : (Math.round(Number(v)) + (suf || ''));
  function formatWeather(w, st) {
    const name = w.station || st;
    let md = '🌤️ **' + name + ' 天气**';
    if (w.current) {
      md += '\n\n当前：' + (w.current.weatherEmoji || '') + ' ' + (w.current.weather || '')
          + (w.current.temp ? ('，' + w.current.temp) : '')
          + (w.current.wind ? ('，风力 ' + w.current.wind) : '');
    }
    if (w.daily && w.daily.time && w.daily.time.length) {
      md += '\n\n**未来 7 天预报**\n\n';
      md += '| 日期 | 天气 | 最高 | 最低 | 降水 | 风力 |\n| --- | --- | --- | --- | --- | --- |\n';
      const weekday = ['周日','周一','周二','周三','周四','周五','周六'];
      for (let i = 0; i < w.daily.time.length; i++) {
        const d = w.daily.time[i] || '';
        const mmdd = d.slice(5);
        let dow = '';
        try { dow = weekday[new Date(d + 'T00:00:00').getDay()] || ''; } catch (_) {}
        const code = w.daily.weather_code[i];
        // 大模型路径带的是天气原文/表情，优先用原文（更贴近检索到的实况）
        const wtxt = (w.daily.weatherText && w.daily.weatherText[i]) || _WMO_TEXT[code] || ('代码' + code);
        const emo = (w.daily.emoji && w.daily.emoji[i]) || _WMO_EMOJI[code] || '🌡️';
        const hi = _numOr(w.daily.tmax[i], '');
        const lo = _numOr(w.daily.tmin[i], '');
        const pr = _numOr(w.daily.precip[i], '');
        const wd = _numOr(w.daily.wind[i], '');
        md += '| ' + mmdd + ' ' + dow + ' | ' + emo + ' ' + wtxt + ' | ' + hi + '° | ' + lo + '° | ' + pr + '% | ' + wd + 'km/h |\n';
      }
    }
    // 数据来源必须写明：用户要的是"优先大模型联网，兜底免费"，那就得看得出这一条到底走了哪条路。
    // 【2026-09-23 用户反馈】只写"大模型联网检索"看不出**具体出处与时效** —— 补上模型检索到的站点名与更新时间
    //   （对齐用户印象里的"数据来源：中国气象局·中央气象台，更新于 …"）。
    const _srcDetail = (w.sourceName ? '（' + w.sourceName + (w.updated ? '，更新于 ' + w.updated : '') + '）'
                                     : (w.updated ? '（更新于 ' + w.updated + '）' : ''));
    if (w.source === 'llm') {
      // 【2026-09-27】顺序改为"先本地/免费、后联网"后，走到大模型说明本地/免费没取到（escalated）；
      //   兼容旧口径（degraded = 大模型优先时降级到免费的原因）。
      md += '\n\n_🌐 数据来源：大模型联网检索' + _srcDetail
          + (w.escalated ? '（免费公开接口' + (_WS_DEGRADE[w.escalated] || '未取到') + '，已联网补取）' : '') + '_';
    } else if (w.source === 'free') {
      md += '\n\n_🛰 数据来源：免费公开天气接口（Open-Meteo）'
          + (w.degraded ? '；大模型联网' + (_WS_DEGRADE[w.degraded] || '不可用') + '，已自动保底'
                        : (_srcDetail || '')) + '_';
    } else {
      md += '\n\n_数据来源：Open-Meteo 公开天气 API_';
    }
    return md;
  }

  // ---------- 6. 包装 dsSendMsg：集成上下文注入 / 电话工具 / 语义缓存（不破坏原逻辑） ----------
  const _origSend = window.dsSendMsg;
  if (typeof _origSend === 'function') {
    window.dsSendMsg = async function () {
      if (!window.ENABLE_UNIFIED) return _origSend.apply(this, arguments);

      const input = document.getElementById('ds-user-input');
      const question = input ? input.value.trim() : '';
      if (!question) return;

      // 发送前刷新当前模块上下文（供 doubao.js 注入系统提示）
      refreshTabContext();
      const ctx = window.UNIFIED_TAB_CONTEXT || '';

      // 电话意图：直接调用工具并返回（跳过 AI）
      // 用最长子串匹配站名/单位/线名，支持口语化问法（"查一下兰州站的电话"）
      if (/电话|号码|联系方式|拨打/.test(question)) {
        const kw = extractPhoneKeyword(question);
        if (kw) {
          const results = window.AppRegistry.phone.search(kw);
          if (results.length) {
            let ans = `找到 ${results.length} 个相关联系电话：`;
            results.slice(0, 5).forEach(it => {
              ans += `\n• ${it.站名 || ''} ${it.单位 || ''} 路电:${it.路电 || '-'} 市电:${it.市电 || '-'}`;
            });
            // 必须同时补上用户这条消息：否则聊天区只冒出 AI 回答，
            // 用户刚问的话没有气泡，与同一函数内复合天气分支的行为也不一致
            _pushUser(question);
            _pushAssistant(ans);
            input.value = '';
            if (input.style) input.style.height = '';
            return;
          }
        }
      }

      // 天气意图处理（修复：复合问题中只回天气、忽略其它内容的痛点）
      //   纯天气询问（无其它任务意图）→ 直接返回天气卡片（保留快速体验）
      //   复合问题（含分析/总结/说明/安排等）→ 将天气作为上下文注入，交给 AI 综合回答，不再忽略其它内容
      //   强任务（写报告/对规/风险等）→ 不拦截，交给原路由（不打断用户对这些功能的预期）
      // 【2026-09-23】关键词补全：原来只有"下雨/下雪"，"明天有雨吗""会降雨吗""降雪"这类口语问法
      //   压根进不来（会走普通对话）—— 补上 有雨/降雨/降水/有雪/降雪/雨雪/变天。
      if (/天气|气温|温度|气象|多少度|下雨|下雪|有雨|有雪|降雨|降水|降雪|雨雪|风力|湿度/.test(question)) {
        if (typeof window.queryWeather === 'function') {
          const st = extractWeatherStation(question);
          if (st) {
            const STRONG_TASK = /写报告|生成.*报告|起草|撰写|月度总结|整改通知书|对规|违反|违章|不符合|哪条规章|风险|趋势|研判|预警/;
            const COMPOSITE_HINT = /分析|总结|说明|影响|安排|计划|方案|措施|建议|给我|帮我|评估|预测|制定|规划|梳理|整理|对比|检查|报告|通知|通报|安全|作业|施工|防洪|排查|注意|根据|结合|考虑|处理|应对|防范/;
            // 强任务（写报告/对规/风险/班组安排…）：完全交给原路由，**不预查天气**
            //   （原来会先查一次天气再丢弃，纯浪费一次大模型联网）
            if (!STRONG_TASK.test(question)) {
              let ph = null;
              try {
                // 【2026-09-23 修复用户反馈"发送后半天没反应"】
                //   先出用户气泡 + 一条"正在联网检索"占位，再去查天气；查到后把占位**原地替换**成卡片。
                //   原来顺序反了（先 await 5~20s，界面上什么都不动）。
                _pushUser(question);
                input.value = '';
                if (input.style) input.style.height = '';
                // 【2026-09-27 顺序调整】占位文案与新口径一致：**先本地/免费，取不到再联网**
                //   （原来写的是"优先大模型联网…"，会误导用户以为一上来就联网）
                ph = _pushProgressBubble('🌐 正在获取「' + st + '」的天气…\n\n_（先走本地与免费公开接口，取不到再联网检索；一般 1~3 秒）_');
                // 【2026-09-23 提速】联网取数上限 15s→8s：超时立刻走免费公开接口（实测 ~1.1s），
                //   宁可数据源降级也不让用户干等十几秒（报告那一步还会再联网补空气质量等）。
                const w = (typeof window.queryWeatherSmart === 'function')
                  ? await window.queryWeatherSmart(st, { timeoutMs: 8000 })
                  : await window.queryWeather({ stationName: st });
                if (w && w.ok) {
                  const card = formatWeather(w, st);
                  // 有 API Key：交给对话流写**报告体**（用户明确表示"以前的这种提示比较好"）
                  //   纯天气问题 → 只出一条报告（不再多一张卡片，避免同一份数据出现两次）
                  //   复合问题   → 卡片先出，再让模型围绕用户的问题展开研判
                  let hasKey = false;
                  try { hasKey = !!localStorage.getItem('ds_api_key_v1'); } catch (e) {}
                  const pureWeather = !COMPOSITE_HINT.test(question);
                  if (hasKey && typeof window._dsRunStream === 'function') {
                    // 缓存命中（仅纯天气报告）：直接秒回，不再跑"取数 + 写报告"两趟模型
                    const ck = 'w|' + st;
                    const hit = _wxAnsCache[ck];
                    if (pureWeather && hit && (Date.now() - hit.t) < WX_ANS_TTL) {
                      _dropBubble(ph);
                      _pushAssistant(hit.text + '\n\n_📌 来自缓存（' + hit.clock + ' 查询，10 分钟内有效；如需最新可稍后重问）_');
                      return;
                    }
                    // 数据块：模型必须据此写表（数值不得改写），缺口（空气质量/日出日落）允许它联网补
                    const dataBlock = '[参考天气数据（请以此为准，数值不得改写）·' + st + ']\n'
                      + '数据来源与时效：' + (w.sourceName ? w.sourceName + (w.updated ? '，更新于 ' + w.updated : '')
                                                          : '大模型联网检索' + (w.updated ? '（更新于 ' + w.updated + '）' : ''))
                      + (w.source === 'free' ? '（免费公开接口 Open-Meteo）' : '') + '\n'
                      + (w.current ? ('当前实况：' + (w.current.weather || '') + ' ' + (w.current.temp || '')
                                      + (w.current.wind ? ('，风力 ' + w.current.wind) : '')
                                      + (w.current.relative_humidity_2m != null ? ('，湿度 ' + Math.round(w.current.relative_humidity_2m) + '%') : '') + '\n') : '')
                      + (w.daily && w.daily.time && w.daily.time.length
                          ? ('未来预报：' + w.daily.time.map(function (d, i) {
                              const wt = (w.daily.weatherText && w.daily.weatherText[i]) || '';
                              const hi = (w.daily.temperature_2m_max || [])[i], lo = (w.daily.temperature_2m_min || [])[i];
                              const pp = (w.daily.precipitation_probability_max || [])[i];
                              const wd = (w.daily.wind_speed_10m_max || [])[i];
                              return d + ' ' + wt + (hi != null ? (' ' + Math.round(hi) + '/' + Math.round(lo) + '℃') : '')
                                + (pp != null ? (' 降水' + Math.round(pp) + '%') : '') + (wd != null ? (' 风' + Math.round(wd) + 'm/s') : '');
                            }).join('；'))
                          : '') + '\n';
                    let finalText = question + '\n\n' + dataBlock;
                    // 【2026-09-27 角色审计】当前角色（身份 + 本专业天气关注点）在**两条分支里都要用**：
                    //   纯天气报告体的"三、铁路安全监察提示"过去把示例写死（防洪/供电/人身/车辆），
                    //   用户反馈"选了角色仍是通用口气"——正是这里。关注点取自 window.dsRoleFocus()（唯一来源）。
                    const _roleInfo = (function () { try { return window.dsGetRole ? window.dsGetRole() : null; } catch (e) { return null; } })();
                    const _roleLabel = (_roleInfo && _roleInfo.label) || '';
                    const _roleFocus = (function () {
                      try { return (window.dsRoleFocus && window.dsRoleFocus(_roleInfo ? _roleInfo.key : '')) || ''; } catch (e) { return ''; }
                    })();
                    if (pureWeather) {
                      // 【模板骨架】用户给的样板：标题 → 数据来源 → 一、今日实况（表格）→ 二、一周趋势 → 三、铁路安全监察提示 → 结尾
                      finalText += '\n【输出要求】请按下面这个固定结构输出一份「<车站>（所在省·市/县）天气情况」报告（Markdown；分节标题用「一、」「二、」「三、」）：\n'
                        + '首行：数据来源：<你检索到的来源站点名>，更新于 <时间>（多源时列出佐证与差异说明，并说明差异原因）\n'
                        + '一、今日实况与预报（<日期> 星期X）—— 用**表格**列出：天气 / 气温 / 风力 / 湿度 / 空气质量 / 日出日落。'
                        + '气温、天气、风力、湿度**必须与我提供的数据一致，不得改写数值**（可写区间与夜间变化）；'
                        + '「空气质量」「日出日落」我这里没有，请你联网补充，确实查不到就写"暂无"。\n'
                        + '二、未来一周趋势 —— 逐日一行「日期（周X）：天气，最高/最低℃」（用我提供的数据），'
                        + '末尾另起一段「总体判断」：天气格局、气温变化趋势、昼夜温差、对山区/低温的提示。\n'
                        + '三、铁路安全监察提示（**按当前所选专业角色写，不要写成各专业平均铺开的通用清单**）—— 我是「'
                        + (_roleLabel || '铁路安监助手') + '」：'
                        + (_roleFocus
                            ? ('围绕本专业在该天气下最该盯的检查要点写（本专业关注点：' + _roleFocus + '），分 3~4 条；'
                               + '确有必要才兼顾相邻专业 1 条。')
                            : ('从"人、机、环、管"与风险分级（高/中/低）角度写本岗位最该盯的检查要点，分 3~4 条。'))
                        // 【2026-09-27 用户要求】提示必须由具体数值推出，不能脱离天气乱提示
                        + '**每条都必须由我提供的数据推出，并在条目里点出触发它的数值**（气温、昼夜温差、湿度、'
                        + '降水概率/雨量、风速、雷暴/雨雪/能见度等，例如"风速 12m/s""温差 16℃""降水概率 85%"）；'
                        + '**数据不突出的项不要硬编提示**，宁可少写一条；也不要给与本次天气无关的通用风险。\n'
                        // 【2026-09-27 用户要求】依据只取"规章制度"（权威条款）；**检查手册**可个别引用；
                        //   **检查信息不引用** —— 用户原话："检查信息（属于历史案例）不要引用了，感觉内容太多，无实际意义"。
                        + '**每条都要落到本地库的具体依据**：用检索工具查本地「规章制度」，能引用具体条款就写明条款出处（名称+条款）；'
                        + '**检查手册**只在确有必要时**个别引用**（最多 1 条，写明项点名称）；'
                        + '**不要引用检查信息**（属于历史检查案例，内容冗长、与本次天气提示无直接关系）；'
                        + '本地库没有相关条目就如实写"本地库未见相关条目"，**严禁编造条款、日期或隐患**。\n'
                        + '最后一行：说明还可以进一步查什么（如逐小时预报、站区精细化气象、对行车组织与作业安排的影响研判），并以「我可辅助研判……」收尾。\n'
                        + '不要客套，不要重复我给你的原始数据块。';
                    } else {
                      // 【2026-09-27】原来这里硬编码"请以铁路安监助手的身份回答" —— 会把所选角色盖掉
                      finalText += '\n（上面这份天气数据已单独展示给用户，别重复罗列整张数据表。）'
                        + '请以「' + (_roleLabel || '铁路安监助手') + '」的专业身份与视角回答用户的具体问题，并给出研判：数据出处与时效；'
                        + '该天气下**与本专业相关**的现场风险与检查要点'
                        + (_roleFocus ? ('（本专业关注点：' + _roleFocus + '）') : '')
                        // 【2026-09-27】研判同样要挂钩数值，数据不突出就不要硬编风险
                        + '（**每条研判都要点出依据的具体数值或等级**：气温/温差/湿度/降水概率或雨量/风速/雷暴等；'
                        + '数据不突出的方面不要硬写风险）' + ' —— '
                        // 【2026-09-27】同上：只引规章制度条款，手册个别引用，**不引检查信息**（历史案例）
                        + '**用检索工具查本地「规章制度」并引用具体条款；检查手册确有必要时个别引用（最多 1 条）；'
                        + '不要引用检查信息（历史检查案例）**；本地库未覆盖就明确说明；'
                        + '对作业、巡查、值守安排的处置建议。篇幅适中、不要客套。';
                    }
                    // 纯天气：撤掉"正在联网检索"占位，让报告成为唯一回答；复合问题：保留卡片（先数据后研判）
                    if (pureWeather) _dropBubble(ph); else _updateBubble(ph, card);
                    const validAttach = (window._dsAttachments || []).filter(Boolean);
                    if (validAttach.length) {
                      finalText += '\n\n【附件内容】\n' + validAttach.map(function(a) { return '--- 文件：' + a.name + ' ---\n' + a.text; }).join('\n\n');
                      window._dsAttachments = [];
                    }
                    if (_injectIntoLastUser(finalText)) {
                      if (typeof window.dsRenderAll === 'function') window.dsRenderAll();
                      await window._dsRunStream(finalText);
                      // 报告写完后存进缓存（下一问秒回）；失败/空答案不缓存
                      if (pureWeather) {
                        try {
                          const hh = (typeof window.getDsHistory === 'function') ? window.getDsHistory() : null;
                          const lastA = hh && [].concat(hh).reverse().find(function (m) { return m && m.role === 'assistant'; });
                          if (lastA && lastA.content && String(lastA.content).length > 40 && !/^❌/.test(String(lastA.content))) {
                            _wxAnsCache[ck] = { t: Date.now(), text: String(lastA.content),
                              clock: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) };
                          }
                        } catch (e) {}
                      }
                      return;
                    }
                    // 注入失败（历史不可用）→ 退回卡片，别让用户空等
                    _updateBubble(ph, card);
                    return;
                  }
                  // 未接 API（或流式不可用）：卡片 + 规则化保底提示（离线可用）
                  _updateBubble(ph, card);
                  try {
                    if (typeof window.weatherWorkTips === 'function') {
                      const tips = await window.weatherWorkTips(w, st);
                      if (tips) _updateBubble(ph, card + '\n\n**🛡️ 工作提示**\n\n' + tips);
                    }
                  } catch (e) {}
                  return;
                }
                // 查不到（不在字典/电话簿，或大模型与免费接口都失败）→ 撤销占位与预推气泡、复位输入框，
                // 再用原路由强制联网搜索（行为与改造前一致，且不会出现重复气泡）
                _dropBubble(ph); ph = null;
                _dropLastUser();
                input.value = question;
                window._dsForceWebSearch = true;
                await _origSend.apply(this, arguments);
                input.value = '';
                if (input.style) input.style.height = '';
                return;
              } catch (e) {
                // 出异常也要把界面复位，再落到下面的原路由（不能让占位气泡挂在那儿）
                _dropBubble(ph);
                _dropLastUser();
                input.value = question;
                try { if (typeof window.dsRenderAll === 'function') window.dsRenderAll(); } catch (e2) {}
              }
            }
          }
        }
      }

      // 语义缓存命中
      // 【2026-09-21】两类输入**一律不走缓存**：
      //   ① `/` 开头的命令（/agent /check /write /risk …）—— 它们自身不产出 assistant 消息，
      //      写缓存会取到"上一轮的无关回答"挂到命令上，之后执行同一命令直接返回旧答案、模块不再触发；
      //   ② 本轮用工具查过数据的回答 —— 数据可能已变，缓存旧结论还会让用户误以为"没调用工具"。
      const _noCacheIn = /^\s*\//.test(String(question || ''));
      // 附件指纹在发送前快照（发送后 doubao 会清空 _dsAttachments，现取会得到空串）
      const _attSnap = _attSig();
      const cached = _noCacheIn ? null : getCachedAnswer(question, ctx, _attSnap);
      if (cached) {
        _pushUser(question);
        _pushAssistant(cached + '\n\n📌 来自缓存（如需最新可重新提问）');
        // 【2026-12-16 修复】缓存命中也要落本地历史/会话，否则刷新后这次问答消失
        try { if (typeof window.dsSaveHistory === 'function') window.dsSaveHistory(); } catch (e) {}
        input.value = '';
        if (input.style) input.style.height = '';
        return;
      }

      // 否则走原有逻辑（含命令路由/子模块/意图识别/流式生成）
      window.__dsLastTurnUsedTools = false;   // 由 doubao 侧在真正执行工具调用时置 true
      // 【2026-12-16 修复缓存污染】记录发送前历史长度：发送期间可能因"正在生成 / 无 Key / 命令路由 /
      //   用户停止"提前返回或只留半截 —— 原实现取历史最后一条 assistant，会把**上一轮旧回答**
      //   当成本轮答案缓存。现在只接受"本轮确实新增、且完整未中止"的助手消息。
      const _histBefore = (() => { try { const h = (typeof window.getDsHistory === 'function') ? window.getDsHistory() : null; return h ? h.length : 0; } catch (e) { return 0; } })();
      await _origSend.apply(this, arguments);

      // 生成完成后缓存答案（跳过错误提示 / 命令 / 用过工具的轮次，避免缓存无效或过期结论）
      try {
        if (!_noCacheIn && !window.__dsLastTurnUsedTools && !_attSnap) {
          const hist = (typeof window.getDsHistory === 'function') ? window.getDsHistory() : [];
          if (hist.length > _histBefore) {
            const added = [].concat(hist).slice(_histBefore);
            const last = added.slice().reverse().find(m => m && m.role === 'assistant' && m.content);
            if (last && last.content && !/^❌/.test(last.content)
                && !/已手动停止|已停止生成|执行中断|已达单次输出上限|已达输出上限|内容可能不完整/.test(last.content)) {
              setCachedAnswer(question, ctx, last.content, _attSnap);
            }
          }
        }
      } catch (e) {}
    };
  }

  // 将用户消息推入历史（不渲染，由随后的 _pushAssistant 统一触发 dsRenderAll）
  // displayText：气泡只显示这句话（content 里可以塞进天气上下文/附件等长内容）
  function _pushUser(text, displayText) {
    if (typeof window.getDsHistory === 'function') {
      var hist = window.getDsHistory();
      if (hist) hist.push({ role: 'user', content: text, displayText: displayText || text });
    }
  }

  // ---------- 【2026-09-23 用户反馈"天气查询有点慢"】纯天气报告答案缓存 ----------
  // 天气问答一次要两趟模型（取数 + 写报告），十几秒起步。10 分钟内同一车站重复提问完全没必要再跑一遍：
  // 命中缓存直接贴出原答案（零模型调用、秒回），并在末尾标明缓存时间。
  const _wxAnsCache = {};
  const WX_ANS_TTL = 10 * 60 * 1000;

  // ---------- 【2026-09-23 用户反馈"发送后半天没反应"】等待期的可见反馈 ----------
  // 原来天气分支是「先 await 查天气（大模型联网 5~20s）→ 才推用户气泡」，
  // 点击后界面上什么都不动，用户以为卡住了。现在改为：先出用户气泡 + 一条占位提示，
  // 查到结果再把占位**原地替换**成天气卡片（对象引用直接改 content 重渲染）。
  function _pushProgressBubble(text) {
    if (typeof window.getDsHistory !== 'function' || typeof window.dsRenderAll !== 'function') return null;
    var hist = window.getDsHistory();
    if (!hist) return null;
    var msg = { role: 'assistant', content: text };
    hist.push(msg);
    try { window.dsRenderAll(); } catch (e) {}
    return msg;
  }
  function _updateBubble(msg, text) {
    if (!msg) return;
    msg.content = text;
    try { if (typeof window.dsRenderAll === 'function') window.dsRenderAll(); } catch (e) {}
  }
  function _dropBubble(msg) {
    try {
      var hist = (typeof window.getDsHistory === 'function') ? window.getDsHistory() : null;
      if (hist && msg) { var i = hist.indexOf(msg); if (i >= 0) hist.splice(i, 1); }
      if (typeof window.dsRenderAll === 'function') window.dsRenderAll();
    } catch (e) {}
  }
  /** 撤销刚推入的那条用户消息（用于"改走原路由"前复位，避免气泡重复） */
  function _dropLastUser() {
    try {
      var hist = (typeof window.getDsHistory === 'function') ? window.getDsHistory() : null;
      if (!hist || !hist.length) return;
      var last = hist[hist.length - 1];
      if (last && last.role === 'user') hist.pop();
    } catch (e) {}
  }
  /** 复合问题：把天气上下文并进"最后一条用户消息"的 content（气泡仍只显示用户原话） */
  function _injectIntoLastUser(finalText) {
    try {
      var hist = (typeof window.getDsHistory === 'function') ? window.getDsHistory() : null;
      if (!hist) return false;
      for (var i = hist.length - 1; i >= 0; i--) {
        if (hist[i] && hist[i].role === 'user') {
          if (!hist[i].displayText) hist[i].displayText = hist[i].content;
          hist[i].content = finalText;
          return true;
        }
      }
    } catch (e) {}
    return false;
  }

  // 将一条助手消息推入历史并触发渲染（复用已暴露的 dsRenderAll）
  function _pushAssistant(text) {
    if (typeof window.getDsHistory === 'function' && typeof window.dsRenderAll === 'function') {
      window.getDsHistory().push({ role: 'assistant', content: text });
      window.dsRenderAll();
    } else if (typeof window.dsAppendMsg === 'function') {
      window.dsAppendMsg('assistant', text);
    }
  }

  // 【2026-09-23】天气卡片渲染器挂到 window：单点维护，其它模块（应急电话等）与审计套件都可复用
  window.formatWeather = formatWeather;

  log('Unified enhancements loaded (adapted to real APIs)');
})();
