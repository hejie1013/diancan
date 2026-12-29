#!/usr/bin/env python3
"""只从公开菜谱数据构建静态站。源目录只读，不迁移或复制账户、订单等数据。

产物（site/ 只是部署产物，不提交仓库）：
    data/index/cats.json                 分类摘要（约 1KB，首屏立即渲染）
    data/index/manifest.json             分片清单（每片带条数，前端可精确定位页）
    data/index/cards/all-NNN.json        全部菜品卡片（每组一张）
    data/index/cards/cat-<key>-NNN.json  单分类卡片（切分类只下这一个分类）
    data/index/cards/missing-NNN.json    待补全卡片
    data/index/lookup/lookup-NNN.json    id -> 卡片（按 ID 升序切段）
    data/index/{search,ingredients}.json parts：字符 -> 相对 data/index/ 的分片路径数组
    data/index/*/part-NNN.json           完整做法行或食材倒排表（按需加载）
    data/variants/part-XX.json           同名多做法分组（组 ID 前两位分桶）
    data/details/<id>.json               仅食材、步骤、描述

用法: python scripts/build_static_site.py --out site [--skip-images]
"""
from __future__ import annotations

import argparse
from collections import defaultdict
import hashlib
import html
import json
import os
from pathlib import Path
import re
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATIC = os.path.join(ROOT, "static")
DATA = os.path.join(ROOT, "data")
RECIPES_JSON = os.path.join(DATA, "recipes.json")
SEED_JSON = os.path.join(DATA, "seed_recipes.json")

PAGES = [
    "index.html",
    "recipe.html",
    "login.html",
    "register.html",
    "cart.html",
    "orders.html",
    "admin.html",
    "combo.html",
]

STORE_TAG = '\n  '.join(f'<script src="static/js/{name}.js"></script>'
                       for name in ('github-store', 'sync', 'app'))
OLD_SCRIPT_TAG = '<script src="/static/js/app.js"></script>'

REPLACEMENTS: list[tuple[str, str]] = [
    ('href="/static/', 'href="static/'),
    ('src="/static/', 'src="static/'),
    ('href="/recipe?id=', 'href="recipe.html?id='),
    ('href="/recipe"', 'href="recipe.html"'),
    ('href="/cart"', 'href="cart.html"'),
    ('href="/combo"', 'href="combo.html"'),
    ('href="/orders"', 'href="orders.html"'),
    ('href="/login"', 'href="login.html"'),
    ('href="/register"', 'href="register.html"'),
    ('href="/admin/orders"', 'href="admin.html"'),
    ('href="/"', 'href="index.html"'),
    ('href: "/cart"', 'href: "cart.html"'),
    ('href: "/combo"', 'href: "combo.html"'),
    ('href: "/orders"', 'href: "orders.html"'),
    ('href: "/login"', 'href: "login.html"'),
    ('href: "/register"', 'href: "register.html"'),
    ('href: "/admin/orders"', 'href: "admin.html"'),
    ('href: "/"', 'href: "index.html"'),
    ('location.href = "/login"', 'location.href = "login.html"'),
    ('location.href = "/cart"', 'location.href = "cart.html"'),
    ('location.href = "/orders"', 'location.href = "orders.html"'),
    ('location.href = "/combo"', 'location.href = "combo.html"'),
    ('location.href = "/admin/orders"', 'location.href = "admin.html"'),
    ('location.href = "/register"', 'location.href = "register.html"'),
    ('location.href = "/recipe?id=', 'location.href = "recipe.html?id='),
    ('location.href = "/"', 'location.href = "index.html"'),
]

FORBIDDEN = ['href="/', 'src="/', 'location.href = "/']

CARD_SHARD = 480
LOOKUP_SHARD = 320
INDEX_BYTES = 192 * 1024  # 高频字允许跨片；冷门字共享小片
ASSETS = ('css/style.css', 'js/github-store.js', 'js/sync.js', 'js/app.js')


def compact(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':'))


class SiteWriter:
    """只写入新建的发布目录。缓存已建目录，避免为每篇详情重复检查目录。"""

    def __init__(self, out: str):
        self.out = Path(out)
        self.created: set[str] = set()

    def write(self, rel: str, data: bytes) -> None:
        folder = os.path.dirname(rel)
        if folder not in self.created:
            (self.out / folder).mkdir(parents=True, exist_ok=True)
            self.created.add(folder)
        with open(os.path.join(self.out, rel), 'wb') as f:
            f.write(data)

    def json(self, rel: str, obj) -> None:
        self.write(rel, compact(obj).encode('utf-8'))


def rewrite_text(text: str, name: str) -> str:
    if text.count(OLD_SCRIPT_TAG) != 1:
        raise SystemExit(f"{name}: 未找到 app.js 引用标签，请检查源文件")
    text = text.replace(OLD_SCRIPT_TAG, STORE_TAG)
    for old, new in REPLACEMENTS:
        text = text.replace(old, new)
    for pat in FORBIDDEN:
        if pat in text:
            raise SystemExit(f"{name}: 改写后仍包含绝对路径残留 {pat!r}")
    return text


def write_pages(writer: SiteWriter, summary: dict, manifest: dict) -> None:
    # 按发布内容计算版本，尤其 app.js 必须先完成站内链接改写。
    versions = {}
    for name in ASSETS:
        content = (Path(STATIC) / name).read_text(encoding='utf-8')
        if name == 'js/app.js':
            for old, new in REPLACEMENTS:
                content = content.replace(old, new)
            if any(pat in content for pat in FORBIDDEN):
                raise SystemExit('app.js: 改写后仍包含绝对站内路径')
        data = content.encode('utf-8')
        path = f'static/{name}'
        writer.write(path, data)
        versions[path] = hashlib.sha256(data).hexdigest()[:12]

    # 分类名可能来自外部采集；不能让其中的 </script> 提前结束脚本。
    inline = (f'window.__CATS__={compact(summary)};window.__MANIFEST__={compact(manifest)};'
              .replace('<', r'\u003c'))
    for page in PAGES:
        text = rewrite_text((Path(STATIC) / page).read_text(encoding='utf-8'), page)
        text = text.replace(STORE_TAG, f'<script>{inline}</script>\n  {STORE_TAG}', 1)
        for path, version in versions.items():
            text = text.replace(f'"{path}"', f'"{path}?v={version}"')
        writer.write(page, text.encode('utf-8'))


def clean_img(img) -> str | None:
    if not isinstance(img, str) or not img:
        return None
    if img.startswith("http"):
        return img
    return img.lstrip("/").removeprefix("static/images/recipes/")


def norm_title(title: str) -> str:
    """把“同名不同做法”的菜名归一化，用于合并。"""
    t = re.sub(r"[（(【\[].*?[)）】\]]", "", title or "")
    t = re.sub(r"[\s·\-—_~～!！?？,，.。:：]+", "", t)
    for suf in ("的做法", "做法", "的家常做法", "家常版", "正宗", "图解", "视频", "教程"):
        t = t.replace(suf, "")
    return t.strip().lower()


ING_NOISE = re.compile(r"相克食物|食物相克|相宜相克|相克宜忌|查看相克|营养功效|点击查看|加入采购清单|加入购物清单")
ING_LABEL = re.compile(r"^(?:[【\[]?(?:主料|配料|辅料|调料|调味料|食材|用料|原料|材料)[】\]]?[:：]?|暂无|无|适量|少许|若干|随意|按需|适当)$")
ING_AMOUNT = re.compile(
    r"(?:[\d½¼⅓][\d./~～½¼⅓至 -]*|[一二两三四五六七八九十几半]+[大中小]?)"
    r"\s*(?:[个勺碗根斤只杯瓣粒段片滴克袋盒块颗条把匙支撮张枚罐朵棵两瓶份尾片毫升]|公斤|千克|kg|g|ml|l|小勺|大勺|汤匙|茶匙)+$"
    r"|\s+\d+(?:\.\d+)?$|适量$|适当$|少许$|若干$|一点点$|少量$", re.I)
ING_PREFIX = re.compile(r"^(?:[【\[]?(?:主料|配料|辅料|调味料|调料|食材|原料|材料|用料)(?:[】\]]\s*[:：]?|\s*[:：]|\s+))\s*")
HTML_TAG = re.compile(r'</?[a-zA-Z][^<>]*>')
STEP_PREFIX = re.compile(r"^(?:步骤\s*)?\d+\s*(?:[、．:：]|\.(?!\d))\s*")
SPACES = re.compile(r"\s+")


def ing_key(text: str) -> str:
    """只去掉用量；不能把巧克力的“克”、八角的“八”当计量单位。"""
    name = ING_AMOUNT.sub('', text).strip() or text
    return SPACES.sub('', name).lower()


def clean_lines(values, *, ingredients=False) -> list[str]:
    if isinstance(values, str):
        values = values.splitlines()
    if not isinstance(values, list):
        return []
    seen = set()
    result = []
    for text in values:
        if not isinstance(text, str):
            continue
        text = SPACES.sub(' ', HTML_TAG.sub('', html.unescape(text))).strip()
        if ingredients:
            text = ING_PREFIX.sub('', ING_NOISE.sub('', text)).strip(' :：、|，,;；-·')
            if ING_LABEL.fullmatch(text) or not any(c.isalpha() for c in text):
                continue
        else:
            text = STEP_PREFIX.sub('', text)
        key = text.replace(' ', '').rstrip('。！!').lower()
        if not key or key in seen:
            continue
        seen.add(key)
        result.append(text)
    return result


def clean_detail(raw: dict) -> dict:
    ingredients = clean_lines(raw.get('ingredients'), ingredients=True)
    steps = clean_lines(raw.get('steps'))
    description = raw.get('description')
    description = description.strip() if isinstance(description, str) else ''
    if '的详细做法步骤' in description or description in steps:
        description = ''
    return {'ingredients': ingredients, 'steps': steps, 'description': description or None}


def store_detail(details: dict, key: str, raw: dict, writer: SiteWriter | None) -> None:
    detail = clean_detail(raw)
    if not any(detail.values()):
        return
    if writer is None:
        details[key] = detail
    else:
        writer.json(f'data/details/{int(key)}.json', detail)
        details[key] = tuple(dict.fromkeys(sys.intern(ing_key(x)) for x in detail['ingredients']))


def build_groups(items: list[dict]) -> dict[str, list[dict]]:
    """按归一化菜名分组；同名做法仍保留各自的分类、标题和 ID。"""
    buckets: dict[str, list[dict]] = {}
    for it in items:
        title = it.get("title") or ""
        key = norm_title(title)
        if not key:
            key = title.strip().lower()
        gid = hashlib.sha1(key.encode("utf-8")).hexdigest()[:10]
        it["g"] = gid
        buckets.setdefault(gid, []).append(it)

    for members in buckets.values():
        for m in members:
            m["n"] = len(members)
    return buckets


def load_titles() -> dict:
    """读取 data/titles/part-NN.json（兼容旧版 titles.json）。"""
    out: dict = {}
    parts = os.path.join(DATA, "titles")
    if os.path.isdir(parts):
        for fn in sorted(os.listdir(parts)):
            if fn.endswith(".json"):
                try:
                    out.update(json.load(open(os.path.join(parts, fn), encoding="utf-8")))
                except Exception:  # noqa: BLE001
                    continue
        return out
    legacy = os.path.join(DATA, "titles.json")
    if os.path.exists(legacy):
        try:
            out = json.load(open(legacy, encoding="utf-8")) or {}
        except Exception:  # noqa: BLE001
            out = {}
    return out


def load_extra() -> list[dict]:
    """读取增量采集数据 data/extra/*.json（scrape/import 写入，优先于 index.json）。"""
    out: list[dict] = []
    folder = os.path.join(DATA, "extra")
    if not os.path.isdir(folder):
        return out
    for fn in sorted(os.listdir(folder)):
        if not fn.endswith(".json"):
            continue
        try:
            data = json.load(open(os.path.join(folder, fn), encoding="utf-8"))
        except Exception:  # noqa: BLE001
            continue
        if isinstance(data, list):
            out.extend(x for x in data if isinstance(x, dict) and x.get("id") is not None)
    return out


def dedupe_items(items: list[dict], details: dict) -> list[dict]:
    """同一 source_url 的重复条目只保留一条（优先保留已有详情/本地封面的一条）。"""
    by_url: dict[str, int] = {}
    selected: list[dict] = []

    def score(x: dict) -> tuple:
        img = str(x.get("img") or "")
        return (
            1 if str(x.get("id")) in details else 0,
            1 if img and not img.startswith("http") else 0,
            1 if img else 0,
            -int(x.get("id") or 0),
        )

    for it in items:
        url = str(it.get("source_url") or "").strip()
        key = url or f"id:{it.get('id')}"
        pos = by_url.get(key)
        if pos is None:
            by_url[key] = len(selected)
            selected.append(it)
        else:
            prev = selected[pos]
            if score(it) > score(prev):
                winner, loser = it, prev
                selected[pos] = it
            else:
                winner, loser = prev, it
            for field in ("title", "category", "img", "source", "source_url"):
                if not winner.get(field) and loser.get(field):
                    winner[field] = loser[field]
            if winner.get("category") in (None, "", "其他") and loser.get("category") not in (None, "", "其他"):
                winner["category"] = loser["category"]
    return selected


def iter_details():
    """兼容旧分桶或单文件，但绝不改写数据源。"""
    parts_dir = os.path.join(DATA, "details")
    if os.path.isdir(parts_dir):
        names = sorted(fn for fn in os.listdir(parts_dir) if fn.endswith('.json'))
        for fn in names:
            with open(os.path.join(parts_dir, fn), encoding='utf-8') as f:
                obj = json.load(f)
            if fn[:-5].isdigit():
                yield fn[:-5], obj
            else:
                yield from obj.items()
        if names:
            return
    legacy = os.path.join(DATA, "details.json")
    if os.path.exists(legacy):
        with open(legacy, encoding='utf-8') as f:
            yield from json.load(f).items()


def load_details(items: list[dict], writer=None) -> dict:
    # 构建时流式输出正文，只保留去重的食材词，不在内存中保留近二十万份步骤。
    by_id = {str(it['id']): it for it in items}
    details = {}
    for key, raw in iter_details():
        it = by_id.get(key)
        if it is None or not isinstance(raw, dict):
            continue
        if (not it.get('title') or it['title'].startswith('菜谱 #')) and raw.get('title'):
            it['title'] = raw['title']
        if not it.get('img') and raw.get('img'):
            it['img'] = raw['img']
        if (not it.get('category') or it['category'] == '其他') and raw.get('category'):
            it['category'] = raw['category']
        store_detail(details, key, raw, writer)
        if len(details) and len(details) % 50000 == 0:
            print(f'  已处理详情 {len(details)} 条', flush=True)
    return details


def load_data(writer=None) -> tuple[list[dict], dict]:
    """读取轻量索引 data/index.json + 详情（兼容旧 recipes.json）。"""
    index_path = os.path.join(DATA, "index.json")
    if os.path.exists(index_path):
        with open(index_path, encoding='utf-8') as f:
            items = json.load(f)
        titles = load_titles()
        if isinstance(items, list) and items:
            print(f"使用 index.json：{len(items)} 条（标题 {len(titles)} 条）", flush=True)
            extra = load_extra()
            if extra:
                by_id = {str(it["id"]): it for it in items}
                added = 0
                for e in extra:
                    cur = by_id.get(str(e["id"]))
                    if cur is None:
                        item = dict(e)
                        items.append(item)
                        by_id[str(item["id"])] = item
                        added += 1
                    else:
                        cur.update({k: v for k, v in e.items() if v is not None})
                print(f"合并增量 data/extra：{len(extra)} 条（新增 {added} 条）")
                del by_id
            merged = 0
            for it in items:
                t = titles.get(str(it["id"]))
                if t:
                    if not it.get("title") or str(it.get("title")).startswith("菜谱 #"):
                        it["title"] = t.get("t") or it.get("title")
                        merged += 1
                    if not it.get("img") and t.get("m"):
                        it["img"] = t["m"]
                    if (not it.get("category") or it.get("category") == "其他") and t.get("c"):
                        it["category"] = t["c"]
            del titles
            if merged:
                print(f"合并标题：补标题 {merged} 条")
            details = load_details(items, writer)
            before = len(items)
            items = dedupe_items(items, details)
            if len(items) != before:
                print(f"按 source_url 去重：{before - len(items)} 条")
            return items, details

    if os.path.exists(RECIPES_JSON):
        legacy = json.load(open(RECIPES_JSON, encoding="utf-8")) or []
        details = {}
        items = []
        for x in legacy:
            store_detail(details, str(x['id']), x, writer)
            items.append({
                "id": x.get("id"),
                "title": x.get("title"),
                "category": x.get("category") or "其他",
                "source": x.get("source", "manual"),
                "source_url": x.get("source_url"),
                "img": x.get("image_path"),
            })
        print(f"使用 recipes.json 回退：{len(items)} 条")
        return items, details

    print("未找到索引数据，回退到 seed_recipes.json")
    seed = json.load(open(SEED_JSON, encoding="utf-8"))
    items, details = [], {}
    for i, r in enumerate(seed, 1):
        store_detail(details, str(i), r, writer)
        items.append({
            "id": i,
            "title": r["title"],
            "category": r.get("category", "其他"),
            "source": r.get("source", "manual"),
            "source_url": r.get("source_url"),
            "img": r.get("image_path"),
        })
    return items, details


def write_card_shards(writer: SiteWriter, prefix: str, rows: list[list]) -> list[list]:
    """写出卡片分片，返回 [[相对路径, 条数], ...]。"""
    files: list[list] = []
    for i in range(0, len(rows), CARD_SHARD):
        chunk = rows[i:i + CARD_SHARD]
        rel = f"data/index/cards/{prefix}-{i // CARD_SHARD:03d}.json"
        writer.json(rel, chunk)
        files.append([rel, len(chunk)])
    return files


def write_postings(writer: SiteWriter, name: str, rows) -> None:
    """每行只编码一次。常用字拆片，冷门字共享小片；客户端按完整词再匹配。"""
    postings = defaultdict(list)
    sizes = defaultdict(int)
    for text, row in rows:
        encoded = compact(row).encode('utf-8')
        for ch in set(text.lower()):
            if not ch.isspace():
                postings[ch].append(encoded)
                sizes[ch] += len(encoded) + 1

    parts = defaultdict(list)
    chunk = {}
    chars = set()
    size = 1  # 最外层方括号（每行已多计一个逗号）
    number = 0

    def flush():
        nonlocal size, number
        if not chunk:
            return
        rel = f'{name}/part-{number:03d}.json'
        writer.write(f'data/index/{rel}', b'[' + b','.join(chunk) + b']')
        for ch in sorted(chars):
            parts[ch].append(rel)
        number += 1
        size = 1
        chars.clear()
        chunk.clear()

    for ch in sorted(postings, key=lambda c: (-sizes[c], c)):
        if size + sizes[ch] > INDEX_BYTES:
            flush()
        for row in postings.pop(ch):
            if row not in chunk:
                if size + len(row) + 1 > INDEX_BYTES:
                    flush()
                chunk[row] = None
                size += len(row) + 1
            chars.add(ch)
    flush()
    writer.json(f'data/index/{name}.json', {'parts': parts})


def write_lookup(writer: SiteWriter, items: list[dict]) -> list[list]:
    """按 ID 切连续区间；一页有序命中只需读取涉及的小片。"""
    ranges = []
    for i in range(0, len(items), LOOKUP_SHARD):
        rel = f'lookup/lookup-{i // LOOKUP_SHARD:03d}.json'
        rows = [[it['id'], it['title'], it['category'], it['img'], it['g'],
                 it.get('source') or '', it.get('source_url') or '', it['n'], it['d']]
                for it in items[i:i + LOOKUP_SHARD]]
        writer.json(f'data/index/{rel}', rows)
        ranges.append([rows[0][0], rows[-1][0], rel])
    return ranges


def ingredient_rows(mapping: dict, groups: dict, categories: dict):
    """倒排表按真实做法 ID 匹配。另两列用于匹配后分类和合并，不必先读全量 lookup。"""
    for key, ids in mapping.items():
        # 同一个食材可以跨片；绝不按命中总数截断。
        for i in range(0, len(ids), 4096):
            chunk = ids[i:i + 4096]
            yield key, [key, chunk, [groups[x] for x in chunk], [categories[x] for x in chunk]]


def write_variants(writer: SiteWriter, buckets: dict) -> None:
    variant_parts: dict[str, dict] = {}
    for gid, members in buckets.items():
        if len(members) < 2:
            continue
        variant_parts.setdefault(gid[:2], {})[gid] = {
            "t": members[0]["title"],
            "n": len(members),
            "v": [
                [m['id'], m['title'], m['img'], m['d'], m.get('source') or '', m.get('source_url') or '']
                for m in members
            ],
        }
    for b, obj in variant_parts.items():
        writer.json(f'data/variants/part-{b}.json', obj)


def card(it: dict) -> list:
    return [it['id'], it['title'], it['category'], it['img'], it['n'], it['d'], it['g'],
            it.get('source') or '']


def write_cards(writer: SiteWriter, buckets: dict) -> dict:
    cards, ready, missing = [], [], []
    by_cat = defaultdict(list)
    # 同名成员可能属于不同分类，各分类先选本分类成员，再在组内优先选有详情的。
    for members in buckets.values():
        reps = {}
        for it in members:
            name = it['category']
            if name not in reps or it['d'] > reps[name]['d']:
                reps[name] = it
        rows = [card(it) for it in reps.values()]
        for row in rows:
            by_cat[row[2]].append(row)
        first = max(rows, key=lambda x: x[5])
        cards.append(first)
        (ready if first[5] else missing).append(first)

    categories = []
    for name, rows in sorted(by_cat.items(), key=lambda kv: -len(kv[1])):
        key = hashlib.sha1(name.encode('utf-8')).hexdigest()[:8]
        files = write_card_shards(writer, f'cat-{key}', rows)
        categories.append({'name': name, 'count': len(rows), 'key': key, 'files': files})
    all_files = write_card_shards(writer, 'all', cards)
    return {
        'card_shard_size': CARD_SHARD, 'group_count': len(cards), 'all': all_files,
        'ready_count': len(ready), 'missing_count': len(missing), 'categories': categories,
        'ready': all_files if not missing else write_card_shards(writer, 'ready', ready),
        'missing': all_files if not ready else write_card_shards(writer, 'missing', missing),
    }


def build_data(out: str, items: list[dict], details: dict) -> dict:
    """详情可由 load_data(writer) 流式发布，也可传入小型测试数据。"""
    writer = SiteWriter(out)
    for it in items:
        it['id'] = int(it['id'])
        it['title'] = (it.get('title') or '').strip() or f"菜谱 #{it['id']}"
        it['category'] = (it.get('category') or '').strip() or '其他'
        it['img'] = clean_img(it.get('img') or it.get('image_url'))
        key = str(it['id'])
        if isinstance(details.get(key), dict):
            store_detail(details, key, details.pop(key), writer)
        it['d'] = int(key in details)
        if it.get('source') == 'xiangha' and it.get('source_url') == f'https://www.xiangha.cn/caipu/{key}.html':
            it.pop('source')
            it.pop('source_url')

    items.sort(key=lambda it: it['id'])
    buckets = build_groups(items)
    manifest = write_cards(writer, buckets)
    manifest['lookup'] = write_lookup(writer, items)
    write_variants(writer, buckets)
    groups = {it['id']: (members[0]['id'] if i else 0)
              for members in buckets.values() for i, it in enumerate(members)}
    del buckets
    print('  生成菜名和食材索引', flush=True)
    write_postings(writer, 'search', (
        (it['title'], [it['id'], it['title'], it['category'], it['g'], it['d']]) for it in items))
    cat_index = {c['name']: i for i, c in enumerate(manifest['categories'])}
    categories = {it['id']: cat_index[it['category']] for it in items}
    ing_map = defaultdict(list)
    for it in items:
        for key in details.get(str(it['id']), ()):
            if key:
                ing_map[key].append(it['id'])
    write_postings(writer, 'ingredients', ingredient_rows(ing_map, groups, categories))

    manifest.update({
        'total': len(items), 'titled_count': sum(not it['title'].startswith('菜谱 #') for it in items),
        'detail_count': sum(it['d'] for it in items), 'search_count': len(items),
        'ingredient_count': len(ing_map), 'search_file': 'data/index/search.json',
        'ingredients_file': 'data/index/ingredients.json', 'cats_file': 'data/index/cats.json',
    })
    summary = {k: manifest[k] for k in ('total', 'titled_count', 'group_count', 'detail_count',
                                         'ready_count', 'missing_count')}
    summary['categories'] = [{k: c[k] for k in ('name', 'count', 'key')} for c in manifest['categories']]
    writer.json('data/index/cats.json', summary)
    writer.json('data/index/manifest.json', manifest)
    return manifest


def main() -> int:
    p = argparse.ArgumentParser(description="构建 GitHub Pages 站点")
    p.add_argument("--out", default="site")
    p.add_argument("--skip-images", action="store_true", help="跳过图片复制（本地测试用）")
    args = p.parse_args()

    out = os.path.abspath(args.out)
    if os.path.lexists(out):
        raise SystemExit(f'输出目录已存在，请指定新的 --out 路径：{out}')
    if any(Path(out).resolve().is_relative_to(Path(base).resolve()) for base in (DATA, STATIC)):
        raise SystemExit('不能将发布目录写入数据源或静态资源目录')
    for name in (*PAGES, *ASSETS):
        if not (Path(STATIC) / name).is_file():
            raise SystemExit(f'缺少发布资源：{name}')
    os.makedirs(out)
    writer = SiteWriter(out)
    items, details = load_data(writer)
    stats = build_data(out, items, details)
    with open(os.path.join(out, stats['cats_file']), encoding='utf-8') as f:
        write_pages(writer, json.load(f), stats)

    src_img = os.path.join(STATIC, "images", "recipes")
    dst_img = os.path.join(out, "static", "images", "recipes")
    os.makedirs(dst_img, exist_ok=True)
    n_img = 0
    if not args.skip_images and os.path.exists(src_img):
        ref_imgs = {
            os.path.basename(str(it.get("img")))
            for it in items
            if it.get("img") and not str(it.get("img")).startswith("http")
        }
        skipped = 0
        for name in os.listdir(src_img):
            if name.startswith('.') or name not in ref_imgs or os.path.islink(os.path.join(src_img, name)):
                skipped += 1
                continue
            shutil.copyfile(os.path.join(src_img, name), os.path.join(dst_img, name))
            n_img += 1
        if skipped:
            print(f"  跳过未被引用的图片 {skipped} 个")

    writer.write('.nojekyll', b'')
    print(f"构建完成: {out}")
    print(f"  菜谱 {stats['total']} 条，合并 {stats['group_count']} 道，"
          f"待补全 {stats['missing_count']} 道，详情 {stats['detail_count']} 条")
    print(f"  搜索表 {stats['search_count']} 条，食材 {stats['ingredient_count']} 种，图片 {n_img} 个，页面 {len(PAGES)} 个")
    return 0


if __name__ == "__main__":
    sys.exit(main())
