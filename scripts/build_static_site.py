#!/usr/bin/env python3
"""构建 GitHub Pages 站点（按需分片：分类卡片 / 详情 / 变体 / 搜索，首屏 < 200KB）。

产物（site/ 只是部署产物，不提交仓库）：
    data/index/cats.json                 分类摘要（约 1KB，首屏立即渲染）
    data/index/manifest.json             分片清单（每片带条数，前端可精确定位页）
    data/index/cards/all-NNN.json        全部菜品卡片（每组一张，1000/片）
    data/index/cards/cat-<key>-NNN.json  单分类卡片（切分类只下这一个分类）
    data/index/cards/missing-NNN.json    待补全卡片
    data/index/lookup/lookup-NNN.json    id -> 卡片（id//1000 分桶）
    data/index/search.json               [id, 标题] 轻量搜索表
    data/index/ingredients.json          食材 -> 菜品 id（按食材反查不再下 10MB 详情）
    data/variants/part-XX.json           同名多做法分组（组 ID 前两位分桶）

用法: python scripts/build_static_site.py --out site [--skip-images]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
from datetime import datetime, timezone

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

STORE_TAG = '<script src="static/js/github-store.js"></script>\n  <script src="static/js/app.js"></script>'
OLD_SCRIPT_TAG = '<script src="/static/js/app.js"></script>'

REPLACEMENTS: list[tuple[str, str]] = [
    ('href="/static/', 'href="static/'),
    ('src="/static/', 'src="static/'),
    ('href="/recipe?id=', 'href="recipe.html?id='),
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
    ('href: "/"', 'href: "index.html"'),
    ('location.href = "/login"', 'location.href = "login.html"'),
    ('location.href = "/cart"', 'location.href = "cart.html"'),
    ('location.href = "/orders"', 'location.href = "orders.html"'),
    ('location.href = "/combo"', 'location.href = "combo.html"'),
    ('location.href = "/"', 'location.href = "index.html"'),
]

FORBIDDEN = ['href="/', 'src="/', 'location.href = "/']

CARD_SHARD = 1000   # 每片卡片数（与每页 24 条匹配：单页只需 ~30KB）
LOOKUP_BUCKETS = 512   # id -> 卡片 分桶数（取模，避免 id 稀疏产生几万个小文件）


def rewrite_text(text: str, name: str) -> str:
    if OLD_SCRIPT_TAG not in text:
        raise SystemExit(f"{name}: 未找到 app.js 引用标签，请检查源文件")
    text = text.replace(OLD_SCRIPT_TAG, STORE_TAG)
    for old, new in REPLACEMENTS:
        text = text.replace(old, new)
    for pat in FORBIDDEN:
        if pat in text:
            raise SystemExit(f"{name}: 改写后仍包含绝对路径残留 {pat!r}")
    return text


def clean_img(img) -> str | None:
    if not isinstance(img, str) or not img:
        return None
    if img.startswith("http"):
        return img
    return img.replace("/static/images/recipes/", "").lstrip("/")


def norm_title(title: str) -> str:
    """把“同名不同做法”的菜名归一化，用于合并。"""
    t = re.sub(r"[（(【\[].*?[)）】\]]", "", title or "")
    t = re.sub(r"[\s·\-—_~～!！?？,，.。:：]+", "", t)
    for suf in ("的做法", "做法", "的家常做法", "家常版", "正宗", "图解", "视频", "教程"):
        t = t.replace(suf, "")
    return t.strip().lower()


def ing_key(text: str) -> str:
    """食材名归一化：去掉用量与修饰，只留主料名。"""
    s = str(text or "").strip()
    m = re.match(r"^([^\d\s，,。.、()（）/]+)", s)
    key = (m.group(1) if m else s).strip().lower()
    for suf in ("适量", "少许", "若干", "克", "个", "只"):
        key = key.replace(suf, "")
    return key[:12]


def build_groups(items: list[dict]) -> tuple[dict, dict]:
    """按归一化菜名分组，返回 (gid -> 组信息, gid -> 成员列表)。"""
    buckets: dict[str, list[dict]] = {}
    for it in items:
        title = it.get("title") or ""
        if not title or title.startswith("菜谱 #"):
            continue
        key = norm_title(title)
        if len(key) < 2:
            continue
        gid = hashlib.sha1(key.encode("utf-8")).hexdigest()[:10]
        it["g"] = gid
        buckets.setdefault(gid, []).append(it)

    groups: dict[str, dict] = {}
    for gid, members in buckets.items():
        groups[gid] = {"t": members[0]["title"], "n": len(members)}
        for m in members:
            m["n"] = len(members)
    return groups, buckets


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
    by_url: dict[str, dict] = {}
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
        prev = by_url.get(key)
        if prev is None:
            by_url[key] = it
            selected.append(it)
        else:
            if score(it) > score(prev):
                winner, loser = it, prev
                selected[selected.index(prev)] = it
            else:
                winner, loser = prev, it
            for field in ("title", "category", "img", "source", "source_url"):
                if not winner.get(field) and loser.get(field):
                    winner[field] = loser[field]
            if winner.get("category") in (None, "", "其他") and loser.get("category") not in (None, "", "其他"):
                winner["category"] = loser["category"]
            by_url[key] = winner
    return selected


def load_details() -> dict:
    """读取 data/details/（每条一个文件；兼容旧版分桶/单文件并自动迁移）。"""
    out: dict = {}
    parts_dir = os.path.join(DATA, "details")
    if os.path.isdir(parts_dir):
        for fn in sorted(os.listdir(parts_dir)):
            if not fn.endswith(".json"):
                continue
            try:
                obj = json.load(open(os.path.join(parts_dir, fn), encoding="utf-8"))
            except Exception:  # noqa: BLE001
                continue
            if not isinstance(obj, dict):
                continue
            if "ingredients" in obj and "steps" in obj:
                out[fn[:-5]] = obj          # data/details/<id>.json
            else:
                out.update(obj)             # 旧版 part-NNN.json
    if out:
        return out
    legacy = os.path.join(DATA, "details.json")
    if os.path.exists(legacy):
        try:
            data = json.load(open(legacy, encoding="utf-8")) or {}
        except Exception:  # noqa: BLE001
            data = {}
        if data:
            write_detail_files(parts_dir, data)
        return data
    return {}


def write_detail_files(parts_dir: str, details: dict) -> None:
    """把旧版详情拆成每条一个文件（一次性迁移）。"""
    os.makedirs(parts_dir, exist_ok=True)
    for k, v in details.items():
        with open(os.path.join(parts_dir, f"{k}.json"), "w", encoding="utf-8") as f:
            json.dump(v, f, ensure_ascii=False, separators=(",", ":"))


def load_data() -> tuple[list[dict], dict]:
    """读取轻量索引 data/index.json + 详情（兼容旧 recipes.json）。"""
    index_path = os.path.join(DATA, "index.json")
    if os.path.exists(index_path):
        try:
            items = json.load(open(index_path, encoding="utf-8")) or []
        except Exception:  # noqa: BLE001
            items = []
        details = load_details()
        titles = load_titles()
        if isinstance(items, list) and items:
            print(f"使用 index.json：{len(items)} 条（详情 {len(details)} 条，标题 {len(titles)} 条）")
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
                # 详情文件自带标题/封面/分类（按需补全时写入），优先用于回填
                d = details.get(str(it["id"]))
                if not d:
                    continue
                if (not it.get("title") or str(it.get("title")).startswith("菜谱 #")) and d.get("title"):
                    it["title"] = d["title"]
                    merged += 1
                if not it.get("img") and d.get("img"):
                    it["img"] = d["img"]
                if (not it.get("category") or it.get("category") == "其他") and d.get("category"):
                    it["category"] = d["category"]
            if merged:
                print(f"合并标题/详情：补标题 {merged} 条")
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
            if x.get("ingredients") and x.get("steps"):
                details[str(x["id"])] = {
                    "ingredients": x["ingredients"],
                    "steps": x["steps"],
                    "description": x.get("description"),
                }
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
    items = []
    for i, r in enumerate(seed, 1):
        items.append({
            "id": i,
            "title": r["title"],
            "category": r.get("category", "其他"),
            "source": r.get("source", "manual"),
            "source_url": r.get("source_url"),
            "img": r.get("image_path"),
        })
    return items, {}


def dump_json(path: str, obj) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))


def write_card_shards(out: str, prefix: str, rows: list[list]) -> list[list]:
    """写出卡片分片，返回 [[相对路径, 条数], ...]。"""
    files: list[list] = []
    for i in range(0, len(rows), CARD_SHARD):
        chunk = rows[i:i + CARD_SHARD]
        rel = f"data/index/cards/{prefix}-{i // CARD_SHARD:03d}.json"
        dump_json(os.path.join(out, rel), chunk)
        files.append([rel, len(chunk)])
    return files


def copy_store_defaults(out: str) -> None:
    """把仓库里已有的用户/订单/搭配数据一并带上，并生成聚合 db.json。"""
    db: dict = {
        "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "users": {}, "orders": {}, "combos": {},
    }
    for sub, key in (("users", "users"), ("orders", "orders"), ("combos", "combos")):
        src = os.path.join(DATA, "store", sub)
        if not os.path.isdir(src):
            continue
        dst = os.path.join(out, "data", "store", sub)
        os.makedirs(dst, exist_ok=True)
        for name in os.listdir(src):
            if not name.endswith(".json"):
                continue
            shutil.copyfile(os.path.join(src, name), os.path.join(dst, name))
            try:
                obj = json.load(open(os.path.join(src, name), encoding="utf-8"))
            except Exception:  # noqa: BLE001
                continue
            if key == "users":
                if obj.get("username"):
                    db["users"][str(obj["username"]).lower()] = obj
            elif obj.get("id") is not None:
                db[key][str(obj["id"])] = obj
    os.makedirs(os.path.join(out, "data", "store"), exist_ok=True)
    dump_json(os.path.join(out, "data", "store", "db.json"), db)


def build_data(out: str, items: list[dict], details: dict) -> dict:
    """生成分片数据，返回统计信息。"""
    _groups, buckets = build_groups(items)

    # 卡片：同组只留一张
    cards: list[list] = []
    missing: list[list] = []
    for gid, members in buckets.items():
        first = members[0]
        has = any(str(m["id"]) in details for m in members)
        row = [
            first["id"], first["title"], first.get("category") or "其他",
            clean_img(first.get("img")), len(members), 1 if has else 0, gid,
            first.get("source") or "",
        ]
        cards.append(row)
        if not has:
            missing.append(row)

    # 分类卡片
    by_cat: dict[str, list[list]] = {}
    for row in cards:
        by_cat.setdefault(row[2] or "其他", []).append(row)
    cats_meta = []
    for name, rows in sorted(by_cat.items(), key=lambda kv: -len(kv[1])):
        key = hashlib.sha1(name.encode("utf-8")).hexdigest()[:8]
        files = write_card_shards(out, f"cat-{key}", rows)
        cats_meta.append({"name": name, "count": len(rows), "key": key, "files": files})

    all_files = write_card_shards(out, "all", cards)
    missing_files = write_card_shards(out, "missing", missing)

    # id -> 卡片（搜索、购物车、详情兜底）
    look: dict[int, list[list]] = {}
    for it in items:
        b = int(it["id"]) % LOOKUP_BUCKETS
        look.setdefault(b, []).append([
            it["id"], it["title"], it.get("category") or "其他",
            clean_img(it.get("img")), it.get("g"), it.get("source") or "",
            it.get("source_url") or "",
        ])
    for b, rows in look.items():
        rows.sort(key=lambda r: r[0])
        dump_json(os.path.join(out, f"data/index/lookup/lookup-{b:03d}.json"), rows)

    # 轻量搜索表
    search = sorted(([c[0], c[1]] for c in cards), key=lambda x: x[0])
    dump_json(os.path.join(out, "data/index/search.json"), search)

    # 详情文件由 main() 复制到 Pages，作为 raw 不可达/缓慢时的同源兜底

    # 同名多做法分组
    variant_parts: dict[str, dict] = {}
    for gid, members in buckets.items():
        if len(members) < 2:
            continue
        variant_parts.setdefault(gid[:2], {})[gid] = {
            "t": members[0]["title"],
            "n": len(members),
            "v": [
                [m["id"], m["title"], clean_img(m.get("img")), 1 if str(m["id"]) in details else 0]
                for m in members
            ],
        }
    for b, obj in variant_parts.items():
        dump_json(os.path.join(out, f"data/variants/part-{b}.json"), obj)

    # 食材反查（只依赖详情，不再让浏览器下整份 details.json）
    entry_gid: dict[str, str] = {}
    gid_repr: dict[str, int] = {}
    for it in items:
        g = it.get("g")
        if not g:
            continue
        entry_gid[str(it["id"])] = g
        gid_repr.setdefault(g, it["id"])
    ing_map: dict[str, set] = {}
    for k, d in details.items():
        g = entry_gid.get(str(k))
        if not g:
            continue
        rep = gid_repr.get(g)
        if rep is None:
            continue
        for ing in (d.get("ingredients") or []):
            key = ing_key(ing)
            if not key:
                continue
            bucket = ing_map.setdefault(key, set())
            if len(bucket) < 3000:
                bucket.add(rep)
    dump_json(os.path.join(out, "data/index/ingredients.json"),
              {k: sorted(v) for k, v in ing_map.items()})

    titled_count = sum(1 for it in items if it.get("title") and not str(it["title"]).startswith("菜谱 #"))
    summary = {
        "total": len(items),
        "titled_count": titled_count,
        "group_count": len(cards),
        "detail_count": len(details),
        "missing_count": len(missing),
        "categories": [{"name": c["name"], "count": c["count"], "key": c["key"]} for c in cats_meta],
    }
    dump_json(os.path.join(out, "data/index/cats.json"), summary)

    manifest = dict(summary)
    manifest.update({
        "card_shard_size": CARD_SHARD,
        "lookup_buckets": LOOKUP_BUCKETS,
        "all": all_files,
        "missing": missing_files,
        "categories": cats_meta,
        "search_file": "data/index/search.json",
        "search_count": len(search),
        "ingredients_file": "data/index/ingredients.json",
        "cats_file": "data/index/cats.json",
    })
    dump_json(os.path.join(out, "data/index/manifest.json"), manifest)

    by_src: dict[str, int] = {}
    for it in items:
        key = it.get("source", "?")
        by_src[key] = by_src.get(key, 0) + 1
    return {
        "items": len(items),
        "groups": len(cards),
        "missing": len(missing),
        "details": len(details),
        "by_src": by_src,
        "search": len(search),
        "ingredients": len(ing_map),
    }


def inject_data(out: str, summary: dict, manifest: dict) -> None:
    """把分类摘要与分片清单内联进每个页面：首屏不用再等两次请求。"""
    tag = "<script>window.__CATS__=" + json.dumps(summary, ensure_ascii=False, separators=(",", ":")) + \
        ";window.__MANIFEST__=" + json.dumps(manifest, ensure_ascii=False, separators=(",", ":")) + ";</script>\n  "
    for page in PAGES:
        path = os.path.join(out, page)
        text = open(path, encoding="utf-8").read()
        text = text.replace(STORE_TAG, tag + STORE_TAG, 1)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)


def main() -> int:
    p = argparse.ArgumentParser(description="构建 GitHub Pages 站点")
    p.add_argument("--out", default="site")
    p.add_argument("--skip-images", action="store_true", help="跳过图片复制（本地测试用）")
    args = p.parse_args()

    out = os.path.abspath(args.out)
    if os.path.exists(out):
        shutil.rmtree(out)
    os.makedirs(os.path.join(out, "static", "js"))
    os.makedirs(os.path.join(out, "static", "css"))
    os.makedirs(os.path.join(out, "data"))

    for page in PAGES:
        src = os.path.join(STATIC, page)
        if not os.path.exists(src):
            raise SystemExit(f"缺少页面文件: {src}")
        with open(src, "r", encoding="utf-8") as f:
            text = f.read()
        with open(os.path.join(out, page), "w", encoding="utf-8") as f:
            f.write(rewrite_text(text, page))

    shutil.copyfile(os.path.join(STATIC, "css", "style.css"),
                    os.path.join(out, "static", "css", "style.css"))
    shutil.copyfile(os.path.join(STATIC, "js", "github-store.js"),
                    os.path.join(out, "static", "js", "github-store.js"))

    with open(os.path.join(STATIC, "js", "app.js"), "r", encoding="utf-8") as f:
        app_js = f.read()
    for old, new in REPLACEMENTS:
        app_js = app_js.replace(old, new)
    with open(os.path.join(out, "static", "js", "app.js"), "w", encoding="utf-8") as f:
        f.write(app_js)

    items, details = load_data()
    for it in items:
        it["img"] = clean_img(it.get("img") or it.get("image_url"))
        it.pop("image_url", None)
        it["d"] = 1 if (str(it["id"]) in details) else 0
        # 香哈条目可反推来源与链接，去掉冗余字段以压缩体积
        if it.get("source") == "xiangha" and (it.get("source_url") or "").endswith(f"/caipu/{it['id']}.html"):
            it.pop("source", None)
            it.pop("source_url", None)

    def _titled(x: dict) -> bool:
        t = x.get("title") or ""
        return bool(t) and not t.startswith("菜谱 #")

    # 有标题的排前面：浏览体验优先
    items.sort(key=lambda x: (0 if _titled(x) else 1, x["id"]))
    stats = build_data(out, items, details)

    # 分类摘要 + 分片清单内联进页面，省掉首屏两次请求
    summary = json.load(open(os.path.join(out, "data/index/cats.json"), encoding="utf-8"))
    manifest = json.load(open(os.path.join(out, "data/index/manifest.json"), encoding="utf-8"))
    inject_data(out, summary, manifest)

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
            if name.startswith("."):
                continue
            if ref_imgs and name not in ref_imgs:
                skipped += 1
                continue
            shutil.copyfile(os.path.join(src_img, name), os.path.join(dst_img, name))
            n_img += 1
        if skipped:
            print(f"  跳过未被引用的图片 {skipped} 个")

    copy_store_defaults(out)

    # 详情也放进 Pages，作为 raw.githubusercontent.com 不可达/缓慢时的同源兜底
    src_details = os.path.join(DATA, "details")
    dst_details = os.path.join(out, "data", "details")
    n_detail = 0
    if os.path.isdir(src_details):
        os.makedirs(dst_details, exist_ok=True)
        for name in os.listdir(src_details):
            if name.endswith(".json"):
                shutil.copyfile(os.path.join(src_details, name), os.path.join(dst_details, name))
                n_detail += 1

    with open(os.path.join(out, ".nojekyll"), "w") as f:
        f.write("")

    print(f"构建完成: {out}")
    print(f"  菜谱 {stats['items']} 条 {stats['by_src']}；合并 {stats['groups']} 道，"
          f"待补全 {stats['missing']} 道，详情 {stats['details']} 条")
    print(f"  搜索表 {stats['search']} 条，食材 {stats['ingredients']} 种，图片 {n_img} 个，页面 {len(PAGES)} 个")
    print(f"  Pages 内置详情 {n_detail} 条")
    return 0


if __name__ == "__main__":
    sys.exit(main())
