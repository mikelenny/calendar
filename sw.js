/* 周计划时间表 - Service Worker
 * 策略：页面导航「联网优先，断网兜底」。
 *  - 联网：每次打开都向服务器取最新页面（带超时），拿到就返回新页面并写入当前缓存，
 *    这样发新版本后手机上直接就能更新，不需要清 Chrome 缓存，也不会丢本地数据；
 *  - 断网 / GitHub 慢或打不开：几秒内自动回退到本地缓存，秒开且离线可用。
 * 关键：升级版本时若网络不通，新缓存从旧缓存迁移；只有确认新缓存有入口
 * 才删除旧缓存，避免「新缓存空 + 旧缓存被删」导致彻底打不开。
 */
var CACHE = "weekly-planner-v29";
var CORE = ["./", "./index.html", "./weekly-planner.html", "./manifest.webmanifest", "./icon.svg"];
var TIMEOUT = 3000;
var NAV_TIMEOUT = 3500;

function putCache(key, res) {
  if (!res || !res.ok) return;
  var copy = res.clone();
  caches.open(CACHE).then(function (c) { c.put(key, copy); }).catch(function () {});
}

/* 带超时的网络请求（no-store 绕过 HTTP 缓存）；超时即放弃，交给缓存兜底 */
function net(req, ms) {
  var ac = (typeof AbortController !== "undefined") ? new AbortController() : null;
  var timer = setTimeout(function () { if (ac) ac.abort(); }, ms || TIMEOUT);
  var opt = ac ? { signal: ac.signal, cache: "no-store" } : { cache: "no-store" };
  return fetch(req, opt).then(
    function (res) { clearTimeout(timer); return res; },
    function (err) { clearTimeout(timer); throw err; }
  );
}

/* 判断某缓存里是否有可用入口页 */
function hasEntry(name) {
  return caches.open(name).then(function (c) {
    return c.match("./index.html").then(function (r) { return !!r; });
  }).catch(function () { return false; });
}

/* 从所有版本缓存里找入口页：老版本缓存也能救急，不限定当前版本 */
function findEntry() {
  return caches.keys().then(function (keys) {
    /* 当前版本优先，其次新版本优先 */
    keys.sort(function (a, b) {
      if (a === CACHE) return -1;
      if (b === CACHE) return 1;
      return a < b ? 1 : -1;
    });
    return keys.reduce(function (chain, k) {
      return chain.then(function (found) {
        if (found) return found;
        return caches.open(k).then(function (c) {
          return c.match("./index.html").then(function (r) {
            return r || c.match("./weekly-planner.html");
          }).catch(function () { return null; });
        }).catch(function () { return null; });
      });
    }, Promise.resolve(null));
  });
}

/* install：先抓网络，抓不到就从旧缓存迁移，保证新缓存永不为空 */
self.addEventListener("install", function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (cache) {
      return Promise.all(CORE.map(function (url) {
        return net(url, TIMEOUT).then(function (res) {
          if (res.ok) return cache.put(url, res.clone());
        }).catch(function () {});
      }));
    }).then(function () {
      return hasEntry(CACHE).then(function (ok) {
        if (ok) return;
        /* 新缓存没有入口（离线升级）：把旧缓存全部复制过来 */
        return caches.keys().then(function (keys) {
          return keys.reduce(function (chain, k) {
            return chain.then(function () {
              if (k === CACHE) return;
              return caches.open(k).then(function (old) {
                return old.keys().then(function (reqs) {
                  return Promise.all(reqs.map(function (r) {
                    return old.match(r).then(function (res) {
                      if (res) return cache.put(r, res.clone());
                    }).catch(function () {});
                  }));
                });
              }).catch(function () {});
            });
          }, Promise.resolve());
        });
      });
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (e) {
  e.waitUntil(
    hasEntry(CACHE).then(function (valid) {
      /* 新缓存不可用就绝不删旧缓存，否则离线时会彻底白屏 */
      if (!valid) return;
      return caches.keys().then(function (keys) {
        return Promise.all(keys.map(function (k) {
          return k === CACHE ? null : caches.delete(k);
        }));
      });
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  /* 页面导航：联网优先（每次检查更新），断网/超时回退本地缓存 */
  if (req.mode === "navigate") {
    e.respondWith(
      net(req, NAV_TIMEOUT).then(function (res) {
        if (res && res.ok) {
          putCache(req, res);
          putCache("./index.html", res);
          return res;
        }
        throw new Error("bad navigation response");
      }).catch(function () {
        return caches.match(req, { ignoreSearch: true }).then(function (hit) {
          return hit || findEntry();
        }).then(function (hit) {
          if (hit) return hit;
          return new Response(
            '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:15px/1.6 sans-serif;padding:24px;color:#334155"><b>当前网络不可用</b><p>页面还没有缓存成功。请联网后再打开一次，之后即可离线使用；已填写的计划保存在本机，不会丢失。</p></body>',
            { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } }
          );
        });
      })
    );
    return;
  }

  /* sw.js 本身永远走网络，避免拿到旧脚本 */
  if (url.pathname.slice(-6) === "/sw.js" || url.pathname === "/sw.js") {
    e.respondWith(net(req, TIMEOUT).catch(function () { return caches.match(req); }));
    return;
  }

  /* 静态资源：缓存优先 + 后台更新；未缓存时网络带超时 */
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then(function (cached) {
      if (cached) {
        net(req, TIMEOUT).then(function (res) { putCache(req, res); }).catch(function () {});
        return cached;
      }
      return net(req, TIMEOUT).then(function (res) {
        putCache(req, res);
        return res;
      }).catch(function () {
        if (/\.html?$/.test(url.pathname)) return findEntry();
        return new Response("", { status: 504, statusText: "Offline" });
      });
    })
  );
});
