/* ============================================================================
 * AI 智能匹配引擎（风险清单 × 检查台帐）
 * ----------------------------------------------------------------------------
 * 【2026-12-03 新增】给「📅 月度风险检查覆盖」提供语义级自动配对：
 *   把「本月检查记录」与「风险清单（名称 + 检查重点内容）」一起交给模型，
 *   由模型判断哪条记录属于哪条风险，并给出置信度与理由；本地再做校验与分级。
 *
 * 设计原则（对应用户要求）：规则优先、AI 增益、失败必降级
 *   · 规则匹配（risk-coverage.js 的 focusKeywords）**永远先算**，AI 只做增量：
 *     规则看不出来的（同义表述、"方案审批"↔"技术方案未经审批"）才由 AI 补；
 *     AI 不可用 / 超时 / 返回垃圾 ⇒ 静默退回规则结果，界面绝不空。
 *   · 只读台帐：不复制检查记录，只返回「记录 id → 风险 id」的配对建议。
 *   · 不静默写数据：AI 结果先进候选/预览，用户确认后才落 aiKeys。
 *
 * 依赖（全部来自现有底座，不新增任何网络层）：
 *   window.dsCallOnce(sysPrompt, userPrompt, opts) → {ok,text} | {ok:false,error}
 *   window.dsParseJsonLoose(text)                  → object | null
 *   window.showToast(msg, isErr, ms)
 *
 * 对外只暴露 window.riskAiMatch：
 *   available()                        → 是否可用（有 Key + 在线 + 底座在）
 *   pairsForItem(item, month, issues?) → 单条风险的 AI 配对
 *   pairsForMonth(month, items)        → 当月批量配对（内部分批 + 并发 1）
 *   clearCache()                       → 清匹配缓存（台帐/清单变更后调用）
 *   CFG                                → 阈值/批量/超时（可扩展点）
 * ========================================================================== */
(function () {
    'use strict';

    // ── 可调参数（集中放这里，便于以后扩模型 / 调阈值，不必翻业务代码）
    var CFG = {
        batchItems: 40,        // 单批最多送多少条风险
        batchIssues: 25,       // 单批最多送多少条检查记录
        itemFocusChars: 80,    // 风险「检查重点内容」截断长度
        issueChars: 170,       // 检查记录「问题内容」截断长度
        strong: 0.7,           // ≥ 强匹配：自动勾选并计入统计
        weak: 0.4,             // ≥ 弱匹配：列出待人工确认（不计入统计）
        timeoutMs: 25000,      // 单批超时
        maxRetry: 2,           // 总尝试次数（含首次）：仅 5xx/网络重试
        retryDelayMs: 800,
        maxTokens: 1600,
        cacheTtlMs: 30 * 60000,
        cacheMax: 20,
        tradePenalty: 0.6      // 专业明显不符时的置信度折减
    };

    var CACHE_KEY = 'risk_ai_match_cache_v1';
    var AUTO_KEY = 'risk_ai_auto_v1';      // '0' = 关闭「打开录入窗时自动跑 AI」
    var _pending = false;                  // 全局并发闸：同一时刻只允许 1 个 AI 匹配
    var _mem = {};                         // 进程内缓存（比 localStorage 快，且不写盘）

    // ────────────────────────────────────────────────── 基础判定
    function hasKey() {
        try {
            var k = localStorage.getItem('ds_api_key_v1') || '';
            return !!k && k !== 'YOUR_API_KEY_HERE';
        } catch (e) { return false; }
    }
    function modelName() {
        try { return localStorage.getItem('ds_model_v1') || 'deepseek-flash'; } catch (e) { return 'deepseek-flash'; }
    }
    function isOnline() { return typeof navigator === 'undefined' || navigator.onLine !== false; }
    function available() {
        return typeof window.dsCallOnce === 'function' && hasKey() && isOnline();
    }
    function autoEnabled() {
        try { return localStorage.getItem(AUTO_KEY) !== '0'; } catch (e) { return true; }
    }
    function hash(s) {
        var h = 5381, str = String(s || '');
        for (var i = 0; i < str.length; i++) { h = ((h << 5) + h + str.charCodeAt(i)) | 0; }
        return (h >>> 0).toString(36);
    }
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function clip(s, n) { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; }
    function issueKeyOf(r) {
        if (!r) return '';
        if (r.id !== undefined && r.id !== null && r.id !== '') return 'i' + r.id;
        return 'k' + hash(String(r.content || '') + '|' + String(r.unit || '') + '|' + String(r.datetime || ''));
    }
    function monthOf(dt) {
        var m = String(dt || '').match(/(\d{4})\D{0,2}(\d{1,2})/);
        if (!m) return '';
        var mm = parseInt(m[2], 10);
        if (!(mm >= 1 && mm <= 12)) return '';
        return m[1] + '-' + (mm < 10 ? '0' + mm : mm);
    }
    function tradeHit(trade, rec) {
        var t = String(trade || '').trim();
        if (!t) return true;
        var hay = [rec.category, rec.unit, rec.content].join(' ');
        if (hay.indexOf(t) >= 0) return true;
        var alias = { '电务': ['信号', '通信'], '工务': ['线路', '桥隧', '路基'], '供电': ['接触网', '变电', '电力'], '车务': ['车站', '运转', '调车'], '机务': ['机车'], '车辆': ['列检'], '客运': ['乘务'], '货运': ['货装', '装卸'] };
        var al = alias[t] || [];
        for (var i = 0; i < al.length; i++) { if (hay.indexOf(al[i]) >= 0) return true; }
        return false;
    }

    // ────────────────────────────────────────────────── 缓存
    function cacheLoad() {
        try { return JSON.parse(localStorage.getItem(CACHE_KEY) || '{}') || {}; } catch (e) { return {}; }
    }
    function cacheSave(obj) {
        try { localStorage.setItem(CACHE_KEY, JSON.stringify(obj)); } catch (e) { }
    }
    function signature(month, items, issues) {
        var a = items.map(function (it) { return it.id + '|' + (it.name || '') + '|' + clip(it.focus, 40); }).sort().join('~');
        var b = issues.map(function (r) { return issueKeyOf(r) + '|' + clip(r.content, 40); }).sort().join('~');
        return month + '#' + items.length + '#' + hash(a) + '#' + issues.length + '#' + hash(b) + '#' + modelName();
    }
    function cacheGet(sig) {
        if (_mem[sig] && (Date.now() - _mem[sig].t) < CFG.cacheTtlMs) return _mem[sig].v;
        var all = cacheLoad(), e = all[sig];
        if (e && (Date.now() - e.t) < CFG.cacheTtlMs) { _mem[sig] = e; return e.v; }
        return null;
    }
    function cacheSet(sig, v) {
        var rec = { t: Date.now(), v: v };
        _mem[sig] = rec;
        var all = cacheLoad();
        all[sig] = rec;
        var keys = Object.keys(all).sort(function (a, b) { return (all[b].t || 0) - (all[a].t || 0); });
        keys.slice(CFG.cacheMax).forEach(function (k) { delete all[k]; });
        cacheSave(all);
    }

    // ────────────────────────────────────────────────── 提示词
    function mxSysPrompt() {
        return [
            '你是铁路安监专业的检查问题归集助手。任务：把「检查记录」逐条归到最贴切的「风险条目」上。',
            '',
            '判定要求：',
            '1) 只看语义是否属于同一条风险的检查范围，不要因为出现相同单位或相同专业就归过去；',
            '2) 形近、同义、上下位表述要认（例如“技术方案未经审批”属于“施工方案审批”类风险）；',
            '3) 一条记录最多归到一个风险，取最贴切的那个；确实不属于任何风险就不要输出；',
            '4) 把握不足时给低置信度，不要为了凑数硬配；',
            '5) 严格只输出 JSON，不要解释、不要 Markdown 代码块、不要注释。',
            '',
            '输出格式：',
            '{"pairs":[{"r":风险序号,"i":记录序号,"c":0到1的小数,"w":"不超过20字的判定理由"}]}',
            '没有可归集的就输出 {"pairs":[]}。'
        ].join('\n');
    }
    function mxUserPrompt(items, issues) {
        var L = [];
        L.push('【风险条目】编号从 r0 开始：');
        items.forEach(function (it, i) {
            L.push('r' + i + '｜类别:' + (it.category || '-') + '｜等级:' + (it.level || '-') + '｜专业:' + (it.trade || '-')
                + '｜名称:' + (it.name || '-') + '｜检查重点:' + clip(it.focus, CFG.itemFocusChars));
        });
        L.push('');
        L.push('【本月检查记录】编号从 i0 开始：');
        issues.forEach(function (r, i) {
            L.push('i' + i + '｜' + clip(r.datetime, 16) + '｜专业:' + (r.category || '-') + '｜单位:' + clip(r.unit, 40)
                + '｜问题:' + clip(r.content, CFG.issueChars));
        });
        L.push('');
        L.push('请输出 JSON：把每个 i 归到最贴切的 r，给出 c（0~1）与 w（≤20字理由）。');
        return L.join('\n');
    }

    // ────────────────────────────────────────────────── 调用（含重试与错误归一）
    // 错误归一：no-key / offline / timeout / aborted / http-xxx / parse / empty / net
    async function callModel(sys, user) {
        if (!available()) return { ok: false, error: hasKey() ? 'offline' : 'no-key' };
        var lastErr = 'net';
        for (var attempt = 1; attempt <= CFG.maxRetry; attempt++) {
            var r;
            try {
                r = await window.dsCallOnce(sys, user, {
                    temperature: 0,
                    maxTokens: CFG.maxTokens,
                    timeoutMs: CFG.timeoutMs
                });
            } catch (e) {
                lastErr = 'net';
                r = null;
            }
            if (r && r.ok && r.text) return { ok: true, text: String(r.text) };
            var err = (r && r.error) ? String(r.error) : (r ? 'empty' : 'net');
            lastErr = err;
            // 不重试：没 Key / 离线 / 超时 / 主动中止 / 4xx（鉴权·额度·参数）
            if (err === 'no-key' || err === 'offline' || err === 'timeout' || err === 'aborted') break;
            if (/^http-4\d\d/.test(err)) break;
            if (attempt < CFG.maxRetry) await sleep(CFG.retryDelayMs);
        }
        return { ok: false, error: lastErr };
    }

    // ────────────────────────────────────────────────── 解析 + 本地校验（防幻觉）
    function parsePairs(text, items, issues) {
        var j = window.dsParseJsonLoose ? window.dsParseJsonLoose(text) : null;
        if (!j) return { ok: false, error: 'parse', pairs: [] };
        var arr = Array.isArray(j) ? j : (j.pairs || j.matches || j.result || []);
        if (!Array.isArray(arr)) return { ok: false, error: 'parse', pairs: [] };

        var out = [], seen = {};
        arr.forEach(function (p) {
            if (!p) return;
            var ri = parseInt(p.r, 10), ii = parseInt(p.i, 10);
            if (!(ri >= 0 && ri < items.length) || !(ii >= 0 && ii < issues.length)) return;   // 编号越界：丢弃
            var c = parseFloat(p.c != null ? p.c : p.confidence);
            if (!isFinite(c)) c = 0.5;
            c = Math.max(0, Math.min(1, c));
            var rec = issues[ii], it = items[ri];
            // 专业明显不符 → 折减置信度（不做硬过滤，避免"专业标错但语义确实对应"被误杀）
            if (!tradeHit(it.trade, rec)) c = c * CFG.tradePenalty;
            if (c < CFG.weak) return;                                                          // 低于弱匹配阈值：丢弃
            var key = issueKeyOf(rec);
            var prev = seen[key];
            if (prev && prev.conf >= c) return;                                               // 同一记录只保留最高分
            seen[key] = { itemId: it.id, key: key, conf: c, reason: clip(p.w || p.why || p.reason, 40), rec: rec };
            out.push(seen[key]);
        });
        return { ok: true, pairs: out };
    }

    // 分批：记录多时按记录切批；风险多时按「与批内记录专业有交集 + 等级靠前」裁到上限
    function splitBatches(items, issues) {
        var batches = [];
        for (var s = 0; s < issues.length; s += CFG.batchIssues) {
            var iss = issues.slice(s, s + CFG.batchIssues);
            var its = items;
            if (its.length > CFG.batchItems) {
                var withTrade = [], rest = [];
                its.forEach(function (it) {
                    var hit = iss.some(function (r) { return tradeHit(it.trade, r); });
                    (hit ? withTrade : rest).push(it);
                });
                var rank = { '重大风险': 0, '较大风险': 1, '一般风险': 2, '低风险': 3 };
                var byLevel = function (a, b) { return (rank[a.level] == null ? 9 : rank[a.level]) - (rank[b.level] == null ? 9 : rank[b.level]); };
                withTrade.sort(byLevel); rest.sort(byLevel);
                its = withTrade.concat(rest).slice(0, CFG.batchItems);
            }
            batches.push({ items: its, issues: iss });
        }
        return batches;
    }

    function emptyResult(mode, error) {
        return { ok: mode === 'ai', mode: mode, error: error || '', byItem: {}, pairs: [], stats: { batches: 0, issues: 0, items: 0, hit: 0, strong: 0, weak: 0, ms: 0, cached: false } };
    }

    // ────────────────────────────────────────────────── 对外：批量匹配（当月全部风险）
    window.riskAiMatch = {
        CFG: CFG,
        available: available,
        autoEnabled: autoEnabled,
        setAuto: function (on) { try { localStorage.setItem(AUTO_KEY, on ? '1' : '0'); } catch (e) { } },
        clearCache: function () {
            _mem = {};
            try { localStorage.removeItem(CACHE_KEY); } catch (e) { }
        },

        /**
         * 当月批量配对。
         * @param {string} month  YYYY-MM
         * @param {Array}  items  风险清单（在册）
         * @param {Array}  issues 本月检查记录（不传则内部按 month 过滤 window.getIssueData()）
         * @returns {Promise<{ok,mode:'ai'|'rule'|'off',error,byItem:{},pairs:[],stats}>}
         *   byItem[风险id] = [{key, conf, reason, rec}]
         *   mode='rule' 表示 AI 未参与（没 Key / 离线 / 失败 / 缓存过期），调用方必须继续用规则结果。
         */
        pairsForMonth: async function (month, items, issues) {
            items = (items || []).filter(function (it) { return it && it.active !== false; });
            if (!month || !items.length) return emptyResult('off', 'empty-input');
            var pool = issues || (function () {
                var all = [];
                try { all = (window.getIssueData ? window.getIssueData() : []) || []; } catch (e) { all = []; }
                return all.filter(function (r) { return monthOf(r.datetime) === month; });
            })();
            if (!pool.length) return emptyResult('off', 'no-records');

            var sig = signature(month, items, pool);
            var hit = cacheGet(sig);
            if (hit) { hit.stats.cached = true; return hit; }

            if (!available()) return emptyResult('rule', hasKey() ? 'offline' : 'no-key');
            if (_pending) return emptyResult('rule', 'busy');

            _pending = true;
            var t0 = Date.now();
            var byItem = {}, pairs = [];
            var stats = { batches: 0, issues: pool.length, items: items.length, hit: 0, strong: 0, weak: 0, ms: 0, cached: false };
            var failBatches = 0, okBatches = 0, firstErr = '';
            try {
                var batches = splitBatches(items, pool);
                for (var bi = 0; bi < batches.length; bi++) {
                    var B = batches[bi];
                    stats.batches++;
                    var r = await callModel(mxSysPrompt(), mxUserPrompt(B.items, B.issues));
                    if (!r.ok) { failBatches++; if (!firstErr) firstErr = r.error; continue; }
                    var pr = parsePairs(r.text, B.items, B.issues);
                    if (!pr.ok) { failBatches++; if (!firstErr) firstErr = pr.error; continue; }
                    okBatches++;
                    pr.pairs.forEach(function (p) {
                        (byItem[p.itemId] = byItem[p.itemId] || []).push(p);
                        pairs.push(p);
                        stats.hit++;
                        if (p.conf >= CFG.strong) stats.strong++; else stats.weak++;
                    });
                }
                stats.ms = Date.now() - t0;

                // 一批都没成 ⇒ 整轮降级（避免"半对半错"的统计口径）
                if (!okBatches) return emptyResult('rule', firstErr || 'fail');

                var res = {
                    ok: true, mode: 'ai', error: failBatches ? 'partial:' + firstErr : '',
                    byItem: byItem, pairs: pairs, stats: stats
                };
                // 只有全批成功才缓存：部分失败的批次下次仍可补齐
                if (!failBatches) cacheSet(sig, res);
                return res;
            } finally {
                _pending = false;
            }
        },

        /** 单条风险：内部复用批量（items 只给一条），命中缓存时零成本 */
        pairsForItem: async function (item, month, issues) {
            if (!item) return emptyResult('off', 'no-item');
            var res = await window.riskAiMatch.pairsForMonth(month, [item], issues);
            return res;
        },

        /** 供 risk-coverage 合并展示：把 AI 配对折算成「强/弱」两档 */
        gradeOf: function (conf) {
            if (conf >= CFG.strong) return 'strong';
            if (conf >= CFG.weak) return 'weak';
            return 'none';
        }
    };
})();
