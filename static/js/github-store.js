/* GitHub-only 存储层（零令牌、零服务器）
 *
 * 读：
 *   静态分片（本站 Pages，秒开）：
 *     data/index/cats.json                  分类摘要（首屏 1KB）
 *     data/index/manifest.json              分片清单（每片带条数）
 *     data/index/cards/all-NNN.json         全部菜品卡片（5000/片）
 *     data/index/cards/cat-<key>-NNN.json   单分类卡片（切分类只下一次）
 *     data/index/cards/missing-NNN.json     待补全卡片
 *     data/index/lookup/lookup-NNN.json     id -> 卡片（id % 512）
 *     data/index/search.json                [id, 标题] 轻量搜索表
 *     data/index/ingredients.json           食材 -> 菜品 id
 *     data/variants/part-XX.json            同名多做法分组
 *   新鲜数据（raw.githubusercontent.com，绕过 Pages 构建延迟）：
 *     data/details/part-NNN.json            详情（id % 256）
 *     data/store/db.json                    用户 / 订单 / 搭配
 *
 * 写：提交预填 GitHub Issue → Actions(scripts/gh_backend.py) → 写回 data/store/*
 */
(function () {
  "use strict";

  var CFG = { owner: "liziwei626", repo: "diancan", branch: "main" };
  var realFetch = window.fetch ? window.fetch.bind(window) : null;

  window.GHStore = {
    config: CFG,
    repoUrl: function () {
      return "https://github.com/" + CFG.owner + "/" + CFG.repo;
    },
  };

  // ---------------- 基础工具 ----------------
  async function pbkdf2(password, saltHex, iterations) {
    var salt = hexToBytes(saltHex);
    var key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(password), { name: "PBKDF2" }, false, ["deriveBits"]
    );
    var bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt: salt, iterations: iterations || 150000, hash: "SHA-256" },
      key, 256
    );
    return bytesToHex(new Uint8Array(bits));
  }
  function bytesToHex(bytes) {
    return Array.prototype.map.call(bytes, function (b) {
      return b.toString(16).padStart(2, "0");
    }).join("");
  }
  function hexToBytes(hex) {
    var out = new Uint8Array(hex.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }
  function randHex(n) {
    var b = new Uint8Array(n);
    crypto.getRandomValues(b);
    return bytesToHex(b);
  }
  function pad3(n) {
    n = String(n);
    while (n.length < 3) n = "0" + n;
    return n;
  }
  function normImg(img) {
    if (!img) return null;
    if (img.indexOf("http") === 0) return img;
    if (img.indexOf("static/") === 0) return img;
    return "static/images/recipes/" + String(img).replace(/^\//, "");
  }
  function srcUrl(id, source) {
    if (source === "xiangha" || !source) return "https://www.xiangha.cn/caipu/" + id + ".html";
    return null;
  }

  // ---------------- 通用 JSON 读取（内存缓存 + 可绕过缓存） ----------------
  var CACHE = {};
  function jget(path, opt) {
    opt = opt || {};
    var rev = opt.rev || CFG.branch;
    var key = (opt.raw ? "raw:" : "pg:") + (opt.bust ? "bust:" : "") + rev + ":" + path;
    if (!opt.fresh && CACHE[key]) return CACHE[key];
    var url = opt.raw
      ? "https://raw.githubusercontent.com/" + CFG.owner + "/" + CFG.repo + "/" + rev + "/" + path
      : path;
    if (opt.bust) url += (url.indexOf("?") >= 0 ? "&" : "?") + "t=" + Date.now();
    var p = (async function () {
      var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, opt.timeout || 6000) : null;
      try {
        var r = await realFetch(url, {
          cache: opt.raw ? "no-store" : "no-cache",
          signal: ctrl ? ctrl.signal : undefined,
        });
        if (!r.ok) throw new Error("HTTP " + r.status);
        return await r.json();
      } catch (e) {
        if (!opt.fresh) delete CACHE[key];
        return null;
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
    if (!opt.fresh) CACHE[key] = p;
    return p;
  }

  /* 最新提交 SHA：raw.githubusercontent 按 URL 缓存约 5 分钟，
     用 <sha> 取代 main 可以得到"刚刚写入"的版本。仅补全等待时才会用到。 */
  var SHA = null, SHA_AT = 0;
  async function latestSha() {
    var now = Date.now();
    if (SHA && now - SHA_AT < 60000) return SHA;
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 4000) : null;
    try {
      var r = await realFetch("https://api.github.com/repos/" + CFG.owner + "/" + CFG.repo + "/commits/main", {
        cache: "no-store",
        headers: { Accept: "application/vnd.github+json" },
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (!r.ok) return SHA;
      var j = await r.json();
      if (j && j.sha) { SHA = j.sha; SHA_AT = now; }
    } catch (e) { /* 超出限额时退回 main */ }
    finally { if (timer) clearTimeout(timer); }
    return SHA;
  }

  // ---------------- 清单 / 分类 ----------------
  var CATS = null;
  var MANIFEST = null;
  var EMPTY_MANIFEST = {
    total: 0, titled_count: 0, group_count: 0, detail_count: 0, missing_count: 0,
    lookup_buckets: 512, detail_buckets: 256, all: [], missing: [], categories: [],
  };

  async function cats() {
    if (CATS) return CATS;
    if (window.__CATS__) { CATS = window.__CATS__; return CATS; }
    CATS = (await jget("data/index/cats.json")) || (await manifest());
    return CATS;
  }
  async function manifest() {
    if (MANIFEST) return MANIFEST;
    if (window.__MANIFEST__) {
      MANIFEST = window.__MANIFEST__;
      return MANIFEST;
    }
    MANIFEST = (await jget("data/index/manifest.json")) || EMPTY_MANIFEST;
    if (!MANIFEST.all) MANIFEST = EMPTY_MANIFEST;
    return MANIFEST;
  }
  function catEntry(m, name) {
    var arr = m.categories || [];
    for (var i = 0; i < arr.length; i++) if (arr[i].name === name) return arr[i];
    return null;
  }

  // 预热：脚本一加载就并行取摘要、清单和首片卡片，与页面解析重叠，首屏更快
  var WARM = (async function () {
    var m = await manifest();
    if (m.all && m.all.length) jget(m.all[0][0]);
    return m;
  })();

  // ---------------- 卡片 ----------------
  function cardOf(a) {
    return {
      id: a[0],
      title: a[1],
      category: a[2] || "其他",
      image_url: normImg(a[3]),
      n: a[4] || 1,
      has_detail: !!a[5],
      g: a[6] || null,
      source: a[7] || "xiangha",
    };
  }
  function cardFromLookup(a) {
    return {
      id: a[0], title: a[1], category: a[2] || "其他", image_url: normImg(a[3]),
      n: 1, has_detail: true, g: a[4] || null, source: a[5] || "xiangha",
      source_url: a[6] || null,
    };
  }

  /* 分片分页：按清单里的条数跳过整片，只下载当前页所在的那一片 */
  async function pageOf(files, page, size) {
    var start = (page - 1) * size;
    var acc = 0;
    var out = [];
    for (var i = 0; i < files.length; i++) {
      var f = files[i][0], c = files[i][1];
      if (acc + c <= start) { acc += c; continue; }
      var arr = await jget(f);
      if (!arr) { acc += c; continue; }
      for (var k = 0; k < arr.length; k++) {
        if (acc >= start && out.length < size) out.push(cardOf(arr[k]));
        acc++;
        if (out.length >= size) return out;
      }
    }
    return out;
  }

  /* id -> 卡片：只下载涉及的 lookup 桶 */
  async function cardsByIds(ids) {
    var m = await manifest();
    var nb = m.lookup_buckets || 512;
    var buckets = {};
    ids.forEach(function (id) {
      var b = Number(id) % nb;
      (buckets[b] = buckets[b] || []).push(Number(id));
    });
    var found = {};
    await Promise.all(Object.keys(buckets).map(async function (b) {
      var rows = await jget("data/index/lookup/lookup-" + pad3(b) + ".json");
      if (!rows) return;
      var want = {};
      buckets[b].forEach(function (id) { want[id] = 1; });
      for (var i = 0; i < rows.length; i++) {
        if (want[rows[i][0]]) found[rows[i][0]] = cardFromLookup(rows[i]);
      }
    }));
    return ids.map(function (id) { return found[Number(id)]; }).filter(Boolean);
  }

  async function cardById(id) {
    var list = await cardsByIds([id]);
    return list.length ? list[0] : null;
  }

  // ---------------- 详情（每条一个文件，raw 直读，写完即可见） ----------------
  async function detailOf(id, fresh) {
    var path = "data/details/" + Number(id) + ".json";
    // 刚请求过补全：raw(最新提交) 与 Pages 兜底并行，谁先有结果用谁
    if (fresh) {
      var pagesP = jget(path, { fresh: true, bust: true, timeout: 6000 });
      var rawP = (async function () {
        var sha = await latestSha();
        if (sha) {
          var fp = await jget(path, { raw: true, fresh: true, rev: sha, timeout: 6000 });
          if (fp) return fp;
        }
        return await jget(path, { raw: true, fresh: true, bust: true, timeout: 6000 });
      })();
      var both = await Promise.all([rawP, pagesP]);
      return both[0] || both[1] || null;
    }
    // 平时优先读本站 Pages（同源 CDN，国内可用），没有再回退 raw
    var local = await jget(path, { timeout: 6000 });
    if (local) return local;
    return await jget(path, { raw: true, timeout: 6000 });
  }

  async function variantGroup(gid) {
    if (!gid || gid.length < 2) return null;
    var part = await jget("data/variants/part-" + gid.slice(0, 2) + ".json");
    if (!part) return null;
    return part[gid] || null;
  }

  // ---------------- 搜索 ----------------
  var SEARCH = null;
  async function searchTable() {
    if (SEARCH) return SEARCH;
    SEARCH = (await jget("data/index/search.json")) || [];
    return SEARCH;
  }
  var ING = null;
  async function ingredients() {
    if (ING) return ING;
    ING = (await jget("data/index/ingredients.json")) || {};
    return ING;
  }

  // ---------------- 会话 / 购物车 ----------------
  var L_USERS = "local_users";
  var L_ORDERS = "local_orders";
  var L_COMBOS = "local_combos";
  function lget(key, def) {
    try {
      var v = localStorage.getItem(key);
      return v ? JSON.parse(v) : def;
    } catch (e) { return def; }
  }
  function lset(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {}
  }
  function localUsers() { return lget(L_USERS, {}); }
  function localOrders() { return lget(L_ORDERS, []); }
  function localCombos() { return lget(L_COMBOS, []); }

  function session() {
    try { return JSON.parse(localStorage.getItem("session_user") || "null"); } catch (e) { return null; }
  }
  function setSession(u) {
    if (u) localStorage.setItem("session_user", JSON.stringify(u));
    else localStorage.removeItem("session_user");
  }
  function cartKey() {
    var s = session();
    return s ? "cart_" + s.username : null;
  }
  function getCart() {
    var k = cartKey();
    if (!k) return {};
    try { return JSON.parse(localStorage.getItem(k) || "{}"); } catch (e) { return {}; }
  }
  function setCart(c) {
    var k = cartKey();
    if (k) localStorage.setItem(k, JSON.stringify(c));
  }

  // ---------------- db.json（raw，写入后 1 分钟内可见） ----------------
  var DB = null;
  var DB_PROMISE = null;
  async function loadDb(force) {
    if (DB && !force) return DB;
    if (!DB_PROMISE || force) {
      DB_PROMISE = (async function () {
        // 优先同源 Pages（随数据工作流自动重建），raw 仅作兜底
        var d = await jget("data/store/db.json", { fresh: true, bust: true, timeout: 6000 });
        if (!d) d = await jget("data/store/db.json", { raw: true, fresh: true, timeout: 6000 });
        if (!d) d = { users: {}, orders: {}, combos: {} };
        if (!d.users) d.users = {};
        if (!d.orders) d.orders = {};
        if (!d.combos) d.combos = {};
        DB = d;
        return DB;
      })();
    }
    return DB_PROMISE;
  }

  // ---------------- 写入入口：预填 GitHub Issue ----------------
  function newIssueUrl(title, bodyObj) {
    var url = "https://github.com/" + CFG.owner + "/" + CFG.repo + "/issues/new?title=" +
      encodeURIComponent(title);
    if (bodyObj) url += "&body=" + encodeURIComponent(JSON.stringify(bodyObj, null, 2));
    return url;
  }

  // ---------------- 响应封装 ----------------
  function jsonResponse(body, status) {
    return new Response(JSON.stringify(body === undefined ? null : body), {
      status: status || 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  function result(status, detail) { return { __status: status, __body: { detail: detail } }; }
  function ok(body, status) { return { __status: status || 200, __body: body }; }

  // ---------------- 路由 ----------------
  async function handle(method, path, query, body) {
    var m;

    if (path === "/api/health") {
      return ok({ status: "ok", app: "菜谱小站", storage: "github-pages+issues" });
    }
    if (path === "/api/store/status") {
      return ok({ configured: true, mode: "issues", owner: CFG.owner, repo: CFG.repo, branch: CFG.branch });
    }

    // ---- 分类（只读 1KB 摘要，不再触发全量索引下载） ----
    if (path === "/api/categories" && method === "GET") {
      var c0 = await cats();
      return ok({
        total: c0.total || 0,
        group_count: c0.group_count || 0,
        titled_count: c0.titled_count || c0.group_count || 0,
        detail_count: c0.detail_count || 0,
        missing_count: c0.missing_count || 0,
        items: (c0.categories || []).map(function (x) { return { name: x.name, count: x.count }; }),
      });
    }

    // ---- 列表：无筛选按页拉一片；分类只拉该分类；搜索只拉涉及的分桶 ----
    if (path === "/api/recipes" && method === "GET") {
      var mf = await manifest();
      var q = (query.get("q") || "").trim();
      var cat = query.get("category") || "";
      var detail = query.get("detail") || "";
      var page = Math.max(1, Number(query.get("page") || 1));
      var size = Math.max(1, Number(query.get("page_size") || 24));
      var items = [];
      var total = 0;

      if (q) {
        var table = await searchTable();
        var needle = q.toLowerCase();
        var hit = [];
        for (var i = 0; i < table.length; i++) {
          if (String(table[i][1]).toLowerCase().indexOf(needle) >= 0) hit.push(table[i][0]);
        }
        total = hit.length;
        items = await cardsByIds(hit.slice((page - 1) * size, page * size));
      } else if (cat) {
        var ce = catEntry(mf, cat);
        total = ce ? ce.count : 0;
        items = ce ? await pageOf(ce.files, page, size) : [];
      } else if (detail === "missing") {
        total = mf.missing_count || 0;
        items = await pageOf(mf.missing || [], page, size);
      } else if (detail === "ready") {
        // 有详情的菜品数量有限：直接按 id 表过滤（懒加载，命中缓存后瞬时）
        var ing2 = await ingredients();
        var readyIds = {};
        Object.keys(ing2).forEach(function (k) {
          (ing2[k] || []).forEach(function (id) { readyIds[id] = 1; });
        });
        var ids = Object.keys(readyIds).map(Number).sort(function (a, b) { return a - b; });
        total = ids.length;
        items = await cardsByIds(ids.slice((page - 1) * size, page * size));
      } else {
        total = mf.group_count || 0;
        items = await pageOf(mf.all || [], page, size);
      }
      return ok({ total: total, page: page, page_size: size, items: items });
    }

    // ---- 按食材反查：读预生成的倒排表（600KB），不下 10MB 详情 ----
    if (path === "/api/recipes/search") {
      var ingRaw = (query.get("ingredient") || "").trim().toLowerCase();
      var terms = ingRaw.split(/[\s,，、+]+/).filter(function (x) { return x; });
      var page2 = Math.max(1, Number(query.get("page") || 1));
      var size2 = Math.max(1, Number(query.get("page_size") || 20));
      var map = await ingredients();
      var ids2 = [];
      if (terms.length) {
        var sets = terms.map(function (term) {
          var hitSet = {};
          Object.keys(map).forEach(function (k) {
            if (k.toLowerCase().indexOf(term) >= 0) {
              (map[k] || []).forEach(function (id) { hitSet[id] = 1; });
            }
          });
          return hitSet;
        });
        // 多个食材取交集：同时包含所有输入食材的菜谱
        Object.keys(sets[0]).forEach(function (id) {
          if (sets.every(function (s) { return s[id]; })) ids2.push(Number(id));
        });
      }
      var seen2 = {};
      var uniq = [];
      ids2.forEach(function (i) { if (!seen2[i]) { seen2[i] = 1; uniq.push(i); } });
      uniq.sort(function (a, b) { return a - b; });
      var cards2 = await cardsByIds(uniq.slice((page2 - 1) * size2, page2 * size2));
      return ok({ total: uniq.length, page: page2, page_size: size2, items: cards2 });
    }

    // ---- 详情：1 张卡片 + 1 个详情桶（约 45KB），多做法再拉详情桶 ----
    m = path.match(/^\/api\/recipes\/(\d+)$/);
    if (m) {
      var rid = Number(m[1]);
      var fresh = query.get("fresh") === "1";
      var entry = await cardById(rid);
      if (!entry) return result(404, "菜谱不存在");
      var d = await detailOf(rid, fresh);
      var out = {
        id: rid,
        title: entry.title,
        category: entry.category,
        source: entry.source,
        source_url: entry.source_url || srcUrl(rid, entry.source),
        image_url: entry.image_url,
        has_detail: !!d,
        ingredients: d ? d.ingredients : [],
        steps: d ? d.steps : [],
        description: d ? d.description : null,
      };
      if (entry.g) {
        var grp = await variantGroup(entry.g);
        if (grp && grp.n > 1) {
          out.group = { title: grp.t, total: grp.n };
          // 做法太多时只返回前 24 个标签，避免一次拉几百个详情分桶
          out.variants = grp.v.slice(0, 24).map(function (x, idx) {
            var inline = x[0] === rid ? d : null;
            return {
              index: idx + 1,
              id: x[0],
              title: x[1],
              image_url: normImg(x[2]),
              has_detail: !!(x[3] || inline),
              ingredients: inline ? inline.ingredients : null,
              steps: inline ? inline.steps : null,
              description: inline ? inline.description : null,
              lazy: !inline && !!x[3],
              source_url: srcUrl(x[0], "xiangha"),
            };
          });
        }
      }
      return ok(out);
    }

    // ---- 认证 ----
    if (path === "/api/auth/me" && method === "GET") {
      return ok(session());
    }
    if (path === "/api/auth/register" && method === "POST") {
      var uname = String(body.username || "").trim();
      var email = String(body.email || "").trim();
      if (uname.length < 3) return result(400, "用户名至少 3 个字符");
      if (String(body.password || "").length < 8) return result(400, "密码至少 8 个字符");
      if (!/^[\w\u4e00-\u9fa5.-]{3,64}$/.test(uname)) return result(400, "用户名含非法字符");
      var users0 = localUsers();
      if (users0[uname.toLowerCase()]) return result(400, "用户名已被占用");
      if (email) {
        for (var lk in users0) {
          if (String(users0[lk].email || "").toLowerCase() === email.toLowerCase()) {
            return result(400, "邮箱已被占用");
          }
        }
      }
      var db = await loadDb();
      if (db.users && db.users[uname.toLowerCase()]) return result(400, "用户名已被占用");
      if (email) {
        for (var uk in db.users) {
          if (String(db.users[uk].email || "").toLowerCase() === email.toLowerCase()) {
            return result(400, "邮箱已被占用");
          }
        }
      }
      var salt = randHex(16);
      var hash = await pbkdf2(body.password, salt);
      var email2 = email || (uname + "@local");
      var user0 = {
        username: uname,
        email: email2,
        salt: salt,
        hash: hash,
        iterations: 150000,
        role: "user",
        created_at: new Date().toISOString(),
      };
      users0[uname.toLowerCase()] = user0;
      lset(L_USERS, users0);
      var pub = { username: uname, email: email2, role: "user", created_at: user0.created_at };
      setSession(pub);
      return ok(pub, 201);
    }
    if (path === "/api/auth/login" && method === "POST") {
      var idf = String(body.username || "").trim();
      if (!idf) return result(400, "请输入用户名");
      var lower = idf.toLowerCase();
      var rec = null;
      var lu = localUsers();
      for (var k1 in lu) {
        if (String(lu[k1].username || "").toLowerCase() === lower ||
            String(lu[k1].email || "").toLowerCase() === lower) {
          rec = lu[k1];
          break;
        }
      }
      if (!rec) {
        var db2 = await loadDb(true);
        rec = db2.users[lower] || null;
        if (!rec) {
          for (var uk2 in db2.users) {
            if (String(db2.users[uk2].email || "").toLowerCase() === lower) {
              rec = db2.users[uk2];
              break;
            }
          }
        }
      }
      if (!rec) return result(401, "用户名或密码错误");
      var calc = await pbkdf2(body.password || "", rec.salt, rec.iterations || 150000);
      if (calc !== rec.hash) return result(401, "用户名或密码错误");
      var pub2 = {
        username: rec.username, email: rec.email, role: rec.role || "user",
        created_at: rec.created_at,
      };
      setSession(pub2);
      return ok(pub2);
    }
    if (path === "/api/auth/logout" && method === "POST") {
      setSession(null);
      return ok({ detail: "已登出" });
    }

    // ---- 购物车（本地） ----
    var me = session();
    if (path.indexOf("/api/cart") === 0) {
      if (!me) return result(401, "请先登录");
      var cart = getCart();
      var cartIds = Object.keys(cart).map(Number);
      var cartCards = cartIds.length ? await cardsByIds(cartIds) : [];
      var byId = {};
      cartCards.forEach(function (c) { byId[c.id] = c; });

      var cartOut = function () {
        var citems = [];
        var total = 0;
        Object.keys(cart).sort(function (a, b) { return Number(a) - Number(b); }).forEach(function (id) {
          var r = byId[Number(id)];
          citems.push({
            recipe_id: Number(id),
            title: r ? r.title : "(已下架)",
            image_url: r ? r.image_url : null,
            quantity: cart[id],
          });
          total += cart[id];
        });
        return { items: citems, total_quantity: total };
      };

      if (path === "/api/cart" && method === "GET") return ok(cartOut());
      if (path === "/api/cart" && method === "POST") {
        var crid = Number(body.recipe_id);
        var added = await cardById(crid);
        if (!added) return result(404, "菜谱不存在");
        cart[crid] = Math.min(99, (cart[crid] || 0) + Math.max(1, Number(body.quantity) || 1));
        setCart(cart);
        byId[crid] = added;
        return ok(cartOut());
      }
      m = path.match(/^\/api\/cart\/(\d+)$/);
      if (m) {
        var cid = Number(m[1]);
        if (!(cid in cart)) return result(404, "购物车中没有该菜谱");
        if (method === "PATCH") {
          var nq = Number(body.quantity);
          if (nq === 0) delete cart[cid];
          else cart[cid] = Math.max(0, Math.min(99, nq));
        } else if (method === "DELETE") {
          delete cart[cid];
        }
        setCart(cart);
        return ok(cartOut());
      }
    }

    // ---- 订单 ----
    if (path.indexOf("/api/orders") === 0) {
      if (!me) return result(401, "请先登录");

      if (path === "/api/orders" && method === "POST") {
        var cart2 = getCart();
        var ids3 = Object.keys(cart2);
        if (!ids3.length) return result(400, "购物车是空的");
        var cds = await cardsByIds(ids3.map(Number));
        var cby = {};
        cds.forEach(function (c) { cby[c.id] = c; });
        var oitems = ids3.map(function (id) {
          var r0 = cby[Number(id)];
          return { recipe_id: Number(id), recipe_title: r0 ? r0.title : null, quantity: cart2[id] };
        });
        var oid = Date.now() * 1000 + Math.floor(Math.random() * 1000);
        var newOrder = {
          id: oid,
          username: me.username,
          status: "pending",
          created_at: new Date().toISOString(),
          items: oitems,
          local: true,
        };
        var allOrders = localOrders();
        allOrders.push(newOrder);
        lset(L_ORDERS, allOrders);
        setCart({});
        newOrder.issue_url = newIssueUrl("[下单] " + me.username, { items: oitems });
        return ok(newOrder, 201);
      }

      var db3 = await loadDb(false);
      var all = Object.keys(db3.orders).map(function (k) { return db3.orders[k]; });
      localOrders().forEach(function (o) {
        all.push(Object.assign({}, o, {
          issue_url: newIssueUrl("[下单] " + o.username, { items: o.items }),
        }));
      });

      if (path === "/api/orders" && method === "GET") {
        return ok(all.filter(function (o) { return o.username === me.username; })
          .sort(function (a, b) { return b.id - a.id; }));
      }
      m = path.match(/^\/api\/orders\/(\d+)$/);
      if (m && method === "GET") {
        var o1 = db3.orders[m[1]];
        if (!o1) {
          o1 = localOrders().filter(function (o) { return String(o.id) === String(m[1]); })[0] || null;
        }
        if (!o1 || o1.username !== me.username) return result(404, "订单不存在");
        return ok(o1);
      }
    }

    // ---- 管理员 ----
    if (path.indexOf("/api/admin") === 0) {
      if (!me) return result(401, "请先登录");
      if (me.role !== "admin") return result(403, "需要管理员权限");

      if (path === "/api/admin/orders" && method === "GET") {
        var st = query.get("status") || "";
        var db4 = await loadDb(false);
        var adminAll = Object.keys(db4.orders).map(function (k) { return db4.orders[k]; });
        localOrders().forEach(function (o) { adminAll.push(Object.assign({}, o, { local: true })); });
        return ok(adminAll
          .filter(function (o) { return !st || o.status === st; })
          .sort(function (a, b) { return b.id - a.id; })
          .map(function (o) {
            return {
              id: o.id, user_id: o.username, username: o.username, status: o.status,
              created_at: o.created_at, notified_at: o.notified_at, items: o.items, local: !!o.local,
            };
          }));
      }
      m = path.match(/^\/api\/admin\/orders\/(\d+)\/status$/);
      if (m && method === "PATCH") {
        var valid = ["pending", "confirmed", "cancelled"];
        if (valid.indexOf(body.status) < 0) return result(400, "无效的订单状态");
        var localList = localOrders();
        var localOrder = localList.filter(function (o) { return String(o.id) === String(m[1]); })[0];
        if (localOrder) {
          localOrder.status = body.status;
          localOrder.handled_at = new Date().toISOString();
          lset(L_ORDERS, localList);
          return ok({ id: Number(m[1]), status: body.status, local: true });
        }
        var verb = body.status === "confirmed" ? "确认订单" : (body.status === "cancelled" ? "取消订单" : "重置订单");
        return ok({
          id: Number(m[1]),
          status: body.status,
          pending: true,
          issue_url: newIssueUrl("[" + verb + "] " + m[1], null),
        });
      }
    }

    // ---- 按需补全 ----
    if (path === "/api/queue" && method === "POST") {
      var qid = Number(body.id);
      if (!qid) return result(400, "缺少菜谱ID");
      var qentry = await cardById(qid);
      if (!qentry) return result(404, "菜谱不存在");
      var qd = await detailOf(qid, false);
      if (qd) return ok({ queued: false, has_detail: true });
      return ok({
        queued: true,
        has_detail: false,
        issue_url: newIssueUrl("[补全] " + qid, null),
        eta_seconds: 90,
      });
    }

    // ---- 自由搭配 ----
    if (path.indexOf("/api/combos") === 0) {
      if (!me) return result(401, "请先登录");

      if (path === "/api/combos" && method === "GET") {
        var db5 = await loadDb(false);
        var comboAll = Object.keys(db5.combos).map(function (k) { return db5.combos[k]; });
        localCombos().forEach(function (c) { comboAll.push(c); });
        return ok(comboAll
          .filter(function (c) { return c.username === me.username; })
          .sort(function (a, b) { return b.id - a.id; }));
      }
      if (path === "/api/combos" && method === "POST") {
        var cids = body.recipe_ids || [];
        if (!cids.length) return result(400, "请至少选择一道菜");
        var ccards = await cardsByIds(cids.map(Number));
        var cby2 = {};
        ccards.forEach(function (c) { cby2[c.id] = c; });
        var citems2 = cids.map(function (id) {
          var r = cby2[Number(id)];
          return { recipe_id: Number(id), title: r ? r.title : null };
        });
        var title2 = String(body.title || "我的搭配");
        var cid2 = Date.now() * 1000 + Math.floor(Math.random() * 1000);
        var newCombo = {
          id: cid2,
          username: me.username,
          title: title2,
          items: citems2,
          created_at: new Date().toISOString(),
          local: true,
        };
        var cList = localCombos();
        cList.push(newCombo);
        lset(L_COMBOS, cList);
        return ok(newCombo, 201);
      }
      m = path.match(/^\/api\/combos\/(\d+)$/);
      if (m && method === "DELETE") {
        var delId = String(m[1]);
        var cList2 = localCombos().filter(function (c) {
          return !(String(c.id) === delId && c.username === me.username);
        });
        lset(L_COMBOS, cList2);
        return ok({ detail: "已删除" });
      }
    }

    return result(404, "接口不存在: " + path);
  }

  // ---------------- fetch 拦截 ----------------
  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    if (url.indexOf("/api/") !== 0) return realFetch(input, init);
    var method = ((init && init.method) || "GET").toUpperCase();
    var body = {};
    if (init && typeof init.body === "string") {
      try { body = JSON.parse(init.body); } catch (e) {}
    }
    var qi = url.indexOf("?");
    var path = qi >= 0 ? url.substring(0, qi) : url;
    var query = new URLSearchParams(qi >= 0 ? url.substring(qi + 1) : "");
    return handle(method, path, query, body)
      .then(function (r) { return jsonResponse(r.__body, r.__status); })
      .catch(function (e) {
        return jsonResponse({ detail: "存储请求失败: " + (e && e.message ? e.message : e) }, 500);
      });
  };
})();
