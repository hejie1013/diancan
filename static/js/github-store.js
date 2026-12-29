/* 只读菜谱索引。页面和同步层共用同一套真实做法 ID。
 * 首屏只读分类摘要、清单和当前页卡片，搜索、食材和详情按需读取。
 */
(function () {
  "use strict";

  const realFetch = window.fetch.bind(window);
  const index = "data/index/";
  const cache = new Map();
  const maxCached = 64;
  const isObject = value => value && typeof value === "object" && !Array.isArray(value);
  const isId = value => Number.isSafeInteger(value) && value > 0;
  const byId = (a, b) => a - b;

  // 合并同时读取同一片的请求；网络、解析和格式错误都可在下一次请求时重试。
  function readJSON(path, valid, fresh = false) {
    if (!/^data\/(?:index|details|variants)\/[\w/-]+\.json$/.test(path)) {
      throw new Error("菜谱分片路径无效");
    }
    if (!fresh && cache.has(path)) {
      const hit = cache.get(path);
      cache.delete(path);
      cache.set(path, hit);
      return hit;
    }
    const task = (async () => {
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = controller && setTimeout(() => controller.abort(), 15000);
      try {
        const response = await realFetch(path, {
          cache: fresh ? "no-store" : "no-cache",
          signal: controller ? controller.signal : undefined,
        });
        if (!response.ok) throw new Error(`菜谱数据读取失败 (HTTP ${response.status})`);
        const data = await response.json();
        if (!valid(data)) throw new Error("菜谱数据不完整，请重试");
        return data;
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
    cache.set(path, task);
    if (cache.size > maxCached) cache.delete(cache.keys().next().value);
    task.catch(() => { if (cache.get(path) === task) cache.delete(path); });
    return task;
  }

  const isSummary = data => isObject(data) && Array.isArray(data.categories);
  const isManifest = data => isSummary(data) && Array.isArray(data.all) && Array.isArray(data.lookup);
  const isCardRow = row => Array.isArray(row) && isId(Number(row[0])) && typeof row[1] === "string";
  function manifest() {
    return isManifest(window.__MANIFEST__) ? window.__MANIFEST__
      : readJSON(index + "manifest.json", isManifest);
  }

  async function categories() {
    const data = isSummary(window.__CATS__) ? window.__CATS__
      : await readJSON(index + "cats.json", isSummary);
    return {
      total: data.total,
      group_count: data.group_count,
      titled_count: data.titled_count ?? data.group_count,
      detail_count: data.detail_count,
      missing_count: data.missing_count,
      items: data.categories.map(({ name, count }) => ({ name, count })),
    };
  }

  function imageUrl(image) {
    if (!image) return null;
    if (/^https?:\/\//i.test(image)) return image;
    const path = image.replace(/^\/+/, "");
    return path.startsWith("static/") ? path : "static/images/recipes/" + path;
  }

  function sourceUrl(id, source, url) {
    if (url) return url;
    return !source || source === "xiangha" ? `https://www.xiangha.cn/caipu/${id}.html` : null;
  }

  function card([id, title, category, image, n, hasDetail, gid, source, url]) {
    return {
      id: Number(id), title, category: category || "其他", image_url: imageUrl(image),
      n: n || 1, g: gid || null, has_detail: !!hasDetail,
      source: source || "xiangha", source_url: sourceUrl(id, source, url),
    };
  }

  // 按文件条数跳过整片，跨片页只请求与当前页相交的文件。
  async function cardPage(files, start, size) {
    const chunks = [];
    let offset = 0;
    for (const [path, count] of files) {
      if (offset >= start + size) break;
      if (offset + count > start) {
        const lo = Math.max(0, start - offset), hi = start + size - offset;
        const rows = readJSON(path, x => Array.isArray(x) && x.length === count && x.every(isCardRow));
        chunks.push(rows.then(chunk => chunk.slice(lo, hi).map(card)));
      }
      offset += count;
    }
    return (await Promise.all(chunks)).flat();
  }

  function lookupPath(mf, id) {
    const ranges = mf.lookup;
    let lo = 0, hi = ranges.length - 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const [min, max, file] = ranges[mid];
      if (id < min) hi = mid - 1;
      else if (id > max) lo = mid + 1;
      else return index + file;
    }
    return null;
  }

  // 同一个 lookup 分片最多读一次；按调用方顺序返回，保留重复 ID，跳过已下架项。
  async function recipeCards(ids) {
    const wanted = ids.map(Number).filter(isId);
    if (!wanted.length) return [];
    const mf = await manifest();
    const paths = new Set(wanted.map(id => lookupPath(mf, id)).filter(Boolean));
    const need = new Set(wanted), found = new Map();
    await Promise.all(Array.from(paths, async path => {
      const rows = await readJSON(path, x => Array.isArray(x) && x.length > 0 && x.every(isCardRow));
      for (const [id, title, cat, img, gid, source, url, n, hasDetail] of rows) {
        if (need.has(Number(id))) {
          found.set(Number(id), card([id, title, cat, img, n, hasDetail, gid, source, url]));
        }
      }
    }));
    return wanted.map(id => found.get(id)).filter(Boolean);
  }
  window.recipeCards = recipeCards;

  async function recipeDetail(id, fresh) {
    const [entry] = await recipeCards([id]);
    if (!entry) return null;
    // 多做法只加载标签和正在查看的那一份正文。其他做法由详情页切换时再取。
    const gid = entry.g;
    const [body, groups] = await Promise.all([
      entry.has_detail ? readJSON(`data/details/${id}.json`,
        d => isObject(d) && Array.isArray(d.ingredients) && Array.isArray(d.steps), fresh) : null,
      entry.n > 1 ? readJSON(`data/variants/part-${gid.slice(0, 2)}.json`,
        data => isObject(data) && isObject(data[gid]) && Object.values(data).every(group =>
          isObject(group) && Array.isArray(group.v) && group.v.length === group.n && group.v.every(isCardRow))) : null,
    ]);
    const out = {
      ...entry, has_detail: !!body, ingredients: body ? body.ingredients : [],
      steps: body ? body.steps : [], description: body ? body.description || null : null,
    };
    if (groups) {
      const group = groups[gid];
      out.group = { title: group.t, total: group.n };
      out.variants = group.v.map(([rid, title, img, hasDetail, source, url], i) => {
        const active = Number(rid) === id;
        return {
          index: i + 1, id: Number(rid), title, image_url: imageUrl(img),
          has_detail: active ? out.has_detail : !!hasDetail,
          ingredients: active ? out.ingredients : null, steps: active ? out.steps : null,
          description: active ? out.description : null, lazy: !active && !!hasDetail,
          source_url: active ? entry.source_url : sourceUrl(rid, source, url),
        };
      });
    }
    return out;
  }

  // 字符索引覆盖标题/食材词中的每一个字。取分片最少的字，再在片内做完整子串匹配。
  function wordFiles(parts, word) {
    let best = null;
    for (const ch of new Set(word.replace(/\s/g, ""))) {
      const files = parts[ch];
      if (!files) return [];
      if (!best || files.length < best.length) best = files;
    }
    return best || [];
  }

  async function readParts(kind) {
    const data = await readJSON(index + kind + ".json", x => isObject(x) && isObject(x.parts) &&
      Object.values(x.parts).every(files => Array.isArray(files) && files.length > 0));
    return data.parts;
  }

  async function wordRows(files, validRow) {
    return Promise.all(files.map(file => readJSON(index + file,
      rows => Array.isArray(rows) && rows.length > 0 && rows.every(validRow))));
  }

  async function titleHits(q, category, detail) {
    const parts = await readParts("search");
    const hits = new Map();
    for (const rows of await wordRows(wordFiles(parts, q), isCardRow)) {
      for (const [id, title, cat, gid, ready] of rows) {
        if (category && category !== cat) continue;
        if (detail === "missing" ? ready : detail === "ready" && !ready) continue;
        if (title.toLowerCase().includes(q)) hits.set(Number(id), gid || Number(id));
      }
    }
    return hits;
  }

  function isIngredientRow(row) {
    if (!Array.isArray(row) || typeof row[0] !== "string" || !Array.isArray(row[1])) return false;
    return row.length === 2 || (Array.isArray(row[2]) && Array.isArray(row[3]) &&
      row[2].length === row[1].length && row[3].length === row[1].length);
  }

  async function ingredientHits(terms, categoryIndex, hits) {
    const parts = await readParts("ingredients");
    const jobs = terms.map(term => ({ term, files: wordFiles(parts, term) }));
    jobs.sort((a, b) => a.files.length - b.files.length);
    // 必须在同一做法上满足全部条件。组号和分类号随食材分片提供，
    // 因此搜“盐”等高频词也只需为最终这一页查卡片。
    for (const { term, files } of jobs) {
      const next = new Map();
      for (const rows of await wordRows(files, isIngredientRow)) {
        for (const [key, ids, groups, cats] of rows) {
          if (!key.toLowerCase().includes(term)) continue;
          for (let i = 0; i < ids.length; i++) {
            const id = Number(ids[i]);
            if (hits && !hits.has(id)) continue;
            if (cats && categoryIndex >= 0 && cats[i] !== categoryIndex) continue;
            // 0 表示本做法就是该组第一个 ID；旧两列行没有分组/分类信息。
            const group = groups && cats ? groups[i] || id : null;
            next.set(id, hits ? hits.get(id) : group);
          }
        }
      }
      hits = next;
      if (!hits.size) break;
    }
    return hits;
  }

  async function matchingIds(q, category, categoryIndex, terms, detail) {
    if (terms.length && detail === "missing") return [];
    let hits = q ? await titleHits(q, category, detail) : null;
    if (hits && !hits.size) return [];
    if (terms.length) hits = await ingredientHits(terms, categoryIndex, hits);
    const sorted = Array.from(hits.keys()).sort(byId);
    if (sorted.some(id => hits.get(id) == null)) {
      const cards = await recipeCards(sorted);
      hits = new Map(cards.filter(c => !category || c.category === category).map(c => [c.id, c.g || c.id]));
    }
    // 分组仅在所有真实 ID 取完交集后执行。每组保留第一个命中项而非组首。
    const seen = new Set(), ids = [];
    for (const id of sorted) {
      const gid = hits.get(id);
      if (gid == null || seen.has(gid)) continue;
      seen.add(gid);
      ids.push(id);
    }
    return ids;
  }

  function pageNumber(value, fallback) {
    const number = Number(value || fallback);
    return Number.isSafeInteger(number) ? Math.max(1, number) : fallback;
  }

  async function recipes(query, searchRoute) {
    const q = (query.get("q") || "").trim().toLowerCase();
    const category = (query.get("category") || "").trim();
    const detail = query.get("detail");
    const ingredients = query.getAll("ingredient").join(" ").toLowerCase();
    const terms = Array.from(new Set(ingredients.split(/[\s,，、+＋;；]+/).filter(Boolean)));
    const page = pageNumber(query.get("page"), 1);
    const size = pageNumber(query.get("page_size"), searchRoute ? 20 : 24);
    const start = (page - 1) * size;
    const result = { total: 0, page, page_size: size, items: [] };
    if (searchRoute && !terms.length && !q && !category) return result;
    const mf = await manifest();
    const catIndex = category ? mf.categories.findIndex(c => c.name === category) : -1;
    if (category && catIndex < 0) return result;
    if (q || terms.length) {
      const ids = await matchingIds(q, category, catIndex, terms, detail);
      result.total = ids.length;
      result.items = await recipeCards(ids.slice(start, start + size));
    } else {
      const cat = mf.categories[catIndex];
      const key = detail === "missing" || detail === "ready" ? detail : "all";
      const files = cat ? cat.files : mf[key];
      result.total = cat ? cat.count : key === "all" ? mf.group_count : mf[key + "_count"];
      result.items = await cardPage(files, start, size);
    }
    return result;
  }

  function json(data, status = 200) {
    return new Response(JSON.stringify(data), {
      status, headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  async function handle(path, query) {
    try {
      if (path === "categories") return json(await categories());
      if (path === "recipes" || path === "recipes/search") {
        return json(await recipes(query, path === "recipes/search"));
      }
      const detail = await recipeDetail(Number(path.split("/")[1]), query.get("fresh") === "1");
      return detail ? json(detail) : json({ detail: "菜谱不存在" }, 404);
    } catch (error) {
      return json({ detail: "读取菜谱失败，请重试：" + error.message }, 503);
    }
  }

  // 仅接管站内的四个 GET 路由，其余请求（含 Request 对象和写操作）原样转发。
  window.fetch = function (input, init) {
    const method = (init && init.method) || (input && input.method) || "GET";
    if (method.toUpperCase() !== "GET") return realFetch(input, init);
    let url = typeof input === "string" ? input : (input && (input.url || input.href)) || "";
    const origin = window.location && window.location.origin;
    if (origin && url.startsWith(origin + "/")) url = url.slice(origin.length);
    const match = /^\/api\/(categories|recipes(?:\/search|\/\d+)?)\/?(?:\?([^#]*))?(?:#.*)?$/.exec(url);
    if (!match) return realFetch(input, init);
    return handle(match[1], new URLSearchParams(match[2] || ""));
  };
})();
