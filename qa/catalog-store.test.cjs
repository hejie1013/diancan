// node --test qa/catalog-store.test.cjs — 仅内存分片，绝不发出网络请求。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const code = readFileSync(path.join(__dirname, '../static/js/github-store.js'), 'utf8');

function sample(inline = true) {
  const a = '家常菜', b = '早餐';
  const variants = Array.from({ length: 25 }, (_, i) =>
    [i + 1, i === 24 ? '蛋汤（ABC）' : '蛋汤', `${i + 1}.jpg`, 1, 'manual', '']);
  const lookup = variants.map(([id, t, img]) => [id, t, id === 25 ? b : a, img, 'abc', 'manual', '', 25, 1]);
  lookup.push([26, '鸡蛋糕', b, null, 'def', '', '', 1, 1], [27, '蒸蛋', b, null, 'fff', '', '', 1, 0]);
  const cards = [lookup[0], lookup[25], lookup[26]].map(
    ([id, t, cat, img, g, s, url, n, d]) => [id, t, cat, img, n, d, g, s, url]);
  const categories = [{ name: a, count: 1, files: [['data/index/cards/one.json', 1]] },
                      { name: b, count: 3, files: [['data/index/cards/b.json', 3]] }];
  const summary = { total: 27, titled_count: 27, detail_count: 26, group_count: 3, missing_count: 1, categories };
  const manifest = {
    ...summary, all: [categories[0].files[0], ['data/index/cards/rest.json', 2]],
    ready: [['data/index/cards/ready.json', 2]], ready_count: 2,
    missing: [['data/index/cards/missing.json', 1]],
    lookup: [[1, 24, 'lookup/lookup-000.json'], [25, 27, 'lookup/lookup-001.json']],
  };
  const search = lookup.map(([id, t, cat, , g, , , , d]) => [id, t, cat, g, d]);
  const files = {
    'data/index/manifest.json': manifest, 'data/index/cats.json': summary,
    'data/index/cards/one.json': cards.slice(0, 1), 'data/index/cards/rest.json': cards.slice(1),
    'data/index/cards/b.json': [[25, '蛋汤（ABC）', b, '25.jpg', 25, 1, 'abc', 'manual'], ...cards.slice(1)],
    'data/index/cards/missing.json': cards.slice(2), 'data/index/cards/ready.json': cards.slice(0, 2),
    'data/index/lookup/lookup-000.json': lookup.slice(0, 24),
    'data/index/lookup/lookup-001.json': lookup.slice(24),
    'data/index/search.json': { parts: Object.fromEntries(Array.from('蛋汤abc', ch => [ch, ['search/0.json']])) },
    'data/index/search/0.json': search,
    'data/index/ingredients.json': { parts: { 盐: ['ingredients/0.json', 'ingredients/1.json'],
      糖: ['ingredients/1.json'], 蛋: ['ingredients/2.json'], 葱: ['ingredients/3.json'] } },
    'data/index/ingredients/0.json': [['盐', [1, 2], [0, 1], [0, 0]]],
    'data/index/ingredients/1.json': [['盐', [25, 26], [1, 0], [1, 1]], ['砂糖', [25], [1], [1]]],
    'data/index/ingredients/2.json': [['鸡蛋', [1], [0], [0]]],
    'data/index/ingredients/3.json': [['小葱', [1, 2, 25, 26]]],
    'data/variants/part-ab.json': { abc: { t: '蛋汤', n: 25, v: variants } },
    'data/details/25.json': { ingredients: ['砂糖', '盐'], steps: ['煮沸'], description: '第25种' },
  };
  const calls = [];
  const window = {
    location: { origin: 'https://test.invalid' },
    async fetch(url, init) {
      calls.push([url, init]);
      if (!Object.hasOwn(files, url)) return new Response(null, { status: 404 });
      return Response.json(files[url]);
    },
  };
  if (inline) Object.assign(window, { __MANIFEST__: manifest, __CATS__: summary });
  vm.runInNewContext(code, { window, Response, URLSearchParams, AbortController, setTimeout, clearTimeout });
  const api = async url => {
    const r = await window.fetch(url), body = await r.json();
    assert.equal(r.status, 200, body.detail);
    return body;
  };
  return { files, window, calls, api };
}

const ids = response => response.items.map(it => it.id);

test('首页惰性；按清单跨片分页；分类与旧详情筛选', async () => {
  const { api, calls } = sample();
  assert.equal((await api('/api/categories')).group_count, 3);
  assert.equal(calls.length, 0);
  assert.deepEqual(ids(await api('/api/recipes?page_size=1')), [1]);
  assert.deepEqual(calls.map(c => c[0]), ['data/index/cards/one.json']);
  assert.deepEqual(ids(await api('/api/recipes?page_size=2')), [1, 26]);
  assert.deepEqual(ids(await api('/api/recipes?page_size=2&page=2')), [27]);
  assert.deepEqual(ids(await api('/api/recipes?category=早餐')), [25, 26, 27]);
  assert.deepEqual(ids(await api('/api/recipes?detail=ready')), [1, 26]);
  assert.deepEqual(ids(await api('/api/recipes?detail=missing')), [27]);
  assert.deepEqual(ids(await api('/api/recipes/search?ingredient=')), []);
});

test('先交集再合并：不可跨做法凑齐食材、标题或分类', async () => {
  const { api } = sample(false);
  for (const route of ['/api/recipes', '/api/recipes/search']) {
    assert.deepEqual(ids(await api(route + '?ingredient=糖，蛋')), []);
    assert.deepEqual(ids(await api(route + '?q=abc&ingredient=蛋')), []);
    assert.deepEqual(ids(await api(route + '?category=家常菜&ingredient=糖')), []);
    assert.deepEqual(ids(await api(route + '?q=AbC&ingredient=盐&ingredient=糖&category=早餐')), [25]);
    assert.deepEqual(ids(await api(route + '?ingredient=葱&category=早餐')), [25, 26]);
    assert.deepEqual(ids(await api(route + '?q=蛋&category=早餐')), [25, 26, 27]);
  }
});

test('同词跨片不截断；按组合并后分页，仅读取当页涉及的 lookup', async () => {
  const { api, calls } = sample();
  const second = await api('/api/recipes/search?ingredient=盐&page=2&page_size=1');
  assert.equal(second.total, 2);
  assert.deepEqual(ids(second), [26]);
  assert.deepEqual(calls.map(c => c[0]).filter(p => p.includes('/lookup/')), ['data/index/lookup/lookup-001.json']);
  assert.deepEqual(ids(await api('/api/recipes?ingredient=盐&page_size=1')), [1]);
  assert.deepEqual(ids(await api('/api/recipes?q=蛋&detail=missing')), [27]);
});

test('详情完整返回第 25 个命中做法，其他标签懒加载；不存在与资料不全分开处理', async () => {
  const { api, window, calls } = sample();
  const d = await api(new Request('https://test.invalid/api/recipes/25'));
  assert.equal(d.variants.length, 25);
  assert.equal(d.group.total, 25);
  assert.equal(d.variants[0].lazy, true);
  assert.equal(d.variants[24].lazy, false);
  assert.deepEqual(d.variants[24].steps, ['煮沸']);
  assert.equal(d.description, '第25种');
  assert.equal((await api('/api/recipes/27')).has_detail, false);
  assert.equal((await window.fetch('/api/recipes/999')).status, 404);
  assert.deepEqual(calls.map(c => c[0]).filter(p => p.includes('/details/')), ['data/details/25.json']);
});

test('共享查询保序、合并并发、失败重试；非菜谱与写操作原样透传', async () => {
  const { api, window, files, calls } = sample(false);
  const file = 'data/index/lookup/lookup-001.json', original = files[file];
  delete files[file];
  await assert.rejects(window.recipeCards([25]));
  files[file] = [];
  assert.equal((await window.fetch('/api/recipes/25')).status, 503);
  files[file] = original;
  const [rows] = await Promise.all([window.recipeCards([26, '25', 999, 26]), api('/api/recipes/25')]);
  assert.deepEqual(Array.from(rows, c => c.id), [26, 25, 26]);
  assert.equal(rows[1].n, 25);
  assert.equal(rows[1].image_url, 'static/images/recipes/25.jpg');
  assert.equal(calls.filter(c => c[0] === file).length, 3);
  const post = { method: 'POST', body: 'example' };
  await window.fetch('/api/recipes', post);
  await window.fetch('/api/cart');
  await window.fetch('https://other.invalid/api/recipes/25');
  assert.deepEqual(calls.slice(-3), [['/api/recipes', post], ['/api/cart', undefined],
    ['https://other.invalid/api/recipes/25', undefined]]);
});
