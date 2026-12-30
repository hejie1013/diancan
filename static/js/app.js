/* 页面与数据层之间只走 fetch，不依赖客户端桥接。 */
async function api(path, options = {}) {
  const init = { credentials: "include", ...options };
  if (init.body && typeof init.body !== "string") {
    init.headers = { "Content-Type": "application/json", ...init.headers };
    init.body = JSON.stringify(init.body);
  }
  let response;
  try {
    response = await fetch(path, init);
  } catch (e) {
    throw new Error("无法连接，请检查网络后重试");
  }
  const json = (response.headers.get("content-type") || "").includes("json");
  const data = response.status === 204 || !json ? null : await response.json();
  if (!response.ok || (!json && response.status !== 204)) {
    const detail = data && (data.detail || data.message || data.error);
    const error = new Error(typeof detail === "string" ? detail : `请求失败（${response.status}），请重试`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

(() => {
  "use strict";
  const page = document.body.dataset.page;
  const $ = id => document.getElementById(id);
  const esc = value => String(value == null ? "" : value).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[c]);
  const number = n => Number(n || 0).toLocaleString("zh-CN");
  const positive = n => Number.isSafeInteger(Number(n)) && Number(n) > 0;
  const iconPaths = {
    home: "M3 11h18a9 9 0 0 1-18 0Zm4 10h10M8 7c2-2-2-2 0-5m5 5c2-2-2-2 0-5m5 5c2-2-2-2 0-5",
    combo: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 17.5h7M17.5 14v7",
    cart: "M2 3h3l3 12h10l3-9H6M9 20a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm9 0a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z",
    orders: "M5 3h14v18l-3.5-2L12 21l-3.5-2L5 21ZM9 8h6m-6 5h4",
    admin: "M5 10a7 7 0 0 1 14 0v4l2 3H3l2-3ZM10 20q2 3 4 0M12 2v1",
    back: "M15 5l-7 7 7 7",
    plus: "M5 12h14M12 5v14"
  };
  function icon(key) {
    return `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${iconPaths[key]}"/></svg>`;
  }
  function toast(message, type = "ok") {
    let el = document.querySelector(".toast");
    if (!el) {
      el = document.createElement("div");
      el.setAttribute("role", "status");
      document.body.append(el);
    }
    el.textContent = message;
    el.className = `toast show ${type}`;
    clearTimeout(el.timer);
    el.timer = setTimeout(() => { el.className = "toast"; el.textContent = ""; }, 2500);
  }
  function failed(el, err, retry) {
    el.hidden = false;
    el.innerHTML = `<div class="failure">加载失败：${esc(err.message)} <button class="text-btn">重试</button></div>`;
    el.querySelector("button").onclick = retry;
  }
  function notice(message) {
    $("pending").hidden = !message;
    $("pending").textContent = message || "";
  }
  function image(url, className, eager = false) {
    if (!url) return `<span class="${className} placeholder" aria-label="暂无图片">${icon("home")}</span>`;
    return `<img class="${className}" src="${esc(url)}" alt="" loading="${eager ? "eager" : "lazy"}" decoding="async" referrerpolicy="no-referrer">`;
  }
  document.addEventListener("error", event => {
    if (event.target instanceof HTMLImageElement) event.target.outerHTML = image(null, event.target.className);
  }, true);

  // 只保留当前标签页的站内位置；不从地址参数读取跳转目标或加购指令。
  function session(key, value) {
    try {
      if (value === undefined) return JSON.parse(sessionStorage.getItem("dc.ui." + key));
      if (value === null) sessionStorage.removeItem("dc.ui." + key);
      else sessionStorage.setItem("dc.ui." + key, JSON.stringify(value));
      return true;
    } catch (e) { return null; }
  }
  function redirectToLogin(ids = []) {
    if (redirecting) return;
    redirecting = true;
    session("login", { from: location.href, ids, at: Date.now() });
    location.href = "/login";
  }
  function loginIntent() {
    const intent = session("login");
    if (!intent || Date.now() - intent.at > 15 * 60 * 1000) return null;
    try {
      const target = new URL(intent.from);
      if (target.origin === location.origin && !target.username && !target.password &&
          new URL(".", target).href === new URL(".", location.href).href &&
          /\/(?:index|recipe|combo|cart|orders|admin)?(?:\.html)?$/.test(target.pathname)) return intent;
    } catch (e) { /* 忽略无效历史记录 */ }
    return null;
  }
  let redirecting = false;
  let changingSession = false;
  let account = null;
  let cartRevision = 0;
  let renderedSessionToken = null;
  function currentToken() {
    try { return JSON.parse(localStorage.getItem("diancan.v2.account") || "null")?.token || null; }
    catch (e) { return null; }
  }
  function pageLeaf(url) {
    try {
      const path = new URL(url, location.href).pathname;
      if (path.endsWith("/")) return "index.html";
      const leaf = path.split("/").pop();
      return leaf || "index.html";
    } catch (e) { return ""; }
  }
  function pageHref(name) {
    return new URL(name + ".html", new URL(".", location.href)).pathname;
  }
  function homeHref() {
    if (page === "home" && location.pathname.endsWith("/index.html") && location.search && !/[?&]from=/.test(location.search)) {
      return location.pathname + location.search;
    }
    const filters = session("filters");
    return pageHref("index") + (filters ? "?" + new URLSearchParams(filters).toString() : "");
  }
  function originLabel(leaf) {
    return ({ "cart.html": "返回购物车", "orders.html": "返回订单", "admin.html": "返回后台", "combo.html": "返回搭配" })[leaf] || "返回选菜";
  }
  function rememberRecipeOrigin() {
    if (page === "recipe") return;
    const leaf = pageLeaf(location.pathname);
    if (!/^(?:index\.html|combo\.html|cart\.html|orders\.html|admin\.html)$/.test(leaf)) return;
    session("recipeOrigin", {
      from: location.pathname + location.search,
      scroll: Math.max(0, Math.round(window.scrollY)),
      at: Date.now(),
      token: currentToken() || ""
    });
  }
  function recipeOrigin() {
    const saved = session("recipeOrigin");
    if (!saved || Date.now() - saved.at > 30 * 60 * 1000) return null;
    const now = currentToken();
    if (now && saved.token && now !== saved.token) return null;
    try {
      const target = new URL(saved.from, location.origin);
      const leaf = pageLeaf(target.href);
      if (target.origin === location.origin && !target.username && !target.password &&
          /^(?:index\.html|combo\.html|cart\.html|orders\.html|admin\.html)$/.test(leaf)) {
        return { from: target.pathname + target.search, leaf, scroll: Math.max(0, Number(saved.scroll) || 0) };
      }
    } catch (e) { /* 忽略无效历史记录 */ }
    return null;
  }
  function nativeOrigin() {
    if (page !== "recipe") return null;
    const from = new URLSearchParams(location.search).get("from");
    if (!["index", "cart", "orders", "admin", "combo"].includes(from)) return null;
    return {
      from: from === "index" ? homeHref() : pageHref(from), leaf: from + ".html",
      native: ["cart", "orders", "admin"].includes(from)
    };
  }
  function browseSearch() {
    const pairs = [...new URLSearchParams(location.search).entries()].sort(([a], [b]) => a.localeCompare(b));
    return new URLSearchParams(pairs).toString();
  }
  function saveBrowsePosition() {
    if (page !== "home") return;
    session("browse", { search: browseSearch(), scroll: Math.max(0, Math.round(window.scrollY)), at: Date.now() });
  }
  function restoredBrowsePosition() {
    const saved = session("browse");
    if (!saved || saved.search !== browseSearch() || !Number.isFinite(saved.scroll) ||
        Date.now() - saved.at > 4 * 60 * 60 * 1000) return;
    const y = saved.scroll;
    if (!y) return;
    let userMoved = false, attempts = 0, timer = 0;
    const finish = () => {
      userMoved = true;
      clearTimeout(timer);
      removeEventListener("wheel", finish);
      removeEventListener("touchstart", finish);
      removeEventListener("keydown", finish);
      removeEventListener("pointerdown", finish);
    };
    addEventListener("wheel", finish, { passive: true });
    addEventListener("touchstart", finish, { passive: true });
    addEventListener("keydown", finish, { passive: true });
    addEventListener("pointerdown", finish, { passive: true });
    const apply = () => {
      if (userMoved) return;
      window.scrollTo(0, y);
      if (++attempts < 8 && Math.abs(window.scrollY - y) > 2) timer = setTimeout(apply, 110);
      else finish();
    };
    requestAnimationFrame(() => requestAnimationFrame(() => window.scrollTo(0, y)));
    timer = setTimeout(apply, 120);
  }
  window.addEventListener("pagehide", saveBrowsePosition);
  document.addEventListener("click", event => {
    const link = event.target.closest && event.target.closest("a[href]");
    if (!link || page === "recipe" || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
        ("button" in event && event.button !== 0)) return;
    try {
      const target = new URL(link.getAttribute("href") || "", location.href);
      if (target.origin === location.origin && !target.username && !target.password &&
          /(?:^|\/)recipe(?:\.html)?$/.test(target.pathname)) {
        saveBrowsePosition();
        rememberRecipeOrigin();
      }
    } catch (e) { /* 无效链接不改返回记录 */ }
  }, true);
  function syncLabel() {
    const status = $("syncState");
    if (!status) return;
    const text = typeof window.syncStatus === "function" ? window.syncStatus() : "";
    status.textContent = text || "";
    status.classList.toggle("error", /失败|离线|异常|断开|重连|不可用/.test(text));
    status.hidden = !text;
  }
  function renderNav(user) {
    const isHome = page === "home";
    const admin = user && user.role === "admin";
    const nav = document.querySelector("header.nav");
    const current = key => page === key || (key === "home" && page === "recipe") ? ' aria-current="page"' : "";
    const home = homeHref();
    const origin = page === "recipe" ? (nativeOrigin() || recipeOrigin()) : null;
    const brand = isHome ? home : origin ? origin.from : home;
    const nativeBack = origin && origin.native ? " data-native-back" : "";
    const brandLabel = isHome ? icon("home") + "菜谱小站" :
      icon("back") + (origin ? originLabel(origin.leaf) : "返回选菜");
    nav.innerHTML = `<div class="topbar">
      <a href="${brand}" class="brand" data-home${nativeBack}>${brandLabel}</a>
      ${user ? `<span class="account" title="${esc(user.username)}">${esc(user.username)}</span><span id="syncState" role="status" hidden></span><button class="text-btn" id="logout">退出</button>` :
        `<a class="text-btn" href="https://diancan-live.hejieyanghomei520.workers.dev/app/latest.apk" download>更新 APP</a><a class="text-btn" id="login" href="/login">登录</a>`}
    </div>
    <nav class="dock" aria-label="主要导航">
      <a href="${home}" data-home${current("home")}>${icon("home")}选菜</a>
      <a href="/combo"${current("combo")}>${icon("combo")}搭配</a>
      <a href="/cart"${current("cart")}>${icon("cart")}购物车<span id="cartCount" class="badge" hidden></span></a>
      <a href="/orders"${current("orders")}>${icon("orders")}我的订单</a>
      ${admin ? `<a href="/admin/orders" class="admin-tag"${current("admin")}>${icon("admin")}后台<span id="adminCount" class="badge" hidden></span></a>` : ""}
    </nav>`;
    if (page !== "recipe" || !origin) document.querySelectorAll(".dock [data-home]").forEach(a => a.setAttribute("href", home));
    if (user) {
      $("logout").onclick = logout;
      const footer = document.createElement("footer");
      footer.innerHTML = '<a class="text-btn" href="https://diancan-live.hejieyanghomei520.workers.dev/app/latest.apk" download>下载 / 更新 Android APP</a>';
      document.querySelector("main").after(footer);
    } else if (page !== "login" && page !== "register") {
      $("login").onclick = e => { e.preventDefault(); redirectToLogin(); };
    }
    syncLabel();
  }
  async function logout() {
    if (changingSession) return;
    changingSession = true;
    $("logout").disabled = true;
    try {
      await api("/api/auth/logout", { method: "POST" });
      session("login", null);
      session("filters", null);
      session("feedback", null);
      session("browse", null);
      session("recipeOrigin", null);
      location.href = "/";
    } catch (e) {
      changingSession = false;
      $("logout").disabled = false;
      toast("退出失败：" + e.message, "err");
    }
  }
  function loginPage() {
    const intent = loginIntent();
    if (intent && intent.ids.length) $("loginHint").textContent = "登录后，将自动加入刚才选择的菜品。";
    const btn = $("btn"), msg = $("msg");
    $("loginForm").onsubmit = async e => {
      e.preventDefault();
      if (changingSession) return;
      const username = $("username").value.trim(), password = $("password").value;
      msg.className = "form-msg error";
      if (!username || !password) { msg.textContent = "请填写用户名和密码"; return; }
      msg.textContent = "";
      changingSession = btn.disabled = true;
      btn.textContent = "登录中…";
      try {
        await api("/api/auth/login", { method: "POST", body: { username, password } });
      } catch (e) {
        msg.textContent = e.status === 401 ? "用户名或密码错误，请重试" : e.message;
        changingSession = btn.disabled = false;
        btn.textContent = "登录";
        return;
      }
      const next = loginIntent();
      // 先消费，再发送。返回原页、重载或浏览器后退都不会重放加购。
      session("login", null);
      if (next && next.ids.length) {
        btn.textContent = "正在加购…";
        try {
          await addItems(next.ids);
          session("feedback", { message: "已登录，菜品已加入购物车" });
        } catch (e) {
          session("feedback", { message: "已登录，但加购失败：" + e.message, type: "err" });
        }
      }
      if (next) location.replace(next.from);
      else location.href = "/";
    };
  }
  function setCartCount(count) {
    const badge = $("cartCount");
    if (badge) {
      badge.hidden = !count;
      badge.textContent = count > 99 ? "99+" : count;
    }
    if ($("cartFloat")) {
      $("cartInfo").textContent = `已选 ${count} 份`;
      $("cartFloat").hidden = !count;
      document.body.classList.toggle("has-cart", count > 0);
    }
  }
  async function refreshCartCount() {
    const rev = ++cartRevision;
    try {
      const cart = await api("/api/cart");
      if (rev === cartRevision) setCartCount(cart.total_quantity);
    } catch (e) {
      if (rev === cartRevision) toast("购物车读取失败：" + e.message, "err");
    }
  }
  function adminCount(orders) {
    const badge = $("adminCount");
    if (!badge) return;
    const total = orders.filter(o => o.status === "pending").length;
    badge.hidden = !total;
    badge.textContent = `(${total})`;
  }
  async function refreshAdminCount() {
    try { adminCount(await api("/api/admin/orders?status=pending", { cache: "no-store" })); }
    catch (e) { toast("待确认数量读取失败：" + e.message, "err"); }
  }
  // UI 层也串行化快速连点；给不同菜品分别反馈，避免旧读取覆盖新总数。
  let cartQueue = Promise.resolve();
  function addItems(ids, batch = false) {
    const body = batch || ids.length > 1 ? { recipe_ids: ids } : { recipe_id: ids[0], quantity: 1 };
    const operation = cartQueue.then(async () => {
      const result = await api("/api/cart", { method: "POST", body });
      cartRevision++;
      setCartCount(result.total_quantity);
    });
    cartQueue = operation.catch(() => {});
    return operation;
  }
  async function addDish(button) {
    if (button.disabled) return;
    const id = Number(button.dataset.add);
    if (!account) { redirectToLogin([id]); return; }
    button.disabled = true;
    try {
      await addItems([id]);
      toast("已加入购物车");
    } catch (e) {
      if (e.status === 401) redirectToLogin([id]);
      else toast("加购失败：" + e.message, "err");
    } finally { button.disabled = false; }
  }

  // 首页与搭配页共用分类栏。横滑之外可展开，键盘和桌面浏览器也能选到最后一项。
  function setActive(button, active) {
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  function revealActive(box) {
    const active = box.querySelector(".active");
    if (active) box.scrollLeft = active.offsetLeft - (box.clientWidth - active.offsetWidth) / 2;
  }
  function categories(getValue, choose) {
    const box = $("cats"), toggle = $("catToggle");
    function highlight() {
      box.querySelectorAll("[data-cat]").forEach(b => setActive(b, b.dataset.cat === getValue()));
      revealActive(box);
    }
    function expand(on) {
      box.classList.toggle("expanded", on);
      toggle.setAttribute("aria-expanded", String(on));
      toggle.textContent = on ? "收起" : "展开";
      if (!on) revealActive(box);
    }
    async function load() {
      try {
        const data = await api("/api/categories");
        const all = { name: "", count: data.group_count ?? data.total };
        box.innerHTML = [all, ...data.items].map(c =>
          `<button class="chip" data-kind="${c.name ? "category" : "all"}" data-cat="${esc(c.name)}">${esc(c.name || "全部")} <span class="cat-count">${number(c.count)}</span></button>`
        ).join("");
        toggle.hidden = false;
        highlight();
      } catch (e) { failed(box, e, load); }
    }
    toggle.onclick = () => expand(!box.classList.contains("expanded"));
    box.onclick = e => {
      const chip = e.target.closest("[data-cat]");
      if (!chip) return;
      expand(false);
      choose(chip.dataset.cat);
      highlight();
    };
    load();
    return highlight;
  }
  function card(r, i) {
    const id = Number(r.id), title = esc(r.title);
    return `<article class="card">
      <a class="photo" tabindex="-1" aria-hidden="true" href="/recipe?id=${id}">
        ${image(r.image_url, "thumb", i < 4)}
        ${r.has_detail === false ? '<span class="incomplete">资料不全</span>' : ""}
      </a>
      <div class="body">
        <h3><a href="/recipe?id=${id}">${title}</a></h3>
        <div class="src"><span class="tag">${esc(r.category || "其他")}</span>${r.n > 1 ? `<span>${number(r.n)} 种做法</span>` : ""}</div>
        <div class="actions">
          <a class="btn ghost" href="/recipe?id=${id}" aria-label="查看${title}">查看</a>
          <button class="btn order-btn" data-add="${id}" aria-label="点餐：${title}">${icon("plus")}点餐</button>
        </div>
      </div>
    </article>`;
  }
  function homePage() {
    const size = 24;
    const grid = $("grid"), status = $("status"), pager = $("pager");
    const kw = $("kw"), ing = $("ing"), quick = $("quickIngs");
    const ingredients = ["土豆", "鸡蛋", "番茄", "牛肉", "豆腐", "茄子", "排骨", "鸡肉", "虾", "青椒"];
    quick.innerHTML = '<span class="quick-label">常用食材</span>' + ingredients.map(x => `<button data-ing="${x}">${x}</button>`).join("");
    const split = text => [...new Set(text.trim().split(/[\s,，、+＋]+/).filter(Boolean))];
    let criteria = {}, revision = 0, firstResult = false;
    const highlight = categories(() => criteria.category, c => search(c));
    function fromUrl() {
      const params = new URLSearchParams(location.search);
      kw.value = params.get("q") || "";
      ing.value = params.get("ingredient") || "";
      search(params.get("category") || "", positive(params.get("page")) ? Number(params.get("page")) : 1, true);
    }
    function search(category = criteria.category, pageNo = 1, replace = false) {
      criteria = { category, q: kw.value.trim(), ingredient: split(ing.value).join(" "), page: pageNo };
      kw.value = criteria.q;
      ing.value = criteria.ingredient;
      const params = new URLSearchParams();
      if (criteria.category) params.set("category", criteria.category);
      if (criteria.q) params.set("q", criteria.q);
      if (criteria.ingredient) params.set("ingredient", criteria.ingredient);
      if (pageNo !== 1) params.set("page", pageNo);
      const query = params.toString();
      const url = location.pathname + (query ? "?" + query : "");
      if (url !== location.pathname + location.search) history[replace ? "replaceState" : "pushState"](null, "", url);
      session("filters", query);
      document.querySelectorAll("header.nav [data-home]").forEach(a => a.setAttribute("href", url));
      highlight();
      quick.querySelectorAll("[data-ing]").forEach(b => setActive(b, split(ing.value).includes(b.dataset.ing)));
      renderPage();
    }
    function renderPager(total) {
      const last = Math.max(1, Math.ceil(total / size)), n = criteria.page;
      const pages = [...new Set([1, n - 1, n, n + 1, last])].filter(p => p > 0 && p <= last).sort((a, b) => a - b);
      pager.hidden = total <= size;
      if (pager.hidden) return;
      const buttons = pages.map((p, i) => {
        const gap = i && p - pages[i - 1] > 1 ? '<span class="pager-gap">…</span>' : "";
        return `${gap}<button class="num${p === n ? " active" : ""}" ${p === n ? 'aria-current="page"' : ""} data-page="${p}">${p}</button>`;
      });
      pager.innerHTML = `<button data-page="${n - 1}" ${n === 1 ? "disabled" : ""}>上一页</button>
        <div class="page-nums">${buttons.join("")}</div>
        <button data-page="${n + 1}" ${n === last ? "disabled" : ""}>下一页</button>
        <span class="pager-info">第 ${n} / ${last} 页 · 共 ${number(total)} 道</span>`;
    }
    async function renderPage() {
      const request = ++revision;
      const { category, q, ingredient, page } = criteria;
      const title = [category, q && `菜名：${q}`, ingredient && `食材：${ingredient}`].filter(Boolean).join(" · ");
      $("resultBar").hidden = !title;
      $("resultTitle").textContent = title;
      status.hidden = pager.hidden = true;
      grid.setAttribute("aria-busy", "true");
      grid.innerHTML = '<div class="card sk" aria-hidden="true"><div class="thumb"></div></div>'.repeat(6);
      try {
        const params = new URLSearchParams({ ...criteria, page_size: size });
        const data = await api("/api/recipes" + (ingredient ? "/search" : "") + "?" + params);
        if (request !== revision) return;
        const last = Math.max(1, Math.ceil(data.total / size));
        if (page > last) { search(category, last, true); return; }
        grid.innerHTML = data.items.map(card).join("");
        if (!firstResult) {
          firstResult = true;
          restoredBrowsePosition();
        }
        if (!data.items.length) {
          status.hidden = false;
          status.textContent = "没有找到同时符合条件的菜谱，试试减少筛选条件。";
        }
        const from = data.total ? (page - 1) * size + 1 : 0;
        const to = Math.min(page * size, data.total);
        if (title) $("resultTitle").innerHTML = `${esc(title)}<small>共 ${number(data.total)} 道${data.total ? ` · 第 ${from}–${to} 条` : ""}</small>`;
        renderPager(data.total);
      } catch (e) {
        if (request !== revision) return;
        grid.innerHTML = "";
        failed(status, e, renderPage);
      } finally { if (request === revision) grid.removeAttribute("aria-busy"); }
    }
    $("filters").onsubmit = e => { e.preventDefault(); search(); };
    $("btnClearFilter").onclick = () => { kw.value = ing.value = ""; search(""); };
    quick.onclick = e => {
      const b = e.target.closest("[data-ing]");
      if (!b) return;
      const chosen = new Set(split(ing.value));
      const name = b.dataset.ing;
      if (chosen.has(name)) chosen.delete(name);
      else chosen.add(name);
      ing.value = [...chosen].join(" ");
      search();
    };
    pager.onclick = e => {
      const b = e.target.closest("button[data-page]");
      if (!b || b.disabled || Number(b.dataset.page) === criteria.page) return;
      kw.value = criteria.q;
      ing.value = criteria.ingredient;
      search(criteria.category, Number(b.dataset.page));
      window.scrollTo(0, 0);
    };
    grid.onclick = e => {
      const b = e.target.closest("[data-add]");
      if (b) addDish(b);
    };
    window.addEventListener("popstate", () => { firstResult = false; fromUrl(); });
    fromUrl();
  }

  function recipePage() {
    const wrap = $("wrap");
    const params = new URLSearchParams(location.search);
    const initial = params.get("id");
    const sources = { xiachufang: "下厨房", douguo: "豆果美食", xiangha: "香哈", howtocook: "开源菜谱", manual: "本地" };
    let revision = 0;
    if (!positive(initial)) {
      wrap.innerHTML = `<div class="empty">${initial ? "菜谱不存在" : "缺少菜谱编号"}，<a href="${homeHref()}">返回选菜</a></div>`;
      return;
    }
    function content(r) {
      const ing = (r.ingredients || []).filter(Boolean), steps = (r.steps || []).filter(Boolean);
      const missing = [!ing.length && "食材", !steps.length && "步骤"].filter(Boolean).join("和");
      const link = /^https?:\/\//i.test(r.source_url) ? `<a href="${esc(r.source_url)}" target="_blank" rel="noopener noreferrer">查看原文 ↗</a>` : "";
      const list = items => items.map(s => `<li>${esc(s)}</li>`).join("");
      return `${missing || r.has_detail === false ? `<p class="notice">此做法资料不完整${missing ? `，暂无${missing}` : ""}。${link ? "可参考原文。" : ""}</p>` : ""}
        <div class="meta">${esc(r.category || "其他")} · ${esc(sources[r.source] || r.source || "来源未标注")} ${link}</div>
        ${r.description ? `<p>${esc(r.description)}</p>` : ""}
        ${ing.length ? `<h2>食材</h2><ul class="ingredients">${list(ing)}</ul>` : ""}
        ${steps.length ? `<h2>做法步骤</h2><ol class="steps">${list(steps)}</ol>` : ""}`;
    }
    async function select(id) {
      const request = ++revision;
      const area = $("vbody");
      if (area) {
        area.textContent = "正在加载所选做法…";
        $("addRecipe").disabled = true;
        $("vtabs").querySelectorAll("[data-id]").forEach(b => setActive(b, +b.dataset.id === id));
      }
      try {
        const r = await api(`/api/recipes/${id}`);
        if (request !== revision) return;
        if (Number(r.id) !== id) throw new Error("菜谱编号不匹配");
        const variants = r.variants || [];
        const tabs = variants.map((v, i) => `<button data-id="${Number(v.id)}" data-i="${i}" aria-pressed="${Number(v.id) === id}" class="${Number(v.id) === id ? "active" : ""}">做法${i + 1}</button>`).join("");
        const many = variants.length > 1;
        document.title = r.title + " · 菜谱小站";
        params.set("id", id);
        history.replaceState(null, "", "?" + params);
        wrap.innerHTML = `<article class="detail recipe panel">
          ${image(r.image_url, "cover", true)}
          <h1>${esc(r.title)}</h1>
          ${many ? `<div class="row"><h2>共 ${variants.length} 种做法</h2><button id="allVariants" class="text-btn" aria-expanded="false" aria-controls="vtabs">全部展开</button></div>
            <div class="filter-tabs rail" id="vtabs" role="group" aria-label="选择做法">${tabs}</div>` : ""}
          <div class="actions">
            <button id="addRecipe" data-add="${id}" class="btn">加入购物车</button>
            <a class="btn ghost" href="/cart">去购物车</a>
          </div>
          <div id="vbody" aria-live="polite">${content(r)}</div>
        </article>`;
        $("addRecipe").onclick = e => addDish(e.currentTarget);
        if (many) {
          const box = $("vtabs");
          revealActive(box);
          box.onclick = e => {
            const b = e.target.closest("button[data-id]");
            if (b && !b.classList.contains("active")) select(Number(b.dataset.id));
          };
          $("allVariants").onclick = e => {
            const expanded = box.classList.toggle("expanded");
            e.currentTarget.textContent = expanded ? "收起" : "全部展开";
            e.currentTarget.setAttribute("aria-expanded", expanded);
            if (!expanded) revealActive(box);
          };
        }
      } catch (e) {
        if (request !== revision) return;
        if (!area && e.status === 404) wrap.innerHTML = `<div class="empty">菜谱不存在，<a href="${homeHref()}">返回选菜</a></div>`;
        else failed(area || wrap, e, () => select(id));
      }
    }
    select(Number(initial));
  }

  // 数据层决定何时同步。页面只复读受影响的数据，不另起轮询，也不发送 change。
  const readers = new Map();
  function watch(kind, read) {
    let busy = false, queued = false;
    async function run() {
      if (busy) { queued = true; return; }
      busy = true;
      try {
        do {
          queued = false;
          await read();
        } while (queued);
      } finally { busy = false; }
    }
    readers.set(kind, run);
    run();
  }
  window.addEventListener("diancan:status", syncLabel);
  window.addEventListener("diancan:change", e => {
    const kind = e.detail && e.detail.kind;
    if (changingSession || redirecting) return;
    if (kind === "session") { location.reload(); return; }
    readers.forEach((run, key) => { if (kind === key || kind === "refresh") run(); });
  });
  // 返回详情时保留原筛选、页码和滚动位置；只有登录账号变了才重载。
  window.addEventListener("pageshow", e => {
    if (!e.persisted || currentToken() !== renderedSessionToken) {
      if (e.persisted) location.reload();
      return;
    }
    if (page === "home") restoredBrowsePosition();
  });

  function cartPage() {
    const wrap = $("wrap"), note = $("note"), submit = $("btnOrder");
    const noteKey = `note.${account.username}`;
    let cart = null, locked = false, rev = 0, changed = false;
    note.value = session(noteKey) || "";
    note.oninput = () => {
      $("noteCount").textContent = `${note.value.length} / ${note.maxLength}`;
      session(noteKey, note.value || null);
    };
    note.oninput();
    function render(data) {
      cart = data;
      setCartCount(cart.total_quantity);
      const empty = !cart.items.length;
      $("checkout").hidden = empty;
      submit.disabled = empty || locked;
      if (empty) {
        wrap.innerHTML = '<div class="empty">购物车是空的，<a href="/">去选几道菜</a></div>';
        return;
      }
      const rows = cart.items.map(it => {
        const id = Number(it.recipe_id), qty = Number(it.quantity), title = esc(it.title || it.recipe_title || "菜谱 #" + id);
        return `<tr data-id="${id}">
          <td>${image(it.image_url, "thumb")}</td>
          <td><a href="/recipe?id=${id}">${title}</a></td>
          <td><div class="qty">
            <button data-qty="${qty - 1}" aria-label="减少一份${title}">−</button><span>${qty}</span>
            <button data-qty="${qty + 1}" ${qty >= 99 ? "disabled" : ""} aria-label="增加一份${title}">＋</button>
          </div></td>
          <td><button class="text-btn danger" data-qty="0" aria-label="删除${title}">删除</button></td>
        </tr>`;
      }).join("");
      wrap.innerHTML = `<table class="cart" aria-label="已选菜品"><tbody>${rows}</tbody></table>
        <div class="cart-total" role="status">${cart.items.length} 道菜 · 共 ${cart.total_quantity} 份</div>`;
    }
    async function read() {
      if (locked) { changed = true; return; }
      const request = ++rev;
      try {
        const data = await api("/api/cart");
        if (request === rev) render(data);
      } catch (e) {
        if (request !== rev) return;
        if (e.status === 401) { redirectToLogin(); return; }
        if (cart && cart.items.length) notice("购物车刷新失败：" + e.message);
        else failed(wrap, e, read);
      }
    }
    function lock(on) {
      locked = on;
      rev++;
      submit.disabled = locked || !cart.items.length;
      note.disabled = locked;
      wrap.querySelectorAll("[data-qty]").forEach(b => { b.disabled = locked || +b.dataset.qty > 99; });
      if (!on && changed) { changed = false; read(); }
    }
    wrap.onclick = async e => {
      const b = e.target.closest("[data-qty]");
      if (!b || locked || b.disabled) return;
      const id = Number(b.closest("tr").dataset.id), quantity = Number(b.dataset.qty);
      lock(true);
      notice("");
      try {
        const next = await api(`/api/cart/${id}`, { method: "PATCH", body: { quantity, version: cart.version } });
        render(next);
      } catch (e) {
        if (e.status === 401) redirectToLogin();
        else notice("调整失败：" + e.message);
      } finally { lock(false); }
    };
    const summary = data => data.items.map(it => `${it.recipe_id}:${it.quantity}`).sort().join(",");
    submit.onclick = async () => {
      if (!cart || !cart.items.length || locked) return;
      const lines = cart.items.map(it => `${it.title || it.recipe_title || "菜谱 #" + it.recipe_id} × ${it.quantity}`);
      const text = note.value.trim();
      if (!confirm(`请核对订单 · 共 ${cart.total_quantity} 份\n\n${lines.join("\n")}\n\n备注：${text || "无"}\n确认下单吗？`)) return;
      notice("");
      lock(true);
      submit.textContent = "正在提交，请稍候…";
      try {
        // 若另一页更改了数量，不拿未核对的内容直接下单。
        const latest = await api("/api/cart", { cache: "no-store" });
        if (summary(latest) !== summary(cart)) {
          render(latest);
          throw new Error("购物车已变化，请重新核对");
        }
        const order = await api("/api/orders", { method: "POST", body: { note: text, version: latest.version } });
        if (!order || !positive(order.id)) throw new Error("未收到订单编号，请先查看我的订单");
        session(noteKey, null);
        session("feedback", { message: `订单 #${order.id} 已提交` });
        location.href = "/orders";
      } catch (e) {
        if (e.status === 401) { redirectToLogin(); return; }
        notice("下单未完成：" + e.message);
        submit.textContent = "重新核对并下单";
        lock(false);
      }
    };
    watch("cart", read);
  }

  function ordersPage(admin) {
    const wrap = $("wrap"), refresh = $("btnRefresh"), tabs = $("tabs");
    const statuses = { pending: "待确认", confirmed: "已确认", cancelled: "已取消" };
    const endpoint = admin ? "/api/admin/orders" : "/api/orders";
    let orders = null, filter = "", rev = 0, updating = false;
    function row(order) {
      const id = Number(order.id), status = order.status;
      const items = order.items.map(it => {
        const name = it.recipe_title || it.title || "菜谱 #" + it.recipe_id;
        return `<li><a href="/recipe?id=${Number(it.recipe_id)}">${esc(name)}</a> × ${Number(it.quantity)}</li>`;
      }).join("");
      const actions = status === "pending"
        ? '<button class="btn ok" data-to="confirmed">确认</button><button class="btn ghost danger" data-to="cancelled">取消</button>'
        : '<button class="btn ghost" data-to="pending">重置为待确认</button>';
      const date = order.created_at ? new Date(order.created_at).toLocaleString("zh-CN", { hour12: false }) : "";
      return `<article class="detail panel order" data-id="${id}">
        <div class="row"><strong>订单 #${id}</strong><span class="pill ${esc(status)}">${esc(statuses[status] || status)}</span></div>
        <div class="meta">${admin ? `${esc(order.username)} · ` : ""}${esc(date)}</div>
        <ul>${items}</ul>
        ${order.note ? `<p class="order-note">备注：${esc(order.note)}</p>` : ""}
        ${admin ? `<div class="actions">${actions}</div>` : ""}
      </article>`;
    }
    function render() {
      if (!orders) return;
      const visible = filter ? orders.filter(o => o.status === filter) : orders;
      wrap.innerHTML = visible.length ? visible.map(row).join("") :
        `<div class="empty">暂无${statuses[filter] || ""}订单${admin ? "" : '，<a href="/">去选菜</a>'}</div>`;
      if (admin) {
        adminCount(orders);
        if (updating) wrap.querySelectorAll("[data-to]").forEach(b => { b.disabled = true; });
      }
    }
    async function load(silent = false, message = "") {
      if (updating) return;
      const request = ++rev;
      refresh.disabled = true;
      if (!silent) refresh.textContent = "刷新中…";
      try {
        const data = await api(endpoint + (silent ? "" : "?fresh=1"), { cache: "no-store" });
        if (request !== rev) return;
        if (!Array.isArray(data)) throw new Error("订单返回格式异常");
        orders = data;
        render();
        notice(message);
        $("lastRefresh").textContent = new Date().toLocaleTimeString("zh-CN", { hour12: false }) + " 更新";
      } catch (e) {
        if (request !== rev) return;
        if (e.status === 401) { redirectToLogin(); return; }
        if (e.status === 403) {
          orders = null;
          wrap.innerHTML = '<div class="empty">需要管理员权限，请使用管理员账号登录。</div>';
        } else {
          if (!orders) wrap.innerHTML = "";
          notice(`${message ? message + "。" : ""}加载失败：${e.message}${orders ? "。当前显示上次读取的订单。" : ""}`);
        }
      } finally {
        if (request === rev) { refresh.disabled = false; refresh.textContent = "刷新"; }
      }
    }
    refresh.onclick = () => load();
    if (admin) {
      tabs.onclick = event => {
        const btn = event.target.closest("[data-status]");
        if (!btn) return;
        filter = btn.dataset.status;
        tabs.querySelectorAll("button").forEach(b => setActive(b, b === btn));
        render();
      };
      wrap.onclick = async event => {
        const btn = event.target.closest("[data-to]");
        if (!btn || btn.disabled || updating) return;
        const id = Number(btn.closest("[data-id]").dataset.id), status = btn.dataset.to;
        const order = orders.find(o => Number(o.id) === id);
        if (!order) return;
        updating = true;
        rev++;
        refresh.disabled = true;
        wrap.querySelectorAll("[data-to]").forEach(b => { b.disabled = true; });
        btn.textContent = "提交中…";
        let message = "";
        try {
          await api(`/api/admin/orders/${id}/status`, { method: "PATCH", body: { status, version: order.version } });
          toast(`订单 #${id} 已更新`);
        } catch (e) {
          if (e.status === 401) { redirectToLogin(); return; }
          message = e.status === 409 ? "该订单已被更新，请核对最新状态" : `订单 #${id} 更新失败：${e.message}`;
        } finally { updating = false; }
        await load(false, message);
        if (orders && wrap.querySelector("[data-to]:disabled")) render();
      };
    }
    window.load = load;
    watch("orders", () => load(true));
  }

  function comboPage() {
    const list = $("list"), more = $("btnMore"), status = $("status"), saved = $("saved");
    const library = new Map(), details = new Map(), loading = new Set(), errors = new Set();
    const draftKey = `dc.combo.${account.username}`;
    let picks = [], combos = [], cat = "", kw = "", pageNo = 0, rev = 0, savedRev = 0, writing = false;
    try {
      const stored = JSON.parse(localStorage.getItem(draftKey));
      if (Array.isArray(stored)) picks = [...new Set(stored.map(Number).filter(positive))].slice(0, 60);
    } catch (e) { notice("未能读取本机搭配草稿"); }

    async function load(reset) {
      const request = ++rev;
      if (reset) {
        pageNo = 0;
        list.innerHTML = "";
        list.scrollTop = 0;
      }
      more.hidden = true;
      status.hidden = false;
      status.textContent = "加载中…";
      const params = new URLSearchParams({ category: cat, q: kw, page: pageNo + 1, page_size: 30 });
      try {
        const data = await api("/api/recipes?" + params);
        if (request !== rev) return;
        pageNo++;
        const rows = data.items.map(r => {
          const id = Number(r.id);
          library.set(id, r.title);
          return `<label class="pick-item"><input type="checkbox" data-id="${id}" ${picks.includes(id) ? "checked" : ""}>
            <span class="t">${esc(r.title)}</span><span class="muted">${esc(r.category || "其他")}</span></label>`;
        });
        list.insertAdjacentHTML("beforeend", rows.join(""));
        more.hidden = pageNo * 30 >= data.total;
        status.hidden = !!list.children.length;
        status.textContent = status.hidden ? "" : "没有找到菜谱，试试其他分类或菜名。";
      } catch (e) { if (request === rev) failed(status, e, () => load(reset)); }
    }
    function search(category = cat) {
      cat = category;
      kw = $("kw").value.trim();
      load(true);
    }
    categories(() => cat, search);
    $("filters").onsubmit = e => { e.preventDefault(); search(); };
    more.onclick = () => load(false);

    function renderPicks() {
      $("cnt").textContent = picks.length;
      $("btnSave").disabled = $("btnCart").disabled = !picks.length || writing;
      $("picked").innerHTML = picks.map(id => {
        const title = library.get(id) || `菜谱 #${id}`;
        return `<div class="pick-item"><a class="t" href="/recipe?id=${id}">${esc(title)}</a>
          <button class="text-btn danger" data-remove="${id}">移除</button></div>`;
      }).join("") || '<p class="muted">勾选菜品，自动整理食材。</p>';
      const groups = new Map();
      let failedCount = 0, missing = 0, pending = 0;
      for (const id of picks) {
        if (errors.has(id)) { failedCount++; continue; }
        if (!details.has(id)) { pending++; continue; }
        const parts = details.get(id);
        if (!parts.length) missing++;
        for (const item of parts) {
          const text = String(item).trim();
          const m = text.match(/^([^\d\s]+)\s*(.*)$/);
          const name = m ? m[1] : text, amount = m ? m[2].trim() : "";
          if (!name) continue;
          if (!groups.has(name)) groups.set(name, []);
          if (amount) groups.get(name).push(amount);
        }
      }
      const lines = [...groups].map(([name, amounts]) =>
        `<div class="ing-line"><span>${esc(name)}</span><span>${esc(amounts.join(" + "))}</span></div>`);
      if (!picks.length) lines.push('<span class="muted">还没有选菜</span>');
      if (pending) lines.push(`<p class="muted">正在整理 ${pending} 道菜的食材…</p>`);
      if (missing) lines.push(`<p class="muted">${missing} 道菜暂无食材资料，未计入清单。</p>`);
      if (failedCount) lines.push(`<p class="error">${failedCount} 道菜食材加载失败 <button class="text-btn" id="retryIngs">重试</button></p>`);
      $("ings").innerHTML = lines.join("");
      if ($("retryIngs")) $("retryIngs").onclick = () => { errors.clear(); renderPicks(); };
      // 只缓存需要的食材；并发有上限，变化中的选择也能继续入队。
      for (const id of picks) {
        if (loading.size >= 4) break;
        if (loading.has(id) || details.has(id) || errors.has(id)) continue;
        loading.add(id);
        api(`/api/recipes/${id}`).then(r => {
          library.set(id, r.title);
          details.set(id, r.ingredients || []);
        }).catch(() => errors.add(id)).finally(() => { loading.delete(id); renderPicks(); });
      }
    }
    function choose(next) {
      if (next.length > 60) toast("每套搭配最多选 60 道菜", "err");
      else {
        picks = next;
        try { localStorage.setItem(draftKey, JSON.stringify(picks)); }
        catch (e) { notice("本机存储不可用，当前草稿刷新后可能丢失。"); }
      }
      list.querySelectorAll("input").forEach(box => { box.checked = picks.includes(+box.dataset.id); });
      renderPicks();
    }
    list.onchange = e => {
      const id = Number(e.target.dataset.id);
      choose(e.target.checked ? [...picks, id] : picks.filter(x => x !== id));
    };
    $("picked").onclick = e => {
      const btn = e.target.closest("[data-remove]");
      if (btn) choose(picks.filter(id => id !== Number(btn.dataset.remove)));
    };
    $("btnClear").onclick = () => choose([]);

    function setWriting(value) {
      writing = value;
      $("btnCart").disabled = $("btnSave").disabled = writing || !picks.length;
      saved.querySelectorAll("button").forEach(b => { b.disabled = writing; });
    }
    async function loadSaved() {
      const request = ++savedRev;
      try {
        const data = await api("/api/combos", { cache: "no-store" });
        if (request !== savedRev) return;
        combos = data;
        saved.innerHTML = combos.map((c, index) => `<div class="saved-item" data-index="${index}">
          <div class="row"><b>${esc(c.title)}</b><span class="muted">${c.items.length} 道</span></div>
          <p class="muted">${esc(c.items.map(it => it.title || it.recipe_title || `菜谱 #${it.recipe_id}`).join("、"))}</p>
          <div class="actions"><button class="btn" data-action="use">使用搭配</button>
            <button class="text-btn danger" data-action="delete">删除</button></div>
        </div>`).join("") || '<p class="muted">还没有保存过搭配。</p>';
        setWriting(writing);
      } catch (e) {
        if (request === savedRev) failed(saved, e, loadSaved);
      }
    }
    async function editSaved(path, options, message) {
      setWriting(true);
      try {
        await api(path, options);
        toast(message);
        await loadSaved();
      } catch (e) {
        if (e.status === 401) redirectToLogin();
        else toast(e.message, "err");
      } finally { setWriting(false); }
    }
    saved.onclick = e => {
      const btn = e.target.closest("[data-action]");
      if (!btn || writing) return;
      const combo = combos[Number(btn.closest("[data-index]").dataset.index)];
      if (btn.dataset.action === "use") {
        const ids = combo.items.map(it => Number(it.recipe_id));
        combo.items.forEach(it => library.set(Number(it.recipe_id), it.title || it.recipe_title));
        choose([...new Set(ids.filter(positive))]);
        $("selection").scrollIntoView({ block: "start" });
        toast("已载入搭配");
      } else if (confirm(`删除「${combo.title}」？当前草稿不会改变。`)) {
        editSaved(`/api/combos/${encodeURIComponent(combo.id)}`, { method: "DELETE" }, "搭配已删除");
      }
    };
    $("btnSave").onclick = () => {
      if (!picks.length || writing) return;
      const value = prompt("给这套搭配起个名字（最多 40 个字）", "我的搭配");
      if (value === null) return;
      const title = value.trim() || "我的搭配";
      if (title.length > 40) { toast("搭配名称不能超过 40 个字", "err"); return; }
      editSaved("/api/combos", { method: "POST", body: { title, recipe_ids: picks } }, "搭配已保存");
    };
    $("btnCart").onclick = async () => {
      if (!picks.length || writing) return;
      const ids = [...picks];
      setWriting(true);
      try {
        await addItems(ids, true);
        location.href = "/cart";
      } catch (e) {
        setWriting(false);
        if (e.status === 401) redirectToLogin();
        else notice("加购失败：" + e.message);
      }
    };
    load(true);
    renderPicks();
    watch("combos", loadSaved);
  }

  function legacyHint() {
    try {
      const items = JSON.parse(localStorage.getItem("local_orders"));
      if (Array.isArray(items) && items.some(o => o && o.id && !o.migrated && Array.isArray(o.items) && o.items.length)) {
        const hint = document.createElement("p");
        hint.className = "notice";
        hint.textContent = "此设备有旧版订单记录，仅保留在本机，未自动上传。";
        document.querySelector("main").prepend(hint);
      }
    } catch (e) { /* 不可用或无效的旧记录不参与新订单流程 */ }
  }

  async function start() {
    const privatePage = ["cart", "admin", "orders", "combo"].includes(page);
    let authError;
    try { account = await api("/api/auth/me"); }
    catch (e) { if (e.status !== 401) authError = e; }
    renderedSessionToken = currentToken();
    renderNav(account);
    if (!account && privatePage) {
      if (authError) failed(document.querySelector("main"), authError, () => location.reload());
      else redirectToLogin();
      return;
    }
    if (authError && page !== "login") toast("登录状态读取失败：" + authError.message, "err");
    if (page !== "login") session("login", null);
    if (account && page !== "cart") watch("cart", refreshCartCount);
    if (account && account.role === "admin" && page !== "admin") watch("orders", refreshAdminCount);
    if (account && page === "orders") legacyHint();
    if (page === "login") loginPage();
    if (page === "home") homePage();
    if (page === "recipe") recipePage();
    if (page === "combo") comboPage();
    if (page === "cart") cartPage();
    if (page === "admin" || page === "orders") ordersPage(page === "admin");
    const feedback = session("feedback");
    if (feedback) {
      session("feedback", null);
      toast(feedback.message, feedback.type);
    }
  }
  start().catch(e => failed(document.querySelector("main"), e, () => location.reload()));
})();
