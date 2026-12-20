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
 *     给出候选问题并默认勾选强匹配（匹配率 > 50%，本地关键词与 AI 同一门槛，可逐条取消）。索引仍是台帐 id，不会产生副本。
 *   · 手动：候选里没有的，可「按关键词搜全部检查记录」再勾选，或直接新增一条
 *     检查记录（写入原台帐，与覆盖情况同源）。
 *   · 更新：问题内容以台帐为准；本模块只维护状态（待整改→整改中→已销号）与备注。
 *   · 校验：月份 YYYY-MM；应检查 ≥ 1；已检查 ≥ 0 且 ≤ 应检查（超出需二次确认）；
 *     同一「风险+月份+范围」不允许重复录入；关联问题必须存在于台帐，且月份一致
 *     （不一致时警告并由用户确认）。
 *
 * 【2026-12-15 新增】本地自动批判 + 「AI 提词 → 本地匹配 → AI 复核」三段流程
 *   上面两层（关键词规则 / AI 语义）解决的都是「把哪些记录算到这条风险头上」；
 *   批判解决的是另一个问题：「这么算回来到底靠不靠谱」。
 *   · 第一段（AI 提词，需点击）：由模型从「风险名称」提关键词，**至少 3 个**，
 *     名称里不到 3 个就从「检查内容」补；结果落库到 risk_items.aiKws，供本地匹配使用；
 *     没配 Key / 离线 / 模型失败时**不动原数据**，继续用本地铁路术语库的提词逻辑；
 *   · 第二段（本地匹配，自动）：用这批关键词算匹配率，≥50% 自动关联（与 AI 语义匹配同一门槛）；
 *   · 第三段（AI 复核，**必须手动点击**）：对已关联的记录逐条判「是否同类问题」，
 *     结论只作复核参考（显示在候选行），不自动执行、不改覆盖率、不改发现问题计数。
 *   · 结论：逐条给出「未覆盖 / 漏关联 / 关联无交集 / 覆盖不足 / 匹配充分 / 无判据」，
 *     并列出命中了哪些词 —— 可解释、可复核；批判本身仍是纯本地计算。
 * ========================================================================== */
(function () {
    'use strict';

    // v2（2026-12-03）：新增 risk_ai —— AI 匹配结果落库（按 风险id|月份 存一份），
    //   这样刷新/换页不用重新请求模型，aggOf 也能把它并入「发现问题」。走标准版本升级，不动既有 store。
    var DB_NAME = 'RailwayRiskCovDB_v1', DB_VER = 2;
    var S_ITEMS = 'risk_items', S_CHECKS = 'risk_checks', S_STATES = 'issue_states', S_AI = 'risk_ai';
    var LIB_XLSX = 'src/js/vendor/xlsx.full.min.js';
    var HOST_ID = 'issue-breakdownContent';

    /* 《风险清单》表头 → 内部字段
       【2026-12-15 修正·导入丢列】原实现要求「表头包含完整键名」才能识别，
       而实表列名常写作「检查重点」「检查内容」「检查要点」，都不含「检查重点内容」，
       于是这一列被静默丢弃（用户反馈"导入时检查重点内容未导入"）。
       现改为：每个字段给一组别名，**精确相等优先、包含兜底**；
       仍识别不到的列会回传给调用方明确提示，不再出现"列没了却没有任何提示"。 */
    var HEAD_ALIAS = {
        seq: ['序号', '顺序号', '编号'],
        category: ['风险类别', '风险分类', '类别'],
        name: ['风险名称', '风险点', '风险描述', '名称'],
        focus: ['检查重点内容', '检查内容', '检查重点', '重点内容', '检查要点', '检查项'],
        level: ['等级', '风险等级', '级别'],
        trade: ['专业', '专业类别', '所属专业'],
        owner: ['检查人', '责任人', '负责人'],
        foundIssues: ['发现问题', '已发现问题', '问题描述']
    };
    var HEAD_ORDER = ['seq', 'category', 'name', 'focus', 'level', 'trade', 'owner', 'foundIssues'];
    /* 【2026-12-15 用户口径】「专业」一格写了多个专业（如"车务 工务 电务 供电 房建 通信 机务 车辆系统"）
       时，按 8 个专业识别并**规范成一条里的多专业标签**（不再拆成多条记录）：
         · 【2026-12-15 用户口径·最终】多专业风险**显示为一栏**（一条记录），
           专业筛选时「只要命中所选专业之一」就显示整条（不按专业分开显示）；
         · 因此去重键回到「类别|名称」；trade 存规范串（如"车务、工务、电务…"），
           splitTrades 负责把历史写法（换行/空格/顿号/"各专业"）都识别成专业列表；
         · 只认这 8 个专业名（含"XX系统/XX段"等常见后缀写法）；认不出时保留原值，不丢信息。 */
    var TRADES8 = ['车务', '工务', '电务', '供电', '房建', '通信', '机务', '车辆'];
    function splitTrades(raw) {
        var s = String(raw || '');
        if (!s.trim()) return [''];
        // 【2026-12-15 用户口径】“各专业 / 全专业 / 所有专业”就是全部 8 个专业，不是某一个名叫“各专业”的类别
        if (/各专业|全专业|所有专业|全部专业/.test(s)) return TRADES8.slice();
        var out = [];
        TRADES8.forEach(function (t) { if (s.indexOf(t) >= 0) out.push(t); });
        if (!out.length) return [s.trim()];
        return out;
    }
    // 风险的专业列表（空 → []）；兼容历史多行/顿号/"各专业"写法
    function tradesOf(it) {
        var a = splitTrades(it && it.trade).filter(function (t) { return t && t.trim(); });
        return a;
    }
    // 界面上显示的专业文本（多专业用顿号连成一行，不再是多行/多列）
    function tradeLabel(it) {
        var a = tradesOf(it);
        return a.length ? a.join('、') : '';
    }
    // 多专业风险：任一专业命中即算专业对得上（筛选、自动关联都用这一口径）
    function tradeHitAny(tradeRaw, tx) {
        var ts = splitTrades(tradeRaw).filter(function (t) { return t && t.trim(); });
        if (!ts.length) return true;
        for (var i = 0; i < ts.length; i++) { if (tradeHit(ts[i], tx)) return true; }
        return false;
    }
    var LEVELS = ['重大风险', '较大风险', '一般风险', '低风险'];
    var STATUS_LIST = ['未检查', '已检查未发现', '发现问题上账', '整改中', '已销号'];
    var ISSUE_STATUS = ['待整改', '整改中', '已销号'];

    var _items = [], _checks = [], _states = {}, _ai = {}, _issueCache = [];
    var _checkIdx = null;      // 风险id|月份 → 检查记录数组（按 key 取，避免每次 O(全部记录) 过滤）
    var _loaded = false, _busy = false;
    var _aiBusy = false;       // AI 匹配进行中（按钮置灰 + 防止重复点）
    var _keepPicked = null;    // AI 回来重绘录入窗时，暂存用户已勾选的记录 id
    // 注意：**不要**用「重绘前未勾选的」去反推人工排除 —— AI 请求发生在弹窗刚打开时，
    //   那时强匹配还没出现（未勾选是"本来没有"而不是"用户取消"），反推会把 AI 刚补上的
    //   强匹配当成人工排除，实测导致 AI 命中却默认不勾。人工排除只认已落库的 excludeKeys。
    var _st = { month: '', trade: '', level: '', gap: false, checkDept: '' };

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
    /* 单事务批量写（性能）：AI 批量提词/匹配一次要落 200 条结果，
       逐条 dbPut = 200 个事务（实测 ~190ms 且放大手机端 I/O）；合并成一个事务后只提交一次。 */
    function dbPutMany(store, objs) {
        if (!objs || !objs.length) return Promise.resolve([]);
        return openDB().then(function (d) {
            return new Promise(function (res, rej) {
                var tx = d.transaction(store, 'readwrite');
                var st = tx.objectStore(store);
                var keys = [];
                for (var i = 0; i < objs.length; i++) {
                    (function (req, idx) {
                        req.onsuccess = function () { keys[idx] = req.result; };
                    })(st.put(objs[i]), i);
                }
                tx.oncomplete = function () { res(keys); };
                tx.onerror = function () { rej(tx.error || new Error('批量写入失败')); };
                tx.onabort = function () { rej(tx.error || new Error('批量写入中止')); };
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
    /* 【2026-12-17 用户口径】检查部门（一级~二级，逗号并列二级单位）：
       解析函数由 issue.js 统一提供（window.issueParseCheckDepts）；这里做同口径兜底，
       保证即使 issue.js 未加载或旧缓存也能按二级单位筛选。
       一条记录含多个并列二级单位时，按任一二级单位筛选都能命中（各算一件）。 */
    function parseCheckDepts(raw) {
        if (typeof window.issueParseCheckDepts === 'function') {
            try { return window.issueParseCheckDepts(raw) || []; } catch (e) { }
        }
        var s = String(raw == null ? '' : raw).replace(/\u3000/g, ' ').trim();
        if (!s) return [];
        var segs = s.split(/[,，;；、]+/).map(function (x) { return x.trim(); }).filter(Boolean);
        var out = [], seen = {}, lastUnit = '';
        segs.forEach(function (seg) {
            var parts = seg.split(/[~～>＞]+/).map(function (x) { return x.trim(); }).filter(Boolean);
            var unit = '', dept = '';
            if (parts.length >= 2) { unit = parts[0]; dept = parts[1]; lastUnit = unit; }
            else if (parts.length === 1) { if (lastUnit) { unit = lastUnit; dept = parts[0]; } else { unit = ''; dept = parts[0]; } }
            if (!dept) return;
            var key = unit + '~' + dept;
            if (seen[key]) return;
            seen[key] = 1;
            out.push({ unit: unit, dept: dept, full: unit ? (unit + '~' + dept) : dept });
        });
        return out;
    }
    function checkDeptPass(r, dept) {
        var want = String(dept || '').trim();
        if (!want) return true;
        if (!r) return false;
        var a = parseCheckDepts(r.checkDept);
        for (var i = 0; i < a.length; i++) { if (a[i].dept === want) return true; }
        return false;
    }
    function checkDeptList() {
        var seen = {}, out = [];
        (_issueCache || []).forEach(function (r) {
            parseCheckDepts(r && r.checkDept).forEach(function (p) {
                if (p.dept && !seen[p.dept]) { seen[p.dept] = 1; out.push(p.dept); }
            });
        });
        out.sort(function (a, b) { return a.localeCompare(b, 'zh'); });
        return out;
    }
    /* 台帐 key → 记录 的索引（性能关键）：
       原 issueOfKey 每次线性扫全台帐并重复拼 key —— 汇总时每条风险要查若干次，
       200 风险 × 3000 记录实测占了大半耗时。这里一次建表，之后 O(1)。 */
    var _issueByKey = null;
    function issueIndex() {
        if (_issueByKey) return _issueByKey;
        _issueByKey = {};
        for (var i = 0; i < _issueCache.length; i++) {
            var k = issueKey(_issueCache[i]);
            if (k && !_issueByKey[k]) _issueByKey[k] = _issueCache[i];
        }
        return _issueByKey;
    }
    function issueOfKey(k) {
        if (!k) return null;
        return issueIndex()[k] || null;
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
    /* 【2026-12-15 用户口径】关键词的确认来源＝系统词库
       从「检查内容」原文里提取候选后，**只保留铁路术语库（window.PATCH_TERM_LIBRARY，
       由对规模块 smart-check.js 维护）里真实存在的术语**：
         · 只认整词命中，不做二字组膨胀 —— "接触网绝缘子清扫"得到「接触网」「绝缘子」，
           不会再冒出「接触」「触网」「缘子」这类噪声；
         · 短词被更长的命中词包含时剔除（留「绝缘子」，去「绝缘」）；
         · 词库未加载/被清空时返回空数组，由调用方决定是降级还是判无判据。 */
    /* 术语库词条预归一（避免每次 libKeywords 都重新拆 809 条对象/字符串并去重）：
       每条风险匹配要扫两遍词库（名称 + 检查内容），200 条风险 × 2 = 400 次 × 809 条。 */
    var _libTermCache = { ref: null, len: -1, terms: [] };
    function libTerms() {
        var lib = [];
        try { lib = (window.PATCH_TERM_LIBRARY || []); } catch (e) { lib = []; }
        if (!lib || !lib.length) return [];
        if (_libTermCache.ref === lib && _libTermCache.len === lib.length) return _libTermCache.terms;
        var terms = [], seen = {};
        for (var i = 0; i < lib.length; i++) {
            var it = lib[i];
            var t = it && (it.term || it.name || (typeof it === 'string' ? it : ''));
            if (!t) continue;
            t = String(t).trim();
            if (t.length < 2 || seen[t]) continue;
            seen[t] = 1; terms.push(t);
        }
        _libTermCache = { ref: lib, len: lib.length, terms: terms };
        return terms;
    }
    function libKeywords(text) {
        var s = String(text || '');
        if (!s.trim()) return [];
        var terms = libTerms();
        if (!terms.length) return [];
        var hits = [];
        for (var i = 0; i < terms.length; i++) {
            var t = terms[i];
            if (s.indexOf(t) >= 0) hits.push(t);
        }
        hits.sort(function (a, b) { return b.length - a.length; });
        var out = [], seen = {};
        for (var j = 0; j < hits.length && out.length < 12; j++) {
            if (seen[hits[j]]) continue;
            var covered = false;
            for (var k = 0; k < out.length; k++) { if (out[k].indexOf(hits[j]) >= 0) { covered = true; break; } }
            if (covered) continue;
            seen[hits[j]] = 1; out.push(hits[j]);
        }
        return out;
    }
    /* 批判/关联用的风险关键词：**至少取 3 个**（2026-12-15 用户口径）
         · 先从「风险名称」提（名称最凝练、歧义最小）；
         · 名称里不到 3 个，就用「检查内容」的词补齐到 3 个（名称的词优先，只补不替换）；
         · 两处都提不到才判「无判据」；词库本身不可用时退回旧字面切词（兜底，界面标注）。
       返回 { kws, src, from }：
         src  = 'lib' 词库确认 / 'miss' 词库可用但两处都没有术语（⇒ 无判据）/ 'fallback' 词库未加载
         from = 'name' 全取风险名称 / 'mixed' 名称不足、检查内容补了词 / 'focus' 全取检查内容 / 'raw' 字面切词 / 'none' */
    var CRIT_MIN_KWS = 3;
    /* 关键词结果缓存（性能）：同一条风险在 aggOf→matchIssues 与 critOf 里会各算一次
       critKeywords（每次扫两遍 809 条术语库）；按风险对象缓存，字段变了（新对象/改词）自然失效。 */
    var _critKwCache = new WeakMap();
    function critKeywords(risk) {
        if (!risk) return { kws: [], src: 'miss', from: 'none' };
        var sig = String(risk.name || '') + '\u0001' + String(risk.focus || '') + '\u0001'
            + ((risk.kws && risk.kws.length) ? risk.kws.join('\u0002') : '') + '\u0001'
            + ((risk.aiKws && risk.aiKws.length) ? (risk.aiKws.join('\u0002') + '|' + (risk.aiKwsFrom || '')) : '');
        var cached = _critKwCache.get(risk);
        if (cached && cached.sig === sig) return cached.v;
        var res = (function () {
            /* 【2026-12-15 用户口径·人工调整优先】用户在录入窗里改过的关键词（risk.kws）优先于一切：
               改词是"关联不准时的兜底手段"，保存后本地匹配/批判都按这批词重算，直到点「恢复自动」。 */
            if (risk.kws && risk.kws.length) {
                return { kws: risk.kws.slice(0, 12), src: 'custom', from: 'user' };
            }
            /* 【2026-12-15 用户口径·第一段】关键词其次用 **AI 提的词**（aiKws，已落库在风险条目上）：
               由模型从「风险名称」提、不够 3 个再从「检查内容」补；提完交给本地做关键词匹配。
               AI 提不出来时，才走下面的本地词库逻辑（保证离线/没配 Key 也能用）。 */
            if (risk.aiKws && risk.aiKws.length) {
                return { kws: risk.aiKws.slice(0, 12), src: 'ai', from: risk.aiKwsFrom || 'name' };
            }
            var byName = libKeywords(risk.name);
            var byFocus = libKeywords(risk.focus);
            if (byName.length >= CRIT_MIN_KWS) return { kws: byName, src: 'lib', from: 'name' };
            // 名称不足 3 个 ⇒ 用检查内容的词补足（名称已有的不重复放，顺序上名称在前）
            var merged = byName.slice(), seen = {}, added = false;
            byName.forEach(function (w) { seen[w] = 1; });
            for (var i = 0; i < byFocus.length && merged.length < CRIT_MIN_KWS; i++) {
                if (!seen[byFocus[i]]) { seen[byFocus[i]] = 1; merged.push(byFocus[i]); added = true; }
            }
            if (merged.length) {
                var from = !byName.length ? 'focus' : (added ? 'mixed' : 'name');
                return { kws: merged, src: 'lib', from: from };
            }
            var n = 0;
            try { n = (window.PATCH_TERM_LIBRARY || []).length || 0; } catch (e) { n = 0; }
            if (!n) return { kws: focusKeywords(risk.focus || risk.name), src: 'fallback', from: 'raw' };
            return { kws: [], src: 'miss', from: 'none' };
        })();
        _critKwCache.set(risk, { sig: sig, v: res });
        return res;
    }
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
    /* 台帐记录的预拼接文本（性能关键）：
       原实现每条风险 × 每条记录都要 join 一次并重建专业别名表 —— 200 风险 × 3000 记录
       实测约 4.2 秒。这里按记录对象缓存（WeakMap，台帐刷新后旧对象自动回收）：
         · trade  → 类别 + 单位 + 内容（专业判断）
         · score  → 内容 + 引用条款（关键词计分，与原先 scoreText 的入参保持一致）
         · content→ 仅问题内容（统计"命中词个数"用） */
    var _txtCache = new WeakMap();
    function txtOf(r) {
        var v = _txtCache.get(r);
        if (!v) {
            v = {
                trade: [r.category, r.unit, r.content].join(' '),
                score: String(r.content || '') + ' ' + String(r.regulation || ''),
                content: String(r.content || '')
            };
            _txtCache.set(r, v);
        }
        return v;
    }
    // 专业常见的同义写法（避免"电务"的专业统计漏掉写着"信号"的记录）—— 提到模块级，避免每条记录重建对象
    var TRADE_ALIAS = { '电务': ['信号', '通信'], '工务': ['线路', '桥隧', '路基'], '供电': ['接触网', '变电', '电力'], '车务': ['车站', '运转', '调车'], '机务': ['机车'], '车辆': ['列检', '车辆段'], '客运': ['乘务', '列车长'], '货运': ['货装', '装卸'] };
    function tradeHit(trade, tx) {
        var t = String(trade || '').trim();
        if (!t) return true;
        if (tx.trade.indexOf(t) >= 0) return true;
        var al = TRADE_ALIAS[t] || [];
        for (var i = 0; i < al.length; i++) { if (tx.trade.indexOf(al[i]) >= 0) return true; }
        return false;
    }

    /* 自动关联：同月 + 专业命中 + 关键词命中率
       【2026-12-15 用户口径】
         · 关键词走「系统词库确认」（critKeywords：风险名称优先取，不足 3 个用检查内容补齐）；
         · **匹配率 > 50% 即自动关联**（本地关键词与 AI 置信度同一门槛），≤50% 只列出待人工确认。
       只返回台帐里真实存在的记录，不生成任何副本。 */
    /* 本地匹配结果缓存：同一条风险同一月份、同一份台帐数组下，aggOf/critOf/录入窗/重绘
       会反复调用 matchIssues（每次扫整个专业桶）；按风险对象缓存，台帐换数组或改词自然失效。 */
    var _matchCache = new WeakMap();
    function matchIssues(risk, month, ignoreDept) {
        if (!risk || !month) return { strong: [], weak: [] };
        var deptKey = ignoreDept ? '' : (_st.checkDept || '');
        var kws = critKeywords(risk).kws;
        var kwKey = kws.join('\u0002');
        var cached = _matchCache.get(risk);
        if (cached && cached.month === month && cached.issueRef === _issueCache && cached.trade === risk.trade && cached.kwKey === kwKey && cached.deptKey === deptKey) {
            return cached.res;
        }
        var strong = [], weak = [];
        // 单专业才走专业分桶（避免多专业要并多个桶）；多专业用全量桶 + 「任一命中」判定
        var tList = tradesOf(risk);
        var tKey = tList.length === 1 ? tList[0] : '';
        var bucketMap = poolByTradeOf(month, ignoreDept);
        var pool = (tKey && bucketMap[tKey]) ? bucketMap[tKey] : bucketMap.__all;
        pool.forEach(function (r) {
            var tx = txtOf(r);
            if (!tradeHitAny(risk.trade, tx)) return;
            // 一轮循环同时算「计入分值的命中数」与「仅内容命中数」，省掉原来的第二轮扫描
            var hitScore = 0, hitWords = 0;
            for (var i = 0; i < kws.length; i++) {
                if (tx.score.indexOf(kws[i]) >= 0) hitScore++;
                if (tx.content.indexOf(kws[i]) >= 0) hitWords++;
            }
            var sc = kws.length ? hitScore / kws.length : 0;
            // 【2026-12-15 用户口径】匹配率 ≥ 50% 即自动关联（strong）；50% 以下只列出待人工确认。
            //   边界取「含 50%」：词库确认后关键词通常只有 2 个，命中 1 个正好 50%（如仅命中「绝缘子」），
            //   按「严格大于」会把这条明显相关的记录排除掉，与"该关联的都关联"相悖。
            if (sc >= 0.5) strong.push({ rec: r, score: sc });
            else if (sc >= 0.12 && hitWords >= 1) weak.push({ rec: r, score: sc });
        });
        strong.sort(function (a, b) { return b.score - a.score; });
        weak.sort(function (a, b) { return b.score - a.score; });
        var res = { strong: strong, weak: weak };
        _matchCache.set(risk, { month: month, issueRef: _issueCache, trade: risk.trade, kwKey: kwKey, deptKey: deptKey, res: res });
        return res;
    }

    // ---------------------------------------------------------------- 数据装载
    function refreshIssues() {
        var next;
        try { next = (window.getIssueData ? window.getIssueData() : []) || []; }
        catch (e) { next = []; }
        // 【性能】getIssueData 返回的是同一份台帐数组（只在台帐重载时换新数组），
        //   因此引用未变就说明台帐没动 —— 月份池与专业分桶可以继续用，不必每次重绘都重建。
        //   原实现每次 render 都无条件清空，导致 200 风险 × 3000 记录重复建池建桶。
        if (next === _issueCache) return _issueCache;
        _issueCache = next;
        _pool = {};        // 台帐变了，月份池必须失效，否则自动匹配会读到旧记录
        _poolByTrade = {}; // 专业分桶同样失效
        _issueByKey = null; // key 索引同样失效（否则会指向旧记录）
        return _issueCache;
    }
    // 月份池：一条检查记录只算一次 monthOf，避免 N 条风险 × M 条记录反复解析日期
    //   【2026-12-17】按检查部门（二级单位）筛选时，池子按「月份 + 部门」缓存，互不干扰
    var _pool = {};
    function poolOf(month, ignoreDept) {
        var dept = ignoreDept ? '' : (_st.checkDept || '');
        var key = month + '\u0001' + dept;
        if (_pool[key]) return _pool[key];
        _pool[key] = _issueCache.filter(function (r) {
            return monthOf(r.datetime) === month && (!dept || checkDeptPass(r, dept));
        });
        return _pool[key];
    }
    /* 按专业分桶（性能关键）：自动匹配原本对每条风险都要扫全部本月记录 ——
       200 风险 × 3000 记录实测 3.5 秒。台帐里各专业记录互不相干，先按专业归桶，
       每条风险就只扫自己那一桶（8 专业 ≈ 1/8 的扫描量）。
       归桶口径与 tradeHit 完全一致：一条记录只要"能命中某个专业"就进那个桶，
       所以拿桶后的结果与全量扫描严格等价（不会漏，也不会多）。 */
    var _poolByTrade = {};
    var TRADE_KEYS = (function () {
        var seen = {}, out = [];
        TRADES8.concat(Object.keys(TRADE_ALIAS)).forEach(function (t) { if (!seen[t]) { seen[t] = 1; out.push(t); } });
        return out;
    })();
    function poolByTradeOf(month, ignoreDept) {
        var dept = ignoreDept ? '' : (_st.checkDept || '');
        var key = month + '\u0001' + dept;
        if (_poolByTrade[key]) return _poolByTrade[key];
        var all = poolOf(month, ignoreDept), buckets = { __all: all };
        for (var i = 0; i < all.length; i++) {
            var tx = txtOf(all[i]);
            for (var j = 0; j < TRADE_KEYS.length; j++) {
                var t = TRADE_KEYS[j];
                if (tradeHit(t, tx)) (buckets[t] = buckets[t] || []).push(all[i]);
            }
        }
        _poolByTrade[key] = buckets;
        return buckets;
    }
    async function load(force) {
        if (_loaded && !force) return;
        try {
            var r = await Promise.all([dbAll(S_ITEMS), dbAll(S_CHECKS), dbAll(S_STATES), dbAll(S_AI)]);
            _items = (r[0] || []).sort(function (a, b) { return num(a.seq) - num(b.seq) || String(a.name).localeCompare(String(b.name), 'zh'); });
            _checks = r[1] || [];
            _checkIdx = {};
            _checks.forEach(function (c) {
                var k = String(c.riskId) + '|' + (c.month || '');
                (_checkIdx[k] = _checkIdx[k] || []).push(c);
            });
            _states = {};
            (r[2] || []).forEach(function (s) { _states[s.k] = s; });
            _ai = {};
            (r[3] || []).forEach(function (x) { _ai[x.k] = x; });
            _loaded = true;
        } catch (e) {
            _items = []; _checks = []; _states = {}; _ai = {}; _checkIdx = null;
            toast('风险覆盖数据读取失败：' + (e && e.message ? e.message : e), true);
        }
        refreshIssues();
    }

    function itemById(id) {
        for (var i = 0; i < _items.length; i++) { if (String(_items[i].id) === String(id)) return _items[i]; }
        return null;
    }
    function checksOf(riskId, month) {
        if (_checkIdx) return _checkIdx[String(riskId) + '|' + month] || [];
        return _checks.filter(function (c) { return String(c.riskId) === String(riskId) && c.month === month; });
    }
    function issueStatus(key) { var s = _states[key]; return s && s.status ? s.status : '待整改'; }
    // AI 匹配结果（按 风险|月份 落库）：{pairs:[{key,conf,reason}], stats, at}
    function aiOf(riskId, month) { return _ai[String(riskId) + '|' + month] || null; }
    function aiStrongKeys(riskId, month) {
        var a = aiOf(riskId, month);
        if (!a || !a.pairs) return [];
        var th = (window.riskAiMatch && window.riskAiMatch.CFG) ? window.riskAiMatch.CFG.strong : 0.5;
        return a.pairs.filter(function (p) { return p.conf >= th; }).map(function (p) { return p.key; });
    }

    // 某风险某月的汇总（应检查 / 已检查 / 问题 / 状态）
    function aggOf(risk, month, ignoreDept) {
        var list = checksOf(risk.id, month);
        // 【2026-12-17】检查部门（二级单位）筛选：只计入检查部门含所选二级单位的记录；
        //   人工录入的应检查/已检查不区分检查部门，筛选时改由匹配到的记录推导（无记录则按未检查）。
        var deptActive = !ignoreDept && !!_st.checkDept;
        var exp = 0, done = 0, keys = {}, ex = {}, scopes = {}, statuses = {};
        list.forEach(function (c) {
            if (!deptActive) {
                exp += num(c.expectQty); done += num(c.doneQty);
                if (c.scope) scopes[c.scope] = 1;
                if (c.status) statuses[c.status] = 1;
            }
            (c.issueKeys || []).forEach(function (k) {
                if (deptActive && !checkDeptPass(issueOfKey(k), _st.checkDept)) return;
                keys[k] = 1;
            });
            (c.excludeKeys || []).forEach(function (k) { ex[k] = 1; });   // 录入时被人工取消的自动匹配
        });
        // 自动并入：台帐里与「检查重点内容」强匹配的本月记录（只读引用，不落库、不复制），
        //   人工取消过的（excludeKeys）不再计入 ⇒「自动填入」与「人工修正」两者都成立。
        //   同一条记录可能同时被关键词规则与 AI 判中，这里按 id 去重后再用。
        var mi = matchIssues(risk, month, ignoreDept);
        var autoRecs = [], seenRec = {};
        mi.strong.forEach(function (o) { autoRecs.push(o.rec); });
        // AI 强匹配（模型语义判定，阈值见 riskAiMatch.CFG.strong）同样自动并入；
        //   仍受同一份 excludeKeys 约束 —— 用户取消过的，AI 再判也不计。
        aiStrongKeys(risk.id, month).forEach(function (k) {
            var r = issueOfKey(k);
            if (r && (!deptActive || checkDeptPass(r, _st.checkDept))) autoRecs.push(r);
        });
        autoRecs = autoRecs.filter(function (r) {
            if (deptActive && !checkDeptPass(r, _st.checkDept)) return false;
            var k = issueKey(r);
            if (seenRec[k] || ex[k]) return false;
            seenRec[k] = 1; keys[k] = 1;
            return true;
        });
        var issueKeys = Object.keys(keys);
        /* 【2026-12-15 用户口径】只要关联了问题（**人工勾选或自动匹配都算**），
           「检查对象或范围 / 应检查 / 已检查」就按这些关联记录同步 ——
           不再受"有没有手工录入"限制（原实现只在没录入时才推算，勾了问题却不跟着走）：
             · 范围     = 关联记录里出现过的检查单位（unit）去重；记录没单位时保留人工填写的范围；
             · 已检查   = 去重的「日期 + 单位」批次数（同一次检查发现多条问题只算一次）；
             · 应检查   = max(该风险月度应检次数, 范围数, 已检查)，既不虚高也不恒为 0。
           没有关联问题时，才退回人工录入值（没有录入则用月度应检次数）。 */
        var linkedRecs = [];
        issueKeys.forEach(function (k) {
            var r = issueOfKey(k);
            if (r) linkedRecs.push(r);
        });
        if (linkedRecs.length) {
            var scopeSet = {}, batchSet = {};
            linkedRecs.forEach(function (r) {
                var u = String(r.unit || '').trim();
                if (u) scopeSet[u] = 1;
                var d = String(r.datetime || '').slice(0, 10);
                batchSet[(d || String(r.datetime || '无日期')) + '|' + u] = 1;
            });
            var scopeN = Object.keys(scopeSet).length;
            var batchN = Object.keys(batchSet).length;
            if (scopeN) { scopes = {}; Object.keys(scopeSet).forEach(function (u) { scopes[u] = 1; }); }
            if (batchN) done = batchN;
            exp = Math.max(num(risk.monthlyTarget) || 1, scopeN, done || 1);
        } else if (deptActive) {
            exp = num(risk.monthlyTarget) || 1; done = 0;
        } else if (!list.length) {
            exp = num(risk.monthlyTarget) || 1;
        }
        var pend = 0, doing = 0, closed = 0;
        issueKeys.forEach(function (k) {
            var s = issueStatus(k);
            if (s === '已销号') closed++; else if (s === '整改中') doing++; else pend++;
        });
        var status;
        // 已检查数可能来自自动关联（≈ 有台帐记录就说明查过），不能只看有没有手工录入
        if (!issueKeys.length) status = done > 0 ? '已检查未发现' : '未检查';
        else if (pend) status = '发现问题上账';
        else if (doing) status = '整改中';
        else status = '已销号';
        return {
            checks: deptActive ? [] : list, expect: exp, done: done, rate: pct(Math.min(done, exp || done), exp || 1),
            issueKeys: issueKeys, pend: pend, doing: doing, closed: closed,
            scopes: Object.keys(scopes), status: status,
            // 强匹配候选数（**未**经过 excludeKeys 过滤）：critOf 判「漏关联」要用它，
            //   直接复用这里的计算结果，避免每条风险再跑一遍全表扫描
            strongAll: mi.strong.length, autoN: autoRecs.length
        };
    }

    /* ---------------------------------------------------------- 本地自动批判（离线）
       回答的问题：「这条风险这个月的账，算得靠不靠谱？」
       与两层匹配的分工：
         · 关键词规则 / AI 语义 —— 决定「把哪些记录算到这条风险头上」；
         · 本函数               —— 回头检查「这么算回来的结果有没有说服力」。
       依据是风险点自身 + 本月台帐：关键词先取「风险名称」（最凝练），不足 3 个时用「检查内容」
       补齐；纯本地计算，不调模型、不读 API Key、不写库；
       结论只作第二意见，不改 aggOf 的计数。
       结论按「严重程度从高到低」取第一个命中的分支，保证一条风险只有一个明确结论。 */
    var CRIT = {
        nocrit: { label: '无判据', color: '#94a3b8', hint: '「风险名称」和「检查内容」里都没有铁路术语库收录的术语 —— 请补充术语更明确的风险名称，或补全检查内容 / 补词库后再看' },
        uncovered: { label: '未覆盖', color: '#dc2626', hint: '本月没有任何检查记录，也没有关联问题 —— 该风险这个月没上账' },
        missing: { label: '漏关联', color: '#d97706', hint: '本月有检查、也有强匹配记录，但没有一条被关联 —— 多见于已人工取消自动勾选，建议复核这些记录是否确属无关' },
        nohit: { label: '关联无交集', color: '#d97706', hint: '已关联的记录与本风险关键词零交集 —— 可能是误挂，建议复核后取消' },
        low: { label: '覆盖不足', color: '#f59e0b', hint: '关键词对得上，但已检查数量不到应检查数量' },
        ok: { label: '匹配充分', color: '#059669', hint: '关键词有交集且覆盖达标' }
    };
    function critOf(risk, month, ag) {
        ag = ag || aggOf(risk, month);
        // 关键词来源＝「检查内容」原文 + 系统词库确认（不再用二字组膨胀，避免噪声词）
        var ck = critKeywords(risk);
        var kws = ck.kws;
        // 关联记录里的关键词交集（去重、按命中先后排序，最多保留 8 个便于展示）
        var seen = {}, words = [];
        (ag.issueKeys || []).forEach(function (k) {
            var r = issueOfKey(k);
            if (!r) return;
            var t = String(r.content || '') + ' ' + String(r.regulation || '');
            for (var i = 0; i < kws.length; i++) {
                if (t.indexOf(kws[i]) >= 0 && !seen[kws[i]]) { seen[kws[i]] = 1; if (words.length < 8) words.push(kws[i]); }
            }
        });
        var hitN = Object.keys(seen).length;
        var lv;
        if (!kws.length) lv = 'nocrit';
        else if (!(ag.checks || []).length && !(ag.issueKeys || []).length) lv = 'uncovered';
        else if (!(ag.issueKeys || []).length) {
            // 没有上账问题：强匹配候选仍存在，说明是被人工取消过（aggOf 会自动并入强匹配，
            //   没有 excludeKeys 时这里不可能为空）⇒ 提示复核，而不是笼统说"漏填"；
            //   没有强匹配候选的就只是"查了没发现"，不算批判问题
            lv = ag.strongAll ? 'missing' : (ag.rate < 100 ? 'low' : 'ok');
        }
        else if (!hitN) lv = 'nohit';
        else if (ag.rate < 100) lv = 'low';
        else lv = 'ok';
        var c = CRIT[lv];
        return {
            level: lv, label: c.label, color: c.color, hint: c.hint,
            words: words, hit: hitN, total: kws.length,
            src: ck.src,   // lib 词库确认 / miss 词库无该术语 / fallback 词库未加载时的字面切词兜底
            fromSrc: ck.from,   // name 取自风险名称（优先）/ focus 取自检查内容 / raw 字面切词
            // 关键词覆盖率仅用于展示「证据强度」，不参与任何计数
            fit: kws.length ? Math.round(hitN / kws.length * 100) : 0
        };
    }
    // 关键词来源/降级提示：
    //   · 降级（词库未加载）必须说明，否则用户不知道判据被换成了字面切词；
    //   · 名称不够 3 个词、由检查内容补足（mixed）或全取自检查内容（focus）也要说明，便于用户判断是否补名；
    //   · 判「无判据」时 hint 已写明"术语库未收录"，不再重复。
    function critSrcNote(cr) {
        if (!cr) return '';
        if (cr.src === 'fallback') return '｜⚠️ 铁路术语库未加载，本次暂用字面切词';
        if (cr.fromSrc === 'mixed') return '｜风险名称里的术语不足 ' + CRIT_MIN_KWS + ' 个，已从检查内容补足';
        if (cr.fromSrc === 'focus') return '｜关键词全部取自检查内容（风险名称里没有术语库收录的词）';
        return '';
    }
    // 关键词来源的可读标签（录入窗「引用关键词」旁显示，让人知道这批词是谁定的）
    function kwSrcLabel(ck) {
        if (!ck) return '';
        if (ck.src === 'custom') return '人工修改';
        if (ck.src === 'ai') return 'AI 提取';
        if (ck.src === 'fallback') return '字面切词（术语库未加载）';
        if (ck.src === 'miss') return '无关键词';
        if (ck.from === 'name') return '术语库 · 风险名称';
        if (ck.from === 'mixed') return '术语库 · 名称 + 检查内容补齐';
        if (ck.from === 'focus') return '术语库 · 检查内容';
        return '术语库';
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
    // 把 #rrggbb 转成带透明度的 rgba：批判徽标底色用它，避免叠加 8 位 hex 在老 WebView 上失效
    function tint(hex, a) {
        var h = String(hex || '#64748b').replace('#', '');
        if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
        var r = parseInt(h.substr(0, 2), 16), g = parseInt(h.substr(2, 2), 16), b = parseInt(h.substr(4, 2), 16);
        if (isNaN(r) || isNaN(g) || isNaN(b)) return 'rgba(100,116,139,' + a + ')';
        return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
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
            // 下拉选项按「拆开后的专业」列出：多专业风险会在每个相关专业下出现
            _items.forEach(function (it) {
                tradesOf(it).forEach(function (t) { if (t) trades[t] = 1; });
                if (it.level) levels[it.level] = 1;
            });
            // 检查部门（二级单位）下拉：从台帐记录的「检查部门」解析（逗号并列的二级单位各列一项）
            var checkDepts = checkDeptList();
            if (_st.checkDept && checkDepts.indexOf(_st.checkDept) < 0) {
                checkDepts.push(_st.checkDept);
                checkDepts.sort(function (a, b) { return a.localeCompare(b, 'zh'); });
            }

            var AI_STRONG_TH = (window.riskAiMatch && window.riskAiMatch.CFG) ? window.riskAiMatch.CFG.strong : 0.5;
            // 【2026-12-16 用户口径】打开录入窗自动跑 AI 默认关闭（省调用）；工具栏勾选后才开启
            var autoAiOn = !!(window.riskAiMatch && window.riskAiMatch.autoEnabled && window.riskAiMatch.autoEnabled());
            var rows = _items.filter(function (it) { return it.active !== false; }).map(function (it) {
                var ag = aggOf(it, _st.month);
                var aiA = aiOf(it.id, _st.month);
                ag.aiHit = aiA && aiA.pairs ? aiA.pairs.filter(function (p) { return p.conf >= AI_STRONG_TH; }).length : 0;
                // 本地自动批判跟着汇总一起算，只作展示的第二意见（不参与计数、不写库）
                return { it: it, ag: ag, cr: critOf(it, _st.month, ag) };
            }).filter(function (x) {
                // 【2026-12-15 用户口径】多专业风险：只要所选专业**命中其中任一个**就显示整条（不按专业拆行）
                if (_st.trade && tradesOf(x.it).indexOf(_st.trade) < 0) return false;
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
                + '<select onchange="riskCoverageSet(\'checkDept\',this.value)" title="按检查部门（二级单位）筛选；一条记录含多个并列二级单位时，对每个二级单位各算一件"><option value="">全部检查部门</option>'
                + checkDepts.map(function (d) { return '<option value="' + esc(d) + '"' + (d === _st.checkDept ? ' selected' : '') + '>' + esc(d) + '</option>'; }).join('')
                + '</select>'
                + '<label style="font-size:0.74rem;color:#475569;display:flex;align-items:center;gap:4px"><input type="checkbox" ' + (_st.gap ? 'checked' : '') + ' onchange="riskCoverageSet(\'gap\',this.checked)">只看未达标</label>'
                + '<label style="font-size:0.74rem;color:#475569;display:flex;align-items:center;gap:4px" title="默认关闭：打开录入窗不自动调用 AI；勾选后，打开录入窗且没有规则强匹配时自动跑一次 AI 匹配"><input type="checkbox" ' + (autoAiOn ? 'checked' : '') + ' onchange="riskCovSetAutoAi(this.checked)">自动 AI 匹配</label>'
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

            // 【2026-12-15 本地自动批判】结论分布：按「严重 → 正常」排列，只统计当前筛选结果。
            //   纯展示，不做筛选入口 —— 避免与专业/等级/gap 三个既有筛选叠加出新口径。
            var critCnt = {}, critOrder = ['uncovered', 'missing', 'nohit', 'low', 'ok', 'nocrit'];
            rows.forEach(function (x) { critCnt[x.cr.level] = (critCnt[x.cr.level] || 0) + 1; });
            var critChips = critOrder.filter(function (k) { return critCnt[k]; }).map(function (k) {
                var c = CRIT[k];
                return '<span title="' + esc(c.hint) + '" style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:0.68rem;'
                    + 'background:' + tint(c.color, 0.12) + ';color:' + c.color + ';border:1px solid ' + tint(c.color, 0.3) + '">'
                    + '<i style="width:6px;height:6px;border-radius:50%;background:' + c.color + ';display:inline-block"></i>'
                    + esc(c.label) + ' <b style="font-weight:700">' + critCnt[k] + '</b></span>';
            }).join('');
            if (critChips) {
                html += '<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0 0 12px">'
                    + '<span style="font-size:0.7rem;color:#64748b;font-weight:600">本地批判</span>' + critChips + '</div>';
            }

            // 明细表
            html += '<div style="overflow:auto;max-height:560px;border:1px solid #e2e8f0;border-radius:10px">'
                + '<table style="width:100%;border-collapse:collapse;font-size:0.75rem;min-width:900px">'
                + '<thead><tr style="background:#f8fafc;position:sticky;top:0;z-index:1">'
                + ['检查月份', '风险类别', '风险名称', '检查对象或范围', '应检查', '已检查', '覆盖率', '发现问题', '问题状态', '本地批判', '操作'].map(function (t, i) {
                    var align = (i >= 4 && i <= 7) ? 'right' : (i >= 9 ? 'center' : 'left');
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
                    + '<div style="font-size:0.66rem;color:#94a3b8;margin-top:2px">' + levelTag(it.level) + ' <span class="rc-tag" title="' + esc(tradeLabel(it) || '未标专业') + '">' + esc(tradeLabel(it) || '未标专业') + '</span>'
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
                    // 【2026-12-15 本地自动批判】离线判定的第二意见：徽标 + title 展开依据（结论 / 命中词 / 证据强度）
                    + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;text-align:center;white-space:nowrap">'
                    + '<span title="' + esc(x.cr.label + '：' + x.cr.hint
                        + (x.cr.total ? '｜关键词命中 ' + x.cr.hit + '/' + x.cr.total + '（证据强度 ' + x.cr.fit + '%）' : '')
                        + (x.cr.words && x.cr.words.length ? '｜命中词：' + x.cr.words.join('、') : '')
                        + critSrcNote(x.cr)) + '"'
                    + ' style="display:inline-block;padding:1px 7px;border-radius:999px;font-size:0.66rem;'
                    + 'background:' + tint(x.cr.color, 0.14) + ';color:' + x.cr.color + '">' + esc(x.cr.label) + '</span></td>'
                    + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;text-align:center;white-space:nowrap">'
                    + '<button class="rc-btn" onclick="riskCovEdit(' + it.id + ',\'' + esc(_st.month) + '\')">录入</button></td>'
                    + '</tr>';
            });
            if (!rows.length) {
                html += '<tr><td colspan="11" style="padding:26px;text-align:center;color:#94a3b8">当前筛选下没有风险条目（可放宽「只看未达标」或专业 / 等级筛选）</td></tr>';
            }
            html += '</tbody></table></div>';

            // 口径说明
            html += '<div style="font-size:0.7rem;color:#94a3b8;margin-top:8px;line-height:1.7">'
                + '口径：覆盖率 = 已检查次数 ÷ 应检查次数（按风险逐条汇总，超过 100% 按 100% 显示但明细保留真实次数）。'
                + '「应检查」默认取该风险的月度应检次数；只要某月关联了检查问题（人工勾选或自动匹配都算），范围 / 应检查 / 已检查就按这些关联记录同步：范围 = 这些记录的检查单位，已检查 = 「日期 + 单位」的检查批次，应检查取月度应检次数与二者的较大值。'
                + '<span style="color:#2563eb">「发现问题」的数字可点击，看到的是「检查信息」台帐里的原始记录</span>，与「🏢 覆盖情况」同一份数据，不复制、不另存；本模块只额外维护问题的整改状态（待整改 / 整改中 / 已销号）。'
                + '「已检查」来自本模块录入的月度检查记录，「发现问题」来自台帐（自动匹配 + 人工勾选），两者可独立：台帐本月已有该风险的检查记录时，即使还没录入次数，这里也会如实显示问题。'
                + '<span style="color:#64748b">「本地批判」是把被铁路术语库收录的关键词（先从「风险名称」取，不足 3 个时用「检查内容」补齐）与本记录离线比对给出的第二意见，仅供复核参考，不参与覆盖率的任何计数。</span>'
                + (_st.checkDept ? '<span style="color:#059669">已按检查部门（二级单位）「' + esc(_st.checkDept) + '」筛选：只统计检查部门含该二级单位的记录（逗号并列的二级单位各算一件）。</span>' : '')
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
    /* 【2026-12-16】自动 AI 匹配开关：默认关闭；勾选后才在打开录入窗（且无规则强匹配）时自动跑 AI */
    window.riskCovSetAutoAi = function (on) {
        if (window.riskAiMatch && window.riskAiMatch.setAuto) window.riskAiMatch.setAuto(!!on);
        toast(on ? '已开启自动 AI 匹配（打开录入窗时自动调用）' : '已关闭自动 AI 匹配（打开录入窗不再自动调用）');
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
                    + (r.checkDept ? '<div style="font-size:0.68rem;color:#94a3b8;margin-top:3px;word-break:break-all">🏷 检查部门：' + esc(r.checkDept) + '</div>' : '')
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
        var m = matchIssues(it, month, true);
        // 还没有手工录入时：范围/应检查/已检查按「发现问题」自动关联出来预填（保存后即为正式记录，仍可手工改）
        // 【2026-12-17】录入窗不受列表页「检查部门」筛选影响（否则保存会丢掉其它部门关联的问题）
        var ag0 = aggOf(it, month, true);
        // 只要关联了问题（人工勾选或自动匹配）就按关联记录同步这三项，不只是"还没录入"时
        var autoFilled = ag0.issueKeys.length > 0;

        var title = '📝 录入月度检查 · ' + (it.name || '');
        var body = '<div style="font-size:0.74rem;color:#64748b;margin-bottom:10px;line-height:1.7">'
            + levelTag(it.level) + ' <span class="rc-tag" title="' + esc(tradeLabel(it) || '未标专业') + '">' + esc(tradeLabel(it) || '未标专业') + '</span> '
            + (it.focus ? '检查重点：' + esc(it.focus) : '（该风险未填写检查重点内容）') + '</div>';

        // 【2026-12-15 用户口径】引用关键词（录入窗可见、可改）：本地匹配/批判就按这批词与台帐比对。
        //   关联的问题不准确时，改词后「保存并重算」即可（写入 risk_items.kws，优先于 AI 提词与术语库）。
        var ck0 = critKeywords(it);
        body += '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:8px 10px;margin-bottom:10px;font-size:0.72rem;line-height:1.6;color:#334155">'
            + '<div style="font-weight:700;color:#1e293b">🔑 引用关键词 <span style="font-weight:400;color:#94a3b8">（' + esc(kwSrcLabel(ck0)) + '）</span></div>'
            + '<div style="display:flex;gap:6px;align-items:center;margin-top:4px;flex-wrap:wrap">'
            + '<input id="rcKws" type="text" value="' + esc(ck0.kws.join('、')) + '" placeholder="多个用顿号或空格分开（每个 2~12 字）" style="flex:1;min-width:170px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.75rem">'
            + '<button class="rc-btn" style="border-color:#2563eb;color:#2563eb;background:#eff6ff" onclick="riskCovSaveKws(' + riskId + ',\'' + esc(month) + '\')">保存并重算</button>'
            + (it.kws && it.kws.length ? '<button class="rc-btn" onclick="riskCovResetKws(' + riskId + ',\'' + esc(month) + '\')">恢复自动</button>' : '')
            + '</div>'
            + '<div style="color:#94a3b8;margin-top:3px">本地匹配与批判用这批词与台帐比对；关联的问题不准时，改这里的词并保存即可重算。</div>'
            + '</div>';

        // 本地批判（只读第二意见）：判据与明细表同一套 critOf，纯离线，不参与本窗任何计数
        var cr = critOf(it, month, ag0);
        body += '<div style="background:' + tint(cr.color, 0.08) + ';border:1px solid ' + tint(cr.color, 0.28) + ';border-radius:10px;padding:8px 10px;margin-bottom:10px;font-size:0.7rem;line-height:1.6;color:#334155">'
            + '<span style="display:inline-block;padding:1px 7px;border-radius:999px;background:' + tint(cr.color, 0.16) + ';color:' + cr.color + ';font-weight:700">本地批判 · ' + esc(cr.label) + '</span> '
            + esc(cr.hint)
            + (cr.total ? '<span style="display:block;margin-top:3px;color:#64748b">关键词命中 ' + cr.hit + '/' + cr.total + '（证据强度 ' + cr.fit + '%）'
                + (cr.words.length ? '：' + esc(cr.words.join('、')) : '') + '</span>' : '')
            + (critSrcNote(cr) ? '<span style="display:block;margin-top:2px;color:#b45309">' + esc(critSrcNote(cr).replace(/^｜/, '')) + '</span>' : '')
            + '</div>';

        body += '<div style="background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px;margin-bottom:12px">'
            + (autoFilled
                ? '<div style="font-size:0.7rem;color:#0369a1;background:#f0f9ff;border:1px solid #bae6fd;border-radius:8px;padding:5px 8px;margin-bottom:9px;line-height:1.6">'
                    + '已按关联到的 <strong>' + ag0.issueKeys.length + '</strong> 条检查问题同步下面三项：范围取这些问题的检查单位，已检查按「日期+单位」的检查批次计。'
                    + '统计以此为准 —— 想回到人工口径，请把下方问题逐条取消关联。'
                    + '</div>'
                : '')
            + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px">'
            + '<label style="font-size:0.72rem;color:#475569;display:block">检查月份<input type="month" id="rcMonth" value="' + esc(month) + '" style="width:100%;margin-top:4px"></label>'
            + '<label style="font-size:0.72rem;color:#475569;display:block">检查对象或范围<input type="text" id="rcScope" value="' + esc(autoFilled ? ag0.scopes.join('；') : (cur ? cur.scope : '')) + '" placeholder="如：兰州西综合维修车间 · 车间办，或写多个范围" list="rcScopeList" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem"></label>'
            + '<label style="font-size:0.72rem;color:#475569;display:block">应检查数量<input type="number" min="1" id="rcExpect" value="' + esc(autoFilled ? ag0.expect : (cur ? cur.expectQty : ag0.expect)) + '" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem"></label>'
            + '<label style="font-size:0.72rem;color:#475569;display:block">已检查数量<input type="number" min="0" id="rcDone" value="' + esc(autoFilled ? ag0.done : (cur ? cur.doneQty : 0)) + '" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem"></label>'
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
        var AI_CFG = (window.riskAiMatch && window.riskAiMatch.CFG) ? window.riskAiMatch.CFG : { strong: 0.5, weak: 0.4 };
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
            var vfy = (aiRes && aiRes.verify) ? aiRes.verify[c.key] : null;
            var vfyHtml = vfy
                ? '<span style="display:block;font-size:0.66rem;margin-top:2px;color:' + (vfy.same === true ? '#059669' : (vfy.same === false ? '#dc2626' : '#b45309')) + '">'
                    + '🔍 AI 复核：' + (vfy.same === true ? '同类问题' : (vfy.same === false ? '不同类' : '不确定'))
                    + ' ' + Math.round((vfy.conf || 0) * 100) + '%'
                    + (vfy.why ? '｜' + esc(vfy.why) : '') + '</span>'
                : '';
            var badge = c.source === 'ai'
                ? '<span style="font-size:0.62rem;padding:1px 5px;border-radius:999px;background:#f5f3ff;color:#7c3aed;border:1px solid #ddd6fe">✨ AI ' + pc + '%</span>'
                : '<span style="font-size:0.62rem;padding:1px 5px;border-radius:999px;background:#f1f5f9;color:#475569">📐 规则 ' + pc + '%</span>';
            return '<label style="display:flex;gap:8px;align-items:flex-start;background:#fff;border:1px solid ' + (on ? '#bfdbfe' : '#e2e8f0') + ';border-radius:8px;padding:8px 10px;cursor:pointer">'
                + '<input type="checkbox" class="rcPick" value="' + esc(c.key) + '"' + (on ? ' checked' : '') + ' style="margin-top:2px">'
                + '<span style="flex:1;min-width:0">'
                + '<span style="font-size:0.68rem;color:#94a3b8">' + esc(String(r.datetime || '').slice(0, 16)) + ' ' + badge + '</span>'
                + '<span style="display:block;font-size:0.75rem;color:#1e293b;line-height:1.55;margin-top:2px">' + esc(String(r.content || '').slice(0, 160)) + '</span>'
                + (c.reason ? '<span style="display:block;font-size:0.66rem;color:#7c3aed;margin-top:2px">理由：' + esc(c.reason) + '</span>' : '')
                + vfyHtml
                + '<span style="display:block;font-size:0.66rem;color:#94a3b8;margin-top:2px">' + esc(r.unit || '') + (r.checkDept ? ' · 🏷 ' + esc(r.checkDept) : '') + '</span>'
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
            // 【2026-12-15 用户口径】两个手动入口：先 AI 提关键词（本地匹配用它），再 AI 复核已关联问题是否同类
            + '<button class="rc-btn" style="' + (_aiBusy ? 'opacity:.55;cursor:wait' : 'border-color:#0284c7;color:#0284c7;background:#f0f9ff') + '" onclick="riskCovAiKeywords(' + riskId + ')" title="由模型从风险名称提关键词（不足 3 个从检查内容补），供本地匹配使用">'
            + (it.aiKws && it.aiKws.length ? '🧠 AI 重提关键词' : '🧠 AI 提关键词') + '</button>'
            + '<button class="rc-btn" style="' + (_aiBusy ? 'opacity:.55;cursor:wait' : 'border-color:#059669;color:#059669;background:#ecfdf5') + '" onclick="riskCovAiVerify(' + riskId + ',\'' + esc(month) + '\')" title="由模型逐条判断已关联问题是否与本风险同类（只作复核，不改计数）">🔍 AI 复核关联</button>'
            + '<button class="rc-btn" style="' + (_aiBusy ? 'opacity:.55;cursor:wait' : 'border-color:#7c3aed;color:#7c3aed;background:#f5f3ff') + '" onclick="riskCovAiRun(' + riskId + ',\'' + esc(month) + '\')">' + (_aiBusy ? '✨ AI 分析中…' : '✨ AI 智能匹配') + '</button>'
            + '</div>'
            + '<div style="font-size:0.68rem;margin-bottom:8px;line-height:1.6" id="rcAiLine">' + aiLine + '</div>'
            + '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">'
            + '<span style="font-size:0.66rem;color:#94a3b8">匹配率 &gt; 50% 自动勾选（本地与 AI 同一门槛）；未勾选的强匹配 = 人工排除，保存后不再自动并入</span>'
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
            && !aiRes && !m.strong.length && poolOf(month, true).length) {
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
                    + '<span style="display:block;font-size:0.66rem;color:#94a3b8;margin-top:2px">' + esc(r.unit || '') + (r.checkDept ? ' · 🏷 ' + esc(r.checkDept) : '') + '</span></span></label>';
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
        var autoKeys = matchIssues(it, month, true).strong.map(function (o) { return issueKey(o.rec); });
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
    /* 【2026-12-15 用户口径】在录入窗改「引用关键词」并保存 —— 写入 risk_items.kws（人工口径优先），
       随后本地匹配/批判按新词重算（关联问题列表与批判结论会随词变化）。 */
    window.riskCovSaveKws = async function (riskId, month) {
        var it = itemById(riskId);
        if (!it) { toast('风险条目不存在，请刷新后重试', true); return; }
        month = month || _st.month || curMonth();
        var raw = String((document.getElementById('rcKws') || {}).value || '');
        var seen = {}, kws = [];
        raw.split(/[、,，;；\s\/|]+/).forEach(function (w) {
            w = String(w || '').replace(/\s+/g, '').trim();
            if (w.length < 2 || w.length > 12) return;
            if (seen[w]) return;
            seen[w] = 1; kws.push(w);
        });
        if (!kws.length) { toast('至少填写 1 个关键词（每个 2~12 个字，用顿号/空格分开）', true); return; }
        try {
            await dbPut(S_ITEMS, Object.assign({}, it, { kws: kws, kwsAt: nowStr(), updatedAt: nowStr() }));
            _loaded = false; await load(true); afterWrite();
            toast('关键词已更新（' + kws.length + ' 个），本地关联按新词重算');
            window.riskCovEdit(riskId, month, { noAuto: 1 });
            window.riskCoverageRender();
        } catch (e) {
            toast('保存关键词失败：' + (e && e.message ? e.message : e), true);
        }
    };
    /** 放弃人工关键词，回到自动（AI 提词 / 术语库） */
    window.riskCovResetKws = async function (riskId, month) {
        var it = itemById(riskId);
        if (!it) return;
        month = month || _st.month || curMonth();
        try {
            var obj = Object.assign({}, it);
            delete obj.kws; delete obj.kwsAt;
            obj.updatedAt = nowStr();
            await dbPut(S_ITEMS, obj);
            _loaded = false; await load(true); afterWrite();
            toast('已恢复自动关键词');
            window.riskCovEdit(riskId, month, { noAuto: 1 });
            window.riskCoverageRender();
        } catch (e) {
            toast('恢复失败：' + (e && e.message ? e.message : e), true);
        }
    };

    /* 【2026-12-15 用户口径·第一段】AI 提关键词（单条）
       模型从「风险名称」提词（不足 3 个从「检查内容」补），落库到 risk_items.aiKws；
       之后本地匹配（matchIssues）直接用这批词。失败 / 没配 Key 时不动原数据，仍走本地词库。 */
    window.riskCovAiKeywords = async function (riskId) {
        var it = itemById(riskId);
        if (!it) { toast('风险条目不存在，请刷新后重试', true); return; }
        if (!window.riskAiMatch || !window.riskAiMatch.keywordsForItem) { toast('AI 模块未就绪，请刷新后重试', true); return; }
        if (_aiBusy) return;
        _aiBusy = true;
        var line = document.getElementById('rcAiLine');
        if (line) line.innerHTML = '<span style="color:#7c3aed">✨ AI 正在提取关键词…</span>';
        try {
            var res = await window.riskAiMatch.keywordsForItem(it);
            if (!res.ok) {
                var why = aiErrText(res.error);
                toast(why + '，继续使用本地术语库关键词', true, 4200);
                if (line) line.innerHTML = '<span style="color:#b45309">⚠️ ' + esc(why) + '，当前关键词来自本地术语库</span>';
                return;
            }
            var obj = Object.assign({}, it, {
                aiKws: res.kws, aiKwsFrom: res.from, aiKwsAt: nowStr(), updatedAt: nowStr()
            });
            await dbPut(S_ITEMS, obj);
            _loaded = false; await load(true); afterWrite();
            toast('已用 AI 提取 ' + res.kws.length + ' 个关键词：' + res.kws.join('、'));
            var modal = document.getElementById('riskCovModal');
            if (modal && modal.classList.contains('active')) window.riskCovEdit(riskId, _st.month || curMonth(), { noAuto: 1 });
            window.riskCoverageRender();
        } catch (e) {
            toast('AI 提词失败：' + (e && e.message ? e.message : e), true);
        } finally { _aiBusy = false; }
    };

    /** AI 提关键词（批量：全部在册风险提词并落库；已有 AI 词的可跳过）
        【2026-12-16 能效】改走 riskAiMatch.keywordsForItems 批量接口（10 条/次共享系统提示，
        原来每条风险一次请求：200 条 = 200 次调用），落库合并为单事务。 */
    window.riskCovAiKeywordsBatch = async function () {
        await load();
        if (!_items.length) { toast('风险清单为空', true); return; }
        if (!window.riskAiMatch || !window.riskAiMatch.keywordsForItem) { toast('AI 模块未就绪，请刷新后重试', true); return; }
        if (_aiBusy) return;
        var list = _items.filter(function (it) { return it.active !== false; });
        var ok = 0, fail = 0, skip = 0, firstErr = '', updates = [];
        _aiBusy = true;
        try {
            var targets = [];
            list.forEach(function (it) { if (it.aiKws && it.aiKws.length) skip++; else targets.push(it); });
            var batchFn = window.riskAiMatch.keywordsForItems;
            var results = [];
            if (typeof batchFn === 'function') {
                var br = await batchFn(targets);
                results = (br && br.list) || [];
            } else {
                for (var t0 = 0; t0 < targets.length; t0++) results.push(await window.riskAiMatch.keywordsForItem(targets[t0]));
            }
            for (var i = 0; i < targets.length; i++) {
                var it = targets[i], res = results[i] || { ok: false, error: 'empty' };
                if (!res.ok) {
                    fail++;
                    if (!firstErr) firstErr = res.error;
                    continue;
                }
                updates.push(Object.assign({}, it, {
                    aiKws: res.kws, aiKwsFrom: res.from, aiKwsAt: nowStr(), updatedAt: nowStr()
                }));
                ok++;
            }
            if (updates.length) await dbPutMany(S_ITEMS, updates);
            _loaded = false; await load(true); afterWrite();
            var msg = 'AI 提词完成：成功 ' + ok + ' 条' + (skip ? '，跳过已有 ' + skip + ' 条' : '') + (fail ? '，失败 ' + fail + ' 条' : '');
            if (fail && firstErr) msg += '（' + aiErrText(firstErr) + '）';
            toast(msg, fail > 0);
            window.riskCoverageRender();
        } catch (e) {
            toast('AI 提词失败：' + (e && e.message ? e.message : e), true);
        } finally { _aiBusy = false; }
    };

    /* 【2026-12-15 用户口径·第三段】AI 复核关联（**手动点击才执行**）
       本地匹配完成后，对"已关联到这条风险"的记录逐条判「是否同类问题」，
       结果只作复核参考：不自动执行、不改覆盖率、不改发现问题计数。 */
    window.riskCovAiVerify = async function (riskId, month) {
        var it = itemById(riskId);
        if (!it) { toast('风险条目不存在，请刷新后重试', true); return; }
        month = month || _st.month || curMonth();
        if (!window.riskAiMatch || !window.riskAiMatch.verifyPairs) { toast('AI 模块未就绪，请刷新后重试', true); return; }
        var ag = aggOf(it, month);
        var recs = [];
        (ag.issueKeys || []).forEach(function (k) { var r = issueOfKey(k); if (r) recs.push(r); });
        if (!recs.length) { toast('本月还没有关联问题，无需复核', true); return; }
        if (_aiBusy) return;
        _aiBusy = true;
        var line = document.getElementById('rcAiLine');
        if (line) line.innerHTML = '<span style="color:#7c3aed">🔍 AI 正在复核 ' + recs.length + ' 条关联问题…</span>';
        try {
            var res = await window.riskAiMatch.verifyPairs(it, recs);
            if (!res.ok) {
                var why = aiErrText(res.error);
                toast(why + '，复核未执行', true, 4200);
                if (line) line.innerHTML = '<span style="color:#b45309">⚠️ ' + esc(why) + '，复核未执行</span>';
                return;
            }
            var k = String(riskId) + '|' + month;
            var rec = _ai[k] ? Object.assign({}, _ai[k]) : { k: k, riskId: riskId, month: month, pairs: [] };
            rec.verify = {};
            var same = 0, diff = 0, unk = 0;
            res.list.forEach(function (v) {
                rec.verify[v.key] = { same: v.same, conf: v.conf, why: v.why };
                if (v.same === true) same++; else if (v.same === false) diff++; else unk++;
            });
            rec.verifyAt = nowStr();
            await dbPut(S_AI, rec);
            _ai[rec.k] = rec;
            afterWrite();
            toast('AI 复核完成：同类 ' + same + ' / 不同类 ' + diff + ' / 不确定 ' + unk);
            var modal = document.getElementById('riskCovModal');
            if (modal && modal.classList.contains('active')) window.riskCovEdit(riskId, month, { noAuto: 1 });
            window.riskCoverageRender();
        } catch (e) {
            toast('AI 复核失败：' + (e && e.message ? e.message : e), true);
        } finally { _aiBusy = false; }
    };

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
            var res = await window.riskAiMatch.pairsForItem(it, month, poolOf(month, true));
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
        var pool = poolOf(month, true);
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
            var aiObjs = [];
            for (var i = 0; i < items.length; i++) {
                var it = items[i], k = String(it.id) + '|' + month;
                var arr = (byItem[it.id] || []).map(function (p) { return { key: p.key, conf: p.conf, reason: p.reason }; });
                var obj = { k: k, riskId: it.id, month: month, pairs: arr, stats: res.stats, at: nowStr() };
                aiObjs.push(obj);   // 无命中的也写空数组：覆盖上一次的过期匹配
                _ai[k] = obj;
            }
            await dbPutMany(S_AI, aiObjs);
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
        var th = (window.riskAiMatch && window.riskAiMatch.CFG) ? window.riskAiMatch.CFG.strong : 0.5;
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
            + '<button class="rc-btn" style="border-color:#0284c7;color:#0284c7;background:#f0f9ff" onclick="riskCovAiKeywordsBatch()" title="由模型逐条提取关键词（名称优先、不足 3 个从检查内容补），已有 AI 词的跳过">🧠 AI 批量提词</button>'
            + '<span style="flex:1"></span><span style="font-size:0.7rem;color:#94a3b8">共 ' + _items.length + ' 条</span>'
            + '<input type="file" id="rcFile" accept=".xlsx,.xls,.csv,.txt" style="display:none" onchange="riskCovImportFile(this)">'
            + '</div>';
        if (focusImport === 1) {
            body += '<div style="font-size:0.72rem;color:#b45309;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:8px 10px;margin-bottom:10px">'
                + '表头需含：序号 / 风险类别 / 风险名称 / 检查重点内容 / 等级 / 专业 / 检查人 / 发现问题（列顺序任意，可缺列）。导入按「风险类别 + 风险名称」去重（一条风险一行）；专业一格写多个（如“车务 工务 电务”或“各专业”）会并存为同一条的多专业标记，按专业筛选时命中其中任一即显示整条。</div>';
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
                    + '<td style="padding:5px 8px;border-bottom:1px solid #f1f5f9">' + levelTag(it.level) + ' <span class="rc-tag" title="' + esc(tradeLabel(it)) + '">' + esc(tradeLabel(it)) + '</span></td>'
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
            + '<label style="font-size:0.72rem;color:#475569">专业（多个用顿号或空格分开）<input id="riTrade" value="' + esc(it ? tradeLabel(it) : '') + '" placeholder="电务 / 工务 / 供电…" style="width:100%;margin-top:4px;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem"></label>'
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
        // 专业规范成一条里的多专业标签（"各专业"展开为 8 个；认不出的保留原文）
        var rawTrade = String((document.getElementById('riTrade') || {}).value || '').trim();
        var normTrade = splitTrades(rawTrade).filter(function (t) { return t && t.trim(); }).join('、');
        obj.trade = normTrade || rawTrade;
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
    //   返回 { list, head, cols, unknown }：unknown = 没认出来的列名，调用方据此明确提示，
    //   避免"某列静默丢掉、用户以为导进去了"。
    function parseRows(aoa) {
        var hi = -1;
        for (var i = 0; i < Math.min(aoa.length, 15); i++) {
            var line = (aoa[i] || []).join('|');
            if (/风险名称|风险点|风险描述/.test(line) && /(检查重点|检查内容|检查要点|风险类别|等级)/.test(line)) { hi = i; break; }
        }
        if (hi < 0) return null;
        var head = (aoa[hi] || []).map(function (h) { return String(h == null ? '' : h).replace(/[\s　]/g, ''); });
        var cols = {}, used = {}, f, a, b, c, hit;
        // 第一遍：别名与表头**完全相等**（防止「名称」抢走「风险名称」这一列）
        for (a = 0; a < head.length; a++) {
            if (!head[a]) continue;
            for (b = 0; b < HEAD_ORDER.length; b++) {
                f = HEAD_ORDER[b];
                if (cols[f] !== undefined) continue;
                if (HEAD_ALIAS[f].indexOf(head[a]) >= 0) { cols[f] = a; used[a] = 1; break; }
            }
        }
        // 第二遍：表头**包含**别名（「检查重点内容（文字说明）」这类带后缀的写法）
        for (a = 0; a < head.length; a++) {
            if (!head[a] || used[a]) continue;
            for (b = 0; b < HEAD_ORDER.length; b++) {
                f = HEAD_ORDER[b];
                if (cols[f] !== undefined) continue;
                hit = false;
                for (c = 0; c < HEAD_ALIAS[f].length; c++) {
                    if (head[a].indexOf(HEAD_ALIAS[f][c]) >= 0) { hit = true; break; }
                }
                if (hit) { cols[f] = a; used[a] = 1; break; }
            }
        }
        if (cols.name === undefined) return null;
        var unknown = [];
        for (a = 0; a < head.length; a++) { if (head[a] && !used[a]) unknown.push(head[a]); }
        var out = [];
        for (var r = hi + 1; r < aoa.length; r++) {
            var row = aoa[r] || [];
            var o = {};
            Object.keys(cols).forEach(function (k) {
                var v = row[cols[k]];
                o[k] = String(v == null ? '' : v).replace(/\r/g, '').trim();
            });
            if (!o.name && !o.focus) continue;
            if (/^合计|^备注|^说明/.test(o.name || '')) continue;
            out.push(o);
        }
        return { list: out, head: head, cols: cols, unknown: unknown };
    }

    async function importRows(parsed, from) {
        var list = (parsed && parsed.list) || [];
        var cols = (parsed && parsed.cols) || {};
        var unknown = (parsed && parsed.unknown) || [];
        if (!list.length) { toast('没有解析到有效行（请确认表头含「风险名称」）', true); return; }
        // 先确保读到最新已有条目：去重（类别|名称）与旧记录合并都要基于它
        await load(true);
        /* 【2026-12-15 用户口径·最终】导入按「类别|名称」去重 —— **一条风险始终是一栏**（一条记录），
           多专业只是同一条里的专业标签（如"车务、工务、电务…"），不再拆成多条；
           若库里已有上一版拆出来的同名多条（或旧的多专业串），这里合并为主条：
             主条 = 有月度检查挂账的优先，其次 id 最小；其余条目的月度检查 riskId / AI 记录迁移过来后删除，
           避免同一风险在列表里出现多行。 */
        var byCN = {};
        _items.forEach(function (it) {
            var k0 = (it.category || '') + '|' + (it.name || '');
            (byCN[k0] = byCN[k0] || []).push(it);
        });
        var add = 0, upd = 0, multiN = 0, mergedN = 0;
        function hasCheckOf(id) {
            for (var ci = 0; ci < _checks.length; ci++) { if (String(_checks[ci].riskId) === String(id)) return true; }
            return false;
        }
        // 把多余的同名条目并入主条：迁移月度检查与 AI 记录，再删掉多余条目
        async function mergeOthers(primary, others) {
            for (var oi = 0; oi < others.length; oi++) {
                var other = others[oi];
                if (!other || String(other.id) === String(primary.id)) continue;
                for (var ci = 0; ci < _checks.length; ci++) {
                    var c = _checks[ci];
                    if (String(c.riskId) !== String(other.id)) continue;
                    c.riskId = primary.id;
                    await dbPut(S_CHECKS, c);
                }
                // AI 匹配/复核结果按 风险id|月份 落库：并到主条（同月已有主条记录时保留主条的）
                var aiKeys = Object.keys(_ai);
                for (var ai = 0; ai < aiKeys.length; ai++) {
                    var a = _ai[aiKeys[ai]];
                    if (!a || String(a.riskId) !== String(other.id)) continue;
                    var nk = String(primary.id) + '|' + (a.month || '');
                    if (!_ai[nk]) {
                        var na = Object.assign({}, a, { k: nk, riskId: primary.id });
                        await dbPut(S_AI, na);
                        _ai[nk] = na;
                    }
                }
                await dbDel(S_ITEMS, other.id);
                mergedN++;
            }
        }
        for (var i = 0; i < list.length; i++) {
            var o = list[i];
            if (!o.name) continue;
            var trs = splitTrades(o.trade).filter(function (t) { return t && t.trim(); });
            if (trs.length > 1) multiN++;
            var tradeStr = trs.join('、');   // "各专业"已展开成 8 个；认不出的保留原文
            var k = (o.category || '') + '|' + o.name;
            var cands = (byCN[k] || []).slice();
            var primary = null, others = [];
            if (cands.length) {
                // 主条：有挂账的优先，其次 id 最小
                cands.sort(function (a, b) {
                    var ca = hasCheckOf(a.id) ? 0 : 1, cb = hasCheckOf(b.id) ? 0 : 1;
                    return ca - cb || (num(a.id) - num(b.id));
                });
                primary = cands[0];
                others = cands.slice(1);
            }
            var existed = !!primary;
            var obj = existed ? Object.assign({}, primary) : { active: true, monthlyTarget: 1, createdAt: nowStr() };
            if (others.length) { await mergeOthers(primary, others); }
            if (o.seq) obj.seq = o.seq;
            if (o.category) obj.category = o.category;
            obj.name = o.name;
            if (o.focus) obj.focus = o.focus;
            if (o.level) obj.level = o.level;
            if (tradeStr) obj.trade = tradeStr;
            if (o.owner) obj.owner = o.owner;
            if (o.foundIssues) obj.foundIssues = o.foundIssues;
            obj.updatedAt = nowStr();
            if (!obj.monthlyTarget) obj.monthlyTarget = 1;
            await dbPut(S_ITEMS, obj);
            byCN[k] = [obj];
            if (existed) upd++; else add++;
        }
        _loaded = false;
        await load(true);
        afterWrite();
        // 导入结论必须把"哪一列没认出来"讲明白：检查重点列缺失会让本地批判全部变成「无判据」，
        //   所以单独点名，其余未识别列一并列出（不再静默丢列）。
        var msg = '导入完成：新增 ' + add + ' 条，更新 ' + upd + ' 条（来源：' + from + '）';
        var bad = false;
        if (cols.focus === undefined) {
            msg += '｜未识别到「检查重点内容 / 检查内容」列，检查重点为空';
            bad = true;
        }
        if (unknown.length) msg += '｜未识别列：' + unknown.join('、');
        if (multiN) msg += '｜其中 ' + multiN + ' 行写了多个专业（仍为一条风险，多专业标记在专业栏）';
        if (mergedN) msg += '｜并回同名多专业行 ' + mergedN + ' 条';
        toast(msg, bad);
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
            var parsed = null;
            for (var i = 0; i < wb.SheetNames.length && !parsed; i++) {
                var aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[i]], { header: 1, defval: '', raw: false });
                parsed = parseRows(aoa);
            }
            if (!parsed) { toast('没找到风险清单表头（需含「风险名称」列）', true); input.value = ''; return; }
            await importRows(parsed, f.name);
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

    /* 粘贴/复制来的表格文本 → 二维数组（CSV/TSV 解析，支持带引号单元格与单元格内换行）
       【2026-12-15 修正】原实现按 \n 切行再按分隔符切列 —— 从 Excel 复制的「专业」一格常是多行文本
       （"机务\n车辆\n"，Excel 用双引号包住），会被拆成多行导致整张表错位：
       实测多专业只落下第一个专业、其余行被当成无效行丢弃。
       这里按标准 CSV 规则解析：双引号包裹的单元格里可含分隔符与换行，"" 表示一个 "；
       文本里有 Tab 就按 TSV（Excel 复制默认），否则按逗号 CSV。 */
    function parseGridText(txt) {
        var s = String(txt || '').replace(/\r\n?/g, '\n');
        var delim = s.indexOf('\t') >= 0 ? '\t' : ',';
        var rows = [], row = [], cell = '', inQ = false;
        for (var i = 0; i < s.length; i++) {
            var ch = s.charAt(i);
            if (inQ) {
                if (ch === '"') {
                    if (s.charAt(i + 1) === '"') { cell += '"'; i++; }
                    else inQ = false;
                } else cell += ch;
            } else if (ch === '"' && cell === '') {
                inQ = true;
            } else if (ch === delim) {
                row.push(cell); cell = '';
            } else if (ch === '\n') {
                row.push(cell); cell = '';
                if (row.length > 1 || String(row[0]).trim() !== '') rows.push(row);
                row = [];
            } else cell += ch;
        }
        row.push(cell);
        if (row.length > 1 || String(row[0]).trim() !== '') rows.push(row);
        return rows;
    }

    window.riskCovDoPaste = async function () {
        var txt = String((document.getElementById('rcPaste') || {}).value || '');
        if (!txt.trim()) { toast('请先粘贴内容', true); return; }
        var parsed = parseRows(parseGridText(txt));
        if (!parsed) { toast('没识别到表头（需含「风险名称」列）', true); return; }
        await importRows(parsed, '粘贴');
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
        aoa.push(['统计月份', month, '导出范围', (_st.trade || '全部专业') + ' / ' + (_st.level || '全部等级'), '检查部门（二级）', _st.checkDept || '全部检查部门']);
        aoa.push([]);
        aoa.push(['检查月份', '风险类别', '风险名称', '等级', '专业', '检查人', '检查对象或范围', '应检查数量', '已检查数量', '覆盖率', '发现问题数', '问题状态', '本地批判']);
        var totExp = 0, totDone = 0;
        _items.filter(function (it) { return it.active !== false; }).forEach(function (it) {
            if (_st.trade && tradesOf(it).indexOf(_st.trade) < 0) return;
            if (_st.level && it.level !== _st.level) return;
            var ag = aggOf(it, month);
            totExp += ag.expect; totDone += ag.done;
            // 本地批判列沿用明细表同一套 critOf（传入已算好的 ag，不重复聚合）；仅作第二意见，不入合计
            var cr = critOf(it, month, ag);
            aoa.push([month, it.category || '', it.name || '', it.level || '', tradeLabel(it), it.owner || '',
                ag.scopes.join('；') || '', ag.expect, ag.done, ag.rate + '%', ag.issueKeys.length, ag.status,
                cr.label + (cr.words.length ? '（' + cr.words.join('、') + '）' : '')]);
        });
        aoa.push([]);
        aoa.push(['合计', '', '', '', '', '', '', totExp, totDone, pct(Math.min(totDone, totExp || totDone), totExp || 1) + '%', '', '', '']);
        aoa.push(['口径：覆盖率 = 已检查次数 ÷ 应检查次数；发现问题一律取「检查信息」台帐原始记录，本表只记整改状态。']);
        aoa.push(['本地批判：把被铁路术语库收录的关键词（先从「风险名称」取，不足 3 个时用「检查内容」补齐）与本记录离线比对给出的第二意见，仅供复核参考，不参与覆盖率的任何计数。']);
        var ws = XLSX.utils.aoa_to_sheet(aoa);
        ws['!cols'] = [{ wch: 12 }, { wch: 14 }, { wch: 32 }, { wch: 10 }, { wch: 8 }, { wch: 12 }, { wch: 28 }, { wch: 11 }, { wch: 11 }, { wch: 9 }, { wch: 11 }, { wch: 12 }, { wch: 18 }];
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
