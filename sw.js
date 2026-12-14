/* Service Worker：网络优先 + 离线回退
 *
 * 为什么不是"缓存优先"：缓存优先会把旧版 dict.js 永久喂给页面（旧词典只有 1591 词，
 * 查 fun 会退化成 [fun]），而且连 sw.js 自己都换不掉。
 * 现在同源资源一律先走网络，拿不到（断网）才用缓存，既保证更新即时生效，又保持离线可用。
 *
 * iPhone 断网打不开的修复（2026-12-14）：
 * - install 只装核心 UI（~100KB，秒装完成）；3.3MB 词典改为后台逐文件装，
 *   失败互不影响。以前 addAll 把词典和页面绑在一起，手机上十几秒装不完被 iOS
 *   掐断后整个缓存为空且永不重试 → 断网连页面都打不开。
 * - activate 自检补装词典；页面每次打开也会发 message 触发补装（自愈）。
 * - navigation 请求用 fetch(req.url)：iOS WebKit 对 fetch(navigateRequest) 有兼容问题。
 */
var CACHE = 'transword-v47';
var CORE = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './dict-loader.js',
  './manifest.json',
  './icon.svg',
  './icon-192.png',
  './icon-512.png'
];
var DICTS = ['./dict.js', './cn-dict.js'];

// 词典逐文件独立缓存：一个失败不影响另一个，也不会拖垮 install
function cacheDicts() {
  return caches.open(CACHE).then(function (c) {
    return Promise.all(DICTS.map(function (u) {
      return caches.match(u, { ignoreSearch: true }).then(function (hit) {
        if (hit) return null;                    // 已缓存，跳过
        return c.add(u).catch(function () { return null; });
      });
    }));
  }).catch(function () {});
}

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE)
      .then(function (c) { return c.addAll(CORE); })
      .then(cacheDicts)
      .catch(function () {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        if (k !== CACHE) return caches.delete(k);
      }));
    }).then(function () {
      // 自检：新缓存里若没有词典（上一次装到一半被杀），立即补装
      return caches.open(CACHE).then(function (c) {
        return c.match('dict.js');
      }).then(function (hit) {
        if (!hit) return cacheDicts();
      });
    })
  );
  self.clients.claim();
});

// 页面每次打开发一条消息触发词典补装（自愈通道：install 失败过也能补上）。
// 必须包 e.waitUntil：iOS 会在几秒内杀掉"看起来空闲"的 SW，
// 3.3MB 词典下载不加 waitUntil 必然装到一半被杀。
self.addEventListener('message', function (e) {
  if (e.data === 'cache-dicts') {
    if (typeof e.waitUntil === 'function') e.waitUntil(cacheDicts());
    else cacheDicts();
  }
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;

  var url;
  try { url = new URL(req.url); } catch (err) { return; }

  // 跨域（翻译接口等）：只走网络，绝不缓存
  if (url.origin !== self.location.origin) {
    e.respondWith(fetch(req));
    return;
  }

  // 兼容入口：页面仍可 fetch('prepare-offline') 触发词典补装
  if (url.pathname.indexOf('/prepare-offline') >= 0) {
    e.respondWith(
      cacheDicts().then(function () {
        return caches.open(CACHE).then(function (c) {
          return c.match('dict.js');
        });
      }).then(function (hit) {
        return new Response(JSON.stringify({ ok: !!hit }), {
          headers: { 'Content-Type': 'application/json' }
        });
      })
    );
    return;
  }

  // 同源：网络优先（保证改完刷新就生效），失败再用缓存（保证离线可用）
  e.respondWith(
    // iOS WebKit 对 fetch(navigateRequest) 兼容性差，navigation 一律用 URL 字符串
    fetch(req.mode === 'navigate' ? req.url : req).then(function (res) {
      if (res && res.ok && res.type === 'basic') {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put(req, copy); }).catch(function () {});
      }
      return res;
    }).catch(function () {
      // 离线回退：先按带参数 URL 找，再按去掉 ?v= 的原始路径找（install 预缓存的是后者）
      return caches.match(req).then(function (hit) {
        if (hit) return hit;
        return caches.match(url.origin + url.pathname, { ignoreSearch: true });
      }).then(function (hit) {
        if (hit) return hit;
        if (req.mode === 'navigate') return caches.match('./index.html');
        return undefined;
      });
    })
  );
});
