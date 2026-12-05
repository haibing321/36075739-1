/* ============================================================================
 * 月度风险检查覆盖（Monthly Risk Check Coverage）
 * ----------------------------------------------------------------------------
 * 【2026-12-03 新增】与「🏢 覆盖情况」并列的第二个统计视角：
 *     · 覆盖情况 回答「机构（单位 / 科室·车间 / 班组）有没有被检查过」；
 *     · 本模块   回答「风险清单里的每一条风险，这个月该查几次、查了几次、
 *                 查出来的问题是什么状态、有没有销号」。
 *
 * 数据来源与关联（关键：只有一份台帐）
 *   1) 风险清单 —— 本模块自建 risk_items（导入 / 手工维护），字段与《风险清单》
 *      表头一一对应：序号 / 风险类别 / 风险名称 / 检查重点内容 / 等级 / 专业 / 检查人 / 发现问题。
 *   2) 检查记录 —— **不复制**，一律读「检查信息」台帐（RailwayIssueDB_v2 / issues，
 *      对外 window.getIssueData()）。本模块只保存 issue 的 id 引用，
 *      因此「覆盖情况」与「月度风险检查覆盖」看到的永远是同一批检查记录，
 *      一边新增/导入/去重，另一边立刻同步，不存在两套数据打架。
 *   3) 月度检查 —— risk_checks：风险 × 月份 × 检查对象或范围，记应检查 / 已检查 / 备注。
 *   4) 问题状态 —— issue_states：按检查记录 id 存「待整改 / 整改中 / 已销号」。
 *      **不写回原台帐**（台帐没有整改状态字段，硬加会改变既有去重键与导入映射）。
 *
 * 问题录入与更新规则
 *   · 自动：进入某风险某月的录入窗时，按「同月 + 专业命中 + 检查重点关键词命中率」
 *     给出候选问题并默认勾选强匹配（可逐条取消）。索引仍是台帐 id，不会产生副本。
 *   · 手动：候选里没有的，可「按关键词搜全部检查记录」再勾选，或直接新增一条
 *     检查记录（写入原台帐，与覆盖情况同源）。
 *   · 更新：问题内容以台帐为准；本模块只维护状态（待整改→整改中→已销号）与备注。
 *   · 校验：月份 YYYY-MM；应检查 ≥ 1；已检查 ≥ 0 且 ≤ 应检查（超出需二次确认）；
 *     同一「风险+月份+范围」不允许重复录入；关联问题必须存在于台帐，且月份一致
 *     （不一致时警告并由用户确认）。
 * ========================================================================== */
(function () {
    'use strict';

    // v2（2026-12-03）：新增 risk_ai —— AI 匹配结果落库（按 风险id|月份 存一份），
    //   这样刷新/换页不用重新请求模型，aggOf 也能把它并入「发现问题」。走标准版本升级，不动既有 store。
    var DB_NAME = 'RailwayRiskCovDB_v1', DB_VER = 2;
    var S_ITEMS = 'risk_items', S_CHECKS = 'risk_checks', S_STATES = 'issue_states', S_AI = 'risk_ai';
    var LIB_XLSX = 'src/js/vendor/xlsx.full.min.js';
    var HOST_ID = 'issue-breakdownContent';

    // 《风险清单》表头 → 内部字段（导入时按列名模糊匹配，列顺序可任意）
    var HEAD_MAP = {
        '序号': 'seq',
        '风险类别': 'category',
        '风险名称': 'name',
        '检查重点内容': 'focus',
        '等级': 'level',
        '专业': 'trade',
        '检查人': 'owner',
        '发现问题': 'foundIssues'
    };
    var LEVELS = ['重大风险', '较大风险', '一般风险', '低风险'];
    var STATUS_LIST = ['未检查', '已检查未发现', '发现问题上账', '整改中', '已销号'];
    var ISSUE_STATUS = ['待整改', '整改中', '已销号'];

    var _items = [], _checks = [], _states = {}, _ai = {}, _issueCache = [];
    var _loaded = false, _busy = false;
    var _aiBusy = false;       // AI 匹配进行中（按钮置灰 + 防止重复点）
    var _keepPicked = null;    // AI 回来重绘录入窗时，暂存用户已勾选的记录 id
    // 注意：**不要**用「重绘前未勾选的」去反推人工排除 —— AI 请求发生在弹窗刚打开时，
    //   那时强匹配还没出现（未勾选是"本来没有"而不是"用户取消"），反推会把 AI 刚补上的
    //   强匹配当成人工排除，实测导致 AI 命中却默认不勾。人工排除只认已落库的 excludeKeys。
    var _st = { month: '', trade: '', level: '', gap: false };

    // ---------------------------------------------------------------- DB 基础
    window.dbManager.register(DB_NAME, DB_VER, function (database) {
        if (!database.objectStoreNames.contains(S_ITEMS)) {
            var a = database.createObjectStore(S_ITEMS, { keyPath: 'id', autoIncrement: true });
            a.createIndex('category', 'category', { unique: false });
            a.createIndex('trade', 'trade', { unique: false });
            a.createIndex('level', 'level', { unique: false });
        }
        if (!database.objectStoreNames.contains(S_CHECKS)) {
            var b = database.createObjectStore(S_CHECKS, { keyPath: 'id', autoIncrement: true });
            b.createIndex('month', 'month', { unique: false });
            b.createIndex('riskId', 'riskId', { unique: false });
        }
        if (!database.objectStoreNames.contains(S_STATES)) {
            database.createObjectStore(S_STATES, { keyPath: 'k' });
        }
        if (!database.objectStoreNames.contains(S_AI)) {
            database.createObjectStore(S_AI, { keyPath: 'k' });   // k = riskId|month
        }
    }, [S_ITEMS, S_CHECKS, S_STATES, S_AI]);

    function openDB() { return window.dbManager.getDB(DB_NAME, DB_VER); }
    function dbAll(store) {
        return openDB().then(function (d) {
            return new Promise(function (res, rej) {
                var req = d.transaction(store, 'readonly').objectStore(store).getAll();
                req.onsuccess = function () { res(req.result || []); };
                req.onerror = function () { rej(req.error || new Error('读取失败')); };
            });
        });
    }
    function dbPut(store, obj) {
        return openDB().then(function (d) {
            return new Promise(function (res, rej) {
                var req = d.transaction(store, 'readwrite').objectStore(store).put(obj);
                req.onsuccess = function () { res(req.result); };
                req.onerror = function () { rej(req.error || new Error('写入失败')); };
            });
        });
    }
    function dbDel(store, id) {
        return openDB().then(function (d) {
            return new Promise(function (res, rej) {
                var req = d.transaction(store, 'readwrite').objectStore(store).delete(id);
                req.onsuccess = function () { res(true); };
                req.onerror = function () { rej(req.error || new Error('删除失败')); };
            });
        });
    }

    // ---------------------------------------------------------------- 小工具
    function esc(s) { return window.escapeHtml ? window.escapeHtml(s) : String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
    function num(v) { var n = parseFloat(v); return isFinite(n) ? n : 0; }
    function pct(a, b) { return b > 0 ? Math.round(a / b * 100) : 0; }
    function nowStr() {
        var d = new Date();
        function p(n) { return String(n).length < 2 ? '0' + n : String(n); }
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }
    function curMonth() { return nowStr().slice(0, 7); }
    function monthOf(dt) {
        var m = String(dt || '').match(/(\d{4})\D{0,2}(\d{1,2})/);
        if (!m) return '';
        var mm = parseInt(m[2], 10);
        if (!(mm >= 1 && mm <= 12)) return '';
        return m[1] + '-' + (mm < 10 ? '0' + mm : mm);
    }
    function monthList(n) {
        var out = [], d = new Date(), y = d.getFullYear(), m = d.getMonth() + 1;
        for (var i = 0; i < (n || 24); i++) {
            out.push(y + '-' + (m < 10 ? '0' + m : m));
            m--; if (m === 0) { m = 12; y--; }
        }
        return out;
    }
    function toast(msg, bad) { if (window.showToast) window.showToast(msg, !!bad, bad ? 4200 : 2600); }
    function afterWrite() { try { if (window.afterDataWrite) window.afterDataWrite({ source: 'risk-coverage' }); } catch (e) { } }
    function issueKey(r) {
        if (!r) return '';
        if (r.id !== undefined && r.id !== null && r.id !== '') return 'i' + r.id;
        return 'k' + (String(r.content || '') + '|' + String(r.unit || '') + '|' + String(r.datetime || '')).slice(0, 120);
    }
    function issueOfKey(k) {
        for (var i = 0; i < _issueCache.length; i++) { if (issueKey(_issueCache[i]) === k) return _issueCache[i]; }
        return null;
    }
    // 性质读取与 issue.js 的 getXingzhi 同口径（那边是模块内私有函数，这里自带一份，
    // 避免跨模块依赖私有实现；台帐字段「性质」是中文键，其余为历史兼容字段）
    function xingzhiOf(r) {
        if (!r) return '';
        if (r['性质'] !== undefined && r['性质'] !== null && r['性质'] !== '') return String(r['性质']).trim();
        var fs = ['xingzhi', '问题库性质', '等级', '级别', 'level', '类型', '分类'];
        for (var i = 0; i < fs.length; i++) {
            if (r[fs[i]] !== undefined && r[fs[i]] !== null && r[fs[i]] !== '') return String(r[fs[i]]).trim();
        }
        return '';
    }
    function levelRank(l) { var i = LEVELS.indexOf(String(l || '')); return i < 0 ? 99 : i; }

    // -------------------------------------------------- 检查重点 → 关键词（用于自动关联）
    var STOP = ['检查', '情况', '是否', '相关', '进行', '落实', '要求', '作业', '安全', '管理', '现场',
        '重点', '各类', '各种', '以及', '并且', '问题', '措施', '规定', '标准', '制度', '人员', '设备',
        '必须', '严格', '加强', '确保', '有关', '方面', '工作', '内容', '存在', '及时', '认真'];
    function focusKeywords(focus) {
        var s = String(focus || '').replace(/[，。、；：！？""''（）()【】\[\]\/\\\-—~·,.;:!?"']/g, ' ');
        var bag = {}, out = [];
        s.split(/\s+/).forEach(function (p) {
            p = p.trim();
            if (p.length < 2) return;
            if (p.length <= 6 && STOP.indexOf(p) < 0 && !bag[p]) { bag[p] = 1; out.push(p); }
            for (var i = 0; i + 2 <= p.length; i++) {
                var g = p.substr(i, 2);
                if (STOP.indexOf(g) < 0 && !bag[g]) { bag[g] = 1; out.push(g); }
            }
        });
        return out;
    }
    function scoreText(kws, text) {
        if (!kws.length || !text) return 0;
        var hit = 0;
        for (var i = 0; i < kws.length; i++) { if (text.indexOf(kws[i]) >= 0) hit++; }
        return hit / kws.length;
    }
    function tradeHit(trade, rec) {
        var t = String(trade || '').trim();
        if (!t) return true;
        var hay = [rec.category, rec.unit, rec.content].join(' ');
        if (hay.indexOf(t) >= 0) return true;
        // 专业常见的同义写法（避免"电务"的专业统计漏掉写着"信号"的记录）
        var alias = { '电务': ['信号', '通信'], '工务': ['线路', '桥隧', '路基'], '供电': ['接触网', '变电', '电力'], '车务': ['车站', '运转', '调车'], '机务': ['机车'], '车辆': ['列检', '车辆段'], '客运': ['乘务', '列车长'], '货运': ['货装', '装卸'] };
        var al = alias[t] || [];
        for (var i = 0; i < al.length; i++) { if (hay.indexOf(al[i]) >= 0) return true; }
        return false;
    }

    /* 自动关联：同月 + 专业命中 + 检查重点关键词命中率
       strong（≥0.25 且命中≥2 词）默认勾选；weak（≥0.12）列出待人工确认。
       只返回台帐里真实存在的记录，不生成任何副本。 */
    function matchIssues(risk, month) {
        if (!risk || !month) return { strong: [], weak: [] };
        var kws = focusKeywords(risk.focus);
        var strong = [], weak = [];
        poolOf(month).forEach(function (r) {
            if (!tradeHit(risk.trade, r)) return;
            var sc = scoreText(kws, String(r.content || '') + ' ' + String(r.regulation || ''));
            var hitWords = 0;
            for (var i = 0; i < kws.length; i++) { if (String(r.content || '').indexOf(kws[i]) >= 0) hitWords++; }
            if (sc >= 0.25 && hitWords >= 2) strong.push({ rec: r, score: sc });
            else if (sc >= 0.12 && hitWords >= 1) weak.push({ rec: r, score: sc });
        });
        strong.sort(function (a, b) { return b.score - a.score; });
        weak.sort(function (a, b) { return b.score - a.score; });
        return { strong: strong, weak: weak };
    }

    // ---------------------------------------------------------------- 数据装载
    function refreshIssues() {
        try { _issueCache = (window.getIssueData ? window.getIssueData() : []) || []; }
        catch (e) { _issueCache = []; }
        _pool = {};   // 台帐变了，月份池必须失效，否则自动匹配会读到旧记录
        return _issueCache;
    }
    // 月份池：一条检查记录只算一次 monthOf，避免 N 条风险 × M 条记录反复解析日期
    var _pool = {};
    function poolOf(month) {
        if (_pool[month]) return _pool[month];
        _pool[month] = _issueCache.filter(function (r) { return monthOf(r.datetime) === month; });
        return _pool[month];
    }
    async function load(force) {
        if (_loaded && !force) return;
        try {
            var r = await Promise.all([dbAll(S_ITEMS), dbAll(S_CHECKS), dbAll(S_STATES), dbAll(S_AI)]);
            _items = (r[0] || []).sort(function (a, b) { return num(a.seq) - num(b.seq) || String(a.name).localeCompare(String(b.name), 'zh'); });
            _checks = r[1] || [];
            _states = {};
            (r[2] || []).forEach(function (s) { _states[s.k] = s; });
            _ai = {};
            (r[3] || []).forEach(function (x) { _ai[x.k] = x; });
            _loaded = true;
        } catch (e) {
            _items = []; _checks = []; _states = {}; _ai = {};
            toast('风险覆盖数据读取失败：' + (e && e.message ? e.message : e), true);
        }
        refreshIssues();
    }

    function itemById(id) {
        for (var i = 0; i < _items.length; i++) { if (String(_items[i].id) === String(id)) return _items[i]; }
        return null;
    }
    function checksOf(riskId, month) {
        return _checks.filter(function (c) { return String(c.riskId) === String(riskId) && c.month === month; });
    }
    function issueStatus(key) { var s = _states[key]; return s && s.status ? s.status : '待整改'; }
    // AI 匹配结果（按 风险|月份 落库）：{pairs:[{key,conf,reason}], stats, at}
    function aiOf(riskId, month) { return _ai[String(riskId) + '|' + month] || null; }
    function aiStrongKeys(riskId, month) {
        var a = aiOf(riskId, month);
        if (!a || !a.pairs) return [];
        var th = (window.riskAiMatch && window.riskAiMatch.CFG) ? window.riskAiMatch.CFG.strong : 0.7;
        return a.pairs.filter(function (p) { return p.conf >= th; }).map(function (p) { return p.key; });
    }

    // 某风险某月的汇总（应检查 / 已检查 / 问题 / 状态）
    function aggOf(risk, month) {
        var list = checksOf(risk.id, month);
        var exp = 0, done = 0, keys = {}, ex = {}, scopes = {}, statuses = {};
        list.forEach(function (c) {
            exp += num(c.expectQty); done += num(c.doneQty);
            if (c.scope) scopes[c.scope] = 1;
            if (c.status) statuses[c.status] = 1;
            (c.issueKeys || []).forEach(function (k) { keys[k] = 1; });
            (c.excludeKeys || []).forEach(function (k) { ex[k] = 1; });   // 录入时被人工取消的自动匹配
        });
        // 自动并入：台帐里与「检查重点内容」强匹配的本月记录（只读引用，不落库、不复制），
        //   人工取消过的（excludeKeys）不再计入 ⇒「自动填入」与「人工修正」两者都成立。
        matchIssues(risk, month).strong.forEach(function (o) {
            var k = issueKey(o.rec);
            if (!ex[k]) keys[k] = 1;
        });
        // AI 强匹配（模型语义判定，阈值见 riskAiMatch.CFG.strong）同样自动并入；
        //   仍受同一份 excludeKeys 约束 —— 用户取消过的，AI 再判也不计。
        aiStrongKeys(risk.id, month).forEach(function (k) {
            if (!ex[k] && issueOfKey(k)) keys[k] = 1;
        });
        if (!list.length) { exp = num(risk.monthlyTarget) || 1; }
        var issueKeys = Object.keys(keys);
        var pend = 0, doing = 0, closed = 0;
        issueKeys.forEach(function (k) {
            var s = issueStatus(k);
            if (s === '已销号') closed++; else if (s === '整改中') doing++; else pend++;
        });
        var status;
        if (!issueKeys.length) status = list.length ? (done > 0 ? '已检查未发现' : '未检查') : '未检查';
        else if (pend) status = '发现问题上账';
        else if (doing) status = '整改中';
        else status = '已销号';
        return {
            checks: list, expect: exp, done: done, rate: pct(Math.min(done, exp || done), exp || 1),
            issueKeys: issueKeys, pend: pend, doing: doing, closed: closed,
            scopes: Object.keys(scopes), status: status
        };
    }

    // ---------------------------------------------------------------- 样式
    function css() {
        return '<style>'
            + '#' + HOST_ID + ' .rc-card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px;min-width:0;max-width:100%}'
            + '#' + HOST_ID + ' .rc-num{color:#2563eb;font-weight:700;cursor:pointer;border-bottom:1px dashed #93c5fd;padding:0 1px;border-radius:2px}'
            + '#' + HOST_ID + ' .rc-num:hover{background:#eff6ff;border-bottom-color:#2563eb}'
            + '#' + HOST_ID + ' .rc-bar{background:#f1f5f9;border-radius:6px;height:7px;overflow:hidden;margin-top:5px}'
            + '#' + HOST_ID + ' .rc-bar>i{display:block;height:100%;border-radius:6px;background:#2563eb}'
            + '#' + HOST_ID + ' .rc-tag{display:inline-block;font-size:0.62rem;padding:1px 6px;border-radius:999px;background:#f1f5f9;color:#475569}'
            + '#' + HOST_ID + ' .rc-btn{border:1px solid #cbd5e1;background:#fff;color:#334155;border-radius:8px;padding:4px 10px;font-size:0.75rem;cursor:pointer;font-weight:600;white-space:nowrap;flex:0 0 auto}'
            + '#' + HOST_ID + ' .rc-btn:hover{background:#f8fafc}'
            + '#' + HOST_ID + ' .rc-btn.pri{border-color:#2563eb;background:#eff6ff;color:#2563eb}'
            + '#' + HOST_ID + ' select,#' + HOST_ID + ' input[type=month]{padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem;color:#334155;background:#fff;max-width:100%}'
            // 【2026-12-05 窄屏适配】工具区：宽屏一行排开（spacer 把操作按钮推到右边），
            //   窄屏不再依赖横向滚动 —— 标题独占一行、下拉与按钮两列均分、操作按钮不再被挤出卡片。
            + '#' + HOST_ID + ' .rc-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}'
            + '#' + HOST_ID + ' .rc-toolbar>*{max-width:100%;min-width:0}'
            + '#' + HOST_ID + ' .rc-spacer{flex:1 1 0;min-width:0}'
            + '#' + HOST_ID + ' .rc-title{font-weight:700;font-size:0.85rem;color:#1e293b}'
            + '@media (max-width:640px){'
            + '#' + HOST_ID + ' .rc-card{padding:10px}'
            + '#' + HOST_ID + ' .rc-toolbar{gap:6px;margin-bottom:10px}'
            + '#' + HOST_ID + ' .rc-toolbar>.rc-title{flex:1 1 100%}'
            + '#' + HOST_ID + ' .rc-toolbar>.rc-spacer{display:none}'
            + '#' + HOST_ID + ' .rc-toolbar>select,#' + HOST_ID + ' .rc-toolbar>input[type=month],'
            + '#' + HOST_ID + ' .rc-toolbar>.rc-btn,#' + HOST_ID + ' .rc-toolbar>label{flex:1 1 calc(50% - 3px);min-width:0}'
            + '#' + HOST_ID + ' .rc-toolbar>.rc-btn,#' + HOST_ID + ' .rc-toolbar>label{text-align:center;justify-content:center}'
            + '#' + HOST_ID + ' .rc-toolbar>.rc-btn{padding:6px 6px;font-size:0.73rem}'
            + '}'
            + '</style>';
    }
    function barColor(rate) { return rate >= 100 ? '#059669' : (rate >= 60 ? '#2563eb' : (rate > 0 ? '#d97706' : '#dc2626')); }
    function statusTag(s) {
        var m = { '未检查': ['#fef2f2', '#dc2626'], '已检查未发现': ['#ecfdf5', '#059669'], '发现问题上账': ['#fffbeb', '#d97706'], '整改中': ['#eff6ff', '#2563eb'], '已销号': ['#f5f3ff', '#7c3aed'] };
        var c = m[s] || ['#f1f5f9', '#475569'];
        return '<span style="display:inline-block;padding:1px 7px;border-radius:999px;font-size:0.66rem;background:' + c[0] + ';color:' + c[1] + '">' + esc(s) + '</span>';
    }
    function levelTag(l) {
        var m = { '重大风险': ['#fef2f2', '#b91c1c'], '较大风险': ['#fff7ed', '#c2410c'], '一般风险': ['#eff6ff', '#1d4ed8'], '低风险': ['#f0fdf4', '#15803d'] };
        var c = m[l] || ['#f1f5f9', '#475569'];
        return '<span style="display:inline-block;padding:1px 6px;border-radius:999px;font-size:0.62rem;background:' + c[0] + ';color:' + c[1] + '">' + esc(l || '未分级') + '</span>';
    }

    // ---------------------------------------------------------------- 主视图
    window.riskCoverageRender = async function (opts) {
        var host = document.getElementById(HOST_ID);
        if (!host) return;
        if (_busy) return;
        _busy = true;
        try {
            setActiveDim('riskcov');
            host.innerHTML = '<div style="padding:24px;text-align:center;color:#94a3b8;font-size:0.8rem">正在汇总风险检查覆盖…</div>';
            await load();
            refreshIssues();   // 每次进来重读台帐：导入/删除检查信息后「发现问题」立即同步（同时让月份池失效）
            if (!_st.month) _st.month = curMonth();

            var trades = {}, levels = {};
            _items.forEach(function (it) { if (it.trade) trades[it.trade] = 1; if (it.level) levels[it.level] = 1; });

            var AI_STRONG_TH = (window.riskAiMatch && window.riskAiMatch.CFG) ? window.riskAiMatch.CFG.strong : 0.7;
            var rows = _items.filter(function (it) { return it.active !== false; }).map(function (it) {
                var ag = aggOf(it, _st.month);
                var aiA = aiOf(it.id, _st.month);
                ag.aiHit = aiA && aiA.pairs ? aiA.pairs.filter(function (p) { return p.conf >= AI_STRONG_TH; }).length : 0;
                return { it: it, ag: ag };
            }).filter(function (x) {
                if (_st.trade && x.it.trade !== _st.trade) return false;
                if (_st.level && x.it.level !== _st.level) return false;
                if (_st.gap && x.ag.rate >= 100) return false;
                return true;
            });
            // 排序：先按等级（重大在前），再按覆盖率升序（没查的排前面），最后按序号
            rows.sort(function (a, b) {
                return levelRank(a.it.level) - levelRank(b.it.level)
                    || a.ag.rate - b.ag.rate
                    || num(a.it.seq) - num(b.it.seq);
            });

            var totExp = 0, totDone = 0, totIssue = 0, totPend = 0, doneRisk = 0;
            rows.forEach(function (x) {
                totExp += x.ag.expect; totDone += x.ag.done;
                totIssue += x.ag.issueKeys.length; totPend += x.ag.pend + x.ag.doing;
                if (x.ag.rate >= 100) doneRisk++;
            });
            var rate = pct(Math.min(totDone, totExp || totDone), totExp || 1);

            // 本月 AI 配对总数（用于「AI 结果」入口与表头提示）
            var aiMonthHit = 0;
            Object.keys(_ai).forEach(function (k) {
                var a = _ai[k];
                if (a && a.month === _st.month && a.pairs) aiMonthHit += a.pairs.length;
            });
            var aiResultBtn = aiMonthHit
                ? '<button class="rc-btn" style="border-color:#ddd6fe;color:#7c3aed" onclick="riskCovAiResult(\'' + esc(_st.month) + '\')" title="查看本月 AI 配对明细">✨ AI 结果 ' + aiMonthHit + '</button>'
                : '';

            var html = css();
            html += '<div class="rc-card">';
            // 筛选 / 操作
            html += '<div class="rc-toolbar">'
                + '<span class="rc-title">📅 月度风险检查覆盖</span>'
                + '<input type="month" value="' + esc(_st.month) + '" onchange="riskCoverageSet(\'month\',this.value)">'
                + '<select onchange="riskCoverageSet(\'trade\',this.value)"><option value="">全部专业</option>'
                + Object.keys(trades).sort().map(function (t) { return '<option value="' + esc(t) + '"' + (t === _st.trade ? ' selected' : '') + '>' + esc(t) + '</option>'; }).join('')
                + '</select>'
                + '<select onchange="riskCoverageSet(\'level\',this.value)"><option value="">全部等级</option>'
                + LEVELS.filter(function (l) { return levels[l]; }).map(function (l) { return '<option value="' + esc(l) + '"' + (l === _st.level ? ' selected' : '') + '>' + esc(l) + '</option>'; }).join('')
                + '</select>'
                + '<label style="font-size:0.74rem;color:#475569;display:flex;align-items:center;gap:4px"><input type="checkbox" ' + (_st.gap ? 'checked' : '') + ' onchange="riskCoverageSet(\'gap\',this.checked)">只看未达标</label>'
                + '<span class="rc-spacer"></span>'
                + '<button class="rc-btn" style="border-color:#7c3aed;color:#7c3aed;background:#f5f3ff;' + (_aiBusy ? 'opacity:.55;cursor:wait' : '') + '" onclick="riskCovAiBatch()" title="用模型把本月全部风险与台帐记录做语义匹配">' + (_aiBusy ? '✨ 匹配中…' : '✨ AI 批量匹配') + '</button>'
                + aiResultBtn
                + '<button class="rc-btn" onclick="riskCovManage()" title="维护风险清单条目">🗂 风险清单</button>'
                + '<button class="rc-btn pri" onclick="riskCovExport()" title="按当前筛选导出 xlsx">⬇ 一键导出</button>'
                + '</div>';

            if (!_items.length) {
                html += '<div style="padding:28px 10px;text-align:center">'
                    + '<div style="font-size:0.86rem;color:#334155;font-weight:600;margin-bottom:6px">还没有风险清单</div>'
                    + '<div style="font-size:0.76rem;color:#64748b;line-height:1.8;margin-bottom:14px">'
                    + '首次使用请先把《风险清单》导进来（表头：序号 / 风险类别 / 风险名称 / 检查重点内容 / 等级 / 专业 / 检查人 / 发现问题，列顺序任意）。<br>'
                    + '导入后，本模块会按月把「应检查 / 已检查 / 发现问题」对上「检查信息」台帐，与「覆盖情况」共用同一份检查记录。</div>'
                    + '<button class="rc-btn pri" style="padding:8px 16px;font-size:0.8rem" onclick="riskCovManage(1)">＋ 导入 / 新建风险清单</button>'
                    + '</div></div>';
                host.innerHTML = html;
                return;
            }

            // 指标卡
            var cards = [
                { l: '应检查（合计）', v: totExp, u: '次', c: '#7c3aed', b1: '#f5f3ff', b2: '#ede9fe' },
                { l: '已检查（合计）', v: totDone, u: '次', c: '#2563eb', b1: '#eff6ff', b2: '#dbeafe' },
                { l: '覆盖率', v: rate + '%', u: doneRisk + ' / ' + rows.length + ' 条风险达标', c: barColor(rate), b1: '#ecfdf5', b2: '#d1fae5' },
                { l: '发现问题', v: totIssue, u: '未销号 ' + totPend + ' 条', c: '#d97706', b1: '#fffbeb', b2: '#fde68a' }
            ];
            html += '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-bottom:12px">';
            cards.forEach(function (x) {
                html += '<div style="background:linear-gradient(135deg,' + x.b1 + ',' + x.b2 + ');border:1px solid ' + x.b2 + ';border-radius:12px;padding:12px 14px">'
                    + '<div style="font-size:0.72rem;color:' + x.c + ';font-weight:600;margin-bottom:4px">' + esc(x.l) + '</div>'
                    + '<div style="font-size:1.45rem;font-weight:700;color:' + x.c + '">' + esc(x.v) + '</div>'
                    + '<div style="font-size:0.68rem;color:#64748b;margin-top:2px">' + esc(x.u) + '</div></div>';
            });
            html += '</div>';

            // 明细表
            html += '<div style="overflow:auto;max-height:560px;border:1px solid #e2e8f0;border-radius:10px">'
                + '<table style="width:100%;border-collapse:collapse;font-size:0.75rem;min-width:900px">'
                + '<thead><tr style="background:#f8fafc;position:sticky;top:0;z-index:1">'
                + ['检查月份', '风险类别', '风险名称', '检查对象或范围', '应检查', '已检查', '覆盖率', '发现问题', '问题状态', '操作'].map(function (t, i) {
                    var align = (i >= 4 && i <= 7) ? 'right' : (i === 9 ? 'center' : 'left');
                    var w = (i === 2) ? 'min-width:200px' : 'white-space:nowrap';
                    return '<th style="text-align:' + align + ';padding:8px;border-bottom:1px solid #e2e8f0;' + w + '">' + t + '</th>';
                }).join('')
                + '</tr></thead><tbody>';

            rows.forEach(function (x) {
                var it = x.it, ag = x.ag;
                var scopeTxt = ag.scopes.length ? (ag.scopes.length > 1 ? ag.scopes.length + ' 个范围' : ag.scopes[0]) : '—';
                html += '<tr>'
                    + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;color:#64748b;white-space:nowrap">' + esc(_st.month) + '</td>'
                    + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;color:#334155;white-space:nowrap">' + esc(it.category || '—') + '</td>'
                    + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;color:#1e293b;min-width:200px">'
                    + '<div style="font-weight:600">' + esc(it.name || '（未命名风险）') + '</div>'
                    + '<div style="font-size:0.66rem;color:#94a3b8;margin-top:2px">' + levelTag(it.level) + ' <span class="rc-tag">' + esc(it.trade || '未标专业') + '</span>'
                    + (it.owner ? ' <span class="rc-tag">检查人 ' + esc(it.owner) + '</span>' : '') + '</div>'
                    + (it.focus ? '<div style="font-size:0.66rem;color:#94a3b8;margin-top:3px;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(it.focus) + '">' + esc(it.focus) + '</div>' : '')
                    + '</td>'
                    + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;color:#475569">' + esc(scopeTxt) + '</td>'
                    + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;text-align:right;color:#334155">' + ag.expect + '</td>'
                    + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;text-align:right;color:' + (ag.done >= ag.expect ? '#059669' : '#dc2626') + ';font-weight:600">' + ag.done + '</td>'
                    + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;text-align:right;min-width:86px">'
                    + '<div style="font-weight:700;color:' + barColor(ag.rate) + '">' + ag.rate + '%</div>'
                    + '<div class="rc-bar"><i style="width:' + Math.min(100, ag.rate) + '%;background:' + barColor(ag.rate) + '"></i></div></td>'
                    + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;text-align:right">'
                    + (ag.issueKeys.length
                        ? '<span class="rc-num" onclick="riskCovIssues(' + it.id + ',\'' + esc(_st.month) + '\')" title="点击查看具体问题及状态">' + ag.issueKeys.length + '</span>'
                        + (ag.aiHit ? '<span style="color:#7c3aed;font-size:0.64rem;margin-left:2px" title="其中 ' + ag.aiHit + ' 条由 AI 语义匹配命中">✨</span>' : '')
                        : '<span style="color:#cbd5e1">0</span>')
                    + '</td>'
                    + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9">' + statusTag(ag.status) + '</td>'
                    + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;text-align:center;white-space:nowrap">'
                    + '<button class="rc-btn" onclick="riskCovEdit(' + it.id + ',\'' + esc(_st.month) + '\')">录入</button></td>'
                    + '</tr>';
            });
            if (!rows.length) {
                html += '<tr><td colspan="10" style="padding:26px;text-align:center;color:#94a3b8">当前筛选下没有风险条目（可放宽「只看未达标」或专业 / 等级筛选）</td></tr>';
            }
            html += '</tbody></table></div>';

            // 口径说明
            html += '<div style="font-size:0.7rem;color:#94a3b8;margin-top:8px;line-height:1.7">'
                + '口径：覆盖率 = 已检查次数 ÷ 应检查次数（按风险逐条汇总，超过 100% 按 100% 显示但明细保留真实次数）。'
                + '「应检查」默认取该风险的月度应检次数（可在录入时按范围调整）。'
                + '<span style="color:#2563eb">「发现问题」的数字可点击，看到的是「检查信息」台帐里的原始记录</span>，与「🏢 覆盖情况」同一份数据，不复制、不另存；本模块只额外维护问题的整改状态（待整改 / 整改中 / 已销号）。'
                + '「已检查」来自本模块录入的月度检查记录，「发现问题」来自台帐（自动匹配 + 人工勾选），两者可独立：台帐本月已有该风险的检查记录时，即使还没录入次数，这里也会如实显示问题。'
                + '</div>';
            html += '</div>';
            host.innerHTML = html;
        } finally {
            _busy = false;
        }
    };

    function setActiveDim(dim) {
        // 三个统计视图共用同一组一级 tab，高亮统一交给 issue.js（不在这里另建一套 class）
        if (window.issueSetActiveStatTab) { try { window.issueSetActiveStatTab(dim); } catch (e) { } }
        if (window.issueSetActiveDimBtn) { try { window.issueSetActiveDimBtn(dim); } catch (e) { } }
        document.querySelectorAll('.issue-dim-btn').forEach(function (b) {
            var on = b.getAttribute('data-dim') === dim;
            b.style.background = on ? 'var(--primary)' : '#f8fafc';
            b.style.borderColor = on ? 'var(--primary)' : '#e2e8f0';
            b.style.color = on ? '#fff' : '#475569';
        });
    }

    window.riskCoverageSet = function (k, v) {
        if (k === 'gap') _st.gap = !!v;
        else if (k === 'month') _st.month = /^\d{4}-\d{2}$/.test(String(v || '')) ? v : curMonth();
        else _st[k] = v || '';
        window.riskCoverageRender();
    };

    // ---------------------------------------------------------------- 弹窗骨架
    function ensureModal() {
        var el = document.getElementById('riskCovModal');
        if (el) return el;
        el = document.createElement('div');
        el.id = 'riskCovModal';
        el.className = 'modal';
        el.innerHTML = '<div class="modal-content wide" style="max-width:900px">'
            // 标题必须内联 color:#fff：global 的 `.modal-title{color:var(--primary)}` 是蓝字，
            // 落在 header 的蓝紫渐变上几乎看不见（实测只有 emoji 图标显形）。
            + '<div class="modal-header"><div class="modal-title" id="riskCovTitle" style="color:#fff">风险检查</div>'
            + '<button class="modal-close" onclick="closeModal(\'riskCovModal\')" title="关闭">×</button></div>'
            + '<div class="modal-body" id="riskCovBody" style="padding:16px 20px;background:#f8fafc"></div>'
            + '<div class="modal-footer" id="riskCovFoot"><button class="btn btn-secondary" onclick="closeModal(\'riskCovModal\')">关闭</button></div>'
            + '</div>';
        (document.body || document.documentElement).appendChild(el);
        return el;
    }
    function openModal_(title, bodyHtml, footHtml) {
        ensureModal();
        document.getElementById('riskCovTitle').textContent = title;
        document.getElementById('riskCovBody').innerHTML = bodyHtml;
        document.getElementById('riskCovFoot').innerHTML = footHtml || '<button class="btn btn-secondary" onclick="closeModal(\'riskCovModal\')">关闭</button>';
        window.openModal('riskCovModal');
    }

    // ---------------------------------------------------------------- 问题明细（含状态维护）
    window.riskCovIssues = function (riskId, month) {
        var it = itemById(riskId);
        if (!it) return;
        var ag = aggOf(it, month);
        var rows = ag.issueKeys.map(function (k) { return { k: k, rec: issueOfKey(k) }; }).filter(function (x) { return x.rec; });
        // 问题本体在台帐，状态在本模块；两条都对上才展示，避免台帐被清空后还留着幽灵问题
        var body = '<div style="font-size:0.75rem;color:#64748b;margin-bottom:10px">'
            + esc(it.name || '') + ' · ' + esc(month) + ' · 共 <strong style="color:#2563eb">' + rows.length + '</strong> 条问题（来自「检查信息」台帐，状态由本模块维护）</div>';
        if (!rows.length) {
            body += '<div style="padding:22px;text-align:center;color:#94a3b8;font-size:0.78rem">该风险本月还没有关联问题记录</div>';
        } else {
            body += '<div style="display:flex;flex-direction:column;gap:8px">';
            rows.forEach(function (x, i) {
                var r = x.rec, st = issueStatus(x.k);
                var xz = xingzhiOf(r);
                body += '<div style="background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px">'
                    + '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:6px">'
                    + '<span style="font-size:0.68rem;color:#cbd5e1">#' + (i + 1) + '</span>'
                    + '<span style="font-size:0.72rem;color:#475569">' + esc(String(r.datetime || '').slice(0, 16) || '无日期') + '</span>'
                    + (xz ? '<span class="rc-tag">' + esc(xz) + '</span>' : '')
                    + (r.category ? '<span class="rc-tag">' + esc(r.category) + '</span>' : '')
                    + '<span style="flex:1"></span>'
                    + '<select onchange="riskCovSetIssueStatus(\'' + esc(x.k) + '\',this.value,' + riskId + ',\'' + esc(month) + '\')" style="padding:2px 6px;border:1px solid #e2e8f0;border-radius:6px;font-size:0.7rem">'
                    + ISSUE_STATUS.map(function (s) { return '<option value="' + s + '"' + (s === st ? ' selected' : '') + '>' + s + '</option>'; }).join('')
                    + '</select></div>'
                    + '<div style="font-size:0.78rem;color:#1e293b;line-height:1.6;white-space:pre-wrap;word-break:break-word">' + esc(r.content || '（无问题描述）') + '</div>'
                    + (r.unit ? '<div style="font-size:0.68rem;color:#94a3b8;margin-top:6px;word-break:break-all">📍 ' + esc(r.unit) + '</div>' : '')
                    + '</div>';
            });
            body += '</div>';
        }
        openModal_('🔎 发现问题及状态', body,
            '<button class="btn btn-secondary" onclick="closeModal(\'riskCovModal\')">关闭</button>'
            + '<button class="btn btn-primary" onclick="riskCovEdit(' + riskId + ',\'' + esc(month) + '\')">去录入 / 调整关联</button>');
    };

    window.riskCovSetIssueStatus = async function (key, status, riskId, month) {
        var rec = issueOfKey(key);
        try {
            await dbPut(S_STATES, { k: key, status: status, content: rec ? String(rec.content || '').slice(0, 120) : '', updatedAt: nowStr() });
            _states[key] = { k: key, status: status, updatedAt: nowStr() };
            afterWrite();
            toast('已标记为「' + status + '」');
            window.riskCovIssues(riskId, month);
            window.riskCoverageRender();
        } catch (e) { toast('状态保存失败：' + (e && e.message ? e.message : e), true); }
    };

    // ---------------------------------------------------------------- 录入 / 编辑月度检查
    window.riskCovEdit = async function (riskId, month, opts) {
        await load();
        var it = itemById(riskId);
        if (!it) { toast('风险条目不存在，请刷新后重试', true); return; }
        month = month || _st.month || curMonth();
        var list = checksOf(riskId, month);
        var cur = list[0] || null;
        var m = matchIssues(it, month);

        var title = '📝 录入月度检查 · ' + (it.name || '');
        var body = '<div style="font-size:0.74rem;color:#64748b;margin-bottom:10px;line-height:1.7">'
            + levelTag(it.level) + ' <span class="rc-tag">' + esc(it.trade || '未标专业') + '</span> '
            + (it.focus ? '检查重点：' + esc(it.focus) : '（该风险未填写检查重点内容）') + '</div>';

        body += '<div style="background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px;margin-bottom:12px">'
            + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px">'
            + '<label style="font-size:0.72rem;color:#475569;display:block">检查月份<input type="month" id="rcMonth" value="' + esc(month) + '" style="width:100%;margin-top:4px"></label>'
            + '<label style="font-size:0.72rem;color:#475569;display:block">检查对象或范围<input type="text" id="rcScope" value="' + esc(cur ? cur.scope : '') + '" placeholder="如：兰州西综合维修车间 · 车间办，或写多个范围" list="rcScopeList" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem"></label>'
            + '<label style="font-size:0.72rem;color:#475569;display:block">应检查数量<input type="number" min="1" id="rcExpect" value="' + esc(cur ? cur.expectQty : (it.monthlyTarget || 1)) + '" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem"></label>'
            + '<label style="font-size:0.72rem;color:#475569;display:block">已检查数量<input type="number" min="0" id="rcDone" value="' + esc(cur ? cur.doneQty : 0) + '" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem"></label>'
            + '</div>'
            + '<datalist id="rcScopeList">' + scopeOptions() + '</datalist>'
            + '<label style="font-size:0.72rem;color:#475569;display:block;margin-top:10px">备注（检查方式 / 未检查原因）<input type="text" id="rcNote" value="' + esc(cur ? cur.note : '') + '" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem"></label>'
            + '</div>';

        // ── 候选问题：AI 语义匹配优先于关键词规则，同一记录只出现一次 ──────────
        var picked = {};
        if (cur && cur.issueKeys) cur.issueKeys.forEach(function (k) { picked[k] = 1; });
        // 已有记录里被人工取消过的（excludeKeys）保持不勾，否则每次打开都得重新取消
        var exKeys = {};
        if (cur && cur.excludeKeys) cur.excludeKeys.forEach(function (k) { exKeys[k] = 1; });
        // AI 结果回来会重绘本窗，先把用户此刻的勾选接住
        if (_keepPicked) { _keepPicked.forEach(function (k) { picked[k] = 1; }); _keepPicked = null; }


        var aiRes = aiOf(riskId, month);
        var AI_CFG = (window.riskAiMatch && window.riskAiMatch.CFG) ? window.riskAiMatch.CFG : { strong: 0.7, weak: 0.4 };
        var cands = [], seenK = {};
        function pushCand(rec, conf, source, reason, level) {
            if (!rec) return;
            var k = issueKey(rec);
            if (!k || seenK[k]) return;          // 同一记录只保留先出现的（= 优先级最高的来源）
            seenK[k] = 1;
            cands.push({ rec: rec, key: k, conf: conf, source: source, reason: reason || '', level: level });
        }
        if (aiRes && aiRes.pairs && aiRes.pairs.length) {
            aiRes.pairs.slice().sort(function (a, b) { return b.conf - a.conf; }).forEach(function (p) {
                pushCand(issueOfKey(p.key), p.conf, 'ai', p.reason, p.conf >= AI_CFG.strong ? 'strong' : 'weak');
            });
        }
        m.strong.forEach(function (o) { pushCand(o.rec, o.score, 'rule', '', 'strong'); });
        m.weak.forEach(function (o) { pushCand(o.rec, o.score, 'rule', '', 'weak'); });
        cands.forEach(function (c) { if (c.level === 'strong' && !exKeys[c.key]) picked[c.key] = 1; });

        function candRow(c) {
            var r = c.rec, on = !!picked[c.key];
            var pc = Math.round((c.conf || 0) * 100);
            var badge = c.source === 'ai'
                ? '<span style="font-size:0.62rem;padding:1px 5px;border-radius:999px;background:#f5f3ff;color:#7c3aed;border:1px solid #ddd6fe">✨ AI ' + pc + '%</span>'
                : '<span style="font-size:0.62rem;padding:1px 5px;border-radius:999px;background:#f1f5f9;color:#475569">📐 规则 ' + pc + '%</span>';
            return '<label style="display:flex;gap:8px;align-items:flex-start;background:#fff;border:1px solid ' + (on ? '#bfdbfe' : '#e2e8f0') + ';border-radius:8px;padding:8px 10px;cursor:pointer">'
                + '<input type="checkbox" class="rcPick" value="' + esc(c.key) + '"' + (on ? ' checked' : '') + ' style="margin-top:2px">'
                + '<span style="flex:1;min-width:0">'
                + '<span style="font-size:0.68rem;color:#94a3b8">' + esc(String(r.datetime || '').slice(0, 16)) + ' ' + badge + '</span>'
                + '<span style="display:block;font-size:0.75rem;color:#1e293b;line-height:1.55;margin-top:2px">' + esc(String(r.content || '').slice(0, 160)) + '</span>'
                + (c.reason ? '<span style="display:block;font-size:0.66rem;color:#7c3aed;margin-top:2px">理由：' + esc(c.reason) + '</span>' : '')
                + '<span style="display:block;font-size:0.66rem;color:#94a3b8;margin-top:2px">' + esc(r.unit || '') + '</span>'
                + '</span></label>';
        }

        var aiStrong = cands.filter(function (c) { return c.source === 'ai' && c.level === 'strong'; });
        var aiWeak = cands.filter(function (c) { return c.source === 'ai' && c.level === 'weak'; });
        var rgStrong = cands.filter(function (c) { return c.source === 'rule' && c.level === 'strong'; });
        var rgWeak = cands.filter(function (c) { return c.source === 'rule' && c.level === 'weak'; });

        // AI 状态条：把「谁参与、花了多久、是否命中缓存」摆明，用户才能判断可信度
        var aiLine;
        if (aiRes && aiRes.pairs) {
            aiLine = '<span style="color:#7c3aed">✨ AI 已分析 ' + num(aiRes.stats && aiRes.stats.issues) + ' 条记录，命中 ' + aiRes.pairs.length + ' 条'
                + (aiRes.stats && aiRes.stats.cached ? '（命中缓存，未重复请求）' : '，耗时 ' + (Math.round(num(aiRes.stats && aiRes.stats.ms) / 100) / 10) + 's') + '</span>';
        } else if (!(window.riskAiMatch && window.riskAiMatch.available())) {
            aiLine = '<span style="color:#b45309">⚠️ 未配置 API Key 或当前离线 —— 当前只用关键词规则匹配（录入不受影响）</span>';
        } else {
            aiLine = '<span style="color:#64748b">可点右侧「✨ AI 智能匹配」，由模型识别规则看不出的同义表述</span>';
        }

        body += '<div style="background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px">'
            + '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap">'
            + '<span style="font-weight:700;font-size:0.78rem;color:#1e293b">🔎 检查发现的问题</span>'
            + '<span style="flex:1"></span>'
            + '<button class="rc-btn" style="' + (_aiBusy ? 'opacity:.55;cursor:wait' : 'border-color:#7c3aed;color:#7c3aed;background:#f5f3ff') + '" onclick="riskCovAiRun(' + riskId + ',\'' + esc(month) + '\')">' + (_aiBusy ? '✨ AI 分析中…' : '✨ AI 智能匹配') + '</button>'
            + '</div>'
            + '<div style="font-size:0.68rem;margin-bottom:8px;line-height:1.6" id="rcAiLine">' + aiLine + '</div>'
            + '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">'
            + '<span style="font-size:0.66rem;color:#94a3b8">未勾选的强匹配 = 人工排除，保存后不再自动并入</span>'
            + '<span style="flex:1"></span>'
            + '<input type="text" id="rcKw" placeholder="按关键词搜全部检查记录" oninput="riskCovSearchKw(' + riskId + ',\'' + esc(month) + '\')" style="padding:3px 8px;border:1px solid #e2e8f0;border-radius:6px;font-size:0.72rem;width:170px">'
            + '</div>';
        if (aiStrong.length) {
            body += '<div style="font-size:0.68rem;color:#7c3aed;font-weight:600;margin:6px 0 4px">✨ AI 强匹配（默认勾选）</div>';
            body += '<div style="display:flex;flex-direction:column;gap:6px;max-height:190px;overflow:auto">' + aiStrong.map(candRow).join('') + '</div>';
        }
        if (rgStrong.length) {
            body += '<div style="font-size:0.68rem;color:#2563eb;font-weight:600;margin:8px 0 4px">📐 规则强匹配（默认勾选）</div>';
            body += '<div style="display:flex;flex-direction:column;gap:6px;max-height:190px;overflow:auto">' + rgStrong.map(candRow).join('') + '</div>';
        }
        var weakAll = aiWeak.concat(rgWeak);
        if (weakAll.length) {
            body += '<div style="font-size:0.68rem;color:#d97706;font-weight:600;margin:8px 0 4px">待确认（AI 弱匹配 / 规则弱匹配，默认不勾）</div>';
            body += '<div style="display:flex;flex-direction:column;gap:6px;max-height:150px;overflow:auto">' + weakAll.slice(0, 16).map(candRow).join('') + '</div>';
        }
        if (!cands.length) {
            body += '<div style="padding:14px;text-align:center;color:#94a3b8;font-size:0.74rem">本月台帐里没有与该风险匹配的记录；可用右上角关键词搜索，或先在「检查信息」里录入检查记录</div>';
        }
        body += '<div id="rcCandSearch" style="display:flex;flex-direction:column;gap:6px;max-height:180px;overflow:auto;margin-top:6px"></div>';
        body += '</div>';

        // 已有记录（同风险同月多范围时）
        if (list.length > 1) {
            body += '<div style="margin-top:10px;font-size:0.7rem;color:#64748b">该风险本月已有 ' + list.length + ' 条记录：'
                + list.map(function (c) { return '<span class="rc-tag" style="margin-right:4px">' + esc(c.scope || '未填范围') + ' · ' + num(c.doneQty) + '/' + num(c.expectQty) + '</span>'; }).join('')
                + '（保存将更新第一条）</div>';
        }

        openModal_(title, body,
            '<button class="btn btn-secondary" onclick="closeModal(\'riskCovModal\')">取消</button>'
            + (cur ? '<button class="btn btn-danger" onclick="riskCovDelCheck(' + cur.id + ',' + riskId + ')">删除本条</button>' : '')
            + '<button class="btn btn-primary" onclick="riskCovSave(' + riskId + ')">保存</button>');

        // ── 自动触发（有条件才跑，避免无意义开销）──────────────────────────────
        //   条件全部满足才请求模型：AI 可用 + 自动开关开 + 本月有记录
        //   + **规则一条强匹配都没有**（规则能定的不麻烦模型）+ 尚无落库的 AI 结果 + 不是重绘
        if (!(opts && opts.noAuto)
            && window.riskAiMatch && window.riskAiMatch.available() && window.riskAiMatch.autoEnabled()
            && !aiRes && !m.strong.length && poolOf(month).length) {
            setTimeout(function () { window.riskCovAiRun(riskId, month, 1); }, 60);
        }
    };

    function scopeOptions() {
        var set = {}, out = [];
        _issueCache.forEach(function (r) {
            if (r.unit && !set[r.unit]) { set[r.unit] = 1; out.push(r.unit); }
        });
        return out.slice(0, 400).map(function (u) { return '<option value="' + esc(u) + '"></option>'; }).join('');
    }

    window.riskCovSearchKw = function (riskId, month) {
        var kw = String((document.getElementById('rcKw') || {}).value || '').trim();
        var box = document.getElementById('rcCandSearch');
        if (!box) return;
        if (!kw) { box.innerHTML = ''; return; }
        var hit = _issueCache.filter(function (r) {
            return (String(r.content || '') + ' ' + String(r.unit || '') + ' ' + String(r.regulation || '')).indexOf(kw) >= 0;
        }).slice(0, 30);
        box.innerHTML = hit.length
            ? hit.map(function (r) {
                return '<label style="display:flex;gap:8px;align-items:flex-start;background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:8px 10px;cursor:pointer">'
                    + '<input type="checkbox" class="rcPick" value="' + esc(issueKey(r)) + '" style="margin-top:2px">'
                    + '<span style="flex:1;min-width:0"><span style="font-size:0.68rem;color:#94a3b8">' + esc(String(r.datetime || '').slice(0, 16)) + (monthOf(r.datetime) !== month ? ' · ⚠ 非本月' : '') + '</span>'
                    + '<span style="display:block;font-size:0.75rem;color:#1e293b;line-height:1.55;margin-top:2px">' + esc(String(r.content || '').slice(0, 160)) + '</span>'
                    + '<span style="display:block;font-size:0.66rem;color:#94a3b8;margin-top:2px">' + esc(r.unit || '') + '</span></span></label>';
            }).join('')
            : '<div style="padding:10px;color:#94a3b8;font-size:0.74rem">没有命中「' + esc(kw) + '」的检查记录</div>';
    };

    window.riskCovSave = async function (riskId) {
        var it = itemById(riskId);
        if (!it) return;
        var month = String((document.getElementById('rcMonth') || {}).value || '').trim();
        var scope = String((document.getElementById('rcScope') || {}).value || '').trim();
        var expectRaw = num((document.getElementById('rcExpect') || {}).value);
        var done = num((document.getElementById('rcDone') || {}).value);
        var note = String((document.getElementById('rcNote') || {}).value || '').trim();

        // —— 校验规则（逐条给可执行提示，不静默纠正）
        if (!/^\d{4}-\d{2}$/.test(month)) { toast('检查月份格式应为 YYYY-MM', true); return; }
        if (!(expectRaw >= 1)) { toast('应检查数量至少为 1', true); return; }
        if (done < 0) { toast('已检查数量不能为负', true); return; }
        if (done > expectRaw && !confirm('已检查 ' + done + ' 次 > 应检查 ' + expectRaw + ' 次，确认保存？（覆盖率会按 100% 显示）')) return;

        var picks = [];
        document.querySelectorAll('#riskCovModal input.rcPick:checked').forEach(function (el) { picks.push(el.value); });
        // 关联问题必须真的存在于台帐
        var bad = picks.filter(function (k) { return !issueOfKey(k); });
        if (bad.length) { toast('有 ' + bad.length + ' 条关联问题在台帐中已不存在，已自动剔除，请重试', true); picks = picks.filter(function (k) { return issueOfKey(k); }); }
        var offMonth = picks.filter(function (k) { var r = issueOfKey(k); return monthOf(r.datetime) !== month; });
        if (offMonth.length && !confirm('有 ' + offMonth.length + ' 条问题不属于 ' + month + '，仍要关联吗？（用于补录跨月发现的问题）')) {
            picks = picks.filter(function (k) { return offMonth.indexOf(k) < 0; });
        }

        // 同一「风险+月份+范围」唯一：新记录与已有记录冲突时提示
        var dup = _checks.filter(function (c) {
            return String(c.riskId) === String(riskId) && c.month === month && String(c.scope || '') === scope;
        });
        var cur = checksOf(riskId, month)[0] || null;
        if (dup.length && (!cur || String(dup[0].id) !== String(cur.id))) {
            if (!confirm('已存在同一「风险 + 月份 + 范围」的记录，继续保存会产生两条并列记录，确认？')) return;
        }

        var obj = cur ? Object.assign({}, cur) : { riskId: riskId, createdAt: nowStr() };
        obj.month = month; obj.riskId = riskId; obj.scope = scope;
        obj.expectQty = Math.round(expectRaw); obj.doneQty = Math.round(done);
        // 自动匹配里被取消勾选的 = 人工排除：记进 excludeKeys，下次统计不再自动并入。
        //   规则强匹配与 AI 强匹配合并计算 —— 用户取消 AI 的建议同样要记住。
        var autoKeys = matchIssues(it, month).strong.map(function (o) { return issueKey(o.rec); });
        aiStrongKeys(it.id, month).forEach(function (k) { if (autoKeys.indexOf(k) < 0) autoKeys.push(k); });
        obj.excludeKeys = autoKeys.filter(function (k) { return picks.indexOf(k) < 0; });
        obj.issueKeys = picks;
        obj.note = note;
        obj.status = picks.length ? '发现问题上账' : (done > 0 ? '已检查未发现' : '未检查');
        obj.updatedAt = nowStr();

        try {
            await dbPut(S_CHECKS, obj);
            _loaded = false;
            await load(true);
            afterWrite();
            window.closeModal('riskCovModal');
            toast('已保存：' + (it.name || '') + ' · ' + month);
            window.riskCoverageRender();
        } catch (e) { toast('保存失败：' + (e && e.message ? e.message : e), true); }
    };

    window.riskCovDelCheck = async function (id, riskId) {
        if (!confirm('删除这条月度检查记录？（只删本模块的月度记录，不影响台帐里的检查信息）')) return;
        try {
            await dbDel(S_CHECKS, id);
            _loaded = false;
            await load(true);
            afterWrite();
            window.closeModal('riskCovModal');
            toast('已删除');
            window.riskCoverageRender();
        } catch (e) { toast('删除失败：' + (e && e.message ? e.message : e), true); }
    };

    // ---------------------------------------------------------------- AI 智能匹配
    // AI 失败原因 → 人话（用户看到的是「为什么没用上 AI」而不是错误码）
    function aiErrText(err) {
        var m = {
            'no-key': '未配置 API Key',
            offline: '当前离线',
            timeout: 'AI 响应超时',
            busy: '已有 AI 任务在跑',
            parse: 'AI 返回内容无法解析',
            empty: 'AI 返回为空',
            'no-records': '本月台帐没有检查记录',
            net: '网络异常'
        };
        if (m[err]) return m[err];
        if (/^http-401|^http-403/.test(err)) return 'API Key 无效或无权限';
        if (/^http-429/.test(err)) return '调用频率超限';
        if (/^http-4/.test(err)) return '请求被拒绝（' + err + '）';
        return 'AI 调用失败（' + (err || '未知错误') + '）';
    }

    /**
     * 单条风险跑一次 AI 匹配（手动按钮 / 打开录入窗时的自动触发都走这里）。
     * silent=1：自动触发，成功不弹 toast，失败只在候选区提示。
     */
    window.riskCovAiRun = async function (riskId, month, silent) {
        var it = itemById(riskId);
        if (!it) return;
        month = month || _st.month || curMonth();
        if (!window.riskAiMatch) { toast('AI 匹配模块未加载，请刷新后重试', true); return; }
        if (!window.riskAiMatch.available()) { toast(aiErrText(window.riskAiMatch ? (localStorage.getItem('ds_api_key_v1') ? 'offline' : 'no-key') : 'net') + '，AI 匹配不可用', true, 4200); return; }
        if (_aiBusy) return;

        // 先接住用户当前“已勾选”的，AI 回来重绘时不丢人为修改
        // （只保留勾选态：未勾选不能反推成排除，原因见 _keepPicked 旁注释）
        try {
            var keep = [];
            document.querySelectorAll('#riskCovModal input.rcPick').forEach(function (el) {
                if (el.checked) keep.push(el.value);
            });
            _keepPicked = keep;
        } catch (e) { }

        _aiBusy = true;
        var line = document.getElementById('rcAiLine');
        if (line && !silent) line.innerHTML = '<span style="color:#7c3aed">✨ AI 正在分析本月记录…</span>';
        try {
            var res = await window.riskAiMatch.pairsForItem(it, month, poolOf(month));
            if (res.mode !== 'ai') {
                var why = aiErrText(res.error);
                if (!silent) toast(why + '，已使用关键词规则匹配', true, 4200);
                var l2 = document.getElementById('rcAiLine');
                if (l2) l2.innerHTML = '<span style="color:#b45309">⚠️ ' + esc(why) + '，当前结果为关键词规则匹配</span>';
                return;
            }
            var rec = {
                k: String(riskId) + '|' + month, riskId: riskId, month: month,
                pairs: (res.pairs || []).map(function (p) { return { key: p.key, conf: p.conf, reason: p.reason }; }),
                stats: res.stats, at: nowStr()
            };
            await dbPut(S_AI, rec);
            _ai[rec.k] = rec;
            afterWrite();
            if (!silent) toast('AI 匹配完成：命中 ' + rec.pairs.length + ' 条');
            var modal = document.getElementById('riskCovModal');
            if (modal && modal.classList.contains('active')) window.riskCovEdit(riskId, month, { noAuto: 1 });
            window.riskCoverageRender();
        } catch (e) {
            toast('AI 匹配失败：' + (e && e.message ? e.message : e), true);
        } finally {
            _aiBusy = false;
        }
    };

    /** 批量：当月所有在册风险一次跑完（内部分批，逐风险落库） */
    window.riskCovAiBatch = async function () {
        await load();
        var month = _st.month || curMonth();
        if (!window.riskAiMatch) { toast('AI 匹配模块未加载，请刷新后重试', true); return; }
        if (!window.riskAiMatch.available()) { toast('未配置 API Key 或当前离线，AI 匹配不可用', true, 4200); return; }
        if (_aiBusy) { toast('已有 AI 任务在进行中，请稍候', true); return; }
        var pool = poolOf(month);
        if (!pool.length) { toast(month + ' 台帐里没有检查记录，无需匹配', true); return; }
        var items = _items.filter(function (it) { return it.active !== false; });
        if (!items.length) { toast('风险清单为空，请先导入清单', true); return; }

        _aiBusy = true;
        toast('✨ AI 正在匹配 ' + items.length + ' 条风险 × ' + pool.length + ' 条记录…', false, 9000);
        try {
            var res = await window.riskAiMatch.pairsForMonth(month, items, pool);
            if (res.mode !== 'ai') {
                toast(aiErrText(res.error) + '，已保留关键词规则匹配结果', true, 4200);
                return;
            }
            var byItem = res.byItem || {};
            for (var i = 0; i < items.length; i++) {
                var it = items[i], k = String(it.id) + '|' + month;
                var arr = (byItem[it.id] || []).map(function (p) { return { key: p.key, conf: p.conf, reason: p.reason }; });
                var obj = { k: k, riskId: it.id, month: month, pairs: arr, stats: res.stats, at: nowStr() };
                await dbPut(S_AI, obj);   // 无命中的也写空数组：覆盖上一次的过期匹配
                _ai[k] = obj;
            }
            afterWrite();
            toast('AI 匹配完成：命中 ' + res.pairs.length + ' 条（强 ' + (res.stats.strong || 0) + ' / 弱 ' + (res.stats.weak || 0) + '）');
            window.riskCoverageRender();
            window.riskCovAiResult(month);
        } catch (e) {
            toast('AI 批量匹配失败：' + (e && e.message ? e.message : e), true);
        } finally {
            _aiBusy = false;
        }
    };

    /** AI 结果明细（记录 → 风险 + 置信度 + 理由），批量跑完后自动展示一次 */
    window.riskCovAiResult = function (month) {
        month = month || _st.month || curMonth();
        var rows = [];
        Object.keys(_ai).forEach(function (k) {
            var a = _ai[k];
            if (!a || a.month !== month || !a.pairs) return;
            var it = itemById(a.riskId);
            if (!it) return;
            a.pairs.forEach(function (p) {
                var rec = issueOfKey(p.key);
                if (!rec) return;
                rows.push({ it: it, rec: rec, conf: p.conf, reason: p.reason });
            });
        });
        rows.sort(function (a, b) { return b.conf - a.conf; });
        var th = (window.riskAiMatch && window.riskAiMatch.CFG) ? window.riskAiMatch.CFG.strong : 0.7;
        var body = '<div style="font-size:0.74rem;color:#64748b;margin-bottom:10px">' + esc(month)
            + ' · 共 <strong style="color:#7c3aed">' + rows.length + '</strong> 条 AI 配对（强匹配 ' + rows.filter(function (x) { return x.conf >= th; }).length + ' 条，已自动计入「发现问题」）</div>';
        if (!rows.length) {
            body += '<div style="padding:22px;text-align:center;color:#94a3b8;font-size:0.78rem">本月没有 AI 命中的配对；说明台帐里的问题与风险清单的检查重点没有语义对应</div>';
        } else {
            body += '<div style="display:flex;flex-direction:column;gap:8px;max-height:420px;overflow:auto">';
            rows.forEach(function (x) {
                var strong = x.conf >= th;
                body += '<div style="background:#fff;border:1px solid ' + (strong ? '#ddd6fe' : '#e2e8f0') + ';border-radius:10px;padding:9px 12px">'
                    + '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:5px">'
                    + '<span style="font-size:0.62rem;padding:1px 6px;border-radius:999px;background:' + (strong ? '#f5f3ff' : '#f1f5f9') + ';color:' + (strong ? '#7c3aed' : '#64748b') + '">' + (strong ? '强匹配' : '弱匹配') + ' ' + Math.round(x.conf * 100) + '%</span>'
                    + '<span style="font-size:0.72rem;color:#1e293b;font-weight:600">→ ' + esc(x.it.name || '') + '</span>'
                    + (x.reason ? '<span style="font-size:0.66rem;color:#7c3aed">理由：' + esc(x.reason) + '</span>' : '')
                    + '</div>'
                    + '<div style="font-size:0.74rem;color:#334155;line-height:1.55">' + esc(String(x.rec.content || '').slice(0, 120)) + '</div>'
                    + '<div style="font-size:0.66rem;color:#94a3b8;margin-top:4px">' + esc(String(x.rec.datetime || '').slice(0, 16)) + ' · ' + esc(x.rec.unit || '') + '</div>'
                    + '</div>';
            });
            body += '</div>';
        }
        openModal_('✨ AI 匹配结果 · ' + month, body,
            '<button class="btn btn-secondary" onclick="closeModal(\'riskCovModal\')">关闭</button>');
    };

    // ---------------------------------------------------------------- 风险清单维护 / 导入
    window.riskCovManage = async function (focusImport) {
        await load();
        var body = '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px">'
            + '<button class="rc-btn pri" onclick="riskCovPickFile()">⬆ 导入 Excel / CSV</button>'
            + '<button class="rc-btn" onclick="riskCovPasteBox()">📋 粘贴表格导入</button>'
            + '<button class="rc-btn" onclick="riskCovNewItem()">＋ 新增一条</button>'
            + '<span style="flex:1"></span><span style="font-size:0.7rem;color:#94a3b8">共 ' + _items.length + ' 条</span>'
            + '<input type="file" id="rcFile" accept=".xlsx,.xls,.csv,.txt" style="display:none" onchange="riskCovImportFile(this)">'
            + '</div>';
        if (focusImport === 1) {
            body += '<div style="font-size:0.72rem;color:#b45309;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:8px 10px;margin-bottom:10px">'
                + '表头需含：序号 / 风险类别 / 风险名称 / 检查重点内容 / 等级 / 专业 / 检查人 / 发现问题（列顺序任意，可缺列）。导入按「风险类别 + 风险名称」去重，重复条目会更新而不是新增。</div>';
        }
        if (!_items.length) {
            body += '<div style="padding:24px;text-align:center;color:#94a3b8;font-size:0.78rem">暂无风险条目，请先导入或新增</div>';
        } else {
            body += '<div style="max-height:420px;overflow:auto;border:1px solid #e2e8f0;border-radius:8px"><table style="width:100%;border-collapse:collapse;font-size:0.73rem">'
                + '<thead><tr style="background:#f8fafc;position:sticky;top:0"><th style="padding:6px 8px;text-align:left">#</th><th style="padding:6px 8px;text-align:left">风险类别</th><th style="padding:6px 8px;text-align:left">风险名称</th><th style="padding:6px 8px;text-align:left">等级 / 专业</th><th style="padding:6px 8px;text-align:right">月应检</th><th style="padding:6px 8px;text-align:center">操作</th></tr></thead><tbody>';
            _items.forEach(function (it) {
                body += '<tr>'
                    + '<td style="padding:5px 8px;border-bottom:1px solid #f1f5f9;color:#94a3b8">' + esc(it.seq || it.id) + '</td>'
                    + '<td style="padding:5px 8px;border-bottom:1px solid #f1f5f9">' + esc(it.category || '') + '</td>'
                    + '<td style="padding:5px 8px;border-bottom:1px solid #f1f5f9">' + esc(it.name || '') + (it.active === false ? ' <span class="rc-tag">已停用</span>' : '') + '</td>'
                    + '<td style="padding:5px 8px;border-bottom:1px solid #f1f5f9">' + levelTag(it.level) + ' <span class="rc-tag">' + esc(it.trade || '') + '</span></td>'
                    + '<td style="padding:5px 8px;border-bottom:1px solid #f1f5f9;text-align:right">' + num(it.monthlyTarget) + '</td>'
                    + '<td style="padding:5px 8px;border-bottom:1px solid #f1f5f9;text-align:center;white-space:nowrap">'
                    + '<button class="rc-btn" onclick="riskCovNewItem(' + it.id + ')">编辑</button> '
                    + '<button class="rc-btn" onclick="riskCovToggleItem(' + it.id + ')">' + (it.active === false ? '启用' : '停用') + '</button> '
                    + '<button class="rc-btn" onclick="riskCovRemoveItem(' + it.id + ')">删除</button></td>'
                    + '</tr>';
            });
            body += '</tbody></table></div>';
        }
        body += '<div style="font-size:0.68rem;color:#94a3b8;margin-top:8px">「月应检」= 该风险每个月的应检查次数，默认 1；录入月度检查时会带出该值，可按实际范围调整。停用只影响统计视图，不删历史记录。</div>';
        openModal_('🗂 风险清单', body);
    };

    window.riskCovPickFile = function () { var f = document.getElementById('rcFile'); if (f) f.click(); };

    window.riskCovNewItem = function (id) {
        var it = id ? itemById(id) : null;
        var body = '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px">'
            + '<label style="font-size:0.72rem;color:#475569">序号<input id="riSeq" value="' + esc(it ? it.seq : (_items.length + 1)) + '" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem"></label>'
            + '<label style="font-size:0.72rem;color:#475569">风险类别<input id="riCat" value="' + esc(it ? it.category : '') + '" placeholder="如：施工 / 消防 / 劳动安全" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem"></label>'
            + '<label style="font-size:0.72rem;color:#475569">等级<select id="riLevel" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem">'
            + LEVELS.map(function (l) { return '<option value="' + l + '"' + (it && it.level === l ? ' selected' : '') + '>' + l + '</option>'; }).join('') + '</select></label>'
            + '<label style="font-size:0.72rem;color:#475569">专业<input id="riTrade" value="' + esc(it ? it.trade : '') + '" placeholder="电务 / 工务 / 供电…" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem"></label>'
            + '<label style="font-size:0.72rem;color:#475569">检查人<input id="riOwner" value="' + esc(it ? it.owner : '') + '" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem"></label>'
            + '<label style="font-size:0.72rem;color:#475569">月应检次数<input type="number" min="1" id="riTarget" value="' + esc(it ? (it.monthlyTarget || 1) : 1) + '" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem"></label>'
            + '<label style="font-size:0.72rem;color:#475569;grid-column:1/-1">风险名称<input id="riName" value="' + esc(it ? it.name : '') + '" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem"></label>'
            + '<label style="font-size:0.72rem;color:#475569;grid-column:1/-1">检查重点内容<textarea id="riFocus" rows="4" style="width:100%;margin-top:4px;padding:6px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem;line-height:1.6">' + esc(it ? it.focus : '') + '</textarea></label>'
            + '</div>';
        openModal_(it ? '✏️ 编辑风险条目' : '＋ 新增风险条目', body,
            '<button class="btn btn-secondary" onclick="riskCovManage()">返回清单</button>'
            + '<button class="btn btn-primary" onclick="riskCovSaveItem(' + (it ? it.id : 0) + ')">保存</button>');
    };

    window.riskCovSaveItem = async function (id) {
        var name = String((document.getElementById('riName') || {}).value || '').trim();
        if (!name) { toast('风险名称不能为空', true); return; }
        var obj = id ? Object.assign({}, itemById(id)) : {};
        obj.seq = String((document.getElementById('riSeq') || {}).value || '').trim();
        obj.category = String((document.getElementById('riCat') || {}).value || '').trim();
        obj.name = name;
        obj.level = String((document.getElementById('riLevel') || {}).value || '').trim();
        obj.trade = String((document.getElementById('riTrade') || {}).value || '').trim();
        obj.owner = String((document.getElementById('riOwner') || {}).value || '').trim();
        obj.monthlyTarget = Math.max(1, Math.round(num((document.getElementById('riTarget') || {}).value) || 1));
        obj.focus = String((document.getElementById('riFocus') || {}).value || '').trim();
        obj.active = obj.active !== false;
        obj.updatedAt = nowStr();
        try {
            await dbPut(S_ITEMS, obj);
            _loaded = false;
            await load(true);
            afterWrite();
            toast('已保存风险条目');
            window.riskCovManage();
        } catch (e) { toast('保存失败：' + (e && e.message ? e.message : e), true); }
    };

    window.riskCovToggleItem = async function (id) {
        var it = itemById(id); if (!it) return;
        it.active = it.active === false;
        it.updatedAt = nowStr();
        try {
            await dbPut(S_ITEMS, it);
            _loaded = false; await load(true); afterWrite();
            window.riskCovManage();
        } catch (e) { toast('操作失败：' + (e && e.message ? e.message : e), true); }
    };

    window.riskCovRemoveItem = async function (id) {
        var it = itemById(id); if (!it) return;
        var n = _checks.filter(function (c) { return String(c.riskId) === String(id); }).length;
        if (!confirm('删除风险「' + (it.name || '') + '」？' + (n ? '其名下 ' + n + ' 条月度检查记录也会一起删除。' : '') + '（台帐里的检查信息不受影响）')) return;
        try {
            for (var i = 0; i < _checks.length; i++) {
                if (String(_checks[i].riskId) === String(id)) await dbDel(S_CHECKS, _checks[i].id);
            }
            await dbDel(S_ITEMS, id);
            _loaded = false; await load(true); afterWrite();
            toast('已删除风险条目');
            window.riskCovManage();
        } catch (e) { toast('删除失败：' + (e && e.message ? e.message : e), true); }
    };

    // 解析二维表 → 风险条目（表头模糊匹配，允许列顺序变化 / 缺列）
    function parseRows(aoa) {
        var hi = -1;
        for (var i = 0; i < Math.min(aoa.length, 15); i++) {
            var line = (aoa[i] || []).join('|');
            if (/风险名称/.test(line) && /(检查重点|风险类别|等级)/.test(line)) { hi = i; break; }
        }
        if (hi < 0) return null;
        var head = (aoa[hi] || []).map(function (h) { return String(h == null ? '' : h).replace(/[\s　]/g, ''); });
        var cols = {};
        head.forEach(function (h, idx) {
            Object.keys(HEAD_MAP).forEach(function (k) {
                var f = HEAD_MAP[k];
                if (cols[f] === undefined && h && h.indexOf(k) >= 0) cols[f] = idx;
            });
        });
        if (cols.name === undefined) return null;
        var out = [];
        for (var r = hi + 1; r < aoa.length; r++) {
            var row = aoa[r] || [];
            var o = {};
            Object.keys(cols).forEach(function (f) {
                var v = row[cols[f]];
                o[f] = String(v == null ? '' : v).replace(/\r/g, '').trim();
            });
            if (!o.name && !o.focus) continue;
            if (/^合计|^备注|^说明/.test(o.name || '')) continue;
            out.push(o);
        }
        return out;
    }

    async function importRows(list, from) {
        if (!list || !list.length) { toast('没有解析到有效行（请确认表头含「风险名称」）', true); return; }
        var byKey = {};
        _items.forEach(function (it) { byKey[(it.category || '') + '|' + (it.name || '')] = it; });
        var add = 0, upd = 0;
        for (var i = 0; i < list.length; i++) {
            var o = list[i];
            if (!o.name) continue;
            var k = (o.category || '') + '|' + o.name;
            var obj = byKey[k] ? Object.assign({}, byKey[k]) : { active: true, monthlyTarget: 1, createdAt: nowStr() };
            if (o.seq) obj.seq = o.seq;
            if (o.category) obj.category = o.category;
            obj.name = o.name;
            if (o.focus) obj.focus = o.focus;
            if (o.level) obj.level = o.level;
            if (o.trade) obj.trade = o.trade;
            if (o.owner) obj.owner = o.owner;
            if (o.foundIssues) obj.foundIssues = o.foundIssues;
            obj.updatedAt = nowStr();
            if (!obj.monthlyTarget) obj.monthlyTarget = 1;
            await dbPut(S_ITEMS, obj);
            if (byKey[k]) upd++; else add++;
        }
        _loaded = false;
        await load(true);
        afterWrite();
        toast('导入完成：新增 ' + add + ' 条，更新 ' + upd + ' 条（来源：' + from + '）');
        window.riskCovManage();
    }

    window.riskCovImportFile = async function (input) {
        var f = input && input.files && input.files[0];
        if (!f) return;
        try {
            if (!(await window.requireLib(LIB_XLSX, { feature: '风险清单导入' }))) { input.value = ''; return; }
            if (typeof XLSX === 'undefined') { toast('Excel 解析组件未加载，请联网后重试', true); input.value = ''; return; }
            var buf = await f.arrayBuffer();
            var wb = XLSX.read(buf, { type: 'array' });
            var rows = null;
            for (var i = 0; i < wb.SheetNames.length && !rows; i++) {
                var aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[i]], { header: 1, defval: '', raw: false });
                rows = parseRows(aoa);
            }
            if (!rows) { toast('没找到风险清单表头（需含「风险名称」列）', true); input.value = ''; return; }
            await importRows(rows, f.name);
            input.value = '';
        } catch (e) {
            input.value = '';
            toast('导入失败：' + (e && e.message ? e.message : e), true);
        }
    };

    window.riskCovPasteBox = function () {
        var body = '<div style="font-size:0.74rem;color:#64748b;margin-bottom:8px">从 Excel 里直接复制整块（含表头）粘贴到下面，列之间用 Tab 分隔；也可粘贴 CSV。</div>'
            + '<textarea id="rcPaste" rows="10" placeholder="序号&#9;风险类别&#9;风险名称&#9;检查重点内容&#9;等级&#9;专业&#9;检查人&#9;发现问题" style="width:100%;padding:8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.75rem;line-height:1.6;font-family:Consolas,monospace"></textarea>';
        openModal_('📋 粘贴导入风险清单', body,
            '<button class="btn btn-secondary" onclick="riskCovManage()">返回</button>'
            + '<button class="btn btn-primary" onclick="riskCovDoPaste()">解析并导入</button>');
    };

    window.riskCovDoPaste = async function () {
        var txt = String((document.getElementById('rcPaste') || {}).value || '');
        if (!txt.trim()) { toast('请先粘贴内容', true); return; }
        var aoa = txt.replace(/\r/g, '').split('\n').filter(function (l) { return l.trim() !== ''; }).map(function (l) {
            return l.indexOf('\t') >= 0 ? l.split('\t') : l.split(',');
        });
        var rows = parseRows(aoa);
        if (!rows) { toast('没识别到表头（需含「风险名称」列）', true); return; }
        await importRows(rows, '粘贴');
    };

    // ---------------------------------------------------------------- 导出
    window.riskCovExport = async function () {
        await load();
        if (!_items.length) { toast('暂无风险清单可导出', true); return; }
        if (!(await window.requireLib(LIB_XLSX, { feature: '风险覆盖导出' }))) return;
        if (typeof XLSX === 'undefined') { toast('导出组件未加载，请联网后重试', true); return; }
        var month = _st.month || curMonth();
        var aoa = [];
        aoa.push(['月度风险检查覆盖（' + month + '）']);
        aoa.push(['统计月份', month, '导出范围', (_st.trade || '全部专业') + ' / ' + (_st.level || '全部等级')]);
        aoa.push([]);
        aoa.push(['检查月份', '风险类别', '风险名称', '等级', '专业', '检查人', '检查对象或范围', '应检查数量', '已检查数量', '覆盖率', '发现问题数', '问题状态']);
        var totExp = 0, totDone = 0;
        _items.filter(function (it) { return it.active !== false; }).forEach(function (it) {
            if (_st.trade && it.trade !== _st.trade) return;
            if (_st.level && it.level !== _st.level) return;
            var ag = aggOf(it, month);
            totExp += ag.expect; totDone += ag.done;
            aoa.push([month, it.category || '', it.name || '', it.level || '', it.trade || '', it.owner || '',
                ag.scopes.join('；') || '', ag.expect, ag.done, ag.rate + '%', ag.issueKeys.length, ag.status]);
        });
        aoa.push([]);
        aoa.push(['合计', '', '', '', '', '', '', totExp, totDone, pct(Math.min(totDone, totExp || totDone), totExp || 1) + '%', '', '']);
        aoa.push(['口径：覆盖率 = 已检查次数 ÷ 应检查次数；发现问题一律取「检查信息」台帐原始记录，本表只记整改状态。']);
        var ws = XLSX.utils.aoa_to_sheet(aoa);
        ws['!cols'] = [{ wch: 12 }, { wch: 14 }, { wch: 32 }, { wch: 10 }, { wch: 8 }, { wch: 12 }, { wch: 28 }, { wch: 11 }, { wch: 11 }, { wch: 9 }, { wch: 11 }, { wch: 12 }];
        var wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, '月度风险覆盖');
        var out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
        var blob = new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        window.downloadBlob(blob, '月度风险检查覆盖_' + month + '.xlsx');
    };

    // ---------------------------------------------------------------- 对外 API（备份/恢复用）
    window.RiskCoverage = {
        DB_NAME: DB_NAME,
        STORES: [S_ITEMS, S_CHECKS, S_STATES],
        reload: function () { _loaded = false; return load(true); },
        items: function () { return _items.slice(); },
        checks: function () { return _checks.slice(); },
        states: function () { return Object.keys(_states).map(function (k) { return _states[k]; }); },
        render: function () { return window.riskCoverageRender(); }
    };

    // 首次挂载：如果当前就停在「月度风险检查覆盖」视图（折叠屏恢复 / 刷新），自动补渲染
    document.addEventListener('DOMContentLoaded', function () {
        var btn = document.querySelector('.issue-dim-btn[data-dim="riskcov"]');
        if (btn) btn.setAttribute('data-ready', '1');
    });
})();
