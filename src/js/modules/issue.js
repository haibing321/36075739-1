        // ========== Issue System ==========
        (function() {
            const DB_NAME = 'RailwayIssueDB_v2', STORE_NAME = 'issues', DB_VERSION = 3;
            let db = null, dataCache = [], keywordNum = 0, MAX_KEYWORDS = 4;
            let showLowMatch = false, currentResults = [], currentKeywords = [];
            const MATCH_THRESHOLD = 75;
            const searchMode = 'OR';
            const searchFields = ['性质', 'category', 'content', 'regulation', 'unit', 'checkDept'];
            // 「已初始化」标记：区分"用户主动清空"与"首次使用"。
            // 检查信息是按条存储的，没有单条记录可挂 initialized 字段，故用 localStorage 标记。
            // 缺了它，用户清空后一刷新，演示数据就会自己回来（表现为"删不掉"）。
            const ISSUE_INIT_FLAG = 'railway_issue_initialized_v1';
            let currentPage = 1, pageSize = 20, totalPages = 1, allFilteredResults = [];

            // 立即注册 DB schema（模块加载时，确保 backup.js writeIndexedDB 调用前 schema 已就绪）
            // 第4参 [STORE_NAME] 声明所需 store，使 dbManager 在“版本已达标但缺 store”的遗留库上自动重建
            window.dbManager.register('RailwayIssueDB_v2', 3, function(database, e) {
                if (!database.objectStoreNames.contains(STORE_NAME)) {
                    const store = database.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
                    store.createIndex('性质', '性质', { unique: false });
                    store.createIndex('datetime', 'datetime', { unique: false });
                    store.createIndex('category', 'category', { unique: false });
                    store.createIndex('unit', 'unit', { unique: false });
                }
            }, [STORE_NAME]);

            async function initDB() {
                // 确保数据库以版本3打开（保证 issues store 存在；升级时会重建缺失的 store）
                db = await window.dbManager.getDB('RailwayIssueDB_v2', 3);
                return db;
            }

            // 安全地检查 db 是否包含目标 store，若无则重新初始化
            function ensureStoreExists() {
                if (!db) return false;
                try {
                    // 如果 store 不存在会抛异常
                    db.transaction([STORE_NAME], 'readonly');
                    return true;
                } catch(e) {
                    console.warn('[issue] store 不存在，重新初始化:', e.message);
                    if (window.dbManager && typeof window.dbManager.closeDB === 'function') {
                        window.dbManager.closeDB(DB_NAME);
                    }
                    db = null;
                    return false;
                }
            }

            /**
             * 【2026-09-21】保存数据。opts.delta=true 时走**差量写入**：只写"新增/有变化"的记录、
             * 只删"已被移除"的记录，不再整库重写。
             *
             * 为什么必须这么做（真数据实测，见 realdata-bench / 时间线探针）：
             *   · 4 万条 Excel 导入耗时 **317s**、峰值堆 **1.4GB**；时间线把账算清了：
             *     解析 0.2s + 映射/去重 1.5s，而 **put 循环 11.7s、事务 complete 18.4s**（5000 行样本、
             *     48586 次 put 的单事务 = 把整库重写一遍）。真数据 4 万行时同样的 put 次数要 317s，
             *     每记录成本从 0.24ms 涨到 ~5ms（内存压力下 GC 拖累）。
             *   · 而"重新导入同一份数据"这种最常见场景，其实**一条都不用写**（差量 0 次）→ 秒级完成。
             *
             * 安全约束：
             *   ① 与 dataCache 是**同一个数组引用**（调用方原地改了记录）时无法比对 → 回退整库重写；
             *   ② 变化量过大（新增+删除 > 最终条数 × 1.3）时回退整库重写（clear+put 比"边写边删"更省）；
             *   ③ 同键记录一律**沿用原 id**（保持记录身份稳定，历史/收藏等外部引用不失效）。
             */
            async function saveData(dataArray, opts) {
                if (!db || !ensureStoreExists()) await initDB();
                var _useDelta = !!(opts && opts.delta) && dataCache !== dataArray;
                if (_useDelta) {
                    var plan = planIssueDelta(dataCache, dataArray);
                    var ops = plan.toPut.length + plan.toDelete.length;
                    if (ops === 0) {
                        console.log('[issue] 数据与库中完全一致，跳过写入（差量 0 次；整库 ' + dataArray.length + ' 条）');
                        dataArray = plan.merged;      // 库未变 → 内存也改用库中记录（id 与库一致）
                    } else if (ops > (dataArray.length + 1) * 1.3) {
                        console.log('[issue] 变化量过大（' + ops + ' 次操作 vs 整库 ' + dataArray.length + ' 条）→ 回退整库重写');
                        await replaceAllData(dataArray);   // 库里写的是 dataArray，内存保持 dataArray（一致）
                    } else {
                        console.log('[issue] 差量写入：新增/更新 ' + plan.toPut.length + ' 条、删除 ' + plan.toDelete.length + ' 条（整库 ' + dataArray.length + ' 条）');
                        await applyIssueDelta(plan.toPut, plan.toDelete);
                        dataArray = plan.merged;      // 同键未变记录沿用库中那一条 → 内存/库 id 严格一致
                    }
                } else {
                    await replaceAllData(dataArray);
                }
                dataCache = dataArray;
                _covOrgMgrCtxCache = null;
                // 写入成功即视为「已初始化」：此后即便数据为空，也不再自动注入演示数据
                try { localStorage.setItem(ISSUE_INIT_FLAG, '1'); } catch (e) {}
                // 显式写入即视为数据已就绪（供后台盯控等外部模块判断可读）
                window.__issueDataReady = true;
                // 数据已变更，使 Fuse 索引失效，下次搜索时重建（避免覆盖导入同条数后命中长期缓存）
                _fuseInstance = null;
                _fuseDataRef = null;
                // v3.72：同样丢弃智能检索（BM25）索引 —— 覆盖导入同条数时长度指纹不变，必须显式失效
                if (typeof window.dsInvalidateRagCache === 'function') window.dsInvalidateRagCache('issues');
            }

            /**
             * 用「单个事务」完成 清空 + 全量写入。
             * 原实现是 clear（独立事务）后再分批 put（每批又是独立事务），不是原子操作：
             * 写入阶段一旦失败（配额不足 / 事务被中断 / 切后台），旧数据已清空而新数据只写了一半，
             * 用户看到「导入失败」的同时原来整库数据也没了。放进同一事务可由 IndexedDB 自动回滚。
             */
            function replaceAllData(dataArray) {
                return new Promise((resolve, reject) => {
                    const list = dataArray || [];
                    // 【2026-09-21】大批量导入用 durability:'relaxed'：省掉每次事务提交的 fsync 屏障，
                    //   几万条写入明显更快；**事务原子性不变**（要么全成功要么全回滚），代价只是"断电/崩溃
                    //   可能丢掉刚写完的这一批"——导入是用户当场主动做的操作，重做即可，可接受。
                    const transaction = db.transaction([STORE_NAME], 'readwrite', { durability: 'relaxed' });
                    const store = transaction.objectStore(STORE_NAME);
                    let settled = false;
                    const fail = (err) => { if (settled) return; settled = true; reject(err); };

                    // 以事务整体结束作为成功信号（比逐条 request.onsuccess 计数更可靠：
                    // 空数组时逐条计数永远不会 resolve）
                    transaction.oncomplete = () => { if (!settled) { settled = true; resolve(); } };
                    transaction.onerror = () => fail(transaction.error || new Error('写入事务失败'));
                    transaction.onabort = () => fail(transaction.error || new Error('写入事务被中断'));

                    try {
                        store.clear();
                        for (let i = 0; i < list.length; i++) store.put(list[i]);
                    } catch (e) {
                        try { transaction.abort(); } catch (e2) {}
                        fail(e);
                    }
                });
            }

            /** 差量写入：把"新增/更新"与"删除"放进**同一个事务**（原子性覆盖变化集，规模远小于整库） */
            function applyIssueDelta(toPut, toDelete) {
                return new Promise(function (resolve, reject) {
                    // 同 replaceAllData：导入用 relaxed（见那里的说明）
                    var transaction = db.transaction([STORE_NAME], 'readwrite', { durability: 'relaxed' });
                    var store = transaction.objectStore(STORE_NAME);
                    var settled = false;
                    var fail = function (err) { if (settled) return; settled = true; reject(err); };
                    transaction.oncomplete = function () { if (!settled) { settled = true; resolve(); } };
                    transaction.onerror = function () { fail(transaction.error || new Error('差量写入事务失败')); };
                    transaction.onabort = function () { fail(transaction.error || new Error('差量写入事务被中断')); };
                    try {
                        (toDelete || []).forEach(function (id) { if (id != null) store.delete(id); });
                        (toPut || []).forEach(function (r) { store.put(r); });
                    } catch (e) {
                        try { transaction.abort(); } catch (e2) {}
                        fail(e);
                    }
                });
            }

            /**
             * 计算差量计划（键 = issueStableKey：内容+单位+日期）：
             *   · finalData 里"库中没有"的 → 写入；
             *   · finalData 里"库中有但字段有变"的 → 写入（并沿用库中 id）；
             *   · 库中"finalData 里已不存在"的 → 删除（覆盖导入时被移除的记录）。
             * 返回 { toPut, toDelete }；调用方据规模决定是否改走整库重写。
             */
            function planIssueDelta(existing, finalData) {
                var exMap = new Map();
                (existing || []).forEach(function (r) { if (r) exMap.set(issueStableKey(r), r); });
                var seen = new Set();
                var toPut = [];
                var merged = [];                 // 内存里应持有的"权威数组"（见下方 merged 说明）
                finalData.forEach(function (r) {
                    if (!r) return;
                    var k = issueStableKey(r);
                    seen.add(k);
                    var old = exMap.get(k);
                    if (!old) { toPut.push(r); merged.push(r); return; }
                    if (String(old.content || '') !== String(r.content || '')
                        || String(old.regulation || '') !== String(r.regulation || '')
                        || String(old.unit || '') !== String(r.unit || '')
                        || String(old.checkDept || '') !== String(r.checkDept || '')
                        || String(old.category || '') !== String(r.category || '')
                        || String(old['性质'] || '') !== String(r['性质'] || '')
                        || String(old.datetime || '') !== String(r.datetime || '')) {
                        if (old.id != null) r.id = old.id;      // 沿用原 id：记录身份稳定
                        toPut.push(r); merged.push(r);
                    } else {
                        // 【关键】库中已存在且**内容一致**的记录：内存里沿用**库中那一条**（不能换成导入侧的新对象）。
                        //   导入侧每条都带新 id（Date.now()+i），若内存换成新对象，而库中仍是旧 id，
                        //   就会出现"内存 id 与库中 id 不一致"——后续编辑/删除/盯控按 id 操作会全部落空。
                        merged.push(old);
                    }
                });
                var toDelete = [];
                (existing || []).forEach(function (r) { if (r && !seen.has(issueStableKey(r))) toDelete.push(r.id); });
                return { toPut: toPut, toDelete: toDelete, merged: merged };
            }

            async function loadData() {
                if (!db || !ensureStoreExists()) await initDB();
                return new Promise((resolve, reject) => {
                    const transaction = db.transaction([STORE_NAME], 'readonly');
                    const store = transaction.objectStore(STORE_NAME);
                    const request = store.getAll();
                    request.onsuccess = () => { dataCache = request.result; resolve(dataCache); };
                    request.onerror = () => reject(request.error);
                });
            }

            async function clearAllData() {
                if (!db || !ensureStoreExists()) await initDB();
                return new Promise((resolve, reject) => {
                    const transaction = db.transaction([STORE_NAME], 'readwrite');
                    const store = transaction.objectStore(STORE_NAME);
                    const request = store.clear();
                    request.onsuccess = () => {
                        // 清空同样是「用户已初始化」的动作：打标后刷新不会再冒出演示数据
                        try { localStorage.setItem(ISSUE_INIT_FLAG, '1'); } catch (e) {}
                        resolve();
                    };
                    request.onerror = () => reject(request.error);
                });
            }

            // 各查询模块的储存/数量展示已移除（统一在设置面板显示「总储存量」）
            async function updateStorage() {
                try {
                    // 仍调用 checkQuota 以触发配额预警（侧效应保留）
                    if (window.storageManager) {
                        try {
                            await window.storageManager.checkQuota();
                        } catch(qe) { /* 配额检测失败不影响主流程 */ }
                    }
                } catch (e) {}
                issueRefreshCategorySelect();
            }

            function extractTradeFromUnit(unitName) {
                if (!unitName) return '';
                var name = String(unitName).trim();
                // 铁路单位常见专业关键词（按长度降序，优先匹配更具体的）
                var tradeKeys = ['高铁基础设施','综合维修','基础设施','客运','货运','车务','机务','工务','电务','供电','车辆','房建','给水','供电'];
                // 显式单位名 → 专业映射（优先于关键词匹配，支持子串匹配）
                var unitTradeMap = [
                    { keywords: ['天水车站','兰州车站','迎水桥车站','兰州北车站','调度所','银川车站'], trade: '车务' },
                    { keywords: ['物流中心'], trade: '货运' },
                    { keywords: ['天平','华澳','工程管理所','工程建设指挥部','甘肃信达','宁夏城际'], trade: '建设' },
                    { keywords: ['宁夏铁路多远','宁夏铁路多元','国际旅行','疾病预防控制所','后勤保障','职工培训中心','金轮实业'], trade: '辅业' },
                    { keywords: ['综合维修'], trade: '高铁基础设施' }
                ];
                for (var mi = 0; mi < unitTradeMap.length; mi++) {
                    for (var ki = 0; ki < unitTradeMap[mi].keywords.length; ki++) {
                        if (name.indexOf(unitTradeMap[mi].keywords[ki]) !== -1) return unitTradeMap[mi].trade;
                    }
                }
                for (var i = 0; i < tradeKeys.length; i++) {
                    if (name.indexOf(tradeKeys[i]) !== -1) return tradeKeys[i];
                }
                // 通信、信号专业归并到电务（兜底，置于 tradeKeys 之后避免误判"高铁基础设施段…信号工区"等）
                if (name.indexOf('通信') !== -1 || name.indexOf('信号') !== -1) return '电务';
                // 无匹配时返回单位名本身（方便排查未归类的单位）
                return name;
            }

            function issueRefreshCategorySelect() {
                var select = document.getElementById('issue-categorySelect');
                if (!select) return;
                var currentValue = select.value;
                // 从 dataCache 的 单位 字段提取专业
                var trades = new Set();
                // 默认添加常见专业，确保下拉框始终完整
                var defaultTrades = ['车务','货运','建设','辅业','工务','电务','供电','车辆','机务','房建','客运'];
                defaultTrades.forEach(function(t) { trades.add(t); });
                dataCache.forEach(function(item) {
                    if (item.unit) {
                        var trade = extractTradeFromUnit(item.unit);
                        if (trade) trades.add(trade);
                    }
                });
                var sorted = Array.from(trades).sort(function(a, b) { return a.localeCompare(b, 'zh'); });
                select.innerHTML = '<option value="">全部专业</option>';
                sorted.forEach(function(trade) {
                    var opt = document.createElement('option');
                    opt.value = trade;
                    opt.textContent = trade;
                    select.appendChild(opt);
                });
                // 恢复之前选中的值（如果还存在）
                if (currentValue && sorted.indexOf(currentValue) !== -1) {
                    select.value = currentValue;
                }
            }

            // ========== 分组统计：按专业 / 单位 ==========
            // 单位维度取一级单位（如「兰州电务段~河口南信号车间~车间管理人员」→「兰州电务段」）
            //   统一走 issueSplitOrg：逗号分隔的行也能正确取到段名，不再把整串当成一个单位。
            function issueUnitFirstSegment(unit) {
                if (!unit) return '';
                try {
                    var p = issueSplitOrg(unit);
                    if (p && p.u) return p.u;
                } catch (e) { /* 解析失败时回落到字符串截取 */ }
                return String(unit).split('~')[0].trim();
            }
            function issueComputeBreakdown(dim, rows) {
                var counts = {};
                (rows || dataCache).forEach(function(d) {
                    var key = '';
                    if (dim === 'trade') key = d.unit ? extractTradeFromUnit(d.unit) : '未分类';
                    else if (dim === 'unit') key = d.unit ? issueUnitFirstSegment(d.unit) : '未分类';
                    if (!key) key = '未分类';
                    counts[key] = (counts[key] || 0) + 1;
                });
                return Object.entries(counts).sort(function(a, b) { return b[1] - a[1]; });
            }
            // 【2026-12-16 用户口径】「📊 数据统计分析」支持按时间段筛选：
            //   from/to 为 YYYY-MM-DD（空串 = 不限），作用于指标卡 / 性质分布 / 类别排行 / 分组统计 / 时间范围。
            //   日期归一化按正则提取年月日（兼容 2026/12/16、2026年12月16日 等写法），避免格式差异漏筛。
            var _statRange = { from: '', to: '' };
            var _statDim = 'trade';
            var _statDept = '';
            function issueStatPad2(n) { n = String(n); return n.length < 2 ? '0' + n : n; }
            function issueStatDayKey(v) {
                if (v == null || v === '') return '';
                if (typeof v === 'number' || v instanceof Date) {
                    var dt = new Date(v);
                    if (isNaN(dt.getTime())) return '';
                    return dt.getFullYear() + '-' + issueStatPad2(dt.getMonth() + 1) + '-' + issueStatPad2(dt.getDate());
                }
                var m = String(v).match(/(\d{4})\s*[-\/.年]\s*(\d{1,2})\s*[-\/.月]\s*(\d{1,2})/);
                if (!m) return '';
                return m[1] + '-' + issueStatPad2(m[2]) + '-' + issueStatPad2(m[3]);
            }
            function issueStatRangeActive() { return !!(_statRange.from || _statRange.to); }
            /* 【2026-12-17 用户口径】检查部门：全部为一级、二级部门，分法与责任部门（unit）一样——
               `~` 前为一级单位、`~` 后为二级单位；逗号后再写的也是二级单位（沿用前一个一级单位），
               也兼容每段都写 `一级~二级` 的写法。逗号前后的二级单位是并列关系：
               一条记录同时属于这些二级单位，按二级单位筛选时都能命中，统计时各算一件。 */
            function issueParseCheckDepts(raw) {
                var s = String(raw == null ? '' : raw).replace(/\u3000/g, ' ').trim();
                if (!s) return [];
                var segs = s.split(/[,，;；、]+/).map(function (x) { return x.trim(); }).filter(Boolean);
                var out = [], seen = {}, lastUnit = '';
                segs.forEach(function (seg) {
                    var parts = seg.split(/[~～>＞]+/).map(function (x) { return x.trim(); }).filter(Boolean);
                    var unit = '', dept = '';
                    if (parts.length >= 2) {
                        unit = parts[0]; dept = parts[1]; lastUnit = unit;
                    } else if (parts.length === 1) {
                        if (lastUnit) { unit = lastUnit; dept = parts[0]; }
                        else { unit = ''; dept = parts[0]; }
                    }
                    if (!dept) return;
                    var key = unit + '~' + dept;
                    if (seen[key]) return;
                    seen[key] = 1;
                    out.push({ unit: unit, dept: dept, full: unit ? (unit + '~' + dept) : dept });
                });
                return out;
            }
            window.issueParseCheckDepts = issueParseCheckDepts;
            function issueCheckDeptNames(raw) {
                var out = [], seen = {};
                issueParseCheckDepts(raw).forEach(function (p) {
                    if (p.dept && !seen[p.dept]) { seen[p.dept] = 1; out.push(p.dept); }
                });
                return out;
            }
            function issueCheckDeptOptions() {
                var seen = {}, out = [];
                (dataCache || []).forEach(function (d) {
                    issueCheckDeptNames(d && d.checkDept).forEach(function (n) {
                        if (n && !seen[n]) { seen[n] = 1; out.push(n); }
                    });
                });
                out.sort(function (a, b) { return a.localeCompare(b, 'zh'); });
                return out;
            }
            function issueCheckDeptHasRow(row, dept) {
                var want = String(dept || '').trim();
                if (!want) return true;
                if (!row) return false;
                var names = issueCheckDeptNames(row.checkDept);
                for (var i = 0; i < names.length; i++) { if (names[i] === want) return true; }
                return false;
            }
            window.issueCheckDeptHasRow = issueCheckDeptHasRow;
            function issueStatFilteredRows() {
                var rows = dataCache;
                if (issueStatRangeActive()) {
                    rows = rows.filter(function(d) {
                        var day = issueStatDayKey(d && d.datetime);
                        if (!day) return false;
                        if (_statRange.from && day < _statRange.from) return false;
                        if (_statRange.to && day > _statRange.to) return false;
                        return true;
                    });
                }
                if (_statDept) {
                    rows = rows.filter(function(d) { return issueCheckDeptHasRow(d, _statDept); });
                }
                return rows;
            }
            function issueStatQuickRange(key) {
                var now = new Date(), y = now.getFullYear(), m = now.getMonth();
                if (key === 'month') {
                    var lastDay = new Date(y, m + 1, 0).getDate();
                    return { from: y + '-' + issueStatPad2(m + 1) + '-01', to: y + '-' + issueStatPad2(m + 1) + '-' + issueStatPad2(lastDay) };
                }
                if (key === 'year') return { from: y + '-01-01', to: y + '-12-31' };
                if (key === 'lastyear') return { from: (y - 1) + '-01-01', to: (y - 1) + '-12-31' };
                return { from: '', to: '' };
            }
            function issueStatActiveRangeKey() {
                if (!issueStatRangeActive()) return 'all';
                var keys = ['month', 'year', 'lastyear'];
                for (var i = 0; i < keys.length; i++) {
                    var r = issueStatQuickRange(keys[i]);
                    if (r.from === _statRange.from && r.to === _statRange.to) return keys[i];
                }
                return 'custom';
            }
            function issueSetActiveRangeBtn(key) {
                document.querySelectorAll('.issue-range-btn').forEach(function(b) {
                    var on = b.getAttribute('data-range') === key;
                    b.style.background = on ? 'var(--primary)' : '#f8fafc';
                    b.style.borderColor = on ? 'var(--primary)' : '#e2e8f0';
                    b.style.color = on ? '#fff' : '#475569';
                });
            }
            function issueStatRangeHtml() {
                var bS = 'border:1px solid #e2e8f0;background:#f8fafc;color:#475569;border-radius:8px;padding:4px 10px;font-size:0.74rem;cursor:pointer';
                var depts = issueCheckDeptOptions();
                if (_statDept && depts.indexOf(_statDept) < 0) depts.push(_statDept);
                return '<div id="issue-statRangeBar" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:10px 14px;margin-bottom:14px">'
                    + '<span style="font-weight:700;font-size:0.82rem;color:#1e293b">📅 时间段：</span>'
                    + '<input id="issue-statFrom" type="date" value="' + escapeHtml(_statRange.from || '') + '" onchange="issueStatRangeChange()" style="padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.76rem;color:#334155">'
                    + '<span style="color:#94a3b8;font-size:0.76rem">至</span>'
                    + '<input id="issue-statTo" type="date" value="' + escapeHtml(_statRange.to || '') + '" onchange="issueStatRangeChange()" style="padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.76rem;color:#334155">'
                    + '<button class="issue-range-btn" data-range="all" onclick="issueStatRangeQuick(\'all\')" style="' + bS + '">全部</button>'
                    + '<button class="issue-range-btn" data-range="month" onclick="issueStatRangeQuick(\'month\')" style="' + bS + '">本月</button>'
                    + '<button class="issue-range-btn" data-range="year" onclick="issueStatRangeQuick(\'year\')" style="' + bS + '">本年</button>'
                    + '<button class="issue-range-btn" data-range="lastyear" onclick="issueStatRangeQuick(\'lastyear\')" style="' + bS + '">上一年</button>'
                    + '<span style="font-weight:700;font-size:0.82rem;color:#1e293b;margin-left:4px">🏷 检查部门：</span>'
                    + '<select id="issue-statDept" onchange="issueStatDeptChange(this.value)" title="按检查部门（二级单位）筛选；一条记录含多个并列二级单位时，对每个二级单位各算一件" style="padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.76rem;color:#334155;max-width:200px">'
                    + '<option value="">全部检查部门</option>'
                    + depts.map(function (d) { return '<option value="' + escapeHtml(d) + '"' + (d === _statDept ? ' selected' : '') + '>' + escapeHtml(d) + '</option>'; }).join('')
                    + '</select>'
                    + '<span style="font-size:0.72rem;color:#94a3b8">时间段留空表示不限；筛选对下方所有统计与分组生效</span>'
                    + '</div>';
            }
            window.issueStatRangeChange = function() {
                var f = document.getElementById('issue-statFrom'), t = document.getElementById('issue-statTo');
                var from = f ? String(f.value || '').trim() : '';
                var to = t ? String(t.value || '').trim() : '';
                if (from && to && from > to) { var tmp = from; from = to; to = tmp; }
                _statRange = { from: from, to: to };
                window.issueRenderStatsMain(_statDim);
            };
            window.issueStatRangeQuick = function(key) {
                _statRange = issueStatQuickRange(key || 'all');
                window.issueRenderStatsMain(_statDim);
            };
            window.issueStatDeptChange = function(v) {
                _statDept = String(v || '').trim();
                window.issueRenderStatsMain(_statDim);
            };
            function issueBreakdownChartHtml(title, entries, total) {
                if (!entries.length) return '<div style="padding:20px;color:#94a3b8;text-align:center;">暂无数据</div>';
                var max = entries[0][1];
                var palette = [['#2563eb','#93c5fd'],['#7c3aed','#c4b5fd'],['#059669','#6ee7b7'],['#d97706','#fcd34d'],['#dc2626','#fca5a5'],['#0891b2','#67e8f9'],['#db2777','#f9a8d4'],['#65a30d','#bef264'],['#ea580c','#fdba74'],['#4f46e5','#a5b4fc']];
                var html = '<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:16px;"><div style="font-weight:700;font-size:0.85rem;color:#1e293b;margin-bottom:14px">' + title + '（共 ' + entries.length + ' 类，' + total + ' 条）</div>';
                entries.forEach(function(e, i) {
                    var n = e[0], v = e[1], p = Math.round(v / Math.max(total, 1) * 100), w = Math.max(2, Math.round(v / max * 100)), g = palette[i % palette.length];
                    html += '<div style="margin-bottom:10px"><div style="display:flex;justify-content:space-between;margin-bottom:3px;font-size:0.78rem"><span style="font-weight:600;color:#334155">' + escapeHtml(n) + '</span><span style="color:#64748b">' + v + '条(' + p + '%)</span></div><div style="background:#f1f5f9;border-radius:6px;height:18px;overflow:hidden"><div class="stats-bar-fill" style="width:0;height:100%;background:linear-gradient(90deg,' + g[0] + ',' + g[1] + ');border-radius:6px" data-w="' + w + '%"></div></div></div>';
                });
                html += '</div>';
                return html;
            }
            function issueSetActiveDimBtn(dim) {
                document.querySelectorAll('.issue-dim-btn').forEach(function(b) {
                    if (b.getAttribute('data-dim') === dim) { b.style.background = 'var(--primary)'; b.style.borderColor = 'var(--primary)'; b.style.color = '#fff'; }
                    else { b.style.background = '#f8fafc'; b.style.borderColor = '#e2e8f0'; b.style.color = '#475569'; }
                });
            }
            window.issueRenderBreakdown = function(dim) {
                // 分组图表是「📊 数据统计分析」视图内部的二级内容，容器与一级视图分开
                var container = document.getElementById('issue-grpContent');
                if (!container) return;
                // 【2026-12-16】分组统计同样受统计时间段筛选；保持当前维度（_statDim）
                _statDim = (dim === 'unit' ? 'unit' : 'trade');
                var rows = issueStatFilteredRows();
                var entries = issueComputeBreakdown(_statDim, rows);
                var title = _statDim === 'trade' ? '🛠 按专业统计' : '🏢 按单位统计';
                container.innerHTML = issueBreakdownChartHtml(title, entries, rows.length);
                issueSetActiveDimBtn(_statDim);
                setTimeout(function() {
                    container.querySelectorAll('.stats-bar-fill').forEach(function(b, i) {
                        var w = b.getAttribute('data-w');
                        if (w) setTimeout(function() { b.style.width = w; }, i * 25);
                    });
                }, 40);
            };

            // ════════════════════════════════════════════════════════════════════════
            // 【2026-12-01 新增】各单位覆盖情况统计（科室 / 车间 / 班组）
            //   口径（按需求）：
            //     · 统计周期 = 自然年：1 月 1 日 ~ 12 月 31 日（每年 1 月做上一年度统计）；
            //     · 应覆盖清单（分母）= **上一年度**台账里出现过的机构路径 —— 名称以上一年为依据，
            //       避免当年新设 / 撤并 / 更名把口径搅乱；
            //     · 已覆盖（分子）= 所选年度里真实产生过检查记录的机构；
            //     · 层级从 unit 字段解析：`单位~科室/车间~班组`（兼容 ～ > ＞ / 等分隔符）。
            //   为什么用"上一年台账"当基线：库里 unit 是自由文本，没有独立的组织架构表；
            //     上一年出现过的路径就是当时有效的组织名称，正好满足"以上一年为依据"。
            //   若上一年完全没有数据（首次使用），退化为"以本年为基线"并在界面明确标注。
            // ════════════════════════════════════════════════════════════════════════
            var _covState = { unit: '', year: 0, dept: '' };
            // 【2026-12-02】覆盖情况里「检查条数」可点开看具体问题：渲染时把该机构的命中记录
            //   按「层级|单位|科室|班组」缓存，DOM 上只挂这个 key（机构名里可能带引号，
            //   直接拼进 onclick 会截断属性）。用 key 而非下标，是为了折叠屏 page-state
            //   还原 innerHTML 后即使缓存重建顺序变了，也不会点 A 单位弹 B 单位的明细。
            var _covHits = {};
            // 【2026-12-01 真数据修正】机构名解析：真实台账里 unit 很少写成 `单位~车间~班组`，
            //   大量是**逗号分隔、层级顺序不固定**（甚至末尾多一个中文逗号），例如：
            //     `大武口线路车间,大武口道岔维修工区`
            //     `大武口线路车间,大武口检查监控工区,大武口道岔维修工区`
            //     `大武口线路维修二工区,大武口线路车间，`   ← 工区在前、车间在后
            //   所以不能再"按位置取第 2/3 段"（会整串当成单位名 ⇒ 覆盖表里全是 0 条 ❌）。
            //   改为**按名称识别层级**：
            //     含「段/公司/处/局」→ 单位；含「车间」→ 车间；含「科/中心/室/部」→ 科室；
            //     含「工区/班组/组/队/所/班/站」→ 班组；其余按出现顺序兜底（先补车间，再进班组）。
            //   一行可能涉及多个班组（如"检查监控工区 + 道岔维修工区"），全部计入覆盖。
            var DS_ORG_SEP = /[~～>＞\/\\,，;；、|｜+＋]+/;
            var DS_PATH_SEP = /[~～>＞]+/;                    // 层级路径分隔：`单位~车间~班组`
            var DS_LIST_SEP = /[\/\\,，;；、|｜+＋]+/;         // 同级并列分隔：`工区A,工区B`
            // 人员/职务不是机构：真实台账里常见「车间管理人员」「工长」「安全员」混在同一串里，
            //   若当成班组会凭空多出分母（覆盖率被人为拉低），这里统一跳过。
            function issueIsPersonToken(s) {
                return /(管理|干部|人员|职工|负责人|主任|书记|段长|科长|工长|班长|安全员|技术员)$/.test(String(s || ''));
            }
            // 一级单位命名特征，只在"逗号分隔、没有 ~ 分隔符"的兜底解析里用：
            //   强特征（段/公司/处/局）优先认领；弱特征（中心/车站/所/部）在找不到强特征时兜底。
            //   含 ~ 的规范写法一律按位置定层级，不看后缀。
            var DS_UNIT_STRONG = /(段|公司|处|局)$/;
            var DS_UNIT_WEAK = /(中心|车站|所|部)$/;
            // 二级单位判定：只有**末两个字正好是「车间」**才算；
            //   「车间办」「车间组」是二级单位下的另一种叫法，仍按班组（三级）处理。
            function issueIsWorkshopName(s) {
                return /车间$/.test(String(s || ''));
            }
            // （完整路径在 issueMakeOrgGroups 里统一生成，见下方）
            // 【2026-12-01 三级补全】台账里大量机构只写到科室/车间（如 `天水车站~技术信息设备科`），
            //   三级留空会让这个机构在"班组覆盖"口径里永远不出现 ⇒ 漏统计。
            //   规则：有二级、缺三级时，用二级名补成第三级 ——
            //     `天水车站~技术信息设备科` ⇒ `天水车站~技术信息设备科~技术信息设备科`
            //   补全后每条记录的机构都是三级，车间/科室层面的检查也能落到班组口径里统计。
            function issueFillThirdLevel(dept, teams) {
                if ((!teams || !teams.length) && dept) return [dept];
                return teams || [];
            }
            // 【2026-12-01 班组名归一】电务段台账里同一个工区存在两种写法：
            //   「银川检修二工区」与「银川信号二工区」只差「检修/信号」二字，实际是同一工区。
            //   不归一的话，同一个班组会被当成两个 ⇒ 班组分母虚增、覆盖率被人为拉低。
            //   规则：电务段语境（单位含「电务」或二级含「信号」）下，把**工区名**里的「检修」统一改成「信号」。
            //   只动「…工区」，不动「检修车间」这类二级机构名，避免误伤。
            function issueNormalizeTeamName(unit, dept, team) {
                var t = String(team || '');
                if (!t || !/工区/.test(t)) return t;
                var signalCtx = /电务/.test(unit || '') || /信号/.test(unit || '') || /信号/.test(dept || '');
                if (!signalCtx) return t;
                return t.replace(/检修/g, '信号');
            }
            // 统一收尾：补全三级 + 班组名归一 + 去重 + 生成完整路径。
            //   支持**多组**：一条记录里逗号并列了多个车间/科室时，会产出多组
            //   （groups），每组各自补三级、各自生成路径，统计时分别落到各自的车间下。
            function issueMakeOrgGroups(groups, raw) {
                var norm = [];
                (groups || []).forEach(function (g) {
                    var t = issueFillThirdLevel(g.d, g.teams), ts = [];
                    t.forEach(function (x) {
                        var n = issueNormalizeTeamName(g.u, g.d, x);
                        // 归一后可能重名（`检修二工区,信号二工区` 是同一个工区），这里去重
                        if (n && ts.indexOf(n) < 0) ts.push(n);
                    });
                    if (g.d || ts.length) norm.push({ u: g.u || '', d: g.d || '', teams: ts });
                });
                if (!norm.length) return null;
                var paths = [];
                norm.forEach(function (g) {
                    (g.teams.length ? g.teams : ['']).forEach(function (t) {
                        paths.push({ u: g.u, d: g.d, t: t, path: [g.u, g.d, t].filter(Boolean).join('~') });
                    });
                });
                var head = norm[0];
                return { u: head.u, d: head.d, teams: head.teams, groups: norm, paths: paths, raw: raw };
            }
            // 【2026-12-02 统一规则】按 `~` 分层解析，**位置即层级，全单位通用、不看后缀**：
            //   第 1 段 = 一级单位；第 2 段 = 二级单位（科室 / 车间 / 车队 / 车站…）；
            //   第 3 段及以后 = 班组。
            //   · 只写到前两级时，收尾会**自动补第三级 = 第二级同名**（仍按该科室/车间统计）：
            //       `天水车站~技术信息设备科` ⇒ `天水车站~技术信息设备科~技术信息设备科`
            //   · 第 3 段里用逗号并列多个班组 ⇒ **展开成多条完整路径（前缀继承）**：
            //       `定西工务段~洛门线路车间~洛门钢轨修理工区,武山维修工区`
            //     ⇒ `定西工务段~洛门线路车间~洛门钢轨修理工区`
            //       `定西工务段~洛门线路车间~武山维修工区`
            //   例：`银川车站~中卫南车站~中卫南站日勤班组`
            //   ⇒ 单位=银川车站、二级=中卫南车站、班组=中卫南站日勤班组
            //   例：`西宁客运段~高铁二队~动车一组`
            //   ⇒ 单位=西宁客运段、二级=高铁二队、班组=动车一组
            function issueSplitOrgByPath(raw) {
                var levels = raw.split(DS_PATH_SEP).map(function (s) { return s.trim(); }).filter(Boolean);
                if (levels.length < 2) return null;
                var lv = levels.map(function (t) {
                    return t.split(DS_LIST_SEP).map(function (s) { return s.trim(); })
                        .filter(Boolean).filter(function (s) { return !issueIsPersonToken(s); });
                }).filter(function (g) { return g.length; });
                if (lv.length < 2) return null;
                // 位置即层级，不看后缀：第 1 段一级单位、第 2 段二级、第 3 段起班组。
                //   唯一容错：第 1 段含「车间」说明这行漏写了单位层，二级前移到第 1 段
                //   （单位名留空，由「车间→段」映射补全）。
                var deptIdx = /车间/.test(lv[0][0]) ? 0 : 1;
                var unit = deptIdx === 1 ? lv[0][0] : '';
                var dept = lv[deptIdx] ? lv[deptIdx][0] : '';
                // 【2026-12-02】三级里出现「…车间」时，它其实是二级单位 ⇒ 提出来独立成组，
                //   不能当班组（否则覆盖率分母里会凭空多出几个"车间班组"，
                //   而且会被挂错到前面那个车间名下，例如
                //   `兰州工务段~西固城线路车间~兰州北线路车间` 应拆成两个车间）。
                //   车间之后的班组（第 4 段起）跟在它后面归到该车间。
                var groups = [{ u: unit, d: dept, teams: [] }], cur = groups[0];
                for (var k = deptIdx + 1; k < lv.length; k++) {
                    lv[k].forEach(function (t) {
                        if (issueIsWorkshopName(t)) {
                            if (t === cur.d) return;
                            var g = null;
                            for (var i = 0; i < groups.length; i++) { if (groups[i].d === t) { g = groups[i]; break; } }
                            if (!g) { g = { u: unit, d: t, teams: [] }; groups.push(g); }
                            cur = g;
                            return;
                        }
                        if (cur.teams.indexOf(t) < 0) cur.teams.push(t);
                    });
                }
                return issueMakeOrgGroups(groups, raw);
            }
            // 【2026-12-02 机构字典】从 `~` 规范写法里学习两件事：
            //   · level：机构名 → 层级（一级=1、二级=2、三级=3）；
            //   · owner：班组名 → 所属二级单位。
            //   逗号写法里每个名字靠它定级/定归属 —— 在别处已经被归好的，就沿用同一归属，
            //   不再按后缀猜。例：某条写过 `兰州北线路车间` 是二级，
            //   那么 `西固城线路车间,兰州北线路车间` 里的后者会**单独成一个车间**，
            //   不会被塞进西固城线路车间的班组里。
            var _orgDict = null, _orgDictKey = '';
            function issueOrgDictBuild() {
                var m1 = {}, m2 = {}, m3 = {}, owner = {}, level = {};
                dataCache.forEach(function (row) {
                    var p = issueSplitOrgByPath(String(row.unit || ''));
                    if (!p) return;
                    if (p.u) m1[p.u] = 1;
                    if (p.d) m2[p.d] = 1;
                    // 补全出来的三级与二级同名，不能反把二级标成三级。
                    // 另外「…车间 / …科 / …车队」这类名字本身就带二级特征，
                    // 即使台账把它写在了第三段，也不能学成班组 —— 否则脏数据会污染字典，
                    // 逗号串里再遇到它就会被错挂到别的车间下（兰州北线路车间 / 永登线路车间就是这么被串进去的）。
                    p.teams.forEach(function (t) {
                        if (!t || t === p.d) return;
                        if (issueIsWorkshopName(t) || /(车队|科|室)$/.test(t)) return;
                        m3[t] = 1;
                        if (p.d && !owner[t]) owner[t] = p.d;
                    });
                });
                // 优先级 一级 > 二级 > 三级（同名时取更靠上的层级）
                Object.keys(m3).forEach(function (k) { level[k] = 3; });
                Object.keys(m2).forEach(function (k) { level[k] = 2; });
                Object.keys(m1).forEach(function (k) { level[k] = 1; });
                return { level: level, owner: owner };
            }
            /* 【2026-12-16 性能】机构解析缓存：覆盖统计一次渲染会对同一批台帐重复调用
               issueSplitOrg 多次（学字典/建车间→段映射/上一年基线/当年累计/单位下拉模型），
               5000 条记录 × 20 个不同 unit 字符串 = 上万次重复解析。按 unit 原文缓存，
               台帐数组换新（保存/导入）或机构字典重建时失效。 */
            var _orgParseCache = {}, _orgParseRef = null, _orgParseKey = '';
            var _dept2UnitCache = null, _dept2UnitRef = null, _dept2UnitKey = '';
            function issueOrgCacheSync() {
                var n = dataCache.length;
                var key = n + '|' + (n ? ((dataCache[0] && dataCache[0].id) + ':' + (dataCache[n - 1] && dataCache[n - 1].id)) : '');
                if (_orgParseRef !== dataCache || _orgParseKey !== key) {
                    _orgParseRef = dataCache;
                    _orgParseKey = key;
                    _orgParseCache = {};
                    _dept2UnitCache = null;
                    _dept2UnitRef = null;
                    _dept2UnitKey = '';
                }
            }
            function issueOrgDict() {
                var n = dataCache.length;
                var key = n + '|' + (n ? ((dataCache[0] && dataCache[0].id) + ':' + (dataCache[n - 1] && dataCache[n - 1].id)) : '');
                if (!_orgDict || _orgDictKey !== key) {
                    _orgDictKey = key;
                    _orgDict = issueOrgDictBuild();
                    _orgParseCache = {};
                    _dept2UnitCache = null;
                }
                return _orgDict;
            }
            function issueOrgLevelOf(name) {
                if (!name) return 0;
                return issueOrgDict().level[name] || 0;
            }
            function issueOrgOwnerOf(name) {
                if (!name) return '';
                return issueOrgDict().owner[name] || '';
            }
            // 名称特征兜底定级（字典里没收录时用）：1=单位、2=二级、3=班组、0=判不出
            function issueGuessLevel(s, hasUnit) {
                if (!s) return 0;
                if (DS_UNIT_STRONG.test(s)) return 1;                       // 段/公司/处/局
                if (issueIsWorkshopName(s)) return 2;                       // …车间（车间办/车间组不算）
                if (/(中心|所|车站|部)$/.test(s)) return hasUnit ? 2 : 1;    // 所/中心/车站：没单位时先当单位
                if (/(科|室|队)$/.test(s)) return 2;                         // 科室/车队
                if (/(工区|班组|组|班|站)$/.test(s)) return 3;               // 工区/班组
                return 0;
            }
            // 统一入口：含 `~` 的按位置分层（三级并列会展开成多条路径）；
            //   否则是逗号分隔的写法 —— **逐名字定级后再分组归类**：
            //     · 遇到二级（车间/科室/车队）就开一个新组，不并进上一个车间；
            //     · 遇到三级（工区/班组）先看字典里记的归属车间，没有归属才跟随最近的二级。
            //   这样 `西固城线路车间,兰州北线路车间,永登线路车间` 会归成 3 个车间，
            //   而不是把「兰州北线路车间」「永登线路车间」塞进西固城线路车间的班组里。
            function issueSplitOrg(rawUnit) {
                var raw = String(rawUnit || '').replace(/\s+/g, ' ').trim();
                if (!raw) return null;
                issueOrgCacheSync();
                if (Object.prototype.hasOwnProperty.call(_orgParseCache, raw)) return _orgParseCache[raw];
                var res = (function () {
                var byPath = issueSplitOrgByPath(raw);
                if (byPath) return byPath;
                var segs = raw.split(DS_ORG_SEP).map(function (s) { return s.trim(); }).filter(Boolean);
                if (!segs.length) return null;
                var seen = {}, uniq = [];
                segs.forEach(function (s) { if (!seen[s]) { seen[s] = 1; uniq.push(s); } });
                var unit = '', groups = [], byDept = {}, pending = [];
                var ensureGroup = function (d) {
                    var key = d || '';
                    if (!byDept[key]) { byDept[key] = { u: unit, d: d || '', teams: [] }; groups.push(byDept[key]); }
                    return byDept[key];
                };
                var addTeam = function (g, t) { if (g.teams.indexOf(t) < 0) g.teams.push(t); };
                uniq.forEach(function (s) {
                    if (issueIsPersonToken(s)) return;
                    var lv = issueOrgLevelOf(s);
                    if (!lv) lv = issueGuessLevel(s, !!unit);
                    if (lv === 1) {
                        // 一级单位统一挂到整条记录上，晚出现的也回填到前面已建的组
                        if (!unit) { unit = s; groups.forEach(function (g) { g.u = unit; }); }
                        return;
                    }
                    if (lv === 2) {
                        var g2 = ensureGroup(s);
                        // 先出现的、归属不明的班组（乱序写法），归到这个车间下
                        if (pending.length) { pending.forEach(function (t) { addTeam(g2, t); }); pending = []; }
                        return;
                    }
                    if (lv === 3) {
                        // 防御：名字本身就是二级特征（…车间 / …科 / …车队）时，字典的"三级"结论不可信，
                        //   按二级处理 —— 保证「兰州北线路车间」「永登线路车间」永远单独成车间；
                        //   「车间办」「车间组」不是二级，仍按班组。
                        if (issueIsWorkshopName(s) || /(科|室|车队)$/.test(s)) { ensureGroup(s); return; }
                        var owner = issueOrgOwnerOf(s);
                        if (owner) { addTeam(ensureGroup(owner), s); return; }          // 字典里有归属 ⇒ 回自己的车间
                        if (groups.length) addTeam(groups[groups.length - 1], s);      // 否则跟随最近的二级
                        else pending.push(s);                                          // 二级还没出现 ⇒ 先挂着
                        return;
                    }
                    // 判不出层级：有二级就挂到最近的二级下，没有就自成二级
                    if (groups.length) addTeam(groups[groups.length - 1], s);
                    else ensureGroup(s);
                });
                // 整串都没有二级（只写了工区）：兜底成"未细分科室/车间"下的一组
                if (pending.length) { var gp = ensureGroup(''); pending.forEach(function (t) { addTeam(gp, t); }); }
                return issueMakeOrgGroups(groups, raw);
                })();
                _orgParseCache[raw] = res;
                return res;
            }
            // 「车间/科室 → 段」映射：用于补全只写了车间、没写单位名的行，
            //   避免同一个车间在不同行里被拆成"(未标注单位)"和真实段名两个单位。
            function issueBuildDept2Unit() {
                issueOrgCacheSync();
                if (_dept2UnitCache && _dept2UnitRef === dataCache && _dept2UnitKey === _orgParseKey) return _dept2UnitCache;
                var m = {};
                dataCache.forEach(function (d) {
                    var p = issueSplitOrg(d.unit);
                    if (!p) return;
                    var gs = (p.groups && p.groups.length) ? p.groups : [{ u: p.u, d: p.d }];
                    gs.forEach(function (g) {
                        var un = g.u || p.u;
                        if (un && g.d && !m[g.d]) m[g.d] = un;
                    });
                });
                _dept2UnitCache = m;
                _dept2UnitRef = dataCache;
                _dept2UnitKey = _orgParseKey;
                return m;
            }
            // 二级机构归类：名称里带「车间」的算车间，带「科」或「中心/室/部」的算科室，
            //   末位带「队」的算「队」（客运段的高铁二队 / 西宁车队）；
            //   两端都没有（如"运用"）按车间算 —— 铁路站段里这类称呼多为车间序列。
            function issueDeptKind(name) {
                if (!name) return '';
                if (/车间/.test(name)) return '车间';
                if (/科/.test(name)) return '科室';
                if (/(中心|室|部)$/.test(name)) return '科室';
                if (/队$/.test(name)) return '队';
                return '车间';
            }
            function issueRowYear(d) {
                var m = String((d && d.datetime) || '').match(/(\d{4})/);
                return m ? parseInt(m[1], 10) : 0;
            }
            // 【2026-12-16 用户口径】应覆盖清单（分母）可导入「单位机构」：
            //   · 未导入 ⇒ 沿用原口径：以上一年度台账里出现过的机构路径为依据；
            //   · 已导入 ⇒ 以导入的机构清单为依据（当年新出现的机构仍照常列出并标「新增」，不计入分母）；
            //   · 存储用 localStorage（机构清单是纯配置，量小、随备份走），按路径规范化为 `单位~科室/车间~班组`。
            var COV_ORG_KEY = 'railway_issue_cov_orgs_v1';
            function issueCovOrgGet() {
                try {
                    var raw = localStorage.getItem(COV_ORG_KEY);
                    if (!raw) return null;
                    var o = JSON.parse(raw);
                    if (!o || !Array.isArray(o.rows) || !o.rows.length) return null;
                    return o;
                } catch (e) { return null; }
            }
            // 导入的机构清单写入骨架（base=true）：与上一年台账建骨架同一套字段，
            //   这样后续「当年实检累计 / 覆盖率 / 导出」完全复用同一条计算链路。
            function issueCovOrgApply(units, dept2unit, unitFilter, entries) {
                var hit = 0, any = 0;
                (entries || []).forEach(function (raw) {
                    var s = String(raw || '').trim();
                    if (!s) return;
                    var p = issueSplitOrg(s);
                    if (!p) {
                        // 只写了一个单位名（没有科室/车间）：按「未细分科室/车间」挂在单位下
                        any++;
                        if (unitFilter && s !== unitFilter) return;
                        hit++;
                        var U0 = units[s] || (units[s] = { name: s, depts: {}, base: true });
                        U0.base = true;
                        var D0 = U0.depts['（未细分科室/车间）'] || (U0.depts['（未细分科室/车间）'] = { name: '（未细分科室/车间）', kind: '', teams: {}, count: 0, base: true });
                        D0.base = true;
                        return;
                    }
                    var groups = (p.groups && p.groups.length) ? p.groups : [{ u: p.u, d: p.d, teams: p.teams }];
                    groups.forEach(function (g) {
                        var un = g.u || p.u || dept2unit[g.d] || '（未标注单位）';
                        any++;
                        if (unitFilter && un !== unitFilter) return;
                        hit++;
                        var U = units[un] || (units[un] = { name: un, depts: {}, base: true });
                        U.base = true;
                        var dn = g.d || '（未细分科室/车间）';
                        var D = U.depts[dn] || (U.depts[dn] = { name: dn, kind: g.d ? issueDeptKind(g.d) : '', teams: {}, count: 0, base: true });
                        D.base = true;
                        (g.teams && g.teams.length ? g.teams : []).forEach(function (tn) {
                            if (!tn) return;
                            D.teams[tn] = D.teams[tn] || { name: tn, count: 0, base: true };
                            D.teams[tn].base = true;
                        });
                    });
                });
                return { hit: hit, any: any };
            }
            // 建模型：一次遍历上一年（建骨架）+ 一次遍历所选年（累计实检）
            //   一条记录可能解析出**多个组**（逗号并列了多个车间），每组各自落到自己的车间下；
            //   单位条数/记录条数仍按记录去重计数，不随组数翻倍。
            function issueCoverageModel(year, unitFilter, deptFilter) {
                var baseYear = year - 1, units = {}, baseHit = 0, rows = 0, baseAny = false;
                // 先学「车间 → 段」映射，补全只写了车间的行（否则同一车间会分裂成两个单位）
                var dept2unit = issueBuildDept2Unit();
                var groupsOf = function (p) { return (p.groups && p.groups.length) ? p.groups : [{ u: p.u, d: p.d, teams: p.teams }]; };
                var resolveUnit = function (g, p) { return g.u || p.u || dept2unit[g.d] || '（未标注单位）'; };
                // 应覆盖清单来源：已导入机构清单优先；未导入（或导入内容解析后为空）走「上一年台账」
                var orgList = issueCovOrgGet();
                var baseSource = orgList ? 'import' : 'ledger';
                if (orgList) {
                    // 【2026-12-16 修复】是否回退台账按「整份清单有没有有效条目」判断（any），
                    //   不是按"当前单位筛选命中数"（hit）。否则选一个清单里没有的单位时，
                    //   会把 baseSource 悄悄改成 ledger、界面误报"未导入机构清单"。
                    var _covApply = issueCovOrgApply(units, dept2unit, unitFilter, orgList.rows);
                    baseHit = _covApply.hit;
                    if (!_covApply.any) { orgList = null; baseSource = 'ledger'; }
                }
                if (!orgList) dataCache.forEach(function (d) {
                    if (issueRowYear(d) !== baseYear) return;
                    var p = issueSplitOrg(d.unit);
                    if (!p) {
                        // 【2026-12-16 修复】只写了一级单位的记录（如"兰州电务段"）：
                        //   原实现直接 return ⇒ 覆盖统计整条丢弃（演示数据 5 条就全都是这种）。
                        //   与导入清单单单位分支同口径：挂到「（未细分科室/车间）」下。
                        var _ru0 = String(d.unit || '').replace(/\s+/g, ' ').trim();
                        if (!_ru0) return;
                        baseAny = true;
                        if (unitFilter && _ru0 !== unitFilter) return;
                        baseHit++;
                        var U00 = units[_ru0] || (units[_ru0] = { name: _ru0, depts: {}, base: true });
                        U00.base = true;
                        var D00 = U00.depts['（未细分科室/车间）'] || (U00.depts['（未细分科室/车间）'] = { name: '（未细分科室/车间）', kind: '', teams: {}, count: 0, base: true });
                        D00.base = true;
                        return;
                    }
                    baseAny = true;
                    var hit = false;
                    groupsOf(p).forEach(function (g) {
                        var un = resolveUnit(g, p);
                        if (unitFilter && un !== unitFilter) return;
                        hit = true;
                        var U = units[un] || (units[un] = { name: un, depts: {}, base: true });
                        var dn = g.d || '（未细分科室/车间）';
                        var D = U.depts[dn] || (U.depts[dn] = { name: dn, kind: g.d ? issueDeptKind(g.d) : '', teams: {}, count: 0, base: true });
                        g.teams.forEach(function (tn) {
                            D.teams[tn] = D.teams[tn] || { name: tn, count: 0, base: true };
                        });
                    });
                    if (hit) baseHit++;
                });
                dataCache.forEach(function (d) {
                    if (issueRowYear(d) !== year) return;
                    // 【2026-12-17】检查部门（二级单位）筛选：只统计所选二级单位参与检查的记录；
                    //   一条记录的检查部门含多个并列二级单位时，对每个二级单位都算一条（各算一件）。
                    if (deptFilter && !issueCheckDeptHasRow(d, deptFilter)) return;
                    var p = issueSplitOrg(d.unit);
                    var hit = false, seenUnits = {}, dt = String(d.datetime || '');
                    if (!p) {
                        // 【2026-12-16 修复】只写到一级单位的记录同样计入覆盖（原实现整条丢弃）
                        var _ru1 = String(d.unit || '').replace(/\s+/g, ' ').trim();
                        if (!_ru1) return;
                        if (unitFilter && _ru1 !== unitFilter) return;
                        var U1 = units[_ru1] || (units[_ru1] = { name: _ru1, depts: {} });
                        var D1 = U1.depts['（未细分科室/车间）'] || (U1.depts['（未细分科室/车间）'] = { name: '（未细分科室/车间）', kind: '', teams: {}, count: 0 });
                        D1.count++;
                        (D1.hits = D1.hits || []).push(d);
                        U1.count = (U1.count || 0) + 1;
                        (U1.hits = U1.hits || []).push(d);
                        if (!D1.last || dt > D1.last) D1.last = dt;
                        if (!U1.last || dt > U1.last) U1.last = dt;
                        rows++;
                        return;
                    }
                    groupsOf(p).forEach(function (g) {
                        var un = resolveUnit(g, p);
                        if (unitFilter && un !== unitFilter) return;
                        hit = true;
                        var U = units[un] || (units[un] = { name: un, depts: {} });
                        var dn = g.d || '（未细分科室/车间）';
                        var D = U.depts[dn] || (U.depts[dn] = { name: dn, kind: g.d ? issueDeptKind(g.d) : '', teams: {}, count: 0 });
                        // 每个组（车间）各 +1 次；班组则**逐个 +1**（一行写了两个工区 = 覆盖了两个班组）
                        D.count++;
                        (D.hits = D.hits || []).push(d);      // 明细：点条数能看具体问题
                        // 单位条数按记录去重：同一条记录涉及同一单位的多个车间只算 1 条
                        if (!seenUnits[un]) { seenUnits[un] = 1; U.count = (U.count || 0) + 1; (U.hits = U.hits || []).push(d); }
                        if (!D.last || dt > D.last) D.last = dt;
                        if (!U.last || dt > U.last) U.last = dt;
                        g.teams.forEach(function (tn) {
                            var T = D.teams[tn] || (D.teams[tn] = { name: tn, count: 0 });
                            T.count++;
                            (T.hits = T.hits || []).push(d);
                            if (!T.last || dt > T.last) T.last = dt;
                        });
                    });
                    if (hit) rows++;
                });
                // 上一年完全没有数据（首次使用）⇒ 退化为"以本年为基线"，否则分母为 0 会算成 0%
                //   界面会明确提示这一降级，不会让人误以为覆盖率真的归零。
                //   （已导入机构清单时 baseHit 来自导入清单，不走这个降级）
                if (!orgList && !baseAny) {
                    Object.keys(units).forEach(function (un) {
                        var U = units[un]; U.base = true;
                        Object.keys(U.depts).forEach(function (dn) {
                            var D = U.depts[dn]; D.base = true;
                            Object.keys(D.teams).forEach(function (tn) { D.teams[tn].base = true; });
                        });
                    });
                }
                // 汇总（覆盖 = 当年实检条数 > 0；分母只算应覆盖清单里的机构）
                var tot = { expectUnits: 0, coveredUnits: 0, expectDepts: 0, coveredDepts: 0, expectTeams: 0, coveredTeams: 0, rows: rows };
                var list = [];
                Object.keys(units).forEach(function (un) {
                    var U = units[un], depts = [];
                    var dExp = 0, dCov = 0, tExp = 0, tCov = 0;
                    Object.keys(U.depts).forEach(function (dn) {
                        var D = U.depts[dn], teams = [];
                        var tE = 0, tC = 0;
                        Object.keys(D.teams).forEach(function (tn) {
                            var T = D.teams[tn];
                            // 分母只算上一年出现过的班组；本年度新设的班组照常列出（标"新增"），不参与覆盖率计算
                            if (T.base) { tE++; if (T.count > 0) { tC++; tCov++; } }
                            teams.push({ name: tn, count: T.count, last: T.last || '', isNew: !T.base, isBase: !!T.base, hits: T.hits || [] });
                        });
                        teams.sort(function (a, b) { return b.count - a.count || a.name.localeCompare(b.name, 'zh'); });
                        if (D.base) { dExp++; if (D.count > 0) dCov++; }
                        depts.push({ name: D.name, kind: D.kind, count: D.count || 0, last: D.last || '', teams: teams, teamExp: tE, teamCov: tC, isNew: !D.base, isBase: !!D.base, hits: D.hits || [] });
                        tExp += tE;
                    });
                    depts.sort(function (a, b) { return b.count - a.count || a.name.localeCompare(b.name, 'zh'); });
                    if (U.base) { tot.expectUnits++; if ((U.count || 0) > 0) tot.coveredUnits++; }
                    tot.expectDepts += dExp; tot.coveredDepts += dCov;
                    tot.expectTeams += tExp; tot.coveredTeams += tCov;
                    list.push({ name: U.name, count: U.count || 0, last: U.last || '', depts: depts, deptExp: dExp, deptCov: dCov, teamExp: tExp, teamCov: tCov, isBase: !!U.base, hits: U.hits || [] });
                });
                list.sort(function (a, b) { return b.count - a.count || a.name.localeCompare(b.name, 'zh'); });
                return {
                    year: year, baseYear: baseYear, baseHit: baseHit,
                    baselineFallback: !orgList && !baseAny,
                    baseSource: orgList ? 'import' : 'ledger',
                    orgList: orgList ? { name: orgList.name || '', at: orgList.at || '', count: orgList.rows.length } : null,
                    totals: tot, units: list
                };
            }
            function issueCovPct(a, b) { return b > 0 ? Math.round(a / b * 100) : 0; }
            function issueCovBar(label, cov, exp, color) {
                var p = issueCovPct(cov, exp);
                return '<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px;">'
                    + '<div style="font-size:0.73rem;color:' + color + ';font-weight:600;margin-bottom:6px">' + label + '</div>'
                    + '<div style="font-size:1.5rem;font-weight:700;color:' + color + '">' + p + '<span style="font-size:0.85rem;font-weight:600">%</span></div>'
                    + '<div style="font-size:0.7rem;color:#64748b;margin-top:4px">' + cov + ' / ' + exp + ' 个</div>'
                    + '<div style="background:#f1f5f9;border-radius:6px;height:6px;margin-top:8px;overflow:hidden"><div class="stats-bar-fill" data-w="' + p + '%" style="width:' + p + '%;height:100%;background:' + color + ';border-radius:6px"></div></div>'
                    + '</div>';
            }
            // ── 覆盖情况：检查条数 → 具体问题明细 ───────────────────────────────
            //   条数 > 0 时渲染成蓝色可点链接，点开弹窗按时间倒序列出该机构的检查记录；
            //   0 条保持红字不可点（本来就没有明细可看）。
            function issueCovCount(cnt, hits, title, sub, key) {
                var n = cnt || 0;
                if (!n || !hits || !hits.length) return '<span style="color:#dc2626">' + n + '</span>';
                key = key || title || '';
                _covHits[key] = { title: title || '', sub: sub || '', rows: hits.slice() };
                return '<span class="issue-cov-n" data-k="' + escapeHtml(key) + '" onclick="issueCovDetail(this)" title="点击查看具体问题">' + n + '</span>';
            }
            function issueXzColor(xz) {
                var s = String(xz || '');
                if (s.indexOf('红线') >= 0) return { bg: '#fef2f2', fg: '#991b1b' };
                if (s.indexOf('A') >= 0) return { bg: '#fef2f2', fg: '#dc2626' };
                if (s.indexOf('B') >= 0) return { bg: '#fffbeb', fg: '#d97706' };
                if (s.indexOf('C') >= 0) return { bg: '#eff6ff', fg: '#2563eb' };
                return { bg: '#f1f5f9', fg: '#64748b' };
            }
            function issueEnsureCovModal() {
                var el = document.getElementById('issue-covDetailModal');
                if (el) return el;
                el = document.createElement('div');
                el.id = 'issue-covDetailModal';
                el.className = 'modal';
                el.innerHTML = '<div class="modal-content wide" style="max-width:840px">'
                    // 标题内联白字：`.modal-title` 默认 color:var(--primary)，蓝字压在蓝紫渐变头部上几乎看不见
                    + '<div class="modal-header"><div class="modal-title" id="issue-covDetailTitle" style="color:#fff">检查明细</div>'
                    + '<button class="modal-close" onclick="closeModal(\'issue-covDetailModal\')" title="关闭">×</button></div>'
                    + '<div class="modal-body" id="issue-covDetailBody" style="padding:16px 20px;background:#f8fafc"></div>'
                    + '<div class="modal-footer"><button class="btn btn-secondary" onclick="closeModal(\'issue-covDetailModal\')">关闭</button></div>'
                    + '</div>';
                (document.body || document.documentElement).appendChild(el);
                return el;
            }
            window.issueCovDetail = function (el) {
                var key = (el && el.getAttribute) ? (el.getAttribute('data-k') || '') : '';
                var e = _covHits[key];
                if (!e) {
                    // page-state 还原过 DOM（折叠屏恢复等）时缓存会丢，重渲染后让用户再点一次即可
                    if (window.issueRenderCoverage) window.issueRenderCoverage();
                    if (window.showToast) window.showToast('明细列表已刷新，请重新点击条数', true, 3000);
                    return;
                }
                var rows = e.rows.slice().sort(function (a, b) {
                    return String(b.datetime || '').localeCompare(String(a.datetime || ''));
                });
                var html = '<div style="font-size:0.75rem;color:#64748b;margin-bottom:10px">'
                    + (e.sub ? escapeHtml(e.sub) + ' · ' : '')
                    + '共 <strong style="color:#2563eb">' + rows.length + '</strong> 条记录（按检查时间倒序）</div>'
                    + '<div style="display:flex;flex-direction:column;gap:8px">';
                rows.forEach(function (r, i) {
                    var xz = getXingzhi(r), st = issueXzColor(xz);
                    html += '<div style="border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px;background:#fff">'
                        + '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:6px">'
                        + '<span style="font-size:0.68rem;color:#cbd5e1">#' + (i + 1) + '</span>'
                        + '<span style="font-size:0.72rem;color:#475569">' + escapeHtml(String(r.datetime || '').slice(0, 16) || '无日期') + '</span>'
                        + '<span style="font-size:0.66rem;padding:1px 6px;border-radius:999px;background:' + st.bg + ';color:' + st.fg + '">' + escapeHtml(xz) + '</span>'
                        + (r.category ? '<span style="font-size:0.66rem;padding:1px 6px;border-radius:999px;background:#f1f5f9;color:#475569">' + escapeHtml(r.category) + '</span>' : '')
                        + '</div>'
                        + '<div style="font-size:0.78rem;color:#1e293b;line-height:1.6;white-space:pre-wrap;word-break:break-word">' + escapeHtml(r.content || '（无问题描述）') + '</div>'
                        + (r.unit ? '<div style="font-size:0.68rem;color:#94a3b8;margin-top:6px;word-break:break-all">📍 ' + escapeHtml(r.unit) + '</div>' : '')
                        + (r.checkDept ? '<div style="font-size:0.68rem;color:#94a3b8;margin-top:3px;word-break:break-all">🏷 检查部门：' + escapeHtml(r.checkDept) + '</div>' : '')
                        + '</div>';
                });
                html += '</div>';
                issueEnsureCovModal();
                document.getElementById('issue-covDetailTitle').innerHTML = escapeHtml(e.title || '检查明细');
                document.getElementById('issue-covDetailBody').innerHTML = html;
                openModal('issue-covDetailModal');
            };
            window.issueCoverageSet = function (k, v) {
                if (k === 'unit') _covState.unit = v || '';
                else if (k === 'dept') _covState.dept = v || '';
                else if (k === 'year') _covState.year = parseInt(v, 10) || 0;
                if (window.issueRenderCoverage) window.issueRenderCoverage();
            };
            // ── 单位机构清单：导入 / 粘贴 / 清除 ─────────────────────────────────
            //   【2026-12-16】与「一键导出」统一格式：表头 `一级单位 / 科室 / 车间 / 班组`
            //   （导出文件可直接再导入）；也支持无表头的 3 列「单位 | 科室/车间 | 班组」、
            //   以及每行一条 `单位~科室~班组` 文本。导入后规范化为路径数组落 localStorage。
            function issueCovOrgCleanCell(v) {
                return String(v == null ? '' : v).replace(/\r/g, '').replace(/\u00a0/g, ' ').trim();
            }
            function issueCovOrgCleanDept(s) {
                return issueCovOrgCleanCell(s)
                    .replace(/[（(]\s*(车间|科室|队)\s*[）)]\s*$/g, '')
                    .replace(/[（(]\s*新增\s*[）)]/g, '')
                    .trim();
            }
            function issueCovOrgCleanTeam(s) {
                var t = issueCovOrgCleanCell(s).replace(/[（(]\s*新增\s*[）)]/g, '').trim();
                if (/^[（(]\s*未细分班组\s*[）)]$/.test(t) || /^[—\-–]+$/.test(t)) return '';
                return t;
            }
            // 二维表 → 机构路径原文（未规范化）
            function issueCovOrgParseAoa(aoa) {
                if (!aoa || !aoa.length) return [];
                var out = [], hi = -1, cu = -1, cd = -1, ct = -1;
                // 1) 找表头行：含「一级单位 / 单位」且同时有「科室/车间」或「班组」
                for (var i = 0; i < Math.min(aoa.length, 20); i++) {
                    var row = aoa[i] || [], iu = -1, idp = -1, itm = -1;
                    for (var c0 = 0; c0 < row.length; c0++) {
                        var c = issueCovOrgCleanCell(row[c0]).replace(/[\s　\/·]/g, '');
                        if (!c) continue;
                        if (itm < 0 && /(班组|工区|三级)/.test(c) && !/科室|车间|小计/.test(c)) { itm = c0; continue; }
                        if (idp < 0 && /(科室|车间|二级单位)/.test(c) && !/小计/.test(c)) { idp = c0; continue; }
                        if (iu < 0 && /(一级单位|单位|站段)/.test(c) && !/单位范围|单位覆盖|统计年度|应覆盖/.test(c)) { iu = c0; continue; }
                    }
                    if (iu >= 0 && (idp >= 0 || itm >= 0)) { hi = i; cu = iu; cd = idp; ct = itm; break; }
                }
                if (hi >= 0) {
                    for (var r = hi + 1; r < aoa.length; r++) {
                        var row2 = aoa[r] || [];
                        var u = cu >= 0 ? issueCovOrgCleanCell(row2[cu]) : '';
                        var d = cd >= 0 ? issueCovOrgCleanDept(row2[cd]) : '';
                        var t = ct >= 0 ? issueCovOrgCleanTeam(row2[ct]) : '';
                        if (!u && !d && !t) continue;
                        if (/^(口径|提示|说明|备注|合计|—|－|-)/.test(u)) continue;
                        if (/小计/.test(u + d + t)) continue;
                        if (/^(已覆盖|未覆盖)/.test(t)) continue;
                        // 表尾说明行（只有第 1 列有整句文字）：不是机构，跳过，否则会把说明当成单位
                        if (!d && !t && (/[。；]/.test(u) || u.length > 18)) continue;
                        if (!u && d) continue;          // 缺一级单位，无法落位
                        if (d && t) out.push(u + '~' + d + '~' + t);
                        else if (d) out.push(u + '~' + d);
                        else if (t) out.push(u + '~' + t);
                        else if (u) out.push(u);
                    }
                    return out;
                }
                // 2) 无表头：逐行（1 列=整条路径；2~3 列=单位/科室/班组）
                for (var k = 0; k < aoa.length; k++) {
                    var row3 = aoa[k] || [];
                    var vals = [];
                    for (var c3 = 0; c3 < row3.length; c3++) {
                        var v3 = issueCovOrgCleanCell(row3[c3]);
                        if (v3 !== '') vals.push(v3);
                    }
                    if (!vals.length) continue;
                    if (vals.length === 1) {
                        if (/^(序号|编号|单位机构|机构清单|机构名称|单位名称)$/.test(vals[0])) continue;
                        if (/^(口径|提示|说明|备注|合计)/.test(vals[0]) || /[。；]/.test(vals[0])) continue;
                        out.push(vals[0]);
                        continue;
                    }
                    if (/^(序号|编号|\d+)$/.test(vals[0])) vals = vals.slice(1);
                    if (!vals.length) continue;
                    var u3 = vals[0], d3 = vals[1] ? issueCovOrgCleanDept(vals[1]) : '', t3 = vals[2] ? issueCovOrgCleanTeam(vals[2]) : '';
                    if (/小计|合计|口径|^提示/.test(u3 + d3 + t3)) continue;
                    if (/[。；]/.test(u3 + d3 + t3)) continue;
                    if (d3 && t3) out.push(u3 + '~' + d3 + '~' + t3);
                    else if (d3) out.push(u3 + '~' + d3);
                    else if (t3) out.push(u3 + '~' + t3);
                    else if (u3) out.push(u3);
                }
                return out;
            }
            // CSV / TSV 解析（支持双引号单元格与单元格内换行）
            function issueCovOrgParseDelimited(txt, delim) {
                var s = String(txt || '').replace(/\r\n?/g, '\n');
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
            function issueCovOrgParseText(txt) {
                var s = String(txt || '').replace(/\r\n?/g, '\n');
                if (!s.trim()) return [];
                var first = s.split('\n')[0] || '';
                var hasHeader = /(一级单位|单位.*科室|科室.*车间|班组)/.test(first);
                var useTsv = s.indexOf('\t') >= 0;
                var useCsv = !useTsv && hasHeader && s.indexOf(',') >= 0;
                if (!useTsv && !useCsv) {
                    // 每行一条（路径里的逗号可能是并列班组，不能当列分隔符）
                    return s.split('\n').map(function (l) { return issueCovOrgCleanCell(l); }).filter(function (l) {
                        return l && !/^(口径|提示|说明|备注|合计)/.test(l) && !/[。；]/.test(l);
                    });
                }
                return issueCovOrgParseAoa(issueCovOrgParseDelimited(s, useTsv ? '\t' : ','));
            }
            // 单条原文 → 规范化路径列表（展开并列班组、补三级、去人员词）
            function issueCovOrgCanonPaths(raw) {
                var out = [];
                var s = issueCovOrgCleanCell(raw);
                if (!s) return out;
                var p = issueSplitOrg(s);
                if (p) {
                    var groups = (p.groups && p.groups.length) ? p.groups : [{ u: p.u, d: p.d, teams: p.teams }];
                    groups.forEach(function (g) {
                        var un = g.u || p.u || '';
                        var dn = g.d || '';
                        var teams = g.teams || [];
                        if (teams.length) {
                            teams.forEach(function (t) { out.push([un, dn, t].filter(Boolean).join('~')); });
                        } else if (dn) {
                            out.push([un, dn, dn].filter(Boolean).join('~'));
                        } else if (un) {
                            out.push(un);
                        }
                    });
                    return out;
                }
                // 只有单个单位名（没有层级分隔符）才保留；其余解析失败的串丢弃
                if (!/[~～>＞\/\\,，;；、|｜+＋]/.test(s)) out.push(s);
                return out;
            }
            async function issueCovOrgImport(rawRows, from) {
                var list = [], seen = {};
                (rawRows || []).forEach(function (raw) {
                    issueCovOrgCanonPaths(raw).forEach(function (p) {
                        if (!p || seen[p]) return;
                        seen[p] = 1;
                        list.push(p);
                    });
                });
                if (!list.length) {
                    alert('没有解析到有效机构。\n支持与「一键导出」相同的表格（表头含 一级单位 / 科室·车间 / 班组），也支持每行一条「单位~科室~班组」。');
                    return false;
                }
                var obj = { at: new Date().toLocaleString('zh-CN', { hour12: false }), name: from || '', rows: list };
                try { localStorage.setItem(COV_ORG_KEY, JSON.stringify(obj)); } catch (e) {
                    alert('保存机构清单失败：' + (e && e.message ? e.message : e));
                    return false;
                }
                _covOrgMgrCtxCache = null;
                if (window.showToast) window.showToast((from === '手动编辑' ? '已保存机构清单：' : '已导入机构清单：') + list.length + ' 条机构路径，检查覆盖统计以该清单为应覆盖基准', false, 4000);
                if (window.issueRenderCoverage) window.issueRenderCoverage();
                return true;
            }
            /* 【2026-12-16 用户口径】导入 / 粘贴 / 编辑机构合并为工具栏一个「🏢 机构管理」入口：
               弹窗内可筛选（多关键词空格分隔）、逐行改名/删除/新增，也可从文件或粘贴解析进列表；
               确认后统一「保存并重算」。 */
            var _covOrgMgrRows = [], _covOrgMgrFilter = '', _covOrgMgrSaved = false;
            // 【2026-12-16 用户口径】机构管理显示覆盖情况：本年度各单位/科室/班组已有多少条检查记录，
            //   防止误删有数据的机构（删除前会按当前条数二次确认）。
            var _covOrgMgrCounts = null;
            var _covOrgMgrActiveIdx = -1;        // 当前选中/聚焦行：新增时插到该行下方
            var _covOrgMgrFilterTimer = null;    // 筛选输入防抖
            var _covOrgMgrCoveredN = 0;          // 已覆盖机构数（随渲染/增删维护）
            var _covOrgMgrCtxCache = null;       // 一次模型计算同时产出应覆盖基线与覆盖条数
            /* 【2026-12-16 性能】机构列表改为**虚拟滚动**：无论机构清单多大，DOM 里只保留
               视口附近的几十行（原来一次性渲染 1.5 万行，新增/删除时浏览器重排+重绘会卡死十几秒）。
               行高固定 34px、表头 31px，滚动时按 scrollTop 只替换可见窗口。 */
            var COV_ORG_MGR_ROW_H = 34, COV_ORG_MGR_HEAD_H = 31;
            var _covOrgMgrShown = [];            // 当前筛选命中的行下标（指向 _covOrgMgrRows）
            var _covOrgMgrWinStart = -1, _covOrgMgrWinEnd = -1;
            var _covOrgMgrScrollRaf = 0;
            /* 【2026-12-16 性能】原来打开弹窗会把 issueCoverageModel 跑两遍（基线一遍、条数一遍）。
               现在合并成一次计算，并按「年度 + 台帐数组 + 机构清单」缓存：反复打开秒开；
               台帐保存/导入或机构清单保存/清除时显式失效。 */
            function issueCovOrgMgrBuildContext(year, org) {
                var sig = year + '|' + dataCache.length + '|' + (dataCache[0] ? dataCache[0].id : '') + '|'
                    + (dataCache.length ? dataCache[dataCache.length - 1].id : '') + '|'
                    + (org ? ('imp:' + org.rows.length + ':' + (org.at || '')) : 'ledger');
                if (_covOrgMgrCtxCache && _covOrgMgrCtxCache.ref === dataCache && _covOrgMgrCtxCache.sig === sig) {
                    return _covOrgMgrCtxCache;
                }
                var maps = { units: {}, depts: {}, teams: {} };
                var lines = [], seen = {};
                var pushLine = function (p) { if (p && !seen[p]) { seen[p] = 1; lines.push(p); } };
                try {
                    var m = issueCoverageModel(year, '');
                    (m.units || []).forEach(function (U) {
                        maps.units[U.name] = U.count || 0;
                        (U.depts || []).forEach(function (D) {
                            maps.depts[U.name + '~' + D.name] = D.count || 0;
                            (D.teams || []).forEach(function (T) {
                                maps.teams[U.name + '~' + D.name + '~' + T.name] = T.count || 0;
                            });
                        });
                        if (!U.isBase) return;
                        var depts = (U.depts || []).filter(function (D) { return D.isBase; });
                        if (!depts.length) { pushLine(U.name); return; }
                        depts.forEach(function (D) {
                            var teams = (D.teams || []).filter(function (T) { return T.isBase; });
                            if (!teams.length) { pushLine([U.name, D.name].filter(Boolean).join('~')); return; }
                            teams.forEach(function (T) { pushLine([U.name, D.name, T.name].filter(Boolean).join('~')); });
                        });
                    });
                } catch (e) {}
                _covOrgMgrCtxCache = { ref: dataCache, sig: sig, lines: lines, counts: maps };
                return _covOrgMgrCtxCache;
            }
            function issueCovOrgMgrCountOf(path) {
                var s = String(path || '').trim();
                if (!s || !_covOrgMgrCounts) return 0;
                var segs = s.split('~').map(function (x) { return x.trim(); }).filter(Boolean);
                if (!segs.length) return 0;
                if (segs.length === 1) return _covOrgMgrCounts.units[segs[0]] || 0;
                if (segs.length === 2) {
                    var _k2 = segs[0] + '~' + segs[1];
                    // ① 常规：单位~科室（无班组）
                    if (Object.prototype.hasOwnProperty.call(_covOrgMgrCounts.depts, _k2)) return _covOrgMgrCounts.depts[_k2] || 0;
                    // ② 【2026-12-16 第二轮】缺单位的「车间~班组」行：用 车间→单位 映射补全后再查统计 key，
                    //    否则永远查不到，界面误显示"未覆盖"且删除时不做二次确认。
                    var _d2u = issueBuildDept2Unit();
                    var _owner = _d2u[segs[0]] || issueOrgOwnerOf(segs[0]);
                    if (_owner) return _covOrgMgrCounts.teams[_owner + '~' + segs[0] + '~' + segs[1]] || 0;
                    return 0;
                }
                // 规范化路径里「无班组」的科室会写成 单位~科室~科室，按科室条数统计
                if (segs[2] === segs[1]) return _covOrgMgrCounts.depts[segs[0] + '~' + segs[1]] || 0;
                return _covOrgMgrCounts.teams[segs[0] + '~' + segs[1] + '~' + segs[2]] || 0;
            }
            function issueCovOrgCanonList(rawRows) {
                var list = [], seen = {};
                (rawRows || []).forEach(function (raw) {
                    issueCovOrgCanonPaths(raw).forEach(function (p) {
                        if (!p || seen[p]) return;
                        seen[p] = 1; list.push(p);
                    });
                });
                return list;
            }
            /* 【2026-12-16 用户口径】机构清单导入改为「按一级单位追加覆盖」：
               导入内容只替换其涉及的一级单位（路径首段），其它一级单位的机构原样保留；
               若只写了「一级单位名」（无层级分隔符），则覆盖该一级单位下所有机构
               （优先从当前清单取该单位的明细行，其次从上一年台账展开）。 */
            function issueCovOrgUnitOf(path) {
                var s = String(path || '').trim();
                if (!s) return '';
                return s.split('~')[0].trim();
            }
            function issueCovOrgExpandUnit(unit, year, oldRows) {
                var u = String(unit || '').trim();
                if (!u) return [];
                var detailed = [], simple = [], seen = {};
                var pushTo = function (arr, p) {
                    if (!p || seen[p]) return;
                    seen[p] = 1; arr.push(p);
                };
                (oldRows || []).forEach(function (p) {
                    var s = String(p || '').trim();
                    if (!s || issueCovOrgUnitOf(s) !== u) return;
                    if (s.indexOf('~') >= 0) pushTo(detailed, s); else pushTo(simple, s);
                });
                if (detailed.length) return detailed;
                var fromLedger = [];
                var baseYear = (year || new Date().getFullYear()) - 1;
                dataCache.forEach(function (d) {
                    if (issueRowYear(d) !== baseYear) return;
                    issueCovOrgCanonPaths(d.unit).forEach(function (p) {
                        if (issueCovOrgUnitOf(p) === u && fromLedger.indexOf(p) < 0) fromLedger.push(p);
                    });
                });
                if (fromLedger.length) return fromLedger;
                return simple.length ? simple : [u];
            }
            function issueCovOrgMergeByUnit(oldRows, newRows, year) {
                var oldList = (oldRows || []).slice();
                var incoming = [];
                (newRows || []).forEach(function (p) {
                    var s = String(p || '').trim();
                    if (!s) return;
                    if (s.indexOf('~') < 0) {
                        issueCovOrgExpandUnit(s, year, oldList).forEach(function (x) { incoming.push(x); });
                    } else {
                        incoming.push(s);
                    }
                });
                var listNew = [], seenNew = {};
                incoming.forEach(function (p) {
                    if (!p || seenNew[p]) return;
                    seenNew[p] = 1; listNew.push(p);
                });
                if (!listNew.length) return { rows: oldList, added: 0, replaced: 0, kept: oldList.length, units: [] };
                var unitSet = {}, newByUnit = {}, unitOrder = [];
                listNew.forEach(function (p) {
                    var u = issueCovOrgUnitOf(p);
                    if (!newByUnit[u]) { newByUnit[u] = []; unitOrder.push(u); }
                    newByUnit[u].push(p);
                    unitSet[u] = 1;
                });
                var oldUnitCount = {}, kept = 0;
                oldList.forEach(function (p) {
                    var u = issueCovOrgUnitOf(p);
                    oldUnitCount[u] = (oldUnitCount[u] || 0) + 1;
                    if (!unitSet[u]) kept++;
                });
                var out = [], emitted = {};
                oldList.forEach(function (p) {
                    var u = issueCovOrgUnitOf(p);
                    if (!unitSet[u]) { out.push(p); return; }
                    if (emitted[u]) return;
                    emitted[u] = 1;
                    newByUnit[u].forEach(function (x) { out.push(x); });
                });
                unitOrder.forEach(function (u) {
                    if (emitted[u]) return;
                    emitted[u] = 1;
                    newByUnit[u].forEach(function (x) { out.push(x); });
                });
                var finalList = [], seenOut = {};
                out.forEach(function (p) {
                    if (!p || seenOut[p]) return;
                    seenOut[p] = 1; finalList.push(p);
                });
                var replaced = 0;
                unitOrder.forEach(function (u) { replaced += oldUnitCount[u] || 0; });
                return { rows: finalList, added: listNew.length, replaced: replaced, kept: kept, units: unitOrder };
            }
            function issueCovOrgMergeNote(prefix, merged) {
                var us = merged.units || [];
                var uname = us.length > 3 ? (us.slice(0, 3).join('、') + ' 等 ' + us.length + ' 个单位') : us.join('、');
                return prefix + '解析 ' + merged.added + ' 条机构：覆盖 ' + us.length + ' 个一级单位（' + escapeHtml(uname) + '），替换原 ' + merged.replaced + ' 条、保留其它单位 ' + merged.kept + ' 条（尚未保存）；请检查后点「保存并重算」。';
            }
            function issueCovOrgMgrKeywords() {
                return String(_covOrgMgrFilter || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
            }
            function issueCovOrgMgrMatch(path, kws) {
                kws = kws || issueCovOrgMgrKeywords();
                if (!kws.length) return true;
                var s = String(path || '').toLowerCase();
                for (var i = 0; i < kws.length; i++) { if (s.indexOf(kws[i]) < 0) return false; }
                return true;
            }
            function issueCovOrgMgrCancelFilterTimer() {
                if (_covOrgMgrFilterTimer) { clearTimeout(_covOrgMgrFilterTimer); _covOrgMgrFilterTimer = null; }
            }
            // 单行 HTML：虚拟滚动只渲染视口附近几十行；样式统一走 class
            function issueCovOrgMgrRowHtml(idx, path, cN) {
                var covTag = cN > 0
                    ? '<span class="cov-org-cov on" title="本年度已有检查记录">已覆盖 · ' + cN + ' 条</span>'
                    : '<span class="cov-org-cov off" title="本年度暂无检查记录">未覆盖 · 0 条</span>';
                return '<div class="cov-org-row" data-org-idx="' + idx + '" onclick="issueCovOrgMgrSetActiveRow(this)">'
                    + '<div class="c-idx cov-org-num">' + (idx + 1) + '</div>'
                    + '<div class="c-org"><input type="text" class="cov-org-input" data-org-idx="' + idx + '" value="' + escapeHtml(path || '') + '" oninput="issueCovOrgMgrEdit(this)" onfocus="issueCovOrgMgrFocus(this)" onkeydown="if(event.key===\'Enter\'){event.preventDefault();issueCovOrgMgrAdd();}"></div>'
                    + '<div class="c-cov">' + covTag + '</div>'
                    + '<div class="c-op"><button class="cov-org-del" onclick="event.stopPropagation();issueCovOrgMgrDelRow(this)">删除</button></div>'
                    + '</div>';
            }
            function issueCovOrgMgrUpdateCountText(shownLen) {
                var total = _covOrgMgrRows.length;
                var hasFilter = issueCovOrgMgrKeywords().length > 0;
                var cnt = document.getElementById('issueCovOrgMgrCount');
                if (cnt) cnt.textContent = (hasFilter ? '显示 ' + (shownLen == null ? total : shownLen) + ' / ' : '共 ') + total + ' 条 · 已覆盖 ' + _covOrgMgrCoveredN + ' 条';
            }
            // 只渲染当前滚动视口附近的行（虚拟滚动，DOM 永远只有几十行）
            function issueCovOrgMgrRenderWindow() {
                var box = document.getElementById('issueCovOrgMgrList');
                if (!box) return;
                var body = document.getElementById('issueCovOrgMgrBody');
                if (!body) return;
                var shown = _covOrgMgrShown, n = shown.length;
                if (!n) return;
                var rowH = COV_ORG_MGR_ROW_H, headH = COV_ORG_MGR_HEAD_H;
                var scrollTop = box.scrollTop || 0;
                var viewH = box.clientHeight || 360;
                var start = Math.floor(Math.max(0, scrollTop - headH) / rowH) - 4;
                if (start < 0) start = 0;
                var end = Math.ceil(Math.max(0, scrollTop - headH + Math.max(rowH, viewH - headH)) / rowH) + 4;
                if (end > n) end = n;
                if (start === _covOrgMgrWinStart && end === _covOrgMgrWinEnd && body.getAttribute('data-win-total') === String(n)) return;
                _covOrgMgrWinStart = start; _covOrgMgrWinEnd = end;
                var rows = _covOrgMgrRows;
                var html = ['<div style="height:' + (start * rowH) + 'px"></div>'];
                for (var k = start; k < end; k++) {
                    var idx = shown[k];
                    html.push(issueCovOrgMgrRowHtml(idx, rows[idx], issueCovOrgMgrCountOf(rows[idx])));
                }
                html.push('<div style="height:' + ((n - end) * rowH) + 'px"></div>');
                body.innerHTML = html.join('');
                body.setAttribute('data-win-total', String(n));
            }
            window.issueCovOrgMgrOnScroll = function () {
                if (_covOrgMgrScrollRaf) return;
                _covOrgMgrScrollRaf = requestAnimationFrame(function () {
                    _covOrgMgrScrollRaf = 0;
                    issueCovOrgMgrRenderWindow();
                });
            };
            function issueCovOrgMgrRenderList(opts) {
                opts = opts || {};
                var box = document.getElementById('issueCovOrgMgrList');
                if (!box) return;
                var rows = _covOrgMgrRows, total = rows.length;
                var kws = issueCovOrgMgrKeywords(), hasFilter = kws.length > 0;
                var shown = [], covN = 0;
                for (var i = 0; i < total; i++) {
                    var c = issueCovOrgMgrCountOf(rows[i]);
                    if (c > 0) covN++;
                    if (!hasFilter || issueCovOrgMgrMatch(rows[i], kws)) shown.push(i);
                }
                _covOrgMgrShown = shown;
                var cnt = document.getElementById('issueCovOrgMgrCount');
                _covOrgMgrCoveredN = covN;
                if (cnt) cnt.textContent = (hasFilter ? '显示 ' + shown.length + ' / ' : '共 ') + total + ' 条 · 已覆盖 ' + covN + ' 条';
                var clearBtn = document.getElementById('issueCovOrgMgrClearBtn');
                if (clearBtn) clearBtn.style.display = _covOrgMgrSaved ? '' : 'none';
                if (opts.resetScroll) { try { box.scrollTop = 0; } catch (e) {} }
                if (!total) {
                    box.innerHTML = '<div style="padding:18px;text-align:center;color:#94a3b8;font-size:0.76rem">暂无机构，请点「＋ 新增一条」或「导入文件 / 粘贴导入」</div>';
                    _covOrgMgrWinStart = _covOrgMgrWinEnd = -1;
                    return;
                }
                if (!shown.length) {
                    box.innerHTML = '<div style="padding:18px;text-align:center;color:#94a3b8;font-size:0.76rem">没有匹配「' + escapeHtml(_covOrgMgrFilter) + '」的机构</div>';
                    _covOrgMgrWinStart = _covOrgMgrWinEnd = -1;
                    return;
                }
                if (!box.querySelector('.cov-org-head') || !document.getElementById('issueCovOrgMgrBody')) {
                    box.innerHTML = '<div class="cov-org-head">'
                        + '<div class="c-idx">#</div>'
                        + '<div class="c-org">机构（单位~科室/车间~班组）</div>'
                        + '<div class="c-cov">本年度覆盖</div>'
                        + '<div class="c-op">操作</div>'
                        + '</div><div id="issueCovOrgMgrBody"></div>';
                }
                _covOrgMgrWinStart = -1; _covOrgMgrWinEnd = -1;
                issueCovOrgMgrRenderWindow();
            }
            function issueEnsureCovOrgModal() {
                var el = document.getElementById('issue-covOrgManageModal');
                if (el) return el;
                var bS = 'padding:4px 10px;border:1px solid #cbd5e1;background:#fff;color:#334155;border-radius:8px;font-size:0.75rem;font-weight:600;cursor:pointer;white-space:nowrap';
                el = document.createElement('div');
                el.id = 'issue-covOrgManageModal';
                el.className = 'modal';
                el.innerHTML = '<div class="modal-content wide" style="max-width:860px">'
                    + '<div class="modal-header"><div class="modal-title" style="color:#fff">🏢 单位机构管理</div>'
                    + '<button class="modal-close" onclick="closeModal(\'issue-covOrgManageModal\')" title="关闭">×</button></div>'
                    + '<div class="modal-body" style="padding:14px 18px">'
                    + '<style>'
                    + '#issueCovOrgMgrList .cov-org-head,#issueCovOrgMgrList .cov-org-row{display:grid;grid-template-columns:44px minmax(0,1fr) 110px 64px;align-items:center;box-sizing:border-box}'
                    + '#issueCovOrgMgrList .cov-org-head{position:sticky;top:0;z-index:2;height:31px;background:#f8fafc;border-bottom:1px solid #e2e8f0;font-size:0.74rem;font-weight:600}'
                    + '#issueCovOrgMgrList .cov-org-row{height:34px;border-bottom:1px solid #f1f5f9;font-size:0.74rem}'
                    + '#issueCovOrgMgrList .cov-org-row:hover{background:#f8fafc}'
                    + '#issueCovOrgMgrList .c-idx{padding:0 8px;color:#94a3b8;text-align:left}'
                    + '#issueCovOrgMgrList .c-org{padding:0 8px;min-width:0}'
                    + '#issueCovOrgMgrList .c-cov{padding:0 8px;text-align:center;white-space:nowrap}'
                    + '#issueCovOrgMgrList .c-op{padding:0 8px;text-align:center}'
                    + '#issueCovOrgMgrList input.cov-org-input{width:100%;box-sizing:border-box;padding:4px 8px;border:1px solid #e2e8f0;border-radius:6px;font-size:0.74rem}'
                    + '#issueCovOrgMgrList .cov-org-cov{display:inline-block;padding:1px 7px;border-radius:999px;font-size:0.68rem;white-space:nowrap}'
                    + '#issueCovOrgMgrList .cov-org-cov.on{background:#ecfdf5;color:#059669;font-weight:600}'
                    + '#issueCovOrgMgrList .cov-org-cov.off{background:#f8fafc;color:#94a3b8}'
                    + '#issueCovOrgMgrList .cov-org-del{padding:2px 8px;border:1px solid #fecaca;background:#fef2f2;color:#dc2626;border-radius:6px;font-size:0.7rem;cursor:pointer}'
                    + '</style>'
                    + '<div id="issueCovOrgMgrNote" style="font-size:0.74rem;color:#64748b;margin-bottom:8px;line-height:1.7"></div>'
                    + '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px">'
                    + '<input id="issueCovOrgMgrSearch" type="text" placeholder="🔍 筛选机构（单位 / 车间 / 班组，多关键词用空格分开）" oninput="issueCovOrgMgrFilterSoon(this.value)" style="flex:1;min-width:180px;padding:5px 9px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.76rem">'
                    + '<button style="' + bS + 'border-color:#059669;color:#059669;background:#ecfdf5" onclick="issueCovOrgMgrPick()">📥 导入文件</button>'
                    + '<button style="' + bS + '" onclick="issueCovOrgMgrTogglePaste()">📋 粘贴导入</button>'
                    + '<button style="' + bS + '" title="在当前选中行下方新增一条；未选中时追加到末尾" onclick="issueCovOrgMgrAdd()">＋ 新增一条</button>'
                    + '<button id="issueCovOrgMgrClearBtn" style="' + bS + 'border-color:#d97706;color:#b45309;background:#fffbeb;display:none" onclick="issueCovOrgMgrClear()">↩ 恢复上一年</button>'
                    + '<span id="issueCovOrgMgrCount" style="font-size:0.72rem;color:#64748b"></span>'
                    + '<input type="file" id="issueCovOrgFile" accept=".xlsx,.xls,.csv,.txt" style="display:none" onchange="issueCovOrgMgrFileChange(this)">'
                    + '</div>'
                    + '<div id="issueCovOrgPastePanel" style="display:none;margin-bottom:10px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px">'
                    + '<div style="font-size:0.72rem;color:#64748b;margin-bottom:6px;line-height:1.7">支持三种写法（任选其一）：<br>'
                    + '① 与「一键导出」相同的表格：表头含 <b>一级单位 / 科室·车间 / 班组</b>（可直接复制整块粘贴，含表头）；<br>'
                    + '② 无表头 3 列：单位、科室/车间、班组（Tab 或逗号分隔）；<br>'
                    + '③ 每行一条机构路径：<code>单位~科室~班组</code>（第 3 段可逗号并列多个班组）。<br>'
                    + '<span style="color:#059669">导入按一级单位追加覆盖：只替换本次涉及的一级单位（路径首段），其它一级单位的机构保留；只写一级单位名时，覆盖该单位下全部机构。</span></div>'
                    + '<textarea id="issueCovOrgPaste" rows="7" placeholder="一级单位&#9;科室 / 车间&#9;班组&#10;兰州电务段&#9;河口南信号车间&#9;河口南信号工区" style="width:100%;padding:8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.75rem;line-height:1.6;font-family:Consolas,monospace"></textarea>'
                    + '<div style="text-align:right;margin-top:6px"><button class="btn btn-primary" style="padding:4px 12px;font-size:0.76rem" onclick="issueCovOrgMgrParsePaste()">解析到列表</button></div>'
                    + '</div>'
                    + '<div style="font-size:0.72rem;color:#94a3b8;margin-bottom:6px;line-height:1.6">每行一条：<code>一级单位~科室/车间~班组</code>（可直接改名、增行、删行；「＋ 新增一条」会插在当前选中行下方；也可从表格复制 Tab 分列粘贴）。导入文件 / 粘贴按一级单位追加覆盖（只替换涉及的一级单位，其它单位保留）。右侧显示该机构本年度检查条数与覆盖状态；保存后检查覆盖统计按此清单作为应覆盖基准（当年新出现的机构仍标「新增」）。</div>'
                    + '<div id="issueCovOrgMgrList" onscroll="issueCovOrgMgrOnScroll()" style="height:360px;max-height:60vh;overflow:auto;border:1px solid #e2e8f0;border-radius:8px;background:#fff"></div>'
                    + '</div>'
                    + '<div class="modal-footer"><button class="btn btn-secondary" onclick="closeModal(\'issue-covOrgManageModal\')">取消</button>'
                    + '<button class="btn btn-primary" onclick="issueCovOrgMgrSave()">保存并重算</button></div>'
                    + '</div>';
                (document.body || document.documentElement).appendChild(el);
                return el;
            }
            window.issueCovOrgManage = function () {
                var year = _covState.year || new Date().getFullYear();
                var org = issueCovOrgGet();
                _covOrgMgrSaved = !!org;
                var ctx = issueCovOrgMgrBuildContext(year, org);
                _covOrgMgrRows = org ? org.rows.slice() : ctx.lines.slice();
                _covOrgMgrCounts = ctx.counts;
                _covOrgMgrFilter = '';
                _covOrgMgrActiveIdx = -1;
                issueCovOrgMgrCancelFilterTimer();
                issueEnsureCovOrgModal();
                var s = document.getElementById('issueCovOrgMgrSearch');
                if (s) s.value = '';
                var p = document.getElementById('issueCovOrgPastePanel');
                if (p) p.style.display = 'none';
                var note = document.getElementById('issueCovOrgMgrNote');
                if (note) {
                    note.innerHTML = org
                        ? '当前来源：已导入 / 编辑的机构清单（' + _covOrgMgrRows.length + ' 条' + (org.at ? '，' + escapeHtml(org.at) : '') + '）；可直接筛选修改，保存后覆盖该清单。'
                        : '当前来源：' + (year - 1) + ' 年台账中出现过的机构（' + _covOrgMgrRows.length + ' 条）；保存后转为自定义机构清单，可用「↩ 恢复上一年」还原。';
                }
                openModal('issue-covOrgManageModal');
                issueCovOrgMgrRenderList({ resetScroll: true });
            };
            window.issueCovOrgMgrFilter = function (v) {
                issueCovOrgMgrCancelFilterTimer();
                _covOrgMgrFilter = String(v || '');
                issueCovOrgMgrRenderList({ resetScroll: true });
            };
            // 输入筛选时防抖 120ms，连续打字不逐字重建列表
            window.issueCovOrgMgrFilterSoon = function (v) {
                _covOrgMgrFilter = String(v || '');
                issueCovOrgMgrCancelFilterTimer();
                _covOrgMgrFilterTimer = setTimeout(function () {
                    _covOrgMgrFilterTimer = null;
                    issueCovOrgMgrRenderList({ resetScroll: true });
                }, 120);
            };
            window.issueCovOrgMgrFocus = function (el) {
                var idx = parseInt(el && el.getAttribute ? el.getAttribute('data-org-idx') : '-1', 10);
                if (idx >= 0 && idx < _covOrgMgrRows.length) _covOrgMgrActiveIdx = idx;
            };
            window.issueCovOrgMgrSetActiveRow = function (el) {
                var row = el && el.closest ? el.closest('.cov-org-row') : null;
                var idx = row ? parseInt(row.getAttribute('data-org-idx'), 10) : -1;
                if (idx >= 0 && idx < _covOrgMgrRows.length) _covOrgMgrActiveIdx = idx;
            };
            window.issueCovOrgMgrEdit = function (el) {
                var idx = parseInt(el && el.getAttribute ? el.getAttribute('data-org-idx') : '-1', 10);
                if (idx >= 0 && idx < _covOrgMgrRows.length) {
                    _covOrgMgrRows[idx] = el.value;
                    _covOrgMgrActiveIdx = idx;
                }
            };
            window.issueCovOrgMgrDelRow = function (btn) {
                var row = btn && btn.closest ? btn.closest('.cov-org-row') : null;
                var idx = row ? parseInt(row.getAttribute('data-org-idx'), 10) : -1;
                if (idx >= 0) window.issueCovOrgMgrDel(idx);
            };
            window.issueCovOrgMgrDel = function (idx) {
                idx = parseInt(idx, 10);
                if (!(idx >= 0 && idx < _covOrgMgrRows.length)) return;
                var path = String(_covOrgMgrRows[idx] || '').trim();
                var n = issueCovOrgMgrCountOf(path);
                if (n > 0) {
                    if (!confirm('机构「' + path + '」本年度已有 ' + n + ' 条检查记录。\n删除后该机构将不再计入应覆盖清单，检查覆盖统计与导出会同步变化。\n确认仍要删除？')) return;
                }
                issueCovOrgMgrCancelFilterTimer();
                var hadFilter = issueCovOrgMgrKeywords().length > 0;
                var oldLen = _covOrgMgrRows.length;
                _covOrgMgrRows.splice(idx, 1);
                if (n > 0) _covOrgMgrCoveredN = Math.max(0, _covOrgMgrCoveredN - 1);
                if (_covOrgMgrActiveIdx === idx) _covOrgMgrActiveIdx = idx - 1;
                else if (_covOrgMgrActiveIdx > idx) _covOrgMgrActiveIdx--;
                if (_covOrgMgrActiveIdx >= _covOrgMgrRows.length) _covOrgMgrActiveIdx = _covOrgMgrRows.length - 1;
                var box = document.getElementById('issueCovOrgMgrList');
                if (!_covOrgMgrRows.length || hadFilter || !box || !box.querySelector('#issueCovOrgMgrBody') || !_covOrgMgrShown || _covOrgMgrShown.length !== oldLen) {
                    issueCovOrgMgrRenderList();
                    return;
                }
                // 非筛选态：_covOrgMgrShown 即 0..oldLen-1，删掉一个下标并重排（O(n) 整数，不碰整表 DOM）
                var shown = _covOrgMgrShown;
                shown.splice(idx, 1);
                for (var k = idx; k < shown.length; k++) shown[k] = k;
                _covOrgMgrWinStart = -1; _covOrgMgrWinEnd = -1;
                issueCovOrgMgrUpdateCountText(shown.length);
                issueCovOrgMgrRenderWindow();
            };
            window.issueCovOrgMgrAdd = function () {
                issueCovOrgMgrCancelFilterTimer();
                var hadFilter = issueCovOrgMgrKeywords().length > 0;
                var oldLen = _covOrgMgrRows.length;
                var insertAt = (_covOrgMgrActiveIdx >= 0 && _covOrgMgrActiveIdx < _covOrgMgrRows.length)
                    ? _covOrgMgrActiveIdx + 1 : _covOrgMgrRows.length;
                _covOrgMgrRows.splice(insertAt, 0, '');
                _covOrgMgrActiveIdx = insertAt;
                _covOrgMgrFilter = '';
                var s = document.getElementById('issueCovOrgMgrSearch');
                if (s) s.value = '';
                var box = document.getElementById('issueCovOrgMgrList');
                if (hadFilter || !box || !box.querySelector('#issueCovOrgMgrBody') || !_covOrgMgrShown || _covOrgMgrShown.length !== oldLen) {
                    issueCovOrgMgrRenderList();
                } else {
                    var shown = _covOrgMgrShown;
                    for (var k = 0; k < shown.length; k++) { if (shown[k] >= insertAt) shown[k]++; }
                    shown.splice(insertAt, 0, insertAt);
                    _covOrgMgrWinStart = -1; _covOrgMgrWinEnd = -1;
                    issueCovOrgMgrUpdateCountText(shown.length);
                    issueCovOrgMgrRenderWindow();
                }
                // 把新行滚进视口并聚焦（虚拟滚动下只重画窗口内几十行，不再整表重排）
                var pos = -1;
                if (_covOrgMgrShown) {
                    for (var j = 0; j < _covOrgMgrShown.length; j++) { if (_covOrgMgrShown[j] === insertAt) { pos = j; break; } }
                }
                if (box && pos >= 0) {
                    var rowH = COV_ORG_MGR_ROW_H, headH = COV_ORG_MGR_HEAD_H;
                    var rowTop = headH + pos * rowH;
                    var viewH = box.clientHeight || 360;
                    var viewTop = box.scrollTop || 0;
                    var targetTop = -1;
                    if (rowTop < viewTop + headH) targetTop = Math.max(0, rowTop - headH);
                    else if (rowTop + rowH > viewTop + viewH) targetTop = rowTop + rowH - viewH;
                    if (targetTop >= 0) { box.scrollTop = targetTop; issueCovOrgMgrRenderWindow(); }
                    var target = box.querySelector('.cov-org-row[data-org-idx="' + insertAt + '"] input');
                    if (target) { try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); } }
                }
            };
            window.issueCovOrgMgrTogglePaste = function () {
                var p = document.getElementById('issueCovOrgPastePanel');
                if (p) p.style.display = (p.style.display === 'none' || !p.style.display) ? 'block' : 'none';
            };
            window.issueCovOrgMgrParsePaste = function () {
                var txt = String((document.getElementById('issueCovOrgPaste') || {}).value || '');
                if (!txt.trim()) { alert('请先粘贴机构清单内容'); return; }
                var list = issueCovOrgCanonList(issueCovOrgParseText(txt));
                if (!list.length) {
                    alert('没有解析到有效机构。\n支持与「一键导出」相同的表格（表头含 一级单位 / 科室·车间 / 班组），也支持每行一条「单位~科室~班组」。');
                    return;
                }
                var merged = issueCovOrgMergeByUnit(_covOrgMgrRows, list, _covState.year || new Date().getFullYear());
                _covOrgMgrRows = merged.rows;
                _covOrgMgrFilter = '';
                _covOrgMgrActiveIdx = -1;
                issueCovOrgMgrCancelFilterTimer();
                var s = document.getElementById('issueCovOrgMgrSearch');
                if (s) s.value = '';
                var p = document.getElementById('issueCovOrgPastePanel');
                if (p) p.style.display = 'none';
                var note = document.getElementById('issueCovOrgMgrNote');
                if (note) note.innerHTML = issueCovOrgMergeNote('已从粘贴内容', merged);
                issueCovOrgMgrRenderList();
                if (window.showToast) window.showToast('已按一级单位合并：新增/更新 ' + merged.added + ' 条、替换原 ' + merged.replaced + ' 条、保留其它单位 ' + merged.kept + ' 条；请检查后点「保存并重算」', false, 4000);
            };
            window.issueCovOrgMgrPick = function () {
                var f = document.getElementById('issueCovOrgFile');
                if (f) f.click();
            };
            window.issueCovOrgMgrFileChange = async function (input) {
                var f = input && input.files && input.files[0];
                if (!f) return;
                try {
                    var name = f.name || '', rawRows = [];
                    if (/\.(xlsx|xls)$/i.test(name)) {
                        if (!(await window.requireLib(LIB_XLSX_ISSUE, { feature: '机构清单导入' }))) { input.value = ''; return; }
                        if (typeof XLSX === 'undefined') { alert('Excel 解析组件未加载，请联网后重试'); input.value = ''; return; }
                        var buf = await f.arrayBuffer();
                        var wb = XLSX.read(buf, { type: 'array' });
                        for (var i = 0; i < wb.SheetNames.length; i++) {
                            var aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[i]], { header: 1, defval: '', raw: false });
                            var rows = issueCovOrgParseAoa(aoa);
                            if (rows.length) { rawRows = rows; break; }
                        }
                    } else {
                        // 【2026-12-16 修复】与检查信息 CSV 导入同口径：先自动识别 UTF-8/GBK 再解析，
                        //   否则 Excel 另存的 GBK CSV 会整份乱码、提示"没有解析到有效机构"。
                        var _orgTxt = (typeof window.dsReadTextFileAutoEnc === 'function')
                            ? await window.dsReadTextFileAutoEnc(f) : await f.text();
                        rawRows = issueCovOrgParseText(_orgTxt);
                    }
                    input.value = '';
                    var list = issueCovOrgCanonList(rawRows);
                    if (!list.length) {
                        alert('没有从文件中解析到有效机构。\n支持与「一键导出」相同的表格（表头含 一级单位 / 科室·车间 / 班组），也支持每行一条「单位~科室~班组」。');
                        return;
                    }
                    var merged = issueCovOrgMergeByUnit(_covOrgMgrRows, list, _covState.year || new Date().getFullYear());
                    _covOrgMgrRows = merged.rows;
                    _covOrgMgrFilter = '';
                    _covOrgMgrActiveIdx = -1;
                    issueCovOrgMgrCancelFilterTimer();
                    var s = document.getElementById('issueCovOrgMgrSearch');
                    if (s) s.value = '';
                    var note = document.getElementById('issueCovOrgMgrNote');
                    if (note) note.innerHTML = issueCovOrgMergeNote('已从「' + escapeHtml(name) + '」', merged);
                    issueCovOrgMgrRenderList();
                    if (window.showToast) window.showToast('已按一级单位合并：新增/更新 ' + merged.added + ' 条、替换原 ' + merged.replaced + ' 条、保留其它单位 ' + merged.kept + ' 条；请检查后点「保存并重算」', false, 4000);
                } catch (e) {
                    input.value = '';
                    alert('导入机构清单失败：' + (e && e.message ? e.message : e));
                }
            };
            window.issueCovOrgMgrSave = async function () {
                var rawRows = [];
                (_covOrgMgrRows || []).forEach(function (line) {
                    var s = String(line || '').trim();
                    if (!s) return;
                    // 兼容从表格复制来的 Tab 分列（单位 \t 科室 \t 班组）
                    if (s.indexOf('\t') >= 0) s = s.split('\t').map(function (x) { return x.trim(); }).filter(Boolean).join('~');
                    rawRows.push(s);
                });
                if (!rawRows.length) { alert('至少保留 1 条机构（每行一条：单位~科室/车间~班组）'); return; }
                var ok = await issueCovOrgImport(rawRows, '手动编辑');
                if (ok) closeModal('issue-covOrgManageModal');
            };
            window.issueCovOrgMgrClear = function () {
                if (!confirm('清除已导入 / 编辑的机构清单？清除后检查覆盖统计将恢复为「以上一年台账机构为依据」。')) return;
                try { localStorage.removeItem(COV_ORG_KEY); } catch (e) {}
                _covOrgMgrCtxCache = null;
                closeModal('issue-covOrgManageModal');
                if (window.issueRenderCoverage) window.issueRenderCoverage();
                if (window.showToast) window.showToast('已恢复以上一年台账机构为依据', false, 3000);
            };
            // 【2026-12-01 新增】覆盖情况一键导出（xlsx）
            //   按**一级单位**分块：每块先列该单位下的科室/车间与班组明细，再补一行小计；
            //   导出范围跟随当前的「单位 / 年度」筛选，导出的就是屏幕上看到的那份口径。
            window.issueExportCoverage = async function () {
                var year = _covState.year;
                if (!year) { alert('请先打开「🏢 覆盖情况」再导出'); return; }
                if (!(await window.requireLib(LIB_XLSX_ISSUE, { feature: '覆盖情况导出' }))) return;
                if (typeof XLSX === 'undefined') { alert('XLSX 库未加载，请检查网络连接后重试'); return; }
                var m = issueCoverageModel(year, _covState.unit, _covState.dept);
                if (!m.units.length) { alert('该年度暂无可导出的覆盖数据'); return; }
                var T = m.totals, scope = _covState.unit || '全部单位';
                var deptScope = _covState.dept || '全部检查部门';
                var pct = issueCovPct;
                var baseLabel = m.baseSource === 'import'
                    ? '导入机构清单（' + m.orgList.count + ' 条' + (m.orgList.at ? '，导入于 ' + m.orgList.at : '') + '）'
                    : (m.baseYear + ' 年度台账');
                var aoa = [];
                aoa.push(['覆盖情况统计（按一级单位）']);
                aoa.push(['统计年度', year + ' 年度', '应覆盖清单基准', baseLabel, '单位范围', scope, '检查部门（二级）', deptScope]);
                aoa.push(['单位覆盖', T.coveredUnits + ' / ' + T.expectUnits + ' 个', pct(T.coveredUnits, T.expectUnits) + '%']);
                aoa.push(['科室 / 车间覆盖', T.coveredDepts + ' / ' + T.expectDepts + ' 个', pct(T.coveredDepts, T.expectDepts) + '%']);
                aoa.push(['班组覆盖', T.coveredTeams + ' / ' + T.expectTeams + ' 个', pct(T.coveredTeams, T.expectTeams) + '%']);
                aoa.push(['本年度检查记录', T.rows + ' 条']);
                if (m.baselineFallback) aoa.push(['提示', m.baseYear + ' 年无台账记录，本次以 ' + year + ' 年自身出现过的机构为应覆盖清单']);
                aoa.push([]);
                aoa.push(['一级单位', '科室 / 车间', '班组', '检查条数', '最近检查', '覆盖状态']);
                m.units.forEach(function (U) {
                    U.depts.forEach(function (D) {
                        var dn = D.name + (D.kind ? '（' + D.kind + '）' : '');
                        if (!D.teams.length) {
                            aoa.push([U.name, dn, '（未细分班组）', D.count || 0, String(D.last || '').slice(0, 16), (D.count > 0 ? '已覆盖' : '未覆盖') + (D.isNew ? '（新增）' : '')]);
                            return;
                        }
                        D.teams.forEach(function (Tm) {
                            aoa.push([U.name, dn, Tm.name + (Tm.isNew ? '（新增）' : ''), Tm.count || 0, String(Tm.last || '').slice(0, 16), Tm.count > 0 ? '已覆盖' : '未覆盖']);
                        });
                    });
                    // 每个一级单位一行小计，方便在 Excel 里直接看该单位的三级覆盖率
                    aoa.push([U.name, '— 小计 —', '科室/车间 ' + U.deptCov + '/' + U.deptExp + ' · 班组 ' + U.teamCov + '/' + U.teamExp, U.count || 0, String(U.last || '').slice(0, 16), U.count > 0 ? '已覆盖' : '未覆盖']);
                });
                aoa.push([]);
                aoa.push(['口径：覆盖 = 该机构在本年度至少有 1 条检查记录；分母为应覆盖清单（'
                    + (m.baseSource === 'import' ? '已导入机构清单' : m.baseYear + ' 年台账中出现过') + '）。']);
                aoa.push(['一条记录同时检查多个班组时，该记录分别计入各自班组各 1 条；单位「检查条数」按记录去重计数。']);
                aoa.push(['本表与「导入机构」格式统一：可直接把本表（含表头 一级单位 / 科室 / 车间 / 班组）导入为机构清单。']);
                var ws = XLSX.utils.aoa_to_sheet(aoa);
                ws['!cols'] = [{ wch: 20 }, { wch: 26 }, { wch: 28 }, { wch: 10 }, { wch: 18 }, { wch: 14 }];
                var wb = XLSX.utils.book_new();
                XLSX.utils.book_append_sheet(wb, ws, '覆盖情况');
                var out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
                var blob = new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
                var safeScope = String(scope).replace(/[\\/:*?"<>|]/g, '_');
                var stamp = (typeof window.localDateStr === 'function') ? window.localDateStr() : '';
                window.downloadBlob(blob, '覆盖情况_' + year + '年度_' + safeScope + (stamp ? '_' + stamp : '') + '.xlsx');
            };
            window.issueRenderCoverage = function () {
                var container = document.getElementById('issue-breakdownContent');
                if (!container) return;
                if (window.issueSetActiveStatTab) window.issueSetActiveStatTab('coverage');
                _covHits = {};   // 明细缓存随本次渲染重建，保证 key 与 DOM 一致

                var cy = new Date().getFullYear();
                // 每年 1 月做的是**上一年度**统计；其它月份默认看本年。
                // 但本年可能还没数据（如 12 月看还没导入的年度）⇒ 自动退到"最近一个有数据的年度"，
                // 否则一进来就是 0/0 的空表，用户会以为统计坏了。
                var _covYearCount = {};
                dataCache.forEach(function (d) { var y = issueRowYear(d); if (y) _covYearCount[y] = (_covYearCount[y] || 0) + 1; });
                var yrs = {}; yrs[cy] = 1; yrs[cy - 1] = 1;
                Object.keys(_covYearCount).forEach(function (y) { yrs[y] = 1; });
                var yearList = Object.keys(yrs).map(Number).sort(function (a, b) { return b - a; });
                if (!_covState.year || yearList.indexOf(_covState.year) < 0) {
                    var prefer = (new Date().getMonth() === 0) ? cy - 1 : cy;
                    if (!_covYearCount[prefer]) {
                        var cand = Object.keys(_covYearCount).map(Number).filter(function (y) { return y <= cy; }).sort(function (a, b) { return b - a; });
                        if (cand.length) prefer = cand[0];
                    }
                    _covState.year = (yearList.indexOf(prefer) >= 0) ? prefer : yearList[0];
                }
                var year = _covState.year, baseYear = year - 1;

                // 单位下拉：直接取模型里的一级单位（含导入机构里本年度尚无检查记录的单位，
                //   否则这些单位在下拉里选不到、也无法单独查看/导出）
                var mAll = issueCoverageModel(year, '');
                var unitList = mAll.units.map(function (U) { return U.name; }).sort(function (a, b) { return a.localeCompare(b, 'zh'); });
                if (_covState.unit && unitList.indexOf(_covState.unit) < 0) _covState.unit = '';
                // 检查部门下拉（按二级单位）：从全部检查信息的「检查部门」解析（逗号并列的二级单位各列一项）
                var deptList = issueCheckDeptOptions();
                if (_covState.dept && deptList.indexOf(_covState.dept) < 0) deptList.push(_covState.dept);

                var m = issueCoverageModel(year, _covState.unit, _covState.dept);
                var T = m.totals;

                var html = '<style>#issue-breakdownContent .issue-cov-n{color:#2563eb;font-weight:700;cursor:pointer;border-bottom:1px dashed #93c5fd;padding:0 1px;border-radius:2px}'
                    + '#issue-breakdownContent .issue-cov-n:hover{background:#eff6ff;border-bottom-color:#2563eb}</style>';
                html += '<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:16px;">';
                // 筛选
                html += '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px">'
                    + '<span style="font-weight:700;font-size:0.85rem;color:#1e293b">🏢 各单位覆盖情况</span>'
                    + '<select onchange="issueCoverageSet(\'unit\',this.value)" style="padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem;color:#334155">'
                    + '<option value="">全部单位</option>'
                    + unitList.map(function (u) { return '<option value="' + escapeHtml(u) + '"' + (u === _covState.unit ? ' selected' : '') + '>' + escapeHtml(u) + '</option>'; }).join('')
                    + '</select>'
                    + '<select onchange="issueCoverageSet(\'dept\',this.value)" title="按检查部门（二级单位）筛选；一条记录含多个并列二级单位时，对每个二级单位各算一件" style="padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem;color:#334155">'
                    + '<option value="">全部检查部门</option>'
                    + deptList.map(function (d) { return '<option value="' + escapeHtml(d) + '"' + (d === _covState.dept ? ' selected' : '') + '>' + escapeHtml(d) + '</option>'; }).join('')
                    + '</select>'
                    + '<select onchange="issueCoverageSet(\'year\',this.value)" style="padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;font-size:0.78rem;color:#334155">'
                    + yearList.map(function (y) { return '<option value="' + y + '"' + (y === year ? ' selected' : '') + '>' + y + ' 年度</option>'; }).join('')
                    + '</select>'
                    // 一键导出：按当前筛选的年度 / 单位范围，逐一级单位导出覆盖率与明细
                    + '<button onclick="issueExportCoverage()" title="按一级单位导出当前年度覆盖情况" style="padding:4px 10px;border:1px solid #2563eb;background:#eff6ff;color:#2563eb;border-radius:8px;font-size:0.76rem;font-weight:600;cursor:pointer">⬇ 一键导出</button>'
                    + '<button onclick="issueCovOrgManage()" title="导入 / 粘贴 / 编辑单位机构（支持筛选）" style="padding:4px 10px;border:1px solid #059669;background:#ecfdf5;color:#059669;border-radius:8px;font-size:0.76rem;font-weight:600;cursor:pointer">🏢 机构管理</button>'
                    + '<span style="font-size:0.72rem;color:#64748b">统计周期 ' + year + '-01-01 ~ ' + year + '-12-31；'
                    + (m.baseSource === 'import'
                        ? '应覆盖清单：已导入机构（' + m.orgList.count + ' 条）'
                        : '机构名称以 ' + baseYear + ' 年台账为依据')
                    + (_covState.dept ? '；检查部门：' + escapeHtml(_covState.dept) : '') + '</span>'
                    + '</div>';
                html += '<div style="font-size:0.7rem;color:#94a3b8;margin-bottom:10px;line-height:1.6">'
                    + (m.baseSource === 'import'
                        ? '应覆盖清单（分母）：已导入机构清单 ' + m.orgList.count + ' 条'
                            + (m.orgList.name ? '（' + escapeHtml(m.orgList.name) + '）' : '')
                            + (m.orgList.at ? '，导入于 ' + escapeHtml(m.orgList.at) : '')
                            + '；当年新出现的机构标「新增」照常列出、不计入分母。'
                        : '应覆盖清单（分母）：未导入机构清单，沿用 ' + baseYear + ' 年台账中出现过的机构。')
                    + ' 点「🏢 机构管理」可筛选/编辑机构、导入文件或粘贴（格式与「一键导出」统一：表头 一级单位 / 科室 / 车间 / 班组，导出文件可直接再导入；也支持每行一条 单位~科室~班组）。'
                    + '</div>';
                if (m.baselineFallback) {
                    html += '<div style="font-size:0.74rem;color:#b45309;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:8px 10px;margin-bottom:10px">'
                        + '⚠️ ' + baseYear + ' 年没有台账记录，本次暂时以 ' + year + ' 年自身出现过的机构作为应覆盖清单；'
                        + '补齐上一年数据后口径会自动恢复为"以上一年为依据"。</div>';
                }
                if (!T.expectDepts && !T.expectUnits) {
                    html += '<div style="padding:24px;color:#94a3b8;text-align:center">该年度（含上一年）暂无可统计的检查记录</div></div>';
                    container.innerHTML = html;
                    return;
                }
                // 指标卡
                html += '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-bottom:12px">';
                html += issueCovBar('科室/车间覆盖', T.coveredDepts, T.expectDepts, '#2563eb');
                html += issueCovBar('班组覆盖', T.coveredTeams, T.expectTeams, '#059669');
                html += issueCovBar('单位覆盖', T.coveredUnits, T.expectUnits, '#7c3aed');
                html += '<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px;">'
                    + '<div style="font-size:0.73rem;color:#d97706;font-weight:600;margin-bottom:6px">本年度检查记录</div>'
                    + '<div style="font-size:1.5rem;font-weight:700;color:#d97706">' + T.rows + '<span style="font-size:0.85rem;font-weight:600"> 条</span></div>'
                    + '<div style="font-size:0.7rem;color:#64748b;margin-top:4px">未覆盖单元 ' + Math.max(0, (T.expectDepts - T.coveredDepts)) + ' 个 / 班组 ' + Math.max(0, (T.expectTeams - T.coveredTeams)) + ' 个</div>'
                    + '</div>';
                html += '</div>';
                // 明细
                html += '<div style="overflow:auto;max-height:520px;border:1px solid #e2e8f0;border-radius:10px">'
                    + '<table style="width:100%;border-collapse:collapse;font-size:0.76rem;min-width:560px">'
                    + '<thead><tr style="background:#f8fafc;position:sticky;top:0;z-index:1">'
                    + '<th style="text-align:left;padding:8px;border-bottom:1px solid #e2e8f0;white-space:nowrap">单位</th>'
                    + '<th style="text-align:left;padding:8px;border-bottom:1px solid #e2e8f0;white-space:nowrap">科室 / 车间</th>'
                    + '<th style="text-align:left;padding:8px;border-bottom:1px solid #e2e8f0">班组</th>'
                    + '<th style="text-align:right;padding:8px;border-bottom:1px solid #e2e8f0;white-space:nowrap" title="点击条数可查看具体问题">检查条数</th>'
                    + '<th style="text-align:left;padding:8px;border-bottom:1px solid #e2e8f0;white-space:nowrap">最近检查</th>'
                    + '<th style="text-align:center;padding:8px;border-bottom:1px solid #e2e8f0;white-space:nowrap">覆盖</th>'
                    + '</tr></thead><tbody>';
                var _newTag = '<span style="font-size:0.62rem;color:#7c3aed;background:#f5f3ff;border:1px solid #ddd6fe;border-radius:999px;padding:0 5px;margin-left:4px">新增</span>';
                m.units.forEach(function (U) {
                    var uCov = U.count > 0;
                    var uTag = '<span style="display:inline-block;padding:1px 6px;border-radius:999px;font-size:0.68rem;background:' + (uCov ? '#ecfdf5' : '#fef2f2') + ';color:' + (uCov ? '#059669' : '#dc2626') + '">' + (uCov ? '已覆盖' : '未覆盖') + '</span>';
                    html += '<tr style="background:#f8fafc"><td style="padding:8px;font-weight:700;color:#1e293b;border-bottom:1px solid #e2e8f0">' + escapeHtml(U.name) + '</td>'
                        + '<td colspan="5" style="padding:8px;color:#64748b;border-bottom:1px solid #e2e8f0">科室/车间 ' + U.deptCov + '/' + U.deptExp + '，班组 ' + U.teamCov + '/' + U.teamExp + '，共 ' + issueCovCount(U.count, U.hits, U.name, '单位全部检查记录', 'U|' + U.name) + ' 条 ' + uTag + '</td></tr>';
                    U.depts.forEach(function (D) {
                        if (!D.teams.length) {
                            html += '<tr><td style="padding:6px 8px;border-bottom:1px solid #f1f5f9"></td>'
                                + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;color:#334155">' + escapeHtml(D.name) + (D.kind ? '<span style="font-size:0.66rem;color:#94a3b8"> · ' + D.kind + '</span>' : '') + (D.isNew ? _newTag : '') + '</td>'
                                + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;color:#cbd5e1">—</td>'
                                + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;text-align:right">' + issueCovCount(D.count, D.hits, D.name + (D.kind ? ' · ' + D.kind : ''), U.name, 'D|' + U.name + '|' + D.name) + '</td>'
                                + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;color:#64748b">' + escapeHtml(String(D.last || '').slice(0, 16)) + '</td>'
                                + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;text-align:center">' + (D.count > 0 ? '✅' : '❌') + '</td></tr>';
                            return;
                        }
                        D.teams.forEach(function (Tm, i) {
                            var cov = Tm.count > 0;
                            html += '<tr>'
                                + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9"></td>'
                                + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;color:#334155">' + (i === 0 ? escapeHtml(D.name) + (D.kind ? '<span style="font-size:0.66rem;color:#94a3b8"> · ' + D.kind + '</span>' : '') + (D.isNew ? _newTag : '') : '') + '</td>'
                                + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;color:#334155">' + escapeHtml(Tm.name) + (Tm.isNew ? _newTag : '') + '</td>'
                                + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;text-align:right">' + issueCovCount(Tm.count, Tm.hits, Tm.name + (Tm.isNew ? '（新增）' : ''), U.name + ' · ' + D.name, 'T|' + U.name + '|' + D.name + '|' + Tm.name) + '</td>'
                                + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;color:#64748b">' + escapeHtml(String(Tm.last || '').slice(0, 16)) + '</td>'
                                + '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;text-align:center">' + (cov ? '✅' : '❌') + '</td>'
                                + '</tr>';
                        });
                    });
                });
                html += '</tbody></table></div>';
                html += '<div style="font-size:0.7rem;color:#94a3b8;margin-top:8px">口径：覆盖 = 该单元在本年度有至少 1 条检查记录；分母为 '
                    + (m.baseSource === 'import' ? '已导入机构清单中的机构。' : baseYear + ' 年台账出现过的机构。')
                    + '一条记录同时检查多个班组时（如「洛门钢轨修理工区,武山维修工区」），该记录会<strong>分别计入各自班组</strong>，各记 1 条；'
                    + '车间 / 单位的「共 N 条」按记录去重计数，不随并列班组数翻倍。'
                    + '二级机构按名称归类（含"车间"→车间，含"科"或"中心/室/部"→科室），仅影响归类展示，不影响覆盖计算。'
                    + (_covState.dept ? '已按检查部门（二级单位）「' + escapeHtml(_covState.dept) + '」筛选：仅统计检查部门含该二级单位的记录（逗号并列的二级单位各算一件）。' : '')
                    + '<span style="color:#2563eb">蓝色检查条数可点击，查看该机构本年度的具体问题清单。</span></div>';
                html += '</div>';
                container.innerHTML = html;
            };

            // ══════════════════════════════════════════════════════════════════════
            // 【2026-12-05 用户口径】统计面板改为**三个并列视图**，点谁显示谁（互斥，不再同屏堆叠）：
            //   📊 数据统计分析   —— 指标卡 / 性质分布 / 类别排行 / 分组统计（按专业·按单位，保留为二级）
            //   🏢 检查覆盖统计   —— 单位·科室车间·班组三级覆盖（原「覆盖情况」，按用户口径改名）
            //   📅 月度风险覆盖统计 —— 风险清单按月应检 / 已检 / 发现问题（risk-coverage.js）
            //   三者共用一个渲染容器 #issue-breakdownContent，一次只渲染一个；
            //   顶部按钮是**一级 tab**（class .issue-stat-tab），面板里的按专业/按单位仍是二级按钮。
            var _statView = 'main';   // 记住当前视图，反复开关面板时不跳回默认

            function issueSetActiveStatTab(view) {
                _statView = view || 'main';
                document.querySelectorAll('.issue-stat-tab').forEach(function (b) {
                    var on = b.getAttribute('data-view') === _statView;
                    b.style.background = on ? 'var(--primary)' : '#fff';
                    b.style.color = on ? '#fff' : '#475569';
                    b.style.borderColor = on ? 'var(--primary)' : '#e2e8f0';
                    b.style.boxShadow = on ? '0 2px 8px rgba(37,99,235,.25)' : 'none';
                });
            }
            window.issueSetActiveStatTab = issueSetActiveStatTab;

            window.issueShowStatView = function (view) {
                var box = document.getElementById('issue-breakdownContent');
                if (!box) return;
                issueSetActiveStatTab(view);
                if (view === 'coverage') { window.issueRenderCoverage(); return; }
                if (view === 'riskcov') {
                    if (window.riskCoverageRender) { window.riskCoverageRender(); return; }
                    box.innerHTML = '<div style="padding:24px;text-align:center;color:#94a3b8">月度风险覆盖模块未加载，请刷新后重试</div>';
                    return;
                }
                window.issueRenderStatsMain();
            };

            window.issueShowStats = function() {
                var panel = document.getElementById('issue-statsPanel');
                var content = document.getElementById('issue-statsContent');
                if (!panel || !content) return;
                if (panel.style.display === 'block') { panel.style.display = 'none'; return; }
                // 【2026-12-05 窄屏修复】index.html 给 #issue-statsContent 写了 display:flex;flex-wrap:wrap
                //   （旧版是统计卡片横排用）。现在容器里只剩「一级 tab 栏 + 视图容器」两个子项，
                //   而视图容器作为 flex item 的 min-width 是 auto，内部明细表 min-width:900px 会把它
                //   顶到 900+，于是在窄屏上整块横向溢出、右侧按钮看不见（面板 scrollWidth 948 / client 345）。
                //   这里改为块级布局，并给视图容器 min-width:0，让内部的 overflow:auto 生效。
                content.style.display = 'block';
                var tabBtn = function (view, label) {
                    return '<button class="issue-stat-tab" data-view="' + view + '" onclick="issueShowStatView(\'' + view + '\')" '
                        + 'style="background:#fff;border:1px solid #e2e8f0;color:#475569;border-radius:10px;padding:10px 20px;font-size:0.9rem;cursor:pointer;font-weight:600">' + label + '</button>';
                };
                var html = '<style>'
                    + '#issue-statsContent{min-width:0}'
                    + '#issue-statsContent #issue-breakdownContent{min-width:0;max-width:100%}'
                    + '#issue-statsContent .issue-stat-tabs{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:14px}'
                    + '#issue-statsContent .issue-stat-tab{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}'
                    + '#issue-statsContent .stats-bar-fill{transition:width 0.7s cubic-bezier(0.4,0,0.2,1)}'
                    + '#issue-statsContent .stats-card{transition:all 0.2s ease}'
                    + '#issue-statsContent .stats-card:hover{transform:translateY(-2px);box-shadow:0 4px 12px rgba(0,0,0,.1)}'
                    // 窄屏（≤640）：三个 tab 均分两行，最后一个独占一行，不再因为字宽被挤出边界
                    + '@media (max-width:640px){'
                    + '#issue-statsContent .issue-stat-tabs{gap:6px;margin-bottom:10px}'
                    + '#issue-statsContent .issue-stat-tab{flex:1 1 calc(50% - 3px);min-width:0;padding:9px 10px!important;font-size:0.8rem!important;text-align:center}'
                    + '#issue-statsContent .issue-stat-tab:last-child{flex:1 1 100%}'
                    + '}'
                    + '</style>';
                html += '<div class="issue-stat-tabs">'
                    + tabBtn('main', '📊 数据统计分析')
                    + tabBtn('coverage', '🏢 检查覆盖统计')
                    + tabBtn('riskcov', '📅 月度风险覆盖统计')
                    + '</div>'
                    + '<div id="issue-breakdownContent"></div>';
                content.innerHTML = html;
                panel.style.display = 'block';
                window.issueShowStatView(_statView || 'main');
                panel.scrollIntoView({ behavior: 'smooth' });
            };

            // 「数据统计分析」视图（原统计面板主体，逻辑原样保留，只是改为按需渲染）
            window.issueRenderStatsMain = function (dim) {
                var box = document.getElementById('issue-breakdownContent');
                if (!box) return;
                if (dim === 'trade' || dim === 'unit') _statDim = dim;
                if (!dataCache.length) {
                    box.innerHTML = '<div style="padding:28px;text-align:center;color:#94a3b8;font-size:0.8rem;background:#fff;border:1px solid #e2e8f0;border-radius:12px">暂无检查信息数据，导入后这里会显示统计结果</div>';
                    return;
                }
                // 【2026-12-16】统计时间段筛选：对指标卡 / 性质分布 / 类别排行 / 分组统计 / 时间范围统一生效
                var data = issueStatFilteredRows();
                if (!data.length) {
                    box.innerHTML = issueStatRangeHtml()
                        + '<div style="padding:28px;text-align:center;color:#94a3b8;font-size:0.8rem;background:#fff;border:1px solid #e2e8f0;border-radius:12px">所选时间段内暂无检查记录</div>';
                    issueSetActiveRangeBtn(issueStatActiveRangeKey());
                    return;
                }
                var nats = {}; data.forEach(function(d) { var v = getXingzhi(d) || '空白'; nats[v] = (nats[v]||0)+1; });
                var cats = {}; data.forEach(function(d) { var v = d.category || '待分类'; cats[v] = (cats[v]||0)+1; });
                // 按一级单位统计（取 ~ 前的第一段，如一库多层级名称只取顶层单位）
                var units = {}; data.forEach(function(d) { if (d.unit) { var u = String(d.unit).split('~')[0].trim(); units[u] = (units[u]||0)+1; } });
                // (单位维度已由分组统计覆盖，见 issueRenderBreakdown)
                var times = data.map(function(d){return d.datetime||''}).filter(Boolean).sort();
                var timeRange = times.length ? times[0].slice(0,10) + ' ~ ' + times[times.length-1].slice(0,10) : '无数据';
                var aCount = nats['A类'] || 0, redlineCount = nats['红线'] || 0, unitCount = Object.keys(units).length;
                var html = '';
                html += '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin-bottom:16px">';
                [{l:'总检查记录',v:data.length,u:'条',c:'#2563eb',b1:'#eff6ff',b2:'#dbeafe'},{l:'A类严重问题',v:aCount,u:'条('+Math.round(aCount/Math.max(data.length,1)*100)+'%)',c:'#dc2626',b1:'#fef2f2',b2:'#fee2e2'},{l:'安全红线',v:redlineCount,u:'条('+Math.round(redlineCount/Math.max(data.length,1)*100)+'%)',c:'#7c3aed',b1:'#f5f3ff',b2:'#ede9fe'},{l:'涉及单位',v:unitCount,u:'个',c:'#059669',b1:'#ecfdf5',b2:'#d1fae5'}].forEach(function(x){html+='<div class="stats-card" style="background:linear-gradient(135deg,'+x.b1+','+x.b2+');border-radius:12px;padding:16px;border:1px solid '+x.b2+'"><div style="font-size:0.73rem;color:'+x.c+';font-weight:600;margin-bottom:6px">'+x.l+'</div><div style="font-size:1.8rem;font-weight:700;color:'+x.c+'">'+x.v+'</div><div style="font-size:0.7rem;color:#64748b">'+x.u+'</div></div>';});
                html += '</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:12px;margin-bottom:16px">';
                html += '<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:16px"><div style="font-weight:700;font-size:0.85rem;color:#1e293b;margin-bottom:14px">📊 性质分布</div>';
                var nc={'A类':['#dc2626','#fca5a5'],'B类':['#f59e0b','#fde68a'],'C类':['#3b82f6','#93c5fd'],'红线':['#991b1b','#e53e3e']};
                var mx=Math.max(1,Math.max.apply(null,Object.values(nats)));
                ['A类','B类','C类','红线'].forEach(function(k){var v=nats[k]||0,p=Math.round(v/Math.max(data.length,1)*100),w=Math.max(2,Math.round(v/mx*100)),c=nc[k]||['#64748b','#94a3b8'];html+='<div style="margin-bottom:10px"><div style="display:flex;justify-content:space-between;margin-bottom:3px;font-size:0.75rem"><span style="font-weight:600;color:'+c[0]+'">'+k+'</span><span style="color:#64748b">'+v+'条('+p+'%)</span></div><div style="background:#f1f5f9;border-radius:6px;height:18px;overflow:hidden"><div class="stats-bar-fill" style="width:0;height:100%;background:linear-gradient(90deg,'+c[0]+','+c[1]+');border-radius:6px" data-w="'+w+'%"></div></div></div>';});
                html += '<div style="font-size:0.7rem;color:#94a3b8;margin-top:8px;text-align:center">⏱ '+timeRange+'</div></div>';
                html += '<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:16px"><div style="font-weight:700;font-size:0.85rem;color:#1e293b;margin-bottom:14px">📂 类别排行</div>';
                var sc=Object.entries(cats).sort(function(a,b){return b[1]-a[1]}).slice(0,8);
                var mc=Math.max(1,sc.length?sc[0][1]:1);
                var cg=[['#8b5cf6','#a78bfa'],['#6366f1','#818cf8'],['#3b82f6','#60a5fa'],['#06b6d4','#22d3ee'],['#10b981','#34d399'],['#f59e0b','#fbbf24'],['#ef4444','#f87171'],['#ec4899','#f472b6']];
                sc.forEach(function(e,i){var n=e[0],v=e[1],p=Math.round(v/Math.max(data.length,1)*100),w=Math.max(2,Math.round(v/mc*100)),g=cg[i]||['#64748b','#94a3b8'];html+='<div style="margin-bottom:10px"><div style="display:flex;justify-content:space-between;margin-bottom:3px;font-size:0.75rem"><span style="font-weight:600;color:#334155">'+escapeHtml(n)+'</span><span style="color:#64748b">'+v+'('+p+'%)</span></div><div style="background:#f1f5f9;border-radius:6px;height:18px;overflow:hidden"><div class="stats-bar-fill" style="width:0;height:100%;background:linear-gradient(90deg,'+g[0]+','+g[1]+');border-radius:6px" data-w="'+w+'%"></div></div></div>';});
                html += '</div></div>';
                // ===== 二级分组：按专业 / 按单位（覆盖统计与风险覆盖已提升为一级 tab）=====
                html += '<div style="width:100%;margin-top:8px;">';
                html += '<div style="display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap;align-items:center;"><span style="font-weight:700;font-size:0.85rem;color:#1e293b;margin-right:4px;">📈 分组统计：</span>'
                      + '<button class="issue-dim-btn" data-dim="trade" onclick="issueRenderBreakdown(\'trade\')" style="background:var(--primary);border:1px solid var(--primary);color:#fff;border-radius:8px;padding:6px 14px;font-size:0.8rem;cursor:pointer;">按专业</button>'
                      + '<button class="issue-dim-btn" data-dim="unit" onclick="issueRenderBreakdown(\'unit\')" style="background:#f8fafc;border:1px solid #e2e8f0;color:#475569;border-radius:8px;padding:6px 14px;font-size:0.8rem;cursor:pointer;">按单位（一级）</button>'
                      + '</div>';
                html += '<div id="issue-grpContent"></div>';   // 二级图表容器（避免覆盖一级视图）
                html += '</div>';
                // 【2026-12-16】时间段选择条置于统计视图顶部；过滤已在上方 data 生效
                box.innerHTML = issueStatRangeHtml() + html;
                issueSetActiveRangeBtn(issueStatActiveRangeKey());
                issueRenderBreakdown(dim || 'trade');
                setTimeout(function(){ box.querySelectorAll('.stats-bar-fill').forEach(function(b,i){ if (b.closest('#issue-grpContent')) return; var w=b.getAttribute('data-w');if(w)setTimeout(function(){b.style.width=w},i*30);}); }, 80);
            };
            window.issueAddKeyword = function() {
                if (keywordNum >= MAX_KEYWORDS) return;
                keywordNum++;
                const container = document.getElementById('issue-keywordContainer');
                const div = document.createElement('div');
                div.className = 'keyword-row';
                div.id = 'issue-kw_' + keywordNum;
                div.innerHTML = '<label>关键词' + keywordNum + '</label><input type="text" id="issue-input_' + keywordNum + '" placeholder="输入关键词' + keywordNum + '">' + (keywordNum > 1 ? '<button class="btn-remove" onclick="issueRemoveKeyword(' + keywordNum + ')">×</button>' : '');
                container.appendChild(div);
                const input = document.getElementById('issue-input_' + keywordNum);
                if (input) {
                    setTimeout(() => input.focus(), 100);
                }
                issueUpdateAddBtn();
            };

            // v3.13：折叠屏恢复后，page-state 已将 panel-issue 的 innerHTML 还原（含 N 个关键词行）。
            // 此处根据当前 DOM 重新同步计数器并规范 id/标签/按钮，避免与 issueAddKeyword 叠加导致「多一个框」。
            function syncIssueKeywordFromDOM() {
                var c = document.getElementById('issue-keywordContainer');
                if (!c) return;
                var rows = c.querySelectorAll('.keyword-row');
                keywordNum = 0;
                rows.forEach(function (item) {
                    keywordNum++;
                    item.id = 'issue-kw_' + keywordNum;
                    var label = item.querySelector('label');
                    if (label) label.textContent = '关键词' + keywordNum;
                    var input = item.querySelector('input');
                    if (input) { input.id = 'issue-input_' + keywordNum; input.placeholder = '输入关键词' + keywordNum; input.setAttribute('onkeypress', 'issueHandleKeyPress(event,' + keywordNum + ')'); }
                    var btn = item.querySelector('.btn-remove');
                    if (btn) {
                        if (keywordNum === 1) btn.remove();
                        else btn.setAttribute('onclick', 'issueRemoveKeyword(' + keywordNum + ')');
                    }
                });
                issueUpdateAddBtn();
            }
            // 折叠屏恢复完成后，由 page-state 派发此事件，重新同步关键词计数
            window.addEventListener('pageSnapshotRestored', function () { syncIssueKeywordFromDOM(); });

            window.issueRemoveKeyword = function(n) {
                const el = document.getElementById('issue-kw_' + n);
                if (el) el.remove();
                const items = document.querySelectorAll('#issue-keywordContainer .keyword-row');
                keywordNum = 0;
                items.forEach((item) => {
                    keywordNum++;
                    item.id = 'issue-kw_' + keywordNum;
                    item.querySelector('label').textContent = '关键词' + keywordNum;
                    const input = item.querySelector('input');
                    input.id = 'issue-input_' + keywordNum;
                    input.placeholder = '输入关键词' + keywordNum;
                    input.setAttribute('onkeypress', 'issueHandleKeyPress(event,' + keywordNum + ')');
                    const btn = item.querySelector('.btn-remove');
                    if (btn) {
                        if (keywordNum === 1) btn.remove();
                        else btn.setAttribute('onclick', 'issueRemoveKeyword(' + keywordNum + ')');
                    }
                });
                issueUpdateAddBtn();
            };

            function issueUpdateAddBtn() {
                const btn = document.getElementById('issue-btnAdd');
                if (keywordNum >= MAX_KEYWORDS) {
                    btn.disabled = true;
                    btn.textContent = '已达到最大关键词数量(4个)';
                } else {
                    btn.disabled = false;
                    btn.textContent = '+ 添加关键词 (还可添加' + (MAX_KEYWORDS - keywordNum) + '个)';
                }
            }

            window.issueHandleKeyPress = function(event, currentIndex) {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    if (currentIndex < MAX_KEYWORDS && currentIndex === keywordNum) issueAddKeyword();
                    else if (currentIndex < keywordNum) document.getElementById('issue-input_' + (currentIndex + 1)).focus();
                    else issueDoSearch();
                }
            };

            // 统一复位搜索态：清空数据 / 清空搜索时若不同步这些全局量，
            // 翻页、「低匹配度」开关等入口仍会从 allFilteredResults 重新渲染出已删除的记录，
            // 且统计条数/总页数显示的都是失效数据。
            function resetSearchState() {
                _searchSeq++;               // 作废仍在途的搜索回调
                allFilteredResults = [];
                currentResults = [];
                currentKeywords = [];
                currentPage = 1;
                totalPages = 1;
                showLowMatch = false;
            }

            window.issueClearSearch = function() {
                document.getElementById('issue-keywordContainer').innerHTML = '';
                keywordNum = 0;
                issueAddKeyword();
                document.getElementById('issue-results').innerHTML = '';
                document.getElementById('issue-lowMatchResults').innerHTML = '';
                document.getElementById('issue-statsBar').style.display = 'none';
                resetSearchState();
                var catSelect = document.getElementById('issue-categorySelect');
                if (catSelect) catSelect.value = '';
            };

            function getXingzhi(item) {
                if (item['性质'] !== undefined && item['性质'] !== null && item['性质'] !== '') return String(item['性质']).trim();
                const fields = ['xingzhi', '问题库性质', '等级', '级别', 'level', '类型', '分类'];
                for (let field of fields) {
                    if (item[field] !== undefined && item[field] !== null && item[field] !== '') return String(item[field]).trim();
                }
                return '空白';
            }

            // 判断某条记录是否"字面包含"关键词（精确匹配，非模糊）。
            // 用于「精确优先 + 模糊兜底」排序与"模糊匹配"角标：搜"微机联锁"时，
            // 字面含"微机联锁"的为精确命中，仅含"计算机联锁"的为模糊命中。
            function issueItemContainsKeyword(item, kw) {
                if (!kw) return false;
                var kwl = String(kw).toLowerCase();
                var parts = [];
                if (searchFields.indexOf('性质') !== -1) parts.push(getXingzhi(item));
                if (searchFields.indexOf('category') !== -1) parts.push(item.category || '');
                if (searchFields.indexOf('content') !== -1) parts.push(item.content || '');
                if (searchFields.indexOf('regulation') !== -1) parts.push(item.regulation || '');
                if (searchFields.indexOf('unit') !== -1) parts.push(item.unit || '');
                if (searchFields.indexOf('checkDept') !== -1) parts.push(item.checkDept || '');
                return parts.join(' ').toLowerCase().indexOf(kwl) !== -1;
            }

            // 按 Fuse 返回的匹配区间（indices 基于原始字符串）高亮"实际命中片段"；
            // 未命中片段仍做 HTML 转义，避免 XSS 且索引不错位。合并重叠/相邻区间。
            function issueHighlightByIndices(rawText, indices) {
                if (!rawText) return '';
                if (!indices || !indices.length) return escapeHtml(rawText);
                var sorted = indices.slice().sort(function(a, b) { return a[0] - b[0]; });
                var merged = [];
                sorted.forEach(function(iv) {
                    if (merged.length && iv[0] <= merged[merged.length - 1][1] + 1) {
                        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], iv[1]);
                    } else {
                        merged.push([iv[0], iv[1]]);
                    }
                });
                var html = '', last = 0;
                merged.forEach(function(iv) {
                    html += escapeHtml(rawText.slice(last, iv[0]));
                    html += '<span class="highlight">' + escapeHtml(rawText.slice(iv[0], iv[1] + 1)) + '</span>';
                    last = iv[1] + 1;
                });
                html += escapeHtml(rawText.slice(last));
                return html;
            }

            // ========== Fuse.js 模糊搜索引擎 ==========
            // 替代原来的 O(n) 线性 includes() 扫描
            // 支持模糊匹配、加权评分、容错输入
            var _fuseInstance = null;   // Fuse 实例缓存
            var _fuseDataRef = null;    // 建索引时使用的数据集引用（必须是引用而非条数：
                                        // 按专业过滤后条数可能相同但内容完全不同，用条数做键会
                                        // 复用上一批数据的索引，导致结果错乱且 indexOf 恒为 -1）

            /**
             * 获取/创建 Fuse 实例（懒初始化 + 缓存）
             * @param {Array} data - 检查信息数据数组
             * @returns {Object|null} Fuse 实例，不可用时返回 null
             */
            function getFuseInstance(data) {
                if (typeof Fuse === 'undefined') return null;
                if (_fuseInstance && _fuseDataRef === data) return _fuseInstance;

                try {
                    _fuseInstance = new Fuse(data, {
                        keys: [
                            { name: '性质', weight: 0.3 },
                            { name: 'category', weight: 0.2 },
                            { name: 'content', weight: 0.3 },
                            { name: 'regulation', weight: 0.1 },
                            { name: 'unit', weight: 0.1 },
                            { name: 'checkDept', weight: 0.1 }
                        ],
                        threshold: 0.35,           // 低阈值=更宽松的模糊匹配（适合中文）
                        includeScore: true,
                        includeMatches: true,
                        minMatchCharLength: 1,     // 最少匹配字符数
                        useExtendedSearch: true,   // 支持高级查询语法
                        ignoreLocation: true,      // 忽略词位置（短文本场景更适合）
                        findAllMatches: true       // 找所有匹配项而非仅最佳匹配
                    });
                    _fuseDataRef = data;
                    console.log('[search] Fuse.js 索引已创建 (' + data.length + ' 条)');
                    return _fuseInstance;
                } catch(e) {
                    console.warn('[search] Fuse.js 初始化失败:', e.message);
                    return null;
                }
            }

            /**
             * 使用 Fuse.js 执行模糊搜索（多关键词 OR 合并）
             * @param {Array} data - 数据集
             * @param {string[]} keywords - 关键词数组
             * @returns {{ results: Array, method: string }}
             */
            function fuseSearch(data, keywords) {
                var fuse = getFuseInstance(data);
                if (!fuse) return null; // 信号给调用方使用 fallback

                var resultMap = {};  // { itemIndex: { item, scores: [], maxScore, matchIndices: {字段: [[s,e],...]} } }
                // 【2026-12-16 性能】一次建索引映射，替代每个命中都做 data.indexOf(hit.item)（O(n²)）。
                //   Fuse 6 的 hit.refIndex 可直接用，但先校验它指向的仍是同一对象，避免索引与数据错位。
                var _idxMap = new Map();
                for (var _di = 0; _di < data.length; _di++) _idxMap.set(data[_di], _di);

                keywords.forEach(function(kw) {
                    if (!kw || kw.trim().length === 0) return;
                    try {
                        var hits = fuse.search(kw.trim());
                        hits.forEach(function(hit) {
                            var idx = (typeof hit.refIndex === 'number' && data[hit.refIndex] === hit.item)
                                ? hit.refIndex : _idxMap.get(hit.item);
                            if (idx === undefined || idx === -1) return;
                            if (!resultMap[idx]) {
                                resultMap[idx] = { item: hit.item, scores: [], maxScore: 0, matchIndices: {} };
                            }
                            // Fuse score: 0=完美匹配, 1=不匹配 → 转换为正分
                            var scorePercent = Math.round((1 - (hit.score || 0)) * 100);
                            resultMap[idx].scores.push(scorePercent);
                            if (scorePercent > resultMap[idx].maxScore) {
                                resultMap[idx].maxScore = scorePercent;
                            }
                            // 收集 Fuse 真实命中区间（按字段聚合，用于高亮"实际匹配到的片段"而非仅字面关键词）
                            if (hit.matches && hit.matches.length) {
                                hit.matches.forEach(function(m) {
                                    if (!m || !m.indices || !m.indices.length) return;
                                    var mk = m.key || '';
                                    if (!resultMap[idx].matchIndices[mk]) resultMap[idx].matchIndices[mk] = [];
                                    m.indices.forEach(function(iv) {
                                        resultMap[idx].matchIndices[mk].push([iv[0], iv[1]]);
                                    });
                                });
                            }
                        });
                    } catch(e) {
                        console.warn('[search] 关键词 "' + kw + '" 搜索出错:', e.message);
                    }
                });

                // 转换为数组并计算综合匹配率
                var results = [];
                Object.keys(resultMap).forEach(function(idx) {
                    var entry = resultMap[idx];
                    var matchedCount = entry.scores.length;
                    var avgScore = entry.scores.reduce(function(a, b) { return a + b; }, 0) / matchedCount;
                    var matchRate = Math.round((matchedCount / keywords.length) * 100);
                    // 精确命中数：字面包含关键词的个数（用于精确优先排序与"模糊匹配"角标）
                    var exactCount = 0;
                    keywords.forEach(function(kw) {
                        if (kw && kw.trim().length && issueItemContainsKeyword(entry.item, kw)) exactCount++;
                    });
                    if (exactCount > matchedCount) exactCount = matchedCount;

                    results.push({
                        ...entry.item,
                        matchCount: matchedCount,
                        totalKw: keywords.length,
                        matchRate: matchRate,
                        fuseScore: Math.round(avgScore),
                        xingzhi: getXingzhi(entry.item),
                        exactCount: exactCount,
                        matchIndices: entry.matchIndices || {}
                    });
                });

                // 排序：精确命中（字面包含）优先 → 匹配率高在前 → 时间倒序（最近在前）→ Fuse 评分
                results.sort(function(a, b) {
                    if (b.exactCount !== a.exactCount) return b.exactCount - a.exactCount;
                    if (b.matchRate !== a.matchRate) return b.matchRate - a.matchRate;
                    var ta = new Date(a.datetime || 0).getTime();
                    var tb = new Date(b.datetime || 0).getTime();
                    if (tb !== ta) return tb - ta;
                    return (b.fuseScore || 0) - (a.fuseScore || 0);
                });

                return { results: results, method: 'fuse' };
            }

            // 搜索请求序号：函数内有两个 await + 一个 setTimeout，期间会让出主线程。
            // 连续搜索时旧回调可能后到并覆盖新结果（统计条数、分页、高亮全是旧的），
            // 用序号丢弃过期回调。
            var _searchSeq = 0;
            var LIB_FUSE_ISSUE = 'src/js/vendor/fuse.min.js';
            var LIB_XLSX_ISSUE = 'src/js/vendor/xlsx.full.min.js';

            window.issueDoSearch = async function() {
                var seq = ++_searchSeq;
                // 关键：这里绝不能让异常外泄。fuse.js 走 CDN，离线/弱网必然失败，
                // 原来直接 `await loadScript(...)` 会把整个 issueDoSearch 打成 rejected，
                // 导致下面第 530 行写好的「线性扫描 fallback」永远走不到 ——
                // 离线时搜索 100% 不可用，且界面卡在「正在搜索...」。
                // 用 requireLib（silent）+ 后续 fuseSearch 返回 null 自动降级即可。
                await window.requireLib('src/js/vendor/fuse.min.js', { silent: true });
                if (seq !== _searchSeq) return; // 已发起更新的搜索，本次直接作废
                if (window.perfMonitor) perfMonitor.start('search_issue');
                const keywords = [];
                for (let i = 1; i <= keywordNum; i++) {
                    const val = document.getElementById('issue-input_' + i)?.value.trim();
                    if (val) keywords.push(val);
                }
                if (keywords.length === 0) { alert('请输入至少一个关键词'); return; }

                document.getElementById('issue-results').innerHTML = '<div class="loading"><div class="spinner"></div><p>正在搜索...</p></div>';
                var data = dataCache.length > 0 ? dataCache : await loadData();

                // 按选中专业过滤（从单位名称匹配）
                var tradeFilter = document.getElementById('issue-categorySelect')?.value || '';
                if (tradeFilter) {
                    data = data.filter(function(d) { return extractTradeFromUnit(d.unit) === tradeFilter; });
                }

                setTimeout(() => {
                    if (seq !== _searchSeq) return; // 过期结果，禁止覆盖新搜索
                    // ===== 优先使用 Fuse.js 模糊搜索 =====
                    var fuseResult = fuseSearch(data, keywords);

                    if (fuseResult && fuseResult.results) {
                        // Fuse.js 搜索成功
                        results = fuseResult.results;
                        console.log('[search] Fuse.js 模糊搜索: ' + results.length + ' 条结果');
                    } else {
                        // Fallback: 原有线性 includes() 扫描
                        results = [];
                        data.forEach(item => {
                            const xingzhi = getXingzhi(item);
                            let text = '';
                            if (searchFields.includes('性质')) text += xingzhi + ' ';
                            if (searchFields.includes('category')) text += (item.category || '') + ' ';
                            if (searchFields.includes('content')) text += (item.content || '') + ' ';
                            if (item.regulation) text += (item.regulation || '') + ' ';
                            // 离线降级路径的字段集必须与 Fuse keys / issueItemContainsKeyword 一致，
                            // 否则按单位检索（如「兰州电务段」）会出现联网有结果、断网无结果。
                            if (searchFields.includes('unit')) text += (item.unit || '') + ' ';
                            if (searchFields.includes('checkDept')) text += (item.checkDept || '') + ' ';
                            text = text.toLowerCase();

                            let match = 0;
                            keywords.forEach(k => {
                                if (text.includes(k.toLowerCase())) match++;
                            });

                            let matched = (searchMode === 'AND') ? (match === keywords.length) : (match > 0);
                            if (matched) {
                                const matchRate = Math.round((match / keywords.length) * 100);
                                // fallback 仅做字面 includes 扫描，全部为精确命中
                                results.push({ ...item, matchCount: match, totalKw: keywords.length, matchRate: matchRate, xingzhi: xingzhi, exactCount: match, matchIndices: {} });
                            }
                        });

                        results.sort((a, b) => {
                            // 完全命中优先，其次匹配率；同匹配率内按时间倒序（最近在前）
                            if (b.matchRate !== a.matchRate) return b.matchRate - a.matchRate;
                            var ta = new Date(a.datetime || 0).getTime();
                            var tb = new Date(b.datetime || 0).getTime();
                            if (tb !== ta) return tb - ta;
                            return 0;
                        });
                    }

                    allFilteredResults = results;
                    issueApplyFeedbackSort(results); // 应用相关性反馈排序（👍置顶/👎沉底）
                    currentKeywords = keywords;
                    const highMatch = results.filter(r => r.matchRate >= MATCH_THRESHOLD);
                    const lowMatch = results.filter(r => r.matchRate < MATCH_THRESHOLD);
                    totalPages = Math.ceil(highMatch.length / pageSize) || 1;
                    currentPage = 1;
                    issueDisplayResults(highMatch, lowMatch, keywords);
                    if (window.perfMonitor) perfMonitor.end('search_issue', { resultCount: results.length });
                }, 50);
            };

            function issueDisplayResults(highMatch, lowMatch, keywords) {
                const container = document.getElementById('issue-results');
                const stats = document.getElementById('issue-statsBar');
                const lowContainer = document.getElementById('issue-lowMatchResults');

                const start = (currentPage - 1) * pageSize;
                const paginatedHigh = highMatch.slice(start, start + pageSize);

                stats.style.display = 'flex';
                document.getElementById('issue-highMatchCount').textContent = highMatch.length;
                const lowMatchInfo = document.getElementById('issue-lowMatchInfo');
                const toggleBtn = document.getElementById('issue-toggleLowMatchBtn');
                if (lowMatch.length > 0) {
                    lowMatchInfo.style.display = 'inline';
                    document.getElementById('issue-lowMatchCount').textContent = lowMatch.length;
                    toggleBtn.style.display = 'inline-block';
                    toggleBtn.textContent = showLowMatch ? '🔼 隐藏低匹配' : '👁️ 显示低匹配';
                } else {
                    lowMatchInfo.style.display = 'none';
                    toggleBtn.style.display = 'none';
                }

                if (paginatedHigh.length === 0) {
                    container.innerHTML = '<div class="empty-state"><div class="empty-state-icon">🔍</div><p>未找到高匹配度结果（≥' + MATCH_THRESHOLD + '%）</p></div>';
                } else {
                    let html = '<div class="result-list">' + paginatedHigh.map(item => issueCreateResultCard(item, keywords)).join('') + '</div>';
                    html += `<div class="pagination" style="margin-top:16px; display:flex; gap:12px; justify-content:center; align-items:center;">
                        <button class="btn btn-secondary" ${currentPage === 1 ? 'disabled' : ''} onclick="changeIssuePage(${currentPage - 1})">上一页</button>
                        <span>第 ${currentPage} 页 / 共 ${totalPages} 页</span>
                        <button class="btn btn-secondary" ${currentPage === totalPages ? 'disabled' : ''} onclick="changeIssuePage(${currentPage + 1})">下一页</button>
                    </div>`;
                    container.innerHTML = html;
                }

                if (showLowMatch && lowMatch.length > 0) {
                    lowContainer.style.display = 'block';
                    lowContainer.innerHTML = '<div class="low-match-section"><div class="low-match-header"><span class="low-match-title">📝 低匹配度结果（<' + MATCH_THRESHOLD + '%匹配，' + lowMatch.length + '条）</span></div><div class="result-list">' + lowMatch.map(item => issueCreateResultCard(item, keywords)).join('') + '</div></div>';
                } else {
                    lowContainer.style.display = 'none';
                    lowContainer.innerHTML = '';
                }
            }

            function issueCreateResultCard(item, keywords) {
                let xingzhi = item.xingzhi || getXingzhi(item), levelClass = 'level-kongbai', xingzhiClass = 'tag-xz-kongbai', xz = String(xingzhi).trim();
                if (xz === 'A类' || xz.includes('A')) { levelClass = 'level-a'; xingzhiClass = 'tag-xz-a'; }
                else if (xz === 'B类' || xz.includes('B')) { levelClass = 'level-b'; xingzhiClass = 'tag-xz-b'; }
                else if (xz === 'C类' || xz.includes('C')) { levelClass = 'level-c'; xingzhiClass = 'tag-xz-c'; }
                else if (xz === '红线' || xz.includes('红线')) { levelClass = 'level-hongxian'; xingzhiClass = 'tag-xz-hongxian'; }
                else if (xz === '空白' || xz === '' || xz.includes('空白')) { levelClass = 'level-kongbai'; xingzhiClass = 'tag-xz-kongbai'; xingzhi = '空白'; }
                else { levelClass = 'level-kongbai'; xingzhiClass = 'tag-xz-kongbai'; }
                // 高亮策略：有 Fuse 真实命中区间时按区间高亮（模糊命中的"计算机联锁"也能标出实际匹配片段）；
                // 否则（fallback / 精确包含）回退到字面关键词正则高亮。均先做 HTML 转义。
                var _ci = (item.matchIndices && item.matchIndices.content && item.matchIndices.content.length) ? item.matchIndices.content : null;
                let content = _ci
                    ? issueHighlightByIndices(item.content || '', _ci)
                    : (function() {
                        let t = escapeHtml(item.content || '');
                        keywords.forEach(k => {
                            const reg = new RegExp('(' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
                            t = t.replace(reg, '<span class="highlight">$1</span>');
                        });
                        return t;
                    })();
                // 规章依据单独展示（同样优先用真实命中区间高亮，回退到字面关键词）
                var regulationHtml = '';
                if (item.regulation) {
                    var _ri = (item.matchIndices && item.matchIndices.regulation && item.matchIndices.regulation.length) ? item.matchIndices.regulation : null;
                    var regText = _ri
                        ? issueHighlightByIndices(item.regulation, _ri)
                        : (function() {
                            let t = item.regulation.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
                            keywords.forEach(function(k){
                                var re = new RegExp('(' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
                                t = t.replace(re, '<span class="highlight">$1</span>');
                            });
                            return t;
                        })();
                    regulationHtml = '<div style="margin-top:8px;padding:8px;background:#f8fafc;border-left:3px solid #3b82f6;font-size:0.85rem;border-radius:0 4px 4px 0;"><strong>📜 规章依据：</strong>' + regText + '</div>';
                }
                // 长文本折叠 + 相关性反馈（👍/👎）
                const isLong = content.length > 120;
                const fb = issueGetFeedback(item);
                // 模糊匹配角标：存在非字面精确命中的关键词时提示（如搜"微机联锁"模糊命中"计算机联锁"）
                const _exactN = (item.exactCount !== undefined) ? item.exactCount : (item.matchCount || 0);
                const fuzzyBadge = (_exactN < (item.matchCount || 0))
                    ? ' <span style="background:#f59e0b;color:#fff;border-radius:6px;padding:1px 6px;font-size:0.7rem;font-weight:600;margin-left:4px;" title="部分关键词为模糊匹配（近义/近似字符），非字面精确命中">模糊匹配</span>'
                    : '';
                return '<div class="result-card ' + levelClass + '" data-raw-content="' + encodeURIComponent(item.content||'') + '" data-raw-regulation="' + encodeURIComponent(item.regulation||'') + '"><div class="match-badge">' + item.matchCount + '/' + item.totalKw + ' 匹配 ' + item.matchRate + '%' + fuzzyBadge + '</div><div class="result-header"><span class="tag tag-xingzhi ' + xingzhiClass + '">' + escapeHtml(xingzhi) + '</span><span class="tag tag-category">' + escapeHtml(item.category || '待分类') + '</span><span class="tag tag-time">📅 ' + escapeHtml(item.datetime || '无日期') + '</span>' + (item.unit ? '<span class="tag tag-unit">🏢 ' + escapeHtml(String(item.unit)) + '</span>' : '') + (item.checkDept ? '<span class="tag tag-checkdept" title="检查部门（一级~二级；逗号前后为并列二级单位）">🏷 检查部门：' + escapeHtml(String(item.checkDept)) + '</span>' : '') + '</div><div class="result-content"><div class="result-content-header"><button class="btn-copy" onclick="issueCopyContent(this)">📋 复制</button><button class="btn-copy" onclick="addIssueToDiaryFromCard(this)" style="background:#3b82f6;margin-left:6px;">📝 记入日志</button><span style="margin-left:auto;display:flex;gap:4px;"><button class="btn-copy ' + (fb === 'good' ? 'fb-good' : '') + '" title="相关/准确" onclick="issueMarkRelevance(this,\'good\')">👍</button><button class="btn-copy ' + (fb === 'bad' ? 'fb-bad' : '') + '" title="不相关/不准" onclick="issueMarkRelevance(this,\'bad\')">👎</button></span></div><div class="result-text" ' + (isLong ? 'style="max-height:4.8em;overflow:hidden;"' : '') + ' data-content="' + encodeURIComponent(content) + '">' + content + '</div>' + (isLong ? '<button class="btn-link" style="background:none;border:none;color:var(--accent);cursor:pointer;font-size:0.8rem;padding:4px 0;" onclick="issueToggleExpand(this)">展开全文 ▼</button>' : '') + regulationHtml + '</div></div>';
            }

            window.issueCopyContent = function(btn) {
                const contentDiv = btn.closest('.result-content').querySelector('.result-text'), encodedContent = contentDiv.getAttribute('data-content'), htmlContent = decodeURIComponent(encodedContent), tempDiv = document.createElement('div');
                tempDiv.innerHTML = htmlContent; const plainText = tempDiv.textContent || tempDiv.innerText || '';
                navigator.clipboard.writeText(plainText).then(() => {
                    btn.classList.add('copied'); btn.textContent = '✅ 已复制';
                    setTimeout(() => { btn.classList.remove('copied'); btn.textContent = '📋 复制'; }, 2000);
                }).catch(() => {
                    const textarea = document.createElement('textarea'); textarea.value = plainText; textarea.style.position = 'fixed'; textarea.style.opacity = '0'; document.body.appendChild(textarea); textarea.select();
                    try { document.execCommand('copy'); btn.classList.add('copied'); btn.textContent = '✅ 已复制'; setTimeout(() => { btn.classList.remove('copied'); btn.textContent = '📋 复制'; }, 2000); } catch (e) { alert('复制失败'); }
                    document.body.removeChild(textarea);
                });
            };
            // 从检查信息结果卡记入工作日志
            window.addIssueToDiaryFromCard = function(btn) {
                const card = btn.closest('.result-card');
                if (!card) return;
                const content = decodeURIComponent(card.dataset.rawContent || '');
                const regulation = decodeURIComponent(card.dataset.rawRegulation || '');
                if (!content.trim()) return;
                if (window.addIssueToDiary) {
                    window.addIssueToDiary(content, regulation);
                    btn.textContent = '✅ 已记入';
                    btn.disabled = true;
                    setTimeout(function() { btn.textContent = '📝 记入日志'; btn.disabled = false; }, 2000);
                } else {
                    alert('工作日志模块未加载');
                }
            };

            window.issueToggleLowMatch = function() { showLowMatch = !showLowMatch; if (allFilteredResults.length > 0) { const high = allFilteredResults.filter(r => r.matchRate >= MATCH_THRESHOLD); const low = allFilteredResults.filter(r => r.matchRate < MATCH_THRESHOLD); issueDisplayResults(high, low, currentKeywords); } };
            window.changeIssuePage = function(page) {
                if (page < 1 || page > totalPages) return;
                currentPage = page;
                const high = allFilteredResults.filter(r => r.matchRate >= MATCH_THRESHOLD);
                const low = allFilteredResults.filter(r => r.matchRate < MATCH_THRESHOLD);
                issueDisplayResults(high, low, currentKeywords);
            };

            window.issueImportFile = function() { document.getElementById('issue-fileInput').click(); };
            // 统一导入入口：根据文件后缀分派 Excel 或 JSON
            window.issueHandleFile = async function(e) {
                const file = e.target.files[0]; if (!file) return;
                const name = file.name.toLowerCase();
                if (name.endsWith('.json')) {
                    await issueHandleJSON(file);
                } else {
                    await issueHandleExcel({ target: { files: [file] } });
                }
                e.target.value = '';
            };
            // JSON 导入
            async function issueHandleJSON(file) {
                window.showProgress(10, '正在解析 JSON 文件…');
                try {
                    const text = await file.text();
                    const imported = JSON.parse(text);
                    if (!Array.isArray(imported)) throw new Error('JSON 数据必须是数组');
                    if (imported.length === 0) throw new Error('JSON 文件无有效数据');
                    // 规范化字段（兼容不同命名）—— 6列标准: 性质 | 时间 | 类别 | 问题描述 | 规章依据 | 单位
                    // 【2026-12-16 修复】必须给新记录预分配稳定 id（原实现不带 id，IndexedDB 自增后内存里仍无 id，
                    //   刷新前后 id 变化 ⇒ 风险覆盖/整改状态按 issueKey('i'+id) 关联全部失联）。
                    //   与 Excel 导入同口径：取「当前最大 id 与当前时间」的较大者作起点，逐条递增。
                    var _jBaseId = Date.now(), _jMaxId = 0;
                    dataCache.forEach(function (x) { var n = Number(x && x.id); if (isFinite(n) && n > _jMaxId) _jMaxId = n; });
                    if (_jMaxId + 1 > _jBaseId) _jBaseId = _jMaxId + 1;
                    const normalized = imported.map(function(item, _jIdx){
                        var norm = {
                            id: (item.id !== undefined && item.id !== null && item.id !== '') ? item.id : (_jBaseId + _jIdx),
                            '性质': item['性质'] || item.xingzhi || item['问题库性质'] || item['等级'] || item['级别'] || item.level || '',
                            datetime: item.datetime || item['时间'] || item['日期'] || item.date || new Date().toLocaleString('zh-CN'),
                            category: item.category || item['类别'] || item['专业'] || item['项目'] || '待分类',
                            content: item.content || item['问题描述'] || item['问题'] || item['描述'] || '',
                            regulation: item.regulation || item['规章依据'] || item['违反规章'] || item['法规依据'] || item['条款'] || '',
                            unit: item.unit || item['单位'] || item['责任单位'] || item.danwei || item['部门'] || item.department || '',
                            checkDept: item.checkDept || item['检查部门'] || item['检查单位'] || item.check_dept || item.checkDepartment || ''
                        };
                        // 如果 regulation 为空，尝试从 content 中提取完整引用句子
                        if (!norm.regulation && norm.content) {
                            norm.regulation = extractFullViolationSentence(norm.content);
                        }
                        return norm;
                    });
                    const existingCount = dataCache.length;
                    let finalData = normalized;
                    if (existingCount > 0) {
                        // 【2026-09-21】原为 confirm("确定=覆盖 / 取消=追加")："取消"居然是一次**写入**，
                        //   与直觉相反且没有真正的取消；改为三按钮弹窗（追加去重 / 覆盖 / 取消）。
                        // 【2026-10-08 手机端用户报「进度条遮挡追加/覆盖框的确认按钮」】弹确认框前
                        //   **必须先收起进度条**：进度条是 fixed 在右下角、宽度 280px，手机上正好压住
                        //   本弹窗右下角的按钮（层级见 index.html 的 z-index 说明）。确认后再恢复进度反馈。
                        window.hideProgress();
                        const _act = await window.showChoiceModal({
                            title: '导入检查信息（JSON）',
                            body: '当前已有 ' + existingCount + ' 条记录，本次解析 ' + normalized.length + ' 条。请选择处理方式：',
                            actions: [
                                { label: '追加（同一天+单位+问题 去重）', value: 'append', primary: true },
                                { label: '覆盖现有', value: 'overwrite', danger: true },
                                { label: '取消', value: 'cancel' }
                            ]
                        });
                        if (_act === 'cancel' || _act == null) { return; }   // 真正取消：不写库（进度条已在弹窗前收起）
                        window.showProgress(60, '正在保存到数据库…');        // 用户已选择 ⇒ 恢复进度反馈
                        if (_act === 'append') finalData = issueDedupMerge(dataCache, normalized);
                    }
                    // 差量写入：只写新增/有变化的记录（同一份数据重复导入 → 0 次写入，不再整库重写）
                    await saveData(finalData, { delta: true }); await updateStorage();
                    window.finishProgress('✅ 成功导入 ' + imported.length + ' 条检查记录');
                    try { if (typeof window.updateDataManagementStats === 'function') window.updateDataManagementStats(); } catch (e) {}
                } catch (err) { window.hideProgress(); if (window.showToast) window.showToast('JSON 导入失败：' + err.message, true, 9000); else alert('JSON导入失败: ' + err.message); }
            }
            window.issueHandleExcel = async function(e) {
                const file = e.target.files[0]; if (!file) return;
                window.showProgress(5, '正在解析 Excel 文件…');
                // 先取文件再加载库；失败时收起进度条并复位 input（原来会卡在 5% 且无法重试）
                if (!(await window.requireLib(LIB_XLSX_ISSUE, { feature: 'Excel 导入' }))) {
                    window.hideProgress();
                    try { e.target.value = ''; } catch (e2) {}
                    return;
                }
                openModal('issue-importModal');
                try {
                    // 【2026-09-21】CSV 走"文本 → XLSX.read(text)"：Excel「另存为 CSV」默认 **GBK**，
                    //   直接喂 arrayBuffer 会让中文静默乱码；文本读取复用自动择码（UTF-8/GBK）。
                    let workbook;
                    if (/\.csv$/i.test(file.name)) {
                        const _csvText = (typeof window.dsReadTextFileAutoEnc === 'function') ? await window.dsReadTextFileAutoEnc(file) : await file.text();
                        workbook = XLSX.read(_csvText, { type: 'string' });
                    } else {
                        // 【2026-09-21 真数据实测】33.7MB 的 .xlsx（43585 行 × 7 列）导入耗时 **312s**、
                        //   峰值堆 **1407MB**（xlsx 解析要把 XML/ZIP 展开成几十万单元格对象，内存放大 10~30 倍），
                        //   手机端基本必然 OOM。同一份数据走 CSV 只要数秒（实测 3000 行 782ms，线性外推 4 万行 ≈ 10s）。
                        //   因此大文件先让用户做选择，而不是让界面无声地卡几分钟。
                        if (file.size > 6 * 1024 * 1024) {
                            const _big = await window.showChoiceModal({
                                title: 'Excel 文件较大（' + (file.size / 1048576).toFixed(1) + ' MB）',
                                body: '实测这种体量的 .xlsx 导入需要 1~3 分钟（其中绝大部分是"把整库重写进本地库"），\n'
                                    + '手机端还可能因内存不足失败。改用 CSV 能省掉 Excel 解析与内存膨胀这一大块，\n'
                                    + '中文编码会自动识别（UTF-8/GBK 都不会乱码）；若数据量本身就很大，写库仍需一些时间。',
                                actions: [
                                    { label: '改用 CSV（推荐）', value: 'csv', primary: true },
                                    { label: '仍然导入这个 Excel', value: 'go' },
                                    { label: '取消', value: 'cancel' }
                                ]
                            });
                            if (_big === 'cancel' || _big == null) { closeModal('issue-importModal'); window.hideProgress(); e.target.value = ''; return; }
                            if (_big === 'csv') {
                                if (window.showToast) window.showToast('请先在 Excel 里把该文件「另存为 CSV」再导入', false, 9000); else alert('请先另存为 CSV 再导入');
                                closeModal('issue-importModal'); window.hideProgress(); e.target.value = '';
                                return;
                            }
                            window.showProgress(20, '正在解析大 Excel（可能需要 1~3 分钟）…');
                        }
                        const data = await file.arrayBuffer();
                        // 【2026-09-21】dense:true —— 稀疏对象/数组表示改为"数组的数组"：大表内存占用明显下降
                        //   （实测 20000 行 × 6 列：读取 407ms → 373ms，行数完全一致；本文件只用 sheet_to_json 消费，安全）
                        workbook = XLSX.read(data, { type: 'array', dense: true });
                    }
                    const firstSheet = workbook.Sheets[workbook.SheetNames[0]], jsonData = XLSX.utils.sheet_to_json(firstSheet, { header: 1 });
                    if (jsonData.length < 2) throw new Error('Excel文件数据不足');
                    const headers = jsonData[0].map(h => String(h).trim());
                    const findCol = (names, skipIdx) => { for (let i = 0; i < headers.length; i++) { if (skipIdx && skipIdx.indexOf(i) >= 0) continue; const header = headers[i].toLowerCase().replace(/\s/g, ''); for (let name of names) { if (header === name.toLowerCase() || header.includes(name.toLowerCase())) return i; } } return -1; };
                    // 【2026-12-17】新增「检查部门」列：与责任部门（单位）同格式，`一级~二级`、逗号并列二级单位；
                    //   先识别检查部门，再让单位列跳过该列（否则表头「检查部门」会被单位列的「部门」别名误认）。
                    const checkDeptCol = findCol(['检查部门', '检查单位', 'checkdept', 'checkdepartment']);
                    const cols = {
                        xingzhi: findCol(['性质', '问题库性质', '等级', '级别', 'level']),
                        datetime: findCol(['时间', '日期', 'datetime', 'date']),
                        category: findCol(['类别', '专业', 'category', '项目']),
                        content: findCol(['问题描述', '内容', '描述', 'content', '问题']),
                        regulation: findCol(['规章依据', '违反规章', '法规依据', '条款', 'regulation']),
                        unit: findCol(['单位', '责任单位', '单位名称', 'unit', '部门', 'department'], checkDeptCol >= 0 ? [checkDeptCol] : []),
                        checkDept: checkDeptCol
                    };
                    if (cols.content === -1) throw new Error('未找到"内容"列');
                    const newData = []; let skipCount = 0;
                    for (let i = 1; i < jsonData.length; i++) {
                        const row = jsonData[i]; if (!row || row.length === 0) { skipCount++; continue; }
                        const content = cols.content !== -1 ? String(row[cols.content] || '').trim() : ''; if (!content) { skipCount++; continue; }
                        let xz = '空白'; if (cols.xingzhi !== -1 && row[cols.xingzhi] !== undefined && row[cols.xingzhi] !== null) { xz = String(row[cols.xingzhi]).trim(); if (xz === '') xz = '空白'; }
                        // 先取 Excel 中的 regulation 列
                        let regulation = cols.regulation !== -1 ? String(row[cols.regulation] || '').trim() : '';
                        // 如果 regulation 为空，尝试从 content 中提取完整引用句子
                        if (!regulation && content) {
                            regulation = extractFullViolationSentence(content);
                        }
                        newData.push({
                            id: Date.now() + i,
                            '性质': xz,
                            datetime: cols.datetime !== -1 ? formatExcelDate(row[cols.datetime]) : new Date().toLocaleString('zh-CN'),
                            category: cols.category !== -1 ? String(row[cols.category] || '待分类').trim() : '待分类',
                            content: content,
                            regulation: regulation,
                            unit: cols.unit !== -1 ? String(row[cols.unit] || '').trim() : '',
                            checkDept: cols.checkDept !== -1 ? String(row[cols.checkDept] || '').trim() : ''
                        });
                    }
                    // 【2026-09-21 真数据实测】解析中间产物要在写库前主动释放：
                    //   33.7MB 的 xlsx 展开后是几十万单元格对象，与「已有 4 万条 + 新数组」叠加会把峰值堆顶到
                    //   1.4GB；接着的 IndexedDB 写入在 GC 压力下被拖慢一个数量级
                    //   （实测 5000 行追加导入：解析 0.2s + 映射 1.5s，但 put 循环 11.7s、事务提交共 18.4s）。
                    //   这里把 workbook / jsonData 提前清掉（newData 已建好，不再需要它们）。
                    try { workbook = null; } catch (e) {}
                    try { jsonData.length = 0; } catch (e) {}
                    if (newData.length === 0) throw new Error('未找到有效数据');
                    const existingCount = dataCache.length; let finalData = newData;
                    if (existingCount > 0) {
                        // 【2026-09-21】同 JSON 路径：三按钮替代"确定=覆盖 / 取消=追加"
                        closeModal('issue-importModal');   // 先收起转圈弹窗，避免两层弹窗叠加
                        // 【2026-10-08 手机端用户报「进度条遮挡追加/覆盖框的确认按钮」】弹确认框前先收起进度条
                        //   （它是 fixed 在右下角、宽 280px，手机上正好压住本弹窗右下角的按钮）；
                        //   用户选完后再由下面的 showProgress(70) 恢复进度反馈。
                        window.hideProgress();
                        const _act = await window.showChoiceModal({
                            title: '导入检查信息（Excel）',
                            body: '当前已有 ' + existingCount + ' 条记录，本次解析 ' + newData.length + ' 条。请选择处理方式：',
                            actions: [
                                { label: '追加（同一天+单位+问题 去重）', value: 'append', primary: true },
                                { label: '覆盖现有', value: 'overwrite', danger: true },
                                { label: '取消', value: 'cancel' }
                            ]
                        });
                        if (_act === 'cancel' || _act == null) { e.target.value = ''; return; }   // 真正取消（进度条已在弹窗前收起）
                        if (_act === 'append') finalData = issueDedupMerge(dataCache, newData);
                        openModal('issue-importModal');    // 继续显示"正在保存…"
                    }
                    window.showProgress(70, '正在保存到数据库…');
                    document.getElementById('issue-importStatus').textContent = '正在保存...';
                    // 差量写入：真数据实测整库重写是导入 317s 的绝对瓶颈（48586 次 put 的单事务），
                    // 改差量后"重新导入同一份数据"直接 0 次写入、全新的表也只写变化部分。
                    await saveData(finalData, { delta: true }); await updateStorage(); closeModal('issue-importModal');
                    window.finishProgress('✅ 成功导入 ' + newData.length + ' 条记录');
                    try { if (typeof window.updateDataManagementStats === 'function') window.updateDataManagementStats(); } catch (e) {}
                } catch (err) { closeModal('issue-importModal'); window.hideProgress(); if (window.showToast) window.showToast('导入失败：' + err.message, true, 9000); else alert('导入失败: ' + err.message); }
                e.target.value = '';
            };

            function formatExcelDate(cell) {
                if (!cell) return new Date().toLocaleString('zh-CN');
                if (typeof cell === 'number') { const date = XLSX.SSF.parse_date_code(cell); if (date) return date.y + '-' + String(date.m).padStart(2, '0') + '-' + String(date.d).padStart(2, '0') + ' ' + String(date.H).padStart(2, '0') + ':' + String(date.M).padStart(2, '0'); }
                return String(cell);
            }

            window.issueExportJSON = function() {
                if (dataCache.length === 0) { alert('没有数据可导出'); return; }
                window.showProgress(30, '正在导出检查信息…');
                const exportData = dataCache.map(item => ({
                    '性质': getXingzhi(item),
                    '时间': item.datetime || '',
                    '类别': item.category || '待分类',
                    '问题描述': item.content || '',
                    '规章依据': item.regulation || '',
                    '单位': item.unit || ''
                }));
                window.showProgress(60, '正在打包文件…');
                const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
                window.downloadBlob(blob, '铁路检查信息_' + window.localDateStr() + '_' + dataCache.length + '条.json');
                window.finishProgress('✅ 检查信息导出成功');
            };

            window.issueDownloadTemplate = async function() {
                if (!(await window.requireLib(LIB_XLSX_ISSUE, { feature: '模板下载' }))) return;
                if (typeof XLSX === 'undefined') { alert('XLSX 库未加载，请检查网络连接后重试'); return; }
                const template = [{ '性质': 'A类', '时间': '2025-12-29 17:09', '类别': '消防安全', '问题描述': '示例：A类问题描述...', '规章依据': '《消防法》第XX条', '单位': 'XX站段' }, { '性质': 'B类', '时间': '2025-12-29 16:32', '类别': '规章制度', '问题描述': '示例：B类问题描述...', '规章依据': '《铁路安全管理条例》第XX条', '单位': 'XX站段' }, { '性质': 'C类', '时间': '2025-12-29 10:00', '类别': '设备管理', '问题描述': '示例：C类问题描述...', '单位': 'XX站段' }, { '性质': '红线', '时间': '2025-12-29 09:00', '类别': '安全红线', '问题描述': '示例：红线问题描述...', '规章依据': '《安全红线管理办法》第XX条', '单位': 'XX站段' }, { '性质': '空白', '时间': '2025-12-29 08:00', '类别': '待分类', '问题描述': '示例：空白性质问题描述...', '单位': 'XX站段' }];
                const ws = XLSX.utils.json_to_sheet(template), wb = XLSX.utils.book_new();
                XLSX.utils.book_append_sheet(wb, ws, '导入模板'); ws['!cols'] = [{ wch: 10 }, { wch: 20 }, { wch: 15 }, { wch: 100 }, { wch: 60 }, { wch: 12 }];
                const tplOut = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
                window.downloadBlob(new Blob([tplOut], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), '问题库导入模板.xlsx');
            };

            async function issueLoadDemoData() {
                const demo = [
                    { id: 1, '性质': 'A类', datetime: '2025-12-29 17:09', category: '消防安全', content: '兰州高铁基础设施段动车所信号工区遗漏机械室门口的七氟丙烷消防柜柜门无法打开。', regulation: '《消防法》第16条', unit: '兰州高铁基础设施段' },
                    { id: 2, '性质': 'B类', datetime: '2025-12-29 16:32', category: '规章制度', content: '检查兰州高铁基础设施段注浆施工，4号道口南侧汽车吊吊装作业时支腿下未放垫木。', regulation: '《铁路安全管理条例》第XX条', unit: '兰州高铁基础设施段' },
                    { id: 3, '性质': 'C类', datetime: '2025-12-29 10:00', category: '设备管理', content: '检查发现设备标识不清，台账记录不完整。', unit: 'XX电务段' },
                    { id: 4, '性质': '红线', datetime: '2025-12-29 09:00', category: '安全红线', content: '触碰安全红线：未设置防护上道作业。', regulation: '《安全红线管理办法》第XX条', unit: 'XX工务段' },
                    { id: 5, '性质': '空白', datetime: '2025-12-29 08:00', category: '待分类', content: '问题描述暂未完成性质判定。', unit: 'XX站段' }
                ];
                await saveData(demo); await updateStorage();
            }

            window.issueShowClear = function() { document.getElementById('issue-clearCount').textContent = dataCache.length; openModal('issue-clearModal'); };
            window.issueHideModal = function(id) { closeModal(id); };
            window.issueConfirmClear = async function() {
                try { await clearAllData(); dataCache = []; resetSearchState(); _fuseInstance = null; _fuseDataRef = null; await updateStorage(); closeModal('issue-clearModal'); document.getElementById('issue-results').innerHTML = ''; document.getElementById('issue-lowMatchResults').innerHTML = ''; document.getElementById('issue-statsBar').style.display = 'none'; alert('所有数据已清空'); } catch (e) { alert('清空失败: ' + e.message); }
            };

            // ========== 结果卡片：展开/收起 ==========
            window.issueToggleExpand = function(btn) {
                const txt = btn.previousElementSibling;
                if (!txt) return;
                const collapsed = txt.style.maxHeight && txt.style.maxHeight !== 'none';
                if (collapsed) { txt.style.maxHeight = 'none'; btn.textContent = '收起 ▲'; }
                else { txt.style.maxHeight = '4.8em'; btn.textContent = '展开全文 ▼'; }
            };

            // ========== 相关性反馈闭环 ==========
            // 用「问题描述」作稳定键（同一条问题描述即同一问题），反馈存入 localStorage 供排序加权
            // 【2026-12-16 性能】内存缓存一次，避免渲染每张卡片与排序比较器反复 JSON.parse(localStorage)。
            //   标记反馈（issueMarkRelevance）后同步更新缓存。
            var _issueFeedbackMap = null;
            function issueFeedbackMapLoad() {
                if (_issueFeedbackMap) return _issueFeedbackMap;
                var m = {};
                try { m = JSON.parse(localStorage.getItem('issue_feedback') || '{}'); } catch (e) { m = {}; }
                if (!m || typeof m !== 'object') m = {};
                _issueFeedbackMap = m;
                return m;
            }
            function issueFeedbackKey(item) { return (item.content || '').trim(); }
            function issueGetFeedback(item) {
                try { var m = issueFeedbackMapLoad(); return m[issueFeedbackKey(item)] || ''; } catch (e) { return ''; }
            }
            function issueFeedbackScore(item) {
                try { var m = issueFeedbackMapLoad(); var v = m[issueFeedbackKey(item)]; return v === 'good' ? 1 : v === 'bad' ? -1 : 0; } catch (e) { return 0; }
            }
            // 按时间倒序为主（最近在前），时间相同时再按反馈/匹配率/模糊分
            function issueApplyFeedbackSort(results) {
                // 排序策略：精确命中优先 → 匹配率高 → 时间倒序（最近在前）→ 👍置顶/👎沉底 → Fuse 评分
                results.sort(function(a, b) {
                    var ea = (a.exactCount !== undefined) ? a.exactCount : (a.matchCount || 0);
                    var eb = (b.exactCount !== undefined) ? b.exactCount : (b.matchCount || 0);
                    if (eb !== ea) return eb - ea;
                    if (b.matchRate !== a.matchRate) return b.matchRate - a.matchRate;
                    var ta = new Date(a.datetime || 0).getTime();
                    var tb = new Date(b.datetime || 0).getTime();
                    if (tb !== ta) return tb - ta;
                    const fa = issueFeedbackScore(a), fb = issueFeedbackScore(b);
                    if (fa !== fb) return fb - fa;
                    return (b.fuseScore || 0) - (a.fuseScore || 0);
                });
            }
            window.issueMarkRelevance = function(btn, type) {
                const card = btn.closest('.result-card');
                if (!card) return;
                const key = decodeURIComponent(card.dataset.rawContent || '');
                if (!key) return;
                let m = {};
                try { m = JSON.parse(localStorage.getItem('issue_feedback') || '{}'); } catch (e) {}
                if (m[key] === type) delete m[key]; else m[key] = type; // 再次点同类型取消
                try { localStorage.setItem('issue_feedback', JSON.stringify(m)); _issueFeedbackMap = m; } catch (e) {}
                const goodBtn = card.querySelector('.result-content-header .btn-copy[title="相关/准确"]');
                const badBtn = card.querySelector('.result-content-header .btn-copy[title="不相关/不准"]');
                if (goodBtn) goodBtn.classList.toggle('fb-good', m[key] === 'good');
                if (badBtn) badBtn.classList.toggle('fb-bad', m[key] === 'bad');
                // 重新渲染当前结果以应用排序
                if (allFilteredResults.length > 0) {
                    const high = allFilteredResults.filter(r => r.matchRate >= MATCH_THRESHOLD);
                    const low = allFilteredResults.filter(r => r.matchRate < MATCH_THRESHOLD);
                    issueDisplayResults(high, low, currentKeywords);
                }
            };


            // ========== 导入追加去重（相同问题自动合并，导入覆盖） ==========
            /**
             * 【2026-09-21 口径调整（用户确认执行 ④）】去重键 = 内容 + 单位 + **日期**
             *   原来是「内容 + 单位」：同一问题在不同时间（不同检查/不同月份）再次出现会被判为重复而**合并丢一条**
             *   → 台账的时间分布、按月趋势（智能统计 groupBy:'month'）失真。
             *   现在保留时间维度：**同一天、同一单位、同一问题**才算重复（重复粘贴同一份表仍能正常去重）。
             */
            function issueDateKey(item) {
                const raw = String((item && (item.datetime || item['时间'] || item['日期'])) || '').trim();
                if (!raw) return '';
                const m = raw.match(/(\d{4})\D{0,2}(\d{1,2})\D{0,2}(\d{1,2})/);   // 2026-09-21 / 2026/9/1 / 2026年9月21日
                if (m) return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
                return raw.slice(0, 16);   // 兜底：取前 16 字符（含时分）当时间标识
            }
            function issueStableKey(item) { return (item.content || '').trim() + '|' + (item.unit || '').trim() + '|' + issueDateKey(item); }
            function issueDedupMerge(existing, incoming) {
                const map = new Map();
                existing.forEach(function(d) { map.set(issueStableKey(d), d); });
                let dup = 0;
                incoming.forEach(function(d) {
                    const k = issueStableKey(d);
                    if (map.has(k)) dup++;
                    map.set(k, d); // 导入的覆盖已有的
                });
                if (dup > 0) console.log('[issue] 追加导入已合并 ' + dup + ' 条重复问题（口径：内容+单位+日期）');
                return Array.from(map.values());
            }

            window.addEventListener('load', async function() {
                // 始终绑定文件导入事件（不依赖 IndexedDB 初始化成功）
                document.getElementById('issue-fileInput').addEventListener('change', issueHandleFile);
                try {
                    await initDB();
                    await updateStorage();
                    // v3.13 兼容：初始化时幂等处理（空则加 1 行，已有行则同步计数器）。
                    // 折叠屏恢复时 page-state 会在本模块 init 之后覆盖 panel innerHTML，
                    // 故另监听 pageSnapshotRestored 事件，在还原完成后再同步一次。
                    (function issueKeywordInit() {
                        var c = document.getElementById('issue-keywordContainer');
                        if (!c) { issueAddKeyword(); return; }
                        if (c.querySelectorAll('.keyword-row').length > 0) syncIssueKeywordFromDOM();
                        else issueAddKeyword();
                    })();
                    const data = await loadData();
                    // 只有「从未初始化」时才注入演示数据；用户清空过（已打 ISSUE_INIT_FLAG）不再注入，
                    // 否则清空后一刷新演示数据就会自己回来（用户表现为"删不掉"）。
                    if (data.length === 0 && localStorage.getItem(ISSUE_INIT_FLAG) !== '1') await issueLoadDemoData();
                    // 标记「数据已就绪」：后台盯控（agent-goals）在 DOMContentLoaded 就开始跑，
                    // 而本模块是在 window.load 里才从 IndexedDB 读完数据。
                    // 若拿空数组当基线，5 分钟后会误报「新增 N 条相关记录」。
                    window.__issueDataReady = true;
                } catch (e) {
                    console.error('[issue] 初始化失败:', e.message);
                    // IndexedDB 版本冲突通常是临时的，刷新可恢复
                    if (e.message.indexOf('abort') !== -1 || e.message.indexOf('block') !== -1) {
                        console.warn('[issue] 可能是浏览器IndexedDB冲突，请关闭其他标签页后刷新');
                    }
                }
            });

            // 暴露 issue 数据供其他模块调用（如智能助手联动）
            window.getIssueData = function() { return dataCache; };

            // 模块对象暴露（供智能体/统一增强模块调用，避免外部直接依赖内部变量 dataCache）
            if (!window.IssueModule) {
                window.IssueModule = {
                    getData: function() { return (typeof window.getIssueData === 'function') ? window.getIssueData() : []; },
                    // 机构路径解析：`单位~车间~班组`（三级并列会展开成多条路径）+ 逗号乱序写法
                    parseOrg: function(unit) { return issueSplitOrg(unit); },
                    search: function(kw) {
                        kw = String(kw || '').trim().toLowerCase();
                        var all = (typeof window.getIssueData === 'function') ? window.getIssueData() : [];
                        if (!kw) return all;
                        return all.filter(function(i) {
                            return ((i.content || '') + ' ' + (i.category || '') + ' ' + (i['性质'] || '') + ' ' + (i.unit || '')).toLowerCase().indexOf(kw) !== -1;
                        });
                    }
                };
            }
        })();
