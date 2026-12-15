/* 周计划时间表 - Service Worker
 * 策略：本地缓存优先。页面导航只要本地有入口就立刻返回，网络更新放后台；
 * 所有网络请求带超时，离线或 GitHub 慢时绝不阻塞首屏。
 * 关键：升级版本时若网络不通，新缓存从旧缓存迁移；只有确认新缓存有入口
 * 才删除旧缓存，避免「新缓存空 + 旧缓存被删」导致彻底打不开。
 */
var CACHE = "weekly-planner-v24";
var CORE = ["./", "./index.html", "./weekly-planner.html", "./manifest.webmanifest", "./icon.svg"];
var TIMEOUT = 3500;

function putCache(key, res) {
  if (!res || !res.ok) return;
  caches.open(CACHE).then(function (c) { c.put(key, res.clone()); }).catch(function () {});
}

/* 带超时的网络请求：超时即放弃，交给缓存兜底 */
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

  /* 页面导航：本地有缓存就秒出，后台再更新，不等待 GitHub */
  if (req.mode === "navigate") {
    e.respondWith(
      caches.match(req).then(function (hit) {
        if (hit) {
          net(req, TIMEOUT).then(function (res) { putCache(req, res); }).catch(function () {});
          return hit;
        }
        return findEntry().then(function (entry) {
          if (entry) {
            net(req, TIMEOUT).then(function (res) { putCache(req, res); }).catch(function () {});
            return entry;
          }
          return net(req, TIMEOUT).then(function (res) {
            putCache(req, res);
            return res;
          }).catch(function () {
            return findEntry();
          });
        });
      })
    );
    return;
  }

  /* 静态资源：缓存优先 + 后台更新；未缓存时网络带超时 */
  e.respondWith(
    caches.match(req).then(function (cached) {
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
