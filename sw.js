/**
 * 安监智能辅助系统 - Service Worker v1
 * 策略: AppShell precache + 混合缓存。
 *   - 导航(HTML): **离线优先(CacheFirst)**（v3.38 起，见下方 fetch 处理器）——打开/重载
 *     （含折叠屏开合导致的页面重建）直接吃缓存，**不联网**；只有缓存缺失才联网兜底并写回。
 *     新版本一律由用户在「设置 → 检查更新」里主动拉取激活。
 *     ⚠️ 本注释原先写作「网络优先(NetworkFirst)」，与代码不符（已更正）——照它判断会误以为
 *       每次打开都联网，排查"折叠屏开合像在连远程刷新"时会被带偏。
 *   - 本地模块/CSS/图片: CacheFirst(离线优先, 不轮询网络)。
 */

var CACHE_PREFIX = 'aj-v';
// 使用时间戳作为缓存版本，每次部署自动更新，确保用户获取最新资源
var CACHE_VERSION = '20261206205805';
var CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

// ========== SW 直出文件下载（./__dl/<token> + DL_STORE）==========
// 【2026-10-18 结论：华为只认 HTTP 资源，不下载 blob:】
//   真机对照：① 同一台手机、同一份代码，Edge 全格式正常、华为全格式不落盘；
//   ② 把 blob 的 MIME 改成 application/json 也没救（说明不是"按类型挑"）；
//   ③ 用户给的参考站点（dppt.gansu.chinatax.gov.cn 发票页）**整站 0 处**
//      createObjectURL / new Blob，下载是 `<a href="同源 API 地址" download>` ⇒ 纯 HTTP 资源。
//   ⇒ 静态站要产出"同源 HTTP 文件"，唯一办法是 SW 直出。
// ⚠️ 旧实现（2026-10-17 那版）为什么在 GitHub Pages 上"一直不行"——这是个真 bug，不是方案不行：
//   它用 `self.location.origin + '/__dl/' + token` 当缓存键，而页面请求的 URL 是
//   `/<仓库名>/__dl/<token>` ⇒ cache.match 永远 miss ⇒ 404；根目录以外连 SW 作用域都覆盖不到。
//   现在统一用 **scope 相对键**（`new URL('__dl/x', registration.scope)`），根目录/子目录一致。
var DL_PREFIX = '/__dl/';
var DL_CACHE = 'aj-dl-v1';
var DL_TTL_MS = 30 * 60 * 1000;   // 未取走的下载件最多留 30 分钟，避免缓存膨胀

/** 下载件在 Cache Storage 里的固定键（必须与页面请求的 URL 逐字符一致） */
function dlKey(token) {
  var base = (self.registration && self.registration.scope) || (self.location.origin + '/');
  return new Request(new URL('__dl/' + token, base).href);
}

/** 取走/过期清理（Cache API 不能持久保存 Blob 元数据，文件名放在响应头里） */
function dlCleanup(cache) {
  return cache.keys().then(function (keys) {
    return Promise.all(keys.map(function (k) {
      return cache.match(k).then(function (r) {
        var at = r ? Number(r.headers.get('X-DL-At') || 0) : 0;
        if (!at || Date.now() - at > DL_TTL_MS) return cache.delete(k);
      }).catch(function () {});
    }));
  }).catch(function () {});
}

// ========== 预缓存资源列表（App Shell）==========
// 【重要】本清单是「最小兜底集」，不再作为唯一依据。
// 原因：手工清单会漂移——index.html 新增模块/CSS 后若忘记同步这里，
// 这些资源就只能靠运行期拦截缓存；而 SW 首次安装时页面已经加载完毕，
// 那些请求根本没被 SW 拦截过，于是「第一次访问后立刻断网」时全部取不到。
// 因此 install 时会额外 fetch('./index.html') 解析出全部本地引用一并缓存
// （见 buildPrecacheUrls），清单永不漂移。
var PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.json',
  './favicon.ico',
  './icons/icon-192.png',
  './icons/icon-512.png',
  // 桌面图标专用（2026-10-14）：maskable=满幅不透明+内容在 80% 安全区；apple-touch=不透明（iOS 会填黑透明区）
  './icons/icon-maskable-192.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon-180.png',
  // ==== iOS 启动图：**刻意不预缓存** ====
  // 八张真图合计 ≈5.6MB（换徽标时才从 15KB×8 的坏占位图换成真图），而它们只被 iOS 在
  // 「添加到主屏幕」时抓取、Android/桌面完全用不到 ⇒ 2026-10-14 用户选定"省下这笔后台下载"。
  // 排除逻辑在 extractLocalRefs 的 PRECACHE_SKIP_PREFIX（光删这里的静态行没用，会被自动解析加回来）。
  // ==== 本地CSS（离线时保证样式正常）====
  './src/css/variables.css',
  './src/css/layout.css',
  './src/css/components.css',
  './src/css/modules.css',
  './src/css/ds-deepseek.css',
  './src/css/responsive.css',
  './src/css/dark.css',
  './src/css/unify.css',
  './src/css/flat.css',
  './src/css/settings.css',
  // ==== 本地JS模块（离线时功能可用）====
  './src/js/app.js',
  './src/js/modules/utils.js',
  './src/js/vendor/purify.min.js',
  './src/js/modules/errorMonitor.js',
  './src/js/modules/perfMonitor.js',
  './src/js/modules/pinyin.js',
  './src/js/modules/issue.js',
  // 月度风险检查覆盖（2026-12-03）：首次离线安装时若 index.html 解析失败会退回本静态清单，
  //   所以新模块除了靠 extractLocalRefs 自动解析，这里也显式列一行，避免离线空洞。
  './src/js/modules/risk-coverage.js',
  './src/js/modules/risk-ai-match.js',
  './src/js/modules/rule.js',
  './src/js/modules/diary.js',
  './src/js/modules/memo.js',
  './src/js/modules/phone.js',
  './src/js/modules/handbook.js',
  './src/js/modules/swipe.js',
  './src/js/modules/doubao-common.js',
  './src/js/modules/smart-check.js',
  './src/js/modules/docx-export.js',
  './src/js/modules/smart-writer.js',
  './src/js/modules/knowledge.js',
  './src/js/modules/doubao.js',
  './src/js/modules/agent-memory.js',
  './src/js/modules/agent-core.js',
  './src/js/modules/agent-goals.js',
  './src/js/modules/backup.js',
  './src/js/modules/page-state.js',
  './src/js/modules/unified-enhancements.js',
  // ==== 【2026-10-09 P0·离线兜底】这几处是"按需 requireLib 加载"的模块/门禁，原先**不在任何静态清单**里：
  //   只有 install 时解析 index.html 才会顺带缓存到，一旦那次解析漏了或首次安装后立刻断网，
  //   离线打开就会出现"功能在、脚本没有"。现在显式列进静态预缓存，与 index.html 的引用一一对应。
  './src/js/offline-gate.js',
  './src/js/modules/import-layout.js',
  './src/js/modules/ofd-import.js',
  './src/js/modules/format-convert.js',
  './src/js/modules/risk-factors.js',
  // ==== 【2026-10-09 P0·离线首用】4 个"高频功能依赖"的库改为随安装预缓存 ====
  //   原来只靠 WARM_CDN_URLS 在 activate 后延时 8s 预热（失败静默）⇒ "首次安装后立刻断网"时，
  //   规章导入(PDF)/资料导入(Word/Excel) 必然走到 504 降级路径。这几个是离线场景的硬依赖，故提前缓存。
  //   （其余更大的库仍按需 + 预热，避免安装期下载量过度膨胀。）
  './src/js/vendor/pdf.min.js',
  './src/js/vendor/pdf.worker.min.js',
  './src/js/vendor/mammoth.browser.min.js',
  './src/js/vendor/xlsx.full.min.js',
  './version.json'
];

// ========== 按需加载的大型库：**已全部自托管到 `src/js/vendor/`**（2026-09-19）==========
// 为什么不再走 CDN：CDN 脚本一旦注入就与页面**同权限**，理论上能读 localStorage（含用户自己的
//   API Key），而这类"库被投毒/CDN 被入侵"的事件无法由我们察觉 —— 自托管后页面里不再出现任何
//   第三方代码（index.html 的 CSP `script-src` 也已收紧到 'self'）。
// 这些库体积大（合计约 3.3MB）且只在特定功能里用，故仍**按需注入**；这里在安装后主动预热缓存，
//   避免「用户第一次用某功能时刚好断网」导致功能不可用（本地路径同样命中 CacheFirst 规则）。
var WARM_CDN_URLS = [
  './src/js/vendor/fuse.min.js',
  './src/js/vendor/jszip.min.js',
  './src/js/vendor/xlsx.full.min.js',
  './src/js/vendor/mammoth.browser.min.js',
  './src/js/vendor/pdf.min.js',
  './src/js/vendor/pdf.worker.min.js',
  './src/js/vendor/html-docx.js'
];

// 本地 CSS/JS：请求拦截时判定为「本地资源 → CacheFirst」的路径规则。
//
// 【重要修复】原先这里列的是 modules/ 与 vendor/ 两个子目录，
// 位于 /src/js/ 根目录的 app.js（应用入口）落不到任何规则上，
// 于是它的 fetch 会掉进最后「其他请求：默认走网络」分支 ——
// 结果是每次打开/刷新 app.js 都从远程拉取，网络不好时既慢又可能加载不全，
// 正是「刷新时感觉从远程加载」的直接原因。
// 改为覆盖整个 /src/js/（含 app.js、modules/、vendor/）。
var LOCAL_PATTERNS = [
  /\/src\/css\//,
  /\/src\/js\//
];

// CDN 域名
var CDN_HOSTS = [
  'cdnjs.cloudflare.com',
  'cdn.jsdelivr.net',
  'unpkg.com'
];

// ========== 缓存策略配置 ==========

/**
 * 【2026-10-14 用户决定】iOS 启动图**不进预缓存**（当初给的三个方案里选了第三种）：
 *   它们只被 iOS 在「添加到主屏幕」时抓取，Android / 桌面完全用不到；而八张真图合计 **≈5.6MB**
 *   （旧的是 15KB×8 的坏占位图，所以体积问题一直没暴露）—— 放进 App Shell 会让**每个设备、每次发版**
 *   后台多下 5.6MB。代价：iOS 离线启动若系统侧没有该图，只剩深色底（应用自身的启动遮罩立刻接管），可接受。
 *   ⚠️ 别再往 PRECACHE_URLS 里加回 `icons/splash/`（加了也没用，下面照样跳过），
 *      也别把这个前缀从跳过表里删掉 —— 用户明确选了"省 5.6MB 后台下载"。
 */
var PRECACHE_SKIP_PREFIX = ['icons/splash/'];

/**
 * 从 index.html 解析出所有「本地相对引用」，与静态清单合并后去重。
 * 这样新增模块/CSS 时无需手工同步 PRECACHE_URLS，杜绝清单漂移导致的离线空洞。
 */
function extractLocalRefs(htmlText) {
  var out = [];
  var re = /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  var m;
  while ((m = re.exec(htmlText)) !== null) {
    var v = (m[1] || '').trim();
    if (!v) continue;
    if (/^(https?:)?\/\//i.test(v)) continue;                       // 外链
    if (/^(data|mailto|tel|javascript|blob|about|#):?/i.test(v)) continue;
    var u = v.replace(/^\.\//, '');
    if (PRECACHE_SKIP_PREFIX.some(function (p) { return u.indexOf(p) === 0; })) continue;   // 见上方说明
    out.push(u);
  }
  return out;
}

/**
 * 构建完整预缓存清单：静态清单 + index.html 中解析出的本地引用。
 * index.html 解析失败（首次离线安装等）时退回静态清单，保证安装流程不被阻断。
 */
function buildPrecacheUrls() {
  return fetch('./index.html', { cache: 'reload' })
    .then(function(resp) { return resp.ok ? resp.text() : ''; })
    .then(function(text) {
      var all = PRECACHE_URLS.slice();
      if (text) {
        extractLocalRefs(text).forEach(function(u) {
          if (u && all.indexOf(u) === -1) all.push(u);
        });
      }
      return all;
    })
    .catch(function() { return PRECACHE_URLS.slice(); });
}

// ========== 首屏关键资源（install 阶段立即缓存）==========
// 为什么分级：SW 的 install 是在页面加载过程中触发的，若此时一次性发起 40+ 个
// 预缓存请求，会与页面自身的 defer 脚本/CSS 争抢带宽 —— 网络不好时表现为
// 「打开/刷新很慢、内容加载不全、部分功能不可用」。
// 因此 install 只缓存极少量「没有它页面就起不来」的资源，让 SW 尽快激活接管；
// 其余在 activate 后延迟补齐（见 precacheRest）。
var CORE_PRECACHE = [
  './',
  './index.html',
  './manifest.json',
  // 【2026-10-14 图标修复】maskable 图标必须在**装载阶段**就位：Chrome 安装/添加到主屏幕时要读
  //   manifest 里声明的图标，若此刻（常是"首次打开后即断网"的离线场景）还没进缓存、又拿不到网络，
  //   Chrome 会退回**带浏览器角标的生成图标** —— 正是用户反馈的"徽标不全、被浏览器图标包裹"。
  //   两张合计约 400KB，属可接受代价（install 阶段其余资源仅几十 KB，不至于争带宽）。
  './icons/icon-maskable-192.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon-180.png',
  './src/css/variables.css',   // CSS 变量：缺了整个主题体系失效
  './src/css/layout.css',
  './src/css/components.css',
  './src/js/modules/utils.js', // loadScript/requireLib/showToast 等基础能力
  './src/js/app.js',           // 应用入口：SW 注册、主题、设置面板、启动收尾
  './src/js/vendor/purify.min.js' // XSS 防护依赖，缺失会导致净化全面降级
];

/**
 * 预缓存首屏关键资源（install 阶段，数量刻意保持很少）
 * 逐条 add（而非 cache.addAll）—— 单条 404 不会导致整批失败。
 */
function precacheCore() {
  return caches.open(CACHE_NAME).then(function(cache) {
    return Promise.all(CORE_PRECACHE.map(function(u) {
      // 【v3.76 修复】必须**带 cache:'no-cache' 重新校验**再入缓存。
      //   原因：cache.add() 会走浏览器的 HTTP 缓存，而本项目部署在"不发 Cache-Control"的
      //   http.server 之类环境时，浏览器按"启发式新鲜度"直接返回旧副本 → 新版本 SW 把**旧文件**
      //   存进新缓存名里，于是"发版了但打开还是旧界面，非得手动清缓存"，而且导航是 CacheFirst，
      //   旧壳会被一直复用。no-cache = 条件请求：没变就是 304（几乎零流量），变了才真正下载，
      //   既解决陈旧问题，也不会像 reload 那样无脑重复下载。
      return cache.add(new Request(u, { cache: 'no-cache' })).catch(function(err) {
        console.warn('[SW] 核心预缓存失败(已跳过):', u, err && err.message);
      });
    }));
  });
}

/**
 * 补齐其余 App Shell 资源（activate 阶段调用，已避开首屏加载高峰）
 * 同样逐条 add，且分小批并发，避免瞬间打出几十个请求。
 */
function precacheRest() {
  return buildPrecacheUrls().then(function(urls) {
    return caches.open(CACHE_NAME).then(function(cache) {
      return cache.keys().then(function(keys) {
        var have = {};
        keys.forEach(function(r) { have[r.url] = true; });
        var todo = urls.filter(function(u) {
          if (u.replace(/^\.\//, '').indexOf('http') === 0) return false;
          var abs = new URL(u, self.location.href).href;
          return !have[abs];
        });
        // 每批 6 个，逐批推进：弱网下不会一次性打满连接池
        var i = 0;
        function nextBatch() {
          if (i >= todo.length) return Promise.resolve();
          var batch = todo.slice(i, i + 6);
          i += 6;
          return Promise.all(batch.map(function(u) {
            // 【v3.76 修复】原注释认为"这些资源刚被页面加载过，HTTP 缓存里就是新鲜的，版本化缓存名
            //   已保证发版整体重建"——在**不发 Cache-Control 的静态服务器**上不成立：浏览器按启发式
            //   新鲜度复用旧副本，新缓存放进去的全是旧文件（实测踩到：改完 JS 刷新后仍是旧脚本）。
            //   改用 cache:'no-cache' 条件请求：未变更 → 304（极小开销），变更 → 取到新文件。
            return cache.add(new Request(u, { cache: 'no-cache' })).catch(function(err) {
              console.warn('[SW] 预缓存失败(已跳过):', u, err && err.message);
            });
          })).then(nextBatch);
        }
        return nextBatch();
      });
    });
  });
}

/**
 * 预热 CDN 大型库：仅在缓存中没有时才联网拉取，失败静默忽略。
 * 目的是「用户联网打开过一次 → 之后这些功能可离线使用」。
 *
 * 为什么是「延迟 + 串行」：这些库加起来约 2MB。原先在 activate 后 3s 就并发拉取，
 * 弱网下会明显抢走带宽，加重「打开慢、内容加载不全」的观感。
 * 现在推迟到 App Shell 补齐之后，再等 8s，且逐个串行下载（一次只占一个连接），
 * 把对首屏和补缓存的影响降到最低。
 */
function warmCdnLibs() {
  setTimeout(function() {
    caches.open(CACHE_NAME).then(function(cache) {
      var i = 0;
      function nextOne() {
        if (i >= WARM_CDN_URLS.length) return Promise.resolve();
        var u = WARM_CDN_URLS[i++];
        return cache.match(u).then(function(hit) {
          if (hit) return;                       // 已缓存，无需联网
          return fetchWithTimeout(new Request(u, { mode: 'cors' }), 15000)
            .then(function(resp) {
              if (resp && resp.ok) return cache.put(u, resp.clone());
            })
            .catch(function() { /* 离线/受限时静默跳过，不影响其它功能 */ });
        }).catch(function() {}).then(nextOne);
      }
      return nextOne();
    }).catch(function() {});
  }, 8000);
}

/**
 * 清理旧版本缓存
 */
function cleanupOldCaches() {
  return caches.keys().then(function(keys) {
    return Promise.all(
      keys.filter(function(key) {
        return key.indexOf(CACHE_PREFIX) === 0 && key !== CACHE_NAME;
      }).map(function(key) {
        console.log('[SW] 删除旧缓存:', key);
        return caches.delete(key);
      })
    );
  });
}

/**
 * 判断是否为本地模块资源
 */
function isLocalModule(url) {
  try {
    var u = new URL(url);
    return LOCAL_PATTERNS.some(function(p) { return p.test(u.pathname); });
  } catch(e) {
    return false;
  }
}

/**
 * 判断是否为 CDN 资源
 */
function isCDN(url) {
  try {
    var u = new URL(url);
    return CDN_HOSTS.indexOf(u.hostname) !== -1;
  } catch(e) {
    return false;
  }
}

// 带超时的 fetch：弱网/被墙资源若长时间无响应，超时后主动失败，
// 避免 <script defer> 等请求永久 pending 导致页面卡在启动图标界面（load 永不触发）。
var FETCH_TIMEOUT = 8000;
function fetchWithTimeout(req, ms) {
  return new Promise(function(resolve, reject) {
    var settled = false;
    var timer = setTimeout(function() {
      if (!settled) { settled = true; reject(new Error('fetch-timeout')); }
    }, ms);
    fetch(req).then(function(resp) {
      if (!settled) { settled = true; clearTimeout(timer); resolve(resp); }
    }, function(err) {
      if (!settled) { settled = true; clearTimeout(timer); reject(err); }
    });
  });
}

// v3.17 新增：离线/network 失败且缓存中也没有 index.html 时，
// 返回带「自动跳转」的 200 HTML 兜底页，确保浏览器一定能在合理时间内拿到
// 一个完整的 HTML 文档并结束 splash，绝不让 navigate 阻塞到永久挂起。
function _fallbackShell(retryCount) {
  var origin = self.location && self.location.origin ? self.location.origin : '';
  var base = origin ? (origin + '/') : '/';
  var n = retryCount || 0;
  // 无限自动刷新会让真正离线的用户陷入「每 3 秒白闪一次」的死循环，
  // 且持续消耗电量。超过上限后停止自动刷新，改为明确告知用户该怎么做。
  var MAX_AUTO_RETRY = 3;
  var canAutoRetry = n < MAX_AUTO_RETRY;
  var retry = base + (base.indexOf('?') === -1 ? '?swretry=' : '&swretry=') + (n + 1);
  var body = canAutoRetry
    ? ('<div class="spinner"></div><div>正在准备本地资源…</div>' +
       '<div class="tip">首次使用需要联网下载本地资源</div>')
    : ('<div style="font-size:2rem;">📶</div>' +
       '<div>当前处于离线状态，且本地资源尚未缓存完成</div>' +
       '<div class="tip">请联网打开本系统一次，资源缓存后即可离线使用</div>');
  var autoScript = canAutoRetry
    ? '<script>setTimeout(function(){location.replace("' + retry + '")},3000);<\/script>'
    : '';
  var html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>安监智能辅助系统</title>' +
    '<style>html,body{margin:0;padding:0;height:100%;background:#0f172a;color:#e2e8f0;' +
    'font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;' +
    'display:flex;align-items:center;justify-content:center;flex-direction:column;gap:12px;padding:24px;text-align:center;}' +
    '.spinner{width:32px;height:32px;border:3px solid rgba(255,255,255,.18);' +
    'border-top-color:#ffd700;border-radius:50%;animation:r .9s linear infinite;}' +
    '@keyframes r{to{transform:rotate(360deg)}}' +
    '.tip{color:#94a3b8;font-size:.82rem;line-height:1.7;max-width:320px;}' +
    'a{color:#ffd700;text-decoration:none;border:1px solid #ffd700;border-radius:18px;' +
    'padding:6px 16px;font-size:.9rem;margin-top:6px;display:inline-block;}</style></head>' +
    '<body>' + body +
    '<a href="' + base + '" onclick="location.replace(this.href);return false;">点此重试</a>' +
    autoScript +
    '</body></html>';
  return new Response(html, {
    status: 200,
    statusText: 'OK',
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

// ========== 事件监听 ==========

// 安装：把这一版资源先缓存到本机（首次安装只下核心壳；更新安装下整套 App Shell）
self.addEventListener('install', function(event) {
  console.log('[SW] 安装中...', CACHE_VERSION);
  // 【2026-10-24 用户口径·先缓存、后更新】（**取代** 2026-10-21 的"未点更新一律不下载"）
  //   原话："发现新版本就开始缓存本地，点更新时直接从本地缓存更新，这样加载更快"。
  //   做法：install 阶段就把**这一版**的 App Shell 下进本机（缓存名带新的时间戳，与旧版互不干扰）：
  //     · 首次安装（registration.active 为空，即"第一次打开 / 刚清除过缓存"）
  //         → 只下核心壳，其余交给 activate 延迟补齐（首屏还在加载，几十个请求会抢带宽，
  //           见 CORE_PRECACHE 注释）；
  //     · 更新安装（active 已存在）
  //         → **整套 App Shell 一起下**，这就是"后台把新版本缓存到本机"。
  //           装完新 SW 停在 waiting（不 skipWaiting，页面仍由旧版服务），此时缓存已就绪；
  //           用户点「立即更新」只剩 SKIP_WAITING → activate → claim → 刷新，
  //           重载直接吃本机缓存 ⇒ 秒开，不用再等整包下载。
  //   ⚠️ 预缓存失败**不能**连累 install（否则新 SW 装不上、更新永远不生效），故统一兜错。
  var _isFirstInstall = !(self.registration && self.registration.active);
  var _prefetch = precacheCore();
  if (!_isFirstInstall) _prefetch = _prefetch.then(precacheRest);
  event.waitUntil(_prefetch.catch(function (e) {
    console.warn('[SW] 预缓存未全部完成（不影响安装）:', e && e.message);
  }));
  // 【2026-09-28 用户口径（不可擅改）】
  //   刷新 / 重启 / 折叠  ⇒ **必须离线加载**（走本机缓存，不得联网）
  //   清除缓存 / 系统更新 ⇒ **必须远程加载**（真联网取新版）
  // 因此这里（install）**绝不能**调用 self.skipWaiting()：
  //   一旦 skipWaiting，普通"打开/刷新/折叠"就会把新版本自动激活，并在后台整包远程下载
  //   （用户会立刻感到"折叠开合又像清缓存一样慢"）—— 那是"系统更新"才该有的行为。
  // 正确流程（= 用户口径里的"系统更新走远程"）：新 SW 进入 waiting 后，由用户点
  //   「设置 → 检查更新 → 立即更新」，经 postMessage({type:'SKIP_WAITING'}) 显式激活（见下方 message 处理）。
  // 首次安装因无旧 SW，仍会立即激活，不受影响。
});

// 激活：清理旧缓存 + 立即接管页面
self.addEventListener('activate', function(event) {
  console.log('[SW] 已激活', CACHE_VERSION);
  // 先做完「清理旧缓存 + 立即接管」，这两步必须快 ——
  // 接管越早，后续请求越早走缓存而不是走网络（这是「打开/刷新感觉慢」的关键）。
  // 补齐剩余 App Shell 与 CDN 预热都放到后台慢慢做，不占用首屏带宽。
  // 【2026-09-28 折叠屏实测修复】接管（claim）必须**独立且最先**执行。
  //   原来是 `cleanupOldCaches().then(claim)`：清理只要失败或卡住，claim 就永远不跑，
  //   而 `reg.active` 已是非空 ⇒ 页面永远显示「⚠ 离线缓存已就绪但尚未接管 / 再刷新一次即生效」，
  //   用户刷新多少次都无效。实测症状（用户手机）：
  //     走本地核验：HTML 来自缓存=否（传输 45830 字节）· 真实联网资源 35 项 · 模块就绪 14759ms
  //   ⇒ 每次折叠都是整包重新下载，正是"联网时折叠每次都很慢"的直接原因。
  //   现在两条任务并行、各自兜错，清理失败也不再连累接管。
  event.waitUntil(Promise.all([
    self.clients.claim().catch(function (e) { console.warn('[SW] claim 失败:', e && e.message); }),
    cleanupOldCaches().catch(function (e) { console.warn('[SW] 清理旧缓存失败（不影响接管）:', e && e.message); })
  ]));

  // 延迟 2.5s 再补齐：避开首屏资源加载高峰，避免与页面自己的请求抢带宽。
  // 兜底：即使此处失败也不影响 SW 已接管的事实（缺的资源会在实际请求时按需缓存）。
  // 【2026-10-24】install 阶段已经把整套 App Shell 下过（更新安装时），这里只做**查漏补缺**：
  //   precacheCore 逐条 cache.add(no-cache) 未变化只回 304；precacheRest 会先比对缓存键，
  //   已经在缓存里的直接跳过（见其实现）⇒ 正常情况下这里几乎零流量，只是兜住"install 中途失败"。
  setTimeout(function() {
    precacheCore()
      .catch(function(e) { console.warn('[SW] 核心补齐失败:', e && e.message); })
      .then(precacheRest)
      .then(function() { warmCdnLibs(); })
      .catch(function(e) { console.warn('[SW] 补齐 App Shell 失败:', e && e.message); });
  }, 2500);
});

// 拦截请求
self.addEventListener('fetch', function(event) {
  var req = event.request;
  var url = req.url;

  // 只处理 GET 请求
  if (req.method !== 'GET') return;

  // 不缓存 IndexedDB / chrome-extension / 非-http(s)
  try {
    var u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    if (u.pathname.indexOf('/api/') !== -1) return; // API 请求走网络
  } catch(e) {
    return;
  }

  // ========== 0. SW 直出附件下载（见文件头说明）==========
  // 必须排在**所有缓存策略之前**：location.href 触发的请求 mode 也可能是 navigate，
  //   落到下面的"导航请求"分支就会被当成页面返回 index.html。
  if (u.pathname.indexOf(DL_PREFIX) !== -1) {
    var _dlToken = u.pathname.split('/').pop() || '';
    event.respondWith(
      caches.open(DL_CACHE).then(function (cache) {
        return cache.match(dlKey(_dlToken)).then(function (hit) {
          if (!hit) {
            return new Response('下载内容已过期，请回到应用重新导出。', {
              status: 404,
              headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
            });
          }
          var _name = 'download';
          try { _name = decodeURIComponent(hit.headers.get('X-DL-Name') || '') || 'download'; } catch (e) {}
          // ASCII 兜底名 + RFC 5987 中文名：老浏览器读 filename，新浏览器读 filename*
          var _ascii = _name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
          var _h = new Headers();
          _h.set('Content-Type', hit.headers.get('Content-Type') || 'application/octet-stream');
          _h.set('Content-Disposition', 'attachment; filename="' + _ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(_name));
          _h.set('Cache-Control', 'no-store');
          _h.set('X-Content-Type-Options', 'nosniff');
          return hit.blob().then(function (b) {
            _h.set('Content-Length', String(b.size));   // 让下载器一开始就知道总大小（华为显示进度用）
            return new Response(b, { status: 200, headers: _h });
          });
        });
      })
    );
    return;
  }

  // --- 策略选择 ---

  // 1. 导航请求（HTML 页面）：离线优先(CacheFirst)。
  //    【v3.38】改为完全离线优先——打开时直接返回缓存页面，不再每次联网重新下载 HTML，
  //    确保"系统默认打开完全使用离线内容"。新版本仅在用户点击「设置→检查更新→立即更新」时，
  //    由新 SW 的 precache（新缓存名）落盘、skipWaiting 激活、controllerchange 刷新后生效。
  //    仅当缓存缺失（如首次安装/清缓存）才联网兜底并写入缓存；离线且缓存缺失时返回内置启动页。
  if (req.mode === 'navigate') {
    event.respondWith(
      // 【2026-09-23 折叠屏反馈修复】原来只 `caches.match(req)`（**不忽略查询串**）：
      //   带参数的入口 URL（分享链接 / ?v=xxx / ?from=…）与缓存的 './index.html' 不是同一个 key
      //   → 每次都判为"缓存未命中"→ 联网 → 用户感知就是"一开合就连接远程刷新"。
      //   现在：① 忽略查询串匹配；② 再兜底匹配 './index.html'（同样忽略查询串）——两者都没有才联网。
      caches.match(req, { cacheName: CACHE_NAME, ignoreSearch: true }).then(function(c) {
        if (c) return c;                       // 离线优先：命中缓存直接返回，不联网
        return caches.match('./index.html', { cacheName: CACHE_NAME, ignoreSearch: true }).then(function(cIdx) {
          if (cIdx) return cIdx;               // 带参数的入口 URL 也能吃上缓存壳
          // 缓存未命中（首次安装/清缓存）才联网获取并写回缓存
          return fetchWithTimeout(req, 3000).then(function(resp) {
            if (resp.ok) {
              var clone = resp.clone();
              caches.open(CACHE_NAME).then(function(cache) { cache.put(req, clone); });
            }
            return resp;
          }).catch(function() {
            return caches.match('./index.html', { cacheName: CACHE_NAME, ignoreSearch: true }).then(function(c2) {
              if (c2) return c2;
              // 读取重试次数（fallback 页用 URL 参数传递），避免离线时无限自动刷新
              var n = 0;
              try {
                var rm = new URL(req.url).searchParams.get('swretry');
                n = rm ? parseInt(rm, 10) || 0 : 0;
              } catch (e) {}
              return _fallbackShell(n);
            });
          });
        });
      })
    );
    return;
  }

  // 2. CDN 资源：CacheFirst（离线优先，默认不联网轮询）
  if (isCDN(url)) {
    event.respondWith(
      caches.match(req).then(function(cached) {
        if (cached) return cached;
        return fetchWithTimeout(req, FETCH_TIMEOUT).then(function(resp) {
          if (resp.ok) {
            var clone = resp.clone();
            caches.open(CACHE_NAME).then(function(cache) {
              cache.put(req, clone);
            });
          }
          return resp;
        }).catch(function() {
          return new Response('', { status: 504, statusText: 'Gateway Timeout' });
        });
      })
    );
    return;
  }

  // 3. 本地 JS/CSS 模块：CacheFirst（离线优先，不后台轮询网络）
  if (isLocalModule(url)) {
    event.respondWith(
      caches.match(req).then(function(cached) {
        if (cached) return cached;
        return fetchWithTimeout(req, FETCH_TIMEOUT).then(function(resp) {
          if (resp.ok) {
            var clone = resp.clone();
            caches.open(CACHE_NAME).then(function(cache) {
              cache.put(req, clone);
            });
          }
          return resp;
        }).catch(function() {
          return new Response('', { status: 504, statusText: 'Gateway Timeout' });
        });
      })
    );
    return;
  }

  // 4. 图标/字体等静态资源：CacheFirst（仅同源；外站图片/媒体不进缓存，避免污染缓存配额）
  var _sameOrigin = false;
  try { _sameOrigin = (new URL(url).origin === self.location.origin); } catch (e) { _sameOrigin = false; }
  if (_sameOrigin && url.match(/\.(png|jpg|jpeg|svg|ico|woff|woff2|ttf|eot)(\?.*)?$/i)) {
    event.respondWith(
      caches.match(req).then(function(cached) {
        return cached || fetchWithTimeout(req, FETCH_TIMEOUT).then(function(resp) {
          if (resp.ok) {
            // 【2026-10-14 修复】clone 必须**同步**取（紧跟 resp.ok），不能写成
            //   `caches.open(...).then(function(){ cache.put(req, resp.clone()); })`：
            //   回调是异步的，等到它执行时响应体已被页面侧消费（bodyUsed=true），
            //   resp.clone() 抛 TypeError 且被这个无名回调吞掉 ⇒ **图片/字体永远写不回缓存**。
            //   实测（scripts 探针）：删掉 icons/icon-192.png 后页面 fetch 得 200、缓存仍为空；
            //   而同条件的 JS 分支（先 clone 再 put）正常回写。后果：缺图标的设备每次启动都重新下载，
            //   正是"联网时打开/开合慢"的残余来源。写法与上方 JS/CSS 分支（先 clone 再 put）对齐。
            var clone = resp.clone();
            caches.open(CACHE_NAME).then(function(cache) {
              cache.put(req, clone);
            });
          }
          return resp;
        }).catch(function() {
          return new Response('', { status: 504, statusText: 'Gateway Timeout' });
        });
      })
    );
    return;
  }

  // 【2026-09-23】同源静态清单类文件（manifest.json 等）也走缓存：
  //   它已在 PRECACHE_URLS 里，但原来落进下面"其他请求"分支直连网络 ——
  //   浏览器每次加载都会拉一次 manifest（实测联网重建时唯一的真实网络请求），
  //   导致"联网重建"在看板上仍是"有网络依赖"。**version.json 必须排除**：
  //   更新检测就是要拿最新部署版本，读缓存会永远判不出新版本。
  if (_sameOrigin && !/version\.json$/i.test(url.split('?')[0]) && /\.(json|webmanifest)$/i.test(url.split('?')[0])) {
    event.respondWith(
      caches.match(req, { cacheName: CACHE_NAME, ignoreSearch: true }).then(function (cached) {
        if (cached) return cached;
        return fetchWithTimeout(req, FETCH_TIMEOUT).then(function (resp) {
          if (resp.ok) {
            var clone = resp.clone();   // 【2026-10-14 修复】必须同步 clone（原因见图片/字体分支的说明）
            caches.open(CACHE_NAME).then(function (cache) { cache.put(req, clone); });
          }
          return resp;
        }).catch(function () {
          return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        });
      })
    );
    return;
  }

  // 5. 其他请求：默认走网络，不做缓存干预
});

// ========== 消息通信 ==========

self.addEventListener('message', function(event) {
  var data = event.data || {};
  switch (data.type) {
    // 【2026-10-18 见文件头】页面把待下载文件登记进来。
    //   回执必须在 cache.put 完成后发：否则页面立刻 location.href，请求可能先到、缓存还没有 ⇒ 404
    //   （404 是 text/plain，浏览器会把它当页面显示 ⇒ 用户看到"白屏/没反应"）。
    case 'DL_STORE':
      event.waitUntil(
        caches.open(DL_CACHE).then(function (cache) {
          var resp = new Response(data.blob, {
            headers: {
              'Content-Type': data.mime || 'application/octet-stream',
              'X-DL-Name': encodeURIComponent(data.filename || 'download'),
              'X-DL-At': String(Date.now())
            }
          });
          // 先清过期件再 put：全量备份（90MB 级）在手机上很容易顶到配额，
          //   留着上次没取走的旧件会直接让 cache.put 失败（回执 ok:false ⇒ 又退回 blob ⇒ 华为仍不落盘）。
          return dlCleanup(cache).then(function () {
            return cache.put(dlKey(String(data.token || '')), resp);
          }).then(function () {
            if (event.ports && event.ports[0]) event.ports[0].postMessage({ ok: true });
          });
        }).catch(function (e) {
          if (event.ports && event.ports[0]) event.ports[0].postMessage({ ok: false, error: String((e && e.message) || e) });
        })
      );
      break;
    case 'SKIP_WAITING':
      self.skipWaiting();
      break;
    // 【2026-09-28】页面侧的「接管救援」：
    //   设备上若已经处于「SW 已激活但未接管」的坏状态（旧版 activate 的 claim 被清理任务连累而没跑，
    //   见上方 activate 注释），页面可在运行期请 SW **当场 claim** —— 无需用户反复刷新。
    case 'CLAIM_NOW':
      event.waitUntil(
        self.clients.claim().then(function () {
          if (event.ports && event.ports[0]) event.ports[0].postMessage({ type: 'CLAIM_DONE', controller: true });
        }).catch(function (e) {
          if (event.ports && event.ports[0]) {
            event.ports[0].postMessage({ type: 'CLAIM_DONE', controller: false, error: String((e && e.message) || e) });
          }
        })
      );
      break;
    case 'GET_SW_VERSION':
      // 离线回传 12 位缓存版本号，避免页面打开时联网 fetch sw.js
      if (event.ports && event.ports[0]) {
        event.ports[0].postMessage({ type: 'SW_VERSION', version: CACHE_VERSION });
      }
      break;
    case 'CACHE_STATUS':
      caches.open(CACHE_NAME).then(function(cache) {
        return cache.keys();
      }).then(function(keys) {
        event.source.postMessage({
          type: 'CACHE_STATUS_RESULT',
          count: keys.length,
          version: CACHE_VERSION
        });
      });
      break;
    // ========== 【2026-09-28】离线完整性自检 + 补齐 ==========
    // 背景（用户反馈）："离线打开秒开，联网时折叠开合每次都慢" —— 这正是**缓存里缺文件**的特征：
    //   缺的那些文件在线时被真实下载（慢），离线时快速失败但不影响页面（所以显得快）。
    // 成因：App Shell 的补齐（precacheRest）是在 SW activate 后 2.5s 才跑，而**折叠/关页面会终止 SW**，
    //   于是它常常跑不完 —— 缺的部分就一直在每次加载时现下载。
    // 这里让页面可以在空闲时主动问一次"还缺什么"，并当场补齐（在线时），下次折叠就纯缓存了。
    case 'CHECK_MISSING':
      checkMissing().then(function(missing) {
        if (event.ports && event.ports[0]) {
          event.ports[0].postMessage({ type: 'MISSING_RESULT', missing: missing.length, sample: missing.slice(0, 6) });
        }
      }).catch(function () {
        if (event.ports && event.ports[0]) event.ports[0].postMessage({ type: 'MISSING_RESULT', missing: -1, sample: [] });
      });
      break;
    case 'PRECACHE_REST':
      // 立即补齐（不等 2.5s），补完回执还剩多少
      event.waitUntil(
        precacheRest()
          .then(function() { return checkMissing(); })
          .then(function(missing) {
            if (event.ports && event.ports[0]) {
              event.ports[0].postMessage({ type: 'PRECACHE_REST_DONE', missing: missing.length });
            }
          })
          .catch(function () {
            if (event.ports && event.ports[0]) event.ports[0].postMessage({ type: 'PRECACHE_REST_DONE', missing: -1 });
          })
      );
      break;
  }
});

/**
 * 离线完整性自检：列出"App Shell 里声明了、但**当前缓存里没有**"的 URL。
 * 算法与 precacheRest 保持一致（同一份清单 buildPrecacheUrls），所以"missing=0"就等于
 * "下次折叠/刷新不会再因为缺文件而联网"。
 */
function checkMissing() {
  return buildPrecacheUrls().then(function(urls) {
    return caches.open(CACHE_NAME).then(function(cache) {
      return cache.keys().then(function(keys) {
        var have = {};
        keys.forEach(function(r) { have[r.url] = true; });
        return urls.filter(function(u) {
          if (u.replace(/^\.\//, '').indexOf('http') === 0) return false;
          var abs;
          try { abs = new URL(u, self.location.href).href; } catch (e) { return false; }
          return !have[abs];
        });
      });
    });
  });
}
