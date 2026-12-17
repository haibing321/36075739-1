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
        batchIssues: 25,       // 单批最多送多少条检查记录（风险很多时的基准）
        batchPairBudget: 1000, // 单批「风险×记录」配对数预算（= 40×25）；风险很少时据此放大记录批
        maxBatchIssues: 120,   // 风险很少时单批记录上限（如单条风险×120 条记录，避免为 1 条风险拆成几十次请求）
        itemFocusChars: 80,    // 风险「检查重点内容」截断长度
        issueChars: 170,       // 检查记录「问题内容」截断长度
        strong: 0.5,           // ≥ 50%：自动关联并计入统计（2026-12-15 用户口径，边界含 50%）
        weak: 0.4,             // ≥ 弱匹配：列出待人工确认（不计入统计）
        timeoutMs: 25000,      // 单批超时
        maxRetry: 2,           // 总尝试次数（含首次）：仅 5xx/网络重试
        retryDelayMs: 800,
        maxTokens: 1600,
        maxTokensCap: 4000,    // 单批记录数放大时输出上限同步放宽，避免 JSON 被截断后整批白跑
        cacheTtlMs: 30 * 60000,
        cacheMax: 20,          // 匹配结果缓存条数（每条可能含多对，体积较大）
        cacheMaxKw: 300,       // 提词结果缓存条数（每条很小；原 20 条会被批量提词瞬间挤爆）
        kwBatch: 10,           // AI 提词每批送多少条风险（共享系统提示，减少调用次数）
        tradePenalty: 0.6      // 专业明显不符时的置信度折减
    };

    var CACHE_KEY = 'risk_ai_match_cache_v1';
    var AUTO_KEY = 'risk_ai_auto_v1';      // '1' = 开启「打开录入窗时自动跑 AI」；默认关闭（省调用）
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
        // 【2026-12-16 用户口径】默认关闭自动触发（打开录入窗不自动调 AI）；
        //   仅在用户于「月度风险覆盖」工具栏显式勾选「自动 AI 匹配」后置为 '1' 才自动跑。
        try { return localStorage.getItem(AUTO_KEY) === '1'; } catch (e) { return false; }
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
    /* 专业命中判定：支持「一条风险写多个专业」（如"车务、工务、电务…"）——
       只要其中任一个专业命中就算对得上（与 risk-coverage 的 tradeHitAny 同口径）；
       原来把整串当一个专业名去 indexOf，永远不命中 ⇒ 多专业风险被误判"专业不符"折减置信度。 */
    var TRADES8_AI = ['车务', '工务', '电务', '供电', '房建', '通信', '机务', '车辆'];
    function tradeList(trade) {
        var s = String(trade || '').trim();
        if (!s) return [];
        if (/各专业|全专业|所有专业|全部专业/.test(s)) return TRADES8_AI.slice();
        var out = [];
        TRADES8_AI.forEach(function (t) { if (s.indexOf(t) >= 0) out.push(t); });
        if (!out.length) return [s];
        return out;
    }
    function tradeHit(trade, rec) {
        var ts = tradeList(trade);
        if (!ts.length) return true;
        var hay = [rec.category, rec.unit, rec.content].join(' ');
        var alias = { '电务': ['信号', '通信'], '工务': ['线路', '桥隧', '路基'], '供电': ['接触网', '变电', '电力'], '车务': ['车站', '运转', '调车'], '机务': ['机车'], '车辆': ['列检', '车辆段'], '客运': ['乘务', '列车长'], '货运': ['货装', '装卸'] };
        for (var k = 0; k < ts.length; k++) {
            var t = ts[k];
            if (hay.indexOf(t) >= 0) return true;
            var al = alias[t] || [];
            for (var i = 0; i < al.length; i++) { if (hay.indexOf(al[i]) >= 0) return true; }
        }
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
        cacheSetMany([{ sig: sig, v: v }]);
    }
    /* 批量写缓存（提词批量结果一次落盘）：按命名空间分别裁剪，
       kw# 提词条目很小可保留数百条，匹配条目可能很大仍限 cacheMax 条 */
    function cacheSetMany(entries) {
        if (!entries || !entries.length) return;
        var now = Date.now();
        var all = cacheLoad();
        entries.forEach(function (e) {
            if (!e || !e.sig) return;
            var rec = { t: now, v: e.v };
            _mem[e.sig] = rec;
            all[e.sig] = rec;
        });
        var prune = function (isKw, limit) {
            var keys = Object.keys(all).filter(function (k) { return (k.indexOf('kw#') === 0) === isKw; })
                .sort(function (a, b) { return (all[b].t || 0) - (all[a].t || 0); });
            keys.slice(limit).forEach(function (k) { delete all[k]; });
        };
        prune(true, CFG.cacheMaxKw || 300);
        prune(false, CFG.cacheMax || 20);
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
    async function callModel(sys, user, opts) {
        if (!available()) return { ok: false, error: hasKey() ? 'offline' : 'no-key' };
        opts = opts || {};
        var lastErr = 'net';
        for (var attempt = 1; attempt <= CFG.maxRetry; attempt++) {
            var r;
            try {
                r = await window.dsCallOnce(sys, user, {
                    temperature: 0,
                    maxTokens: opts.maxTokens || CFG.maxTokens,
                    timeoutMs: opts.timeoutMs || CFG.timeoutMs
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

    /* 分批：记录多时按记录切批；风险多时按「与批内记录专业有交集 + 等级靠前」裁到上限。
       【2026-12-16 能效】原固定每批 25 条记录 ⇒ 单条风险匹配 250 条记录也要发 10 次请求、
       3000 条要 120 次，风险条目与系统提示被重复发送几十遍。现在风险数少时按配对预算
       （batchPairBudget）放大每批记录数（上限 maxBatchIssues）：单条风险 250 条记录 10→3 次；
       风险数 ≥ batchItems 时仍按 25 条/批，行为与原来完全一致。 */
    function splitBatches(items, issues) {
        var batches = [];
        var issueStep = CFG.batchIssues;
        if (items.length > 0 && items.length <= CFG.batchItems) {
            var budgetStep = Math.floor((CFG.batchPairBudget || 1000) / Math.max(1, items.length));
            issueStep = Math.max(CFG.batchIssues, Math.min(CFG.maxBatchIssues || 120, budgetStep));
        }
        for (var s = 0; s < issues.length; s += issueStep) {
            var iss = issues.slice(s, s + issueStep);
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

    /* ───────────────────────────────────────────── AI 提关键词（2026-12-15 用户口径）
       由模型从「风险名称」提关键词（至少 3 个，不够从「检查重点内容」补），
       提完的词交给本地做关键词匹配 —— 比纯本地词库更贴业务叫法。
       提示词按用户口径写死三条约束：至少 3 个 / 名称优先不够再补 / 必须原样出现在原文里。 */
    function kwSysPrompt() {
        return [
            '你是铁路安监专业术语助手。任务：为一条「风险」提取检索检查记录用的关键词。',
            '',
            '要求：',
            '1) 关键词是铁路专业名词或设备/作业名称（如“接触网”“绝缘子”“防溜”“道岔”“钢轨”），不要动词短语，不要泛词（安全、管理、检查、问题、作业、情况）；',
            '2) 至少 3 个，最多 8 个，按重要性排序；',
            '3) 优先从「风险名称」提；名称里提不够 3 个，再从「检查重点内容」补足；',
            '4) 每个词必须**原样出现在给出的名称或检查重点内容里**，不许自己造词、不许改写；',
            '5) 严格只输出 JSON，不要解释、不要 Markdown 代码块。',
            '',
            '输出格式：{"kws":["词1","词2","词3"],"from":"name|focus|mixed"}'
        ].join('\n');
    }
    function kwUserPrompt(it) {
        return [
            '风险名称：' + (it.name || '-'),
            '风险类别：' + (it.category || '-'),
            '专业：' + (it.trade || '-'),
            '检查重点内容：' + clip(it.focus, CFG.itemFocusChars),
            '',
            '请输出 JSON。'
        ].join('\n');
    }
    // 本地校验（防幻觉）：词必须真的出现在原文里；去重、限长、最多 8 个
    function validateKws(rawArr, it) {
        if (!Array.isArray(rawArr)) return { ok: false, error: 'parse', kws: [] };
        var name = String(it.name || ''), focus = String(it.focus || '');
        var out = [], seen = {};
        rawArr.forEach(function (w) {
            var v = String(w == null ? '' : w).replace(/\s+/g, '').trim();
            if (v.length < 2 || v.length > 10 || seen[v]) return;
            if (name.indexOf(v) < 0 && focus.indexOf(v) < 0) return;   // 原文里没有 ⇒ 当作幻觉丢弃
            seen[v] = 1; out.push(v);
        });
        if (!out.length) return { ok: false, error: 'empty', kws: [] };
        return { ok: true, kws: out.slice(0, 8) };
    }
    function kwFromOf(it, kws) {
        var nameHit = 0;
        kws.forEach(function (w) { if (String(it.name || '').indexOf(w) >= 0) nameHit++; });
        return nameHit === kws.length ? 'name' : (nameHit ? 'mixed' : 'focus');
    }
    function kwSigOf(item) {
        return 'kw#' + hash(String(item && item.name || '') + '|' + String(item && item.focus || ''));
    }
    function parseKws(text, it) {
        var j = window.dsParseJsonLoose ? window.dsParseJsonLoose(text) : null;
        if (!j) return { ok: false, error: 'parse', kws: [] };
        var arr = Array.isArray(j) ? j : (j.kws || j.keywords || j.words || []);
        return validateKws(arr, it);
    }
    /* 【2026-12-16 能效】批量提词：一次请求带多条风险，共享系统提示与输出外壳。
       原来「AI 批量提词」每条风险单独请求一次（200 条 = 200 次调用、系统提示重复 200 遍）；
       现在按 kwBatch 条/批，调用次数与提示词开销成倍下降，逐条校验口径（至少 3 个、
       名称优先不够从检查内容补、必须原样出现在原文）与单条完全一致。 */
    function kwBatchSysPrompt() {
        return [
            '你是铁路安监专业术语助手。任务：为每条「风险」分别提取检索检查记录用的关键词。',
            '',
            '要求（对每一条分别判断）：',
            '1) 关键词是铁路专业名词或设备/作业名称（如“接触网”“绝缘子”“防溜”“道岔”“钢轨”），不要动词短语，不要泛词（安全、管理、检查、问题、作业、情况）；',
            '2) 每条至少 3 个，最多 8 个，按重要性排序；',
            '3) 优先从该条的「风险名称」提；名称里提不够 3 个，再从该条的「检查重点内容」补足；',
            '4) 每个词必须**原样出现在该条的名称或检查重点内容里**，不许自己造词、不许改写；',
            '5) 严格只输出 JSON，不要解释、不要 Markdown 代码块。',
            '',
            '输出格式：{"items":[{"i":风险序号,"kws":["词1","词2","词3"],"from":"name|focus|mixed"}]}'
        ].join('\n');
    }
    function kwBatchUserPrompt(items) {
        var L = ['【风险条目】编号从 0 开始：'];
        items.forEach(function (it, i) {
            L.push(i + '｜名称:' + (it.name || '-') + '｜类别:' + (it.category || '-') + '｜专业:' + (it.trade || '-')
                + '｜检查重点:' + clip(it.focus, CFG.itemFocusChars));
        });
        L.push('');
        L.push('请逐条输出 JSON（每条都要有对应 i 的 kws）。');
        return L.join('\n');
    }
    function parseKwsBatch(text, items) {
        var j = window.dsParseJsonLoose ? window.dsParseJsonLoose(text) : null;
        if (!j) return null;
        var arr = Array.isArray(j) ? j : (j.items || j.result || j.kws || []);
        if (!Array.isArray(arr)) return null;
        var byIdx = {};
        arr.forEach(function (p) {
            if (!p || typeof p !== 'object') return;
            var i = parseInt(p.i != null ? p.i : p.index, 10);
            if (!(i >= 0 && i < items.length)) return;
            var raw = p.kws || p.keywords || p.words || [];
            var v = validateKws(raw, items[i]);
            if (v.ok) byIdx[i] = { ok: true, kws: v.kws, from: kwFromOf(items[i], v.kws) };
            else byIdx[i] = { ok: false, error: v.error, kws: [] };
        });
        return byIdx;
    }

    /* ───────────────────────────────────────────── AI 复核（手动触发）
       对"已经关联到这条风险"的检查记录逐条判「是否同类问题」——
       这是本地匹配之后的第二道人工可点的校验，不自动执行、不参与计数。 */
    function vfSysPrompt() {
        return [
            '你是铁路安监专业审核员。任务：判断「检查记录」是否属于这条「风险」的同类问题。',
            '',
            '判定要求：',
            '1) 同类 = 说的是这条风险所指的设备/作业上出现的同一类问题（形近、同义、上下位表述都算）；',
            '2) 只是同一单位、同一专业、同一天，但问题本身无关 → 判「不同类」；',
            '3) 证据不足、说不清 → 判「不确定」，不要硬判同类；',
            '4) 严格只输出 JSON，不要解释、不要 Markdown 代码块。',
            '',
            '输出格式：{"items":[{"i":记录序号,"same":true|false|null,"c":0到1的小数,"w":"不超过20字的理由"}]}',
            'same=true 同类 / false 不同类 / null 不确定。'
        ].join('\n');
    }
    function vfUserPrompt(it, recs) {
        var L = [];
        L.push('【风险】' + (it.name || '-') + '｜类别:' + (it.category || '-') + '｜专业:' + (it.trade || '-')
            + '｜检查重点:' + clip(it.focus, CFG.itemFocusChars));
        L.push('');
        L.push('【待判定的检查记录】编号从 i0 开始：');
        recs.forEach(function (r, i) {
            L.push('i' + i + '｜' + clip(r.datetime, 16) + '｜单位:' + clip(r.unit, 40) + '｜问题:' + clip(r.content, CFG.issueChars));
        });
        L.push('');
        L.push('请逐条判定并输出 JSON。');
        return L.join('\n');
    }
    function parseVerify(text, recs) {
        var j = window.dsParseJsonLoose ? window.dsParseJsonLoose(text) : null;
        if (!j) return { ok: false, error: 'parse', list: [] };
        var arr = Array.isArray(j) ? j : (j.items || j.verify || j.result || []);
        if (!Array.isArray(arr)) return { ok: false, error: 'parse', list: [] };
        var out = [];
        arr.forEach(function (p) {
            if (!p) return;
            var i = parseInt(p.i, 10);
            if (!(i >= 0 && i < recs.length)) return;                  // 编号越界：丢弃
            var same = (p.same === true || p.same === 'true') ? true : ((p.same === false || p.same === 'false') ? false : null);
            var c = parseFloat(p.c);
            if (!isFinite(c)) c = same === null ? 0.4 : 0.7;
            c = Math.max(0, Math.min(1, c));
            out.push({ i: i, key: issueKeyOf(recs[i]), same: same, conf: c, why: clip(p.w || p.why || p.reason, 40) });
        });
        return { ok: true, list: out };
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

        /** AI 提关键词（单条）。返回 { ok, kws, from, error }；调用方负责落库到 risk_items */
        keywordsForItem: async function (item) {
            if (!item) return { ok: false, error: 'empty-input', kws: [] };
            var sig = kwSigOf(item);
            var hit = cacheGet(sig);
            if (hit) return { ok: true, kws: hit.kws, from: hit.from, cached: true };
            if (!available()) return { ok: false, error: hasKey() ? 'offline' : 'no-key', kws: [] };
            if (_pending) return { ok: false, error: 'busy', kws: [] };
            _pending = true;
            try {
                var r = await callModel(kwSysPrompt(), kwUserPrompt(item));
                if (!r.ok) return { ok: false, error: r.error, kws: [] };
                var pr = parseKws(r.text, item);
                if (!pr.ok) return { ok: false, error: pr.error, kws: [] };
                var from = kwFromOf(item, pr.kws);
                cacheSet(sig, { kws: pr.kws, from: from });
                return { ok: true, kws: pr.kws, from: from };
            } finally { _pending = false; }
        },

        /** AI 批量提关键词：按 CFG.kwBatch 条/批请求，逐条本地校验；已缓存的不再请求。
            返回 { ok, list:[{ok,kws,from,error,cached}], stats:{calls,batches,cached,items} } */
        keywordsForItems: async function (items) {
            items = items || [];
            var out = new Array(items.length), uncached = [], cacheEntries = [];
            // 一次读出整份缓存再逐条比对（原来每条都 cacheLoad 一次 = 200 次 JSON.parse localStorage）
            var allCache = cacheLoad(), nowT = Date.now();
            var lookup = function (sig) {
                var m = _mem[sig];
                if (m && (nowT - m.t) < CFG.cacheTtlMs) return m.v;
                var e = allCache[sig];
                if (e && (nowT - e.t) < CFG.cacheTtlMs) { _mem[sig] = e; return e.v; }
                return null;
            };
            for (var i = 0; i < items.length; i++) {
                var it0 = items[i];
                if (!it0) { out[i] = { ok: false, error: 'empty-input', kws: [] }; continue; }
                var sig0 = kwSigOf(it0);
                var hit0 = lookup(sig0);
                if (hit0) { out[i] = { ok: true, kws: hit0.kws, from: hit0.from, cached: true }; continue; }
                uncached.push({ i: i, it: it0, sig: sig0 });
            }
            var stats = { calls: 0, batches: 0, cached: items.length - uncached.length, items: items.length };
            if (!uncached.length) return { ok: true, list: out, stats: stats };
            if (!available()) {
                var ee = hasKey() ? 'offline' : 'no-key';
                uncached.forEach(function (x) { out[x.i] = { ok: false, error: ee, kws: [] }; });
                return { ok: true, list: out, stats: stats };
            }
            if (_pending) {
                uncached.forEach(function (x) { out[x.i] = { ok: false, error: 'busy', kws: [] }; });
                return { ok: true, list: out, stats: stats };
            }
            _pending = true;
            try {
                var BS = Math.max(1, CFG.kwBatch || 10);
                for (var s = 0; s < uncached.length; s += BS) {
                    var chunk = uncached.slice(s, s + BS);
                    stats.batches++;
                    var its = chunk.map(function (x) { return x.it; });
                    var r;
                    try {
                        r = await callModel(kwBatchSysPrompt(), kwBatchUserPrompt(its), {
                            maxTokens: Math.min(CFG.maxTokensCap || 4000, Math.max(CFG.maxTokens, 200 + its.length * 120))
                        });
                    } catch (e) { r = { ok: false, error: 'net' }; }
                    stats.calls++;
                    if (!r.ok) {
                        chunk.forEach(function (x) { out[x.i] = { ok: false, error: r.error, kws: [] }; });
                        // 环境问题（无 Key / 离线 / 忙）：剩余批次不再空跑
                        if (r.error === 'no-key' || r.error === 'offline' || r.error === 'busy') {
                            for (var rest = s + BS; rest < uncached.length; rest++) {
                                out[uncached[rest].i] = { ok: false, error: r.error, kws: [] };
                            }
                            break;
                        }
                        continue;
                    }
                    var parsed = parseKwsBatch(r.text, its);
                    if (!parsed) {
                        chunk.forEach(function (x) { out[x.i] = { ok: false, error: 'parse', kws: [] }; });
                        continue;
                    }
                    for (var j = 0; j < chunk.length; j++) {
                        var x = chunk[j], pr = parsed[j];
                        if (pr && pr.ok) {
                            out[x.i] = { ok: true, kws: pr.kws, from: pr.from };
                            cacheEntries.push({ sig: x.sig, v: { kws: pr.kws, from: pr.from } });
                        } else {
                            out[x.i] = { ok: false, error: (pr && pr.error) || 'empty', kws: [] };
                        }
                    }
                }
                if (cacheEntries.length) cacheSetMany(cacheEntries);
                return { ok: true, list: out, stats: stats };
            } finally { _pending = false; }
        },

        /** AI 复核（**手动触发**）：判断这些已关联记录是否与风险同类问题。
            返回 { ok, list:[{key,same,conf,why}], at, error }；不自动执行、不参与任何计数。 */
        verifyPairs: async function (item, recs) {
            recs = (recs || []).slice(0, 30);
            if (!item || !recs.length) return { ok: false, error: 'empty-input', list: [] };
            if (!available()) return { ok: false, error: hasKey() ? 'offline' : 'no-key', list: [] };
            if (_pending) return { ok: false, error: 'busy', list: [] };
            _pending = true;
            try {
                var r = await callModel(vfSysPrompt(), vfUserPrompt(item, recs));
                if (!r.ok) return { ok: false, error: r.error, list: [] };
                var pr = parseVerify(r.text, recs);
                if (!pr.ok) return { ok: false, error: pr.error, list: [] };
                return { ok: true, list: pr.list, at: Date.now() };
            } finally { _pending = false; }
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
                    var pairCap = B.items.length * B.issues.length;
                    var tok = Math.min(CFG.maxTokensCap || 4000, Math.max(CFG.maxTokens, Math.round(pairCap * 28)));
                    var r = await callModel(mxSysPrompt(), mxUserPrompt(B.items, B.issues), { maxTokens: tok });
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

        /** 供 risk-coverage 合并展示：把 AI 配对折算成「强/弱」两档（≥ 50% 为强，与本地同一门槛） */
        gradeOf: function (conf) {
            if (conf >= CFG.strong) return 'strong';
            if (conf >= CFG.weak) return 'weak';
            return 'none';
        }
    };
})();
