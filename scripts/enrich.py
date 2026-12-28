#!/usr/bin/env python3
"""阶段二：按需补全详情（抓取 / 解析解耦，recipe-scrapers 兜底）。

- 队列：data/queue/*.json（前端点“抓取完整做法”写入）
- 抓取：详情 HTML 以 gzip 存 data/raw/xiangha/<id>.html.gz
- 解析：优先 recipe-scrapers，失败回退 BeautifulSoup 选择器
- 写入：data/details/part-NNN.json（{id: {ingredients, steps, description}}）+ 回填标题/封面
- --reparse：离线重解析全部 raw HTML（改版只重跑解析，零网络请求）

用法：
    python scripts/enrich.py --limit 60
    python scripts/enrich.py --ids 100108217,78027071
    python scripts/enrich.py --reparse
"""
from __future__ import annotations

import argparse
import glob
import gzip
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import logging  # noqa: E402

from bs4 import BeautifulSoup  # noqa: E402

from scripts.scrape_recipes import Session, download_cover  # noqa: E402

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("enrich")

INDEX = os.path.join(ROOT, "data", "index.json")
DETAILS = os.path.join(ROOT, "data", "details.json")           # 旧版单文件（仅用于迁移）
DETAILS_DIR = os.path.join(ROOT, "data", "details")            # 每条一个文件：data/details/<id>.json
TITLES_DIR = os.path.join(ROOT, "data", "titles")              # 标题分片：data/titles/part-NN.json
TITLES = os.path.join(ROOT, "data", "titles.json")             # 旧版单文件（仅用于迁移）
TITLE_BUCKETS = 64
STATE = os.path.join(ROOT, "data", "details_state.json")
QUEUE = os.path.join(ROOT, "data", "queue")
RAW = os.path.join(ROOT, "data", "raw", "xiangha")


def load(path: str, default):
    if not os.path.exists(path):
        return default
    try:
        return json.load(open(path, encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return default


def save(path: str, obj) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    json.dump(obj, open(path, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))


def load_titles() -> dict:
    """读取标题分片（旧版单文件仅用于一次性迁移）。"""
    out: dict = {}
    if os.path.isdir(TITLES_DIR):
        for fn in sorted(os.listdir(TITLES_DIR)):
            if fn.endswith(".json"):
                out.update(load(os.path.join(TITLES_DIR, fn), {}) or {})
    if not out and os.path.exists(TITLES):
        legacy = load(TITLES, {}) or {}
        if legacy:
            save_titles(legacy)
            out = legacy
    return out


def save_titles(titles: dict) -> None:
    """只重写内容变化的分片（每条一行，便于 git 增量）。"""
    by_bucket: dict[int, dict] = {}
    for k, v in titles.items():
        try:
            b = int(k) % TITLE_BUCKETS
        except (TypeError, ValueError):
            b = 0
        by_bucket.setdefault(b, {})[str(k)] = v
    os.makedirs(TITLES_DIR, exist_ok=True)
    for b, obj in by_bucket.items():
        path = os.path.join(TITLES_DIR, f"part-{b:02d}.json")
        old = load(path, None)
        if old == obj:
            continue
        dump_part(path, obj)


def load_details() -> dict:
    """读取全部详情（每条一个文件；兼容旧版分桶/单文件，首次自动迁移）。"""
    out: dict = {}
    if os.path.isdir(DETAILS_DIR):
        for fn in sorted(os.listdir(DETAILS_DIR)):
            if not fn.endswith(".json"):
                continue
            obj = load(os.path.join(DETAILS_DIR, fn), None)
            if isinstance(obj, dict):
                if "ingredients" in obj and "steps" in obj:
                    out[fn[:-5]] = obj            # data/details/<id>.json
                else:
                    out.update(obj)               # 旧版 part-NNN.json 分桶
    if not out and os.path.exists(DETAILS):
        legacy = load(DETAILS, {}) or {}
        if legacy:
            save_details(legacy, {int(k) for k in legacy.keys() if str(k).isdigit()})
            out = legacy
    return out


def dump_part(path: str, obj: dict) -> None:
    """按条目一行写 JSON：改动一条只产生一行 diff。"""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    items = list(obj.items())
    with open(path, "w", encoding="utf-8") as f:
        f.write("{\n")
        for i, (k, v) in enumerate(items):
            f.write(json.dumps(str(k), ensure_ascii=False) + ":"
                    + json.dumps(v, ensure_ascii=False, separators=(",", ":")))
            f.write(",\n" if i + 1 < len(items) else "\n")
        f.write("}\n")


def save_details(details: dict, changed: set[int]) -> int:
    """每条详情写一个文件：并发补全互不覆盖，也避免整份重写。"""
    n = 0
    for rid in changed:
        key = str(rid)
        if key not in details:
            continue
        save(os.path.join(DETAILS_DIR, f"{key}.json"), details[key])
        n += 1
    return n


def parse_with_recipe_scrapers(html: str, url: str) -> dict | None:
    """优先用 recipe-scrapers 的离线解析（只解析 HTML，不发请求）。"""
    try:
        from recipe_scrapers import scrape_html  # type: ignore
    except Exception:  # noqa: BLE001
        return None
    try:
        scraper = scrape_html(html, org_url=url, online=False)
        ings = [str(x).strip() for x in (scraper.ingredients() or []) if str(x).strip()]
        steps = [str(x).strip() for x in (scraper.instructions_list() or []) if str(x).strip()]
        if not ings or not steps:
            return None
        try:
            title = scraper.title() or ""
        except Exception:  # noqa: BLE001
            title = ""
        try:
            img = scraper.image() or None
        except Exception:  # noqa: BLE001
            img = None
        try:
            desc = scraper.description() or None
        except Exception:  # noqa: BLE001
            desc = None
        return {"title": title, "ingredients": ings[:40], "steps": steps[:40], "description": desc, "cover": img}
    except Exception as exc:  # noqa: BLE001
        log.debug("recipe-scrapers 解析失败，回退 BS4: %s", exc)
        return None


def parse_with_bs4(html: str) -> dict | None:
    soup = BeautifulSoup(html, "lxml")
    t = soup.select_one("h2.dish-title") or soup.select_one("h1.dish-step-title") or soup.select_one("h1")
    title = (t.get_text(" ", strip=True) if t else "").strip()
    title = re.sub(r"的做法$", "", title)
    ings = [n.get_text(" ", strip=True) for n in soup.select(".rec_ing .cell a.link, .rec_ing .cell")]
    ings = [re.sub(r"\s+", " ", x).strip() for x in ings if x.strip()]
    steps = []
    for li in soup.select("#CookbookMake li p"):
        txt = re.sub(r"\s+", " ", li.get_text(" ", strip=True)).strip()
        txt = re.sub(r"^\d+[.、]\s*", "", txt)
        if txt:
            steps.append(txt)
    if not steps:
        # 部分页面没有做法步骤，只有小贴士；至少保留可读内容
        tips = [re.sub(r"\s+", " ", n.get_text(" ", strip=True)).strip()
                for n in soup.select(".rec_tips p, .rec_tips li")]
        tips = [t for t in tips if t]
        if tips:
            steps = [f"小贴士：{t}" for t in tips[:5]]
    if not ings and not steps:
        return None
    cover = None
    c = soup.select_one(".rec_pic .pic img, .rec_pic .pic video, .rec_pic img")
    if c is not None:
        cover = c.get("src") or c.get("data-src") or c.get("poster")
    desc = None
    d = soup.select_one("meta[name=description]")
    if d is not None:
        desc = (d.get("content") or "").strip() or None
    return {"title": title, "ingredients": ings[:40], "steps": steps[:40], "description": desc, "cover": cover}


def parse_html(html: str, url: str) -> dict | None:
    return parse_with_recipe_scrapers(html, url) or parse_with_bs4(html)


def raw_path(rid: int) -> str:
    os.makedirs(RAW, exist_ok=True)
    return os.path.join(RAW, f"{rid}.html.gz")


def queue_ids(limit: int) -> list[int]:
    if not os.path.isdir(QUEUE):
        return []
    ids = []
    for p in sorted(glob.glob(os.path.join(QUEUE, "*.json"))):
        try:
            d = json.load(open(p, encoding="utf-8"))
            ids.append(int(d.get("id") or os.path.basename(p).split(".")[0]))
        except Exception:  # noqa: BLE001
            continue
        if len(ids) >= limit:
            break
    return ids


def drop_queue(rid: int) -> None:
    p = os.path.join(QUEUE, f"{rid}.json")
    if os.path.exists(p):
        os.remove(p)


def bump_queue(rid: int, error: str) -> None:
    """按需队列失败重试计数，连续失败 3 次后放弃，避免阻塞后面的队列。"""
    p = os.path.join(QUEUE, f"{rid}.json")
    if not os.path.exists(p):
        return
    try:
        d = json.load(open(p, encoding="utf-8"))
    except Exception:  # noqa: BLE001
        d = {"id": rid}
    d["attempts"] = int(d.get("attempts") or 0) + 1
    d["last_error"] = str(error)[:200]
    if d["attempts"] >= 3:
        os.remove(p)
    else:
        save(p, d)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=60)
    ap.add_argument("--ids", default=None)
    ap.add_argument("--auto", action="store_true", help="后台自动模式：按游标挑未补全条目，无需任何令牌")
    ap.add_argument("--reparse", action="store_true")
    ap.add_argument("--download-cover", action="store_true",
                    help="把封面下载进仓库（默认保留源站 URL，避免仓库体积无限膨胀）")
    args = ap.parse_args()

    index = load(INDEX, [])
    by_id = {x["id"]: x for x in index}
    details = load_details()
    titles = load_titles()
    state = load(STATE, {})
    sess = Session()
    done = 0
    title_changed: set[str] = set()

    def apply(rid: int, parsed: dict | None, fetch_cover: bool) -> bool:
        if not parsed:
            return False
        entry = by_id.get(rid) or {}
        t = titles.get(str(rid), {})
        title = parsed.get("title") or t.get("t") or entry.get("title") or f"菜谱 #{rid}"
        img = t.get("m") or entry.get("img")
        if not img and parsed.get("cover") and fetch_cover:
            name = download_cover(sess, parsed["cover"], "xiangha", entry.get("source_url", f"https://www.xiangha.cn/caipu/{rid}.html"))
            if name:
                img = name
        category = t.get("c") or entry.get("category") or "其他"
        # 详情文件自带标题/封面/分类：build 时回填索引，不再整份重写 titles.json
        details[str(rid)] = {
            "ingredients": parsed["ingredients"],
            "steps": parsed["steps"],
            "description": parsed.get("description"),
            "title": title,
            "img": img or parsed.get("cover"),
            "category": category,
        }
        titles[str(rid)] = {"t": title, "m": img or parsed.get("cover"), "c": category}
        title_changed.add(str(rid))
        return True

    if args.reparse:
        files = sorted(glob.glob(os.path.join(RAW, "*.html.gz")))
        log.info("重解析 %d 个 HTML（不联网）", len(files))
        changed: set[int] = set()
        for p in files:
            rid = int(os.path.basename(p).split(".")[0])
            html = gzip.open(p, "rt", encoding="utf-8").read()
            entry = by_id.get(rid) or {}
            if apply(rid, parse_html(html, entry.get("source_url", "")), False):
                done += 1
                changed.add(rid)
        save_details(details, changed)
        save_titles(titles)
        log.info("重解析完成：%d 条", done)
        return 0

    # 选目标：显式 ID > 队列 > 自动游标
    if args.ids:
        ids = [int(x) for x in args.ids.split(",")]
    elif args.auto:
        cursor = int(state.get("cursor_id") or 0)
        cands = [
            x["id"] for x in index
            if str(x["id"]) not in details and x["id"] > cursor
        ]
        # 严格按 id 推进游标；若按“有无标题”排序再移动游标，会永久跳过中间的条目
        cands.sort()
        ids = cands[: args.limit]
        log.info("自动模式：游标 %s，候选 %d，本次 %d", cursor, len(cands), len(ids))
    else:
        ids = queue_ids(args.limit)

    log.info("待补全 %d 条", len(ids))
    changed: set[int] = set()
    for rid in ids[: args.limit]:
        entry = by_id.get(rid)
        if entry is None:
            entry = {
                "id": rid,
                "title": f"菜谱 #{rid}",
                "category": "其他",
                "source": "xiangha",
                "source_url": f"https://www.xiangha.cn/caipu/{rid}.html",
                "img": None,
            }
            by_id[rid] = entry
        html = None
        rp = raw_path(rid)
        if os.path.exists(rp):
            html = gzip.open(rp, "rt", encoding="utf-8").read()
        if html is None:
            html = sess.get(entry["source_url"], "xiangha", referer="https://www.xiangha.cn/")
            if not html:
                log.warning("抓取失败 #%s", rid)
                if args.auto:
                    state["cursor_id"] = max(int(state.get("cursor_id") or 0), rid)
                else:
                    bump_queue(rid, "fetch failed")
                continue
            # 自动模式不留存档，避免仓库里堆积大量小文件；队列/手动模式保留以便离线重解析
            if not args.auto:
                with gzip.open(rp, "wt", encoding="utf-8") as f:
                    f.write(html)
        if apply(rid, parse_html(html, entry["source_url"]), args.download_cover):
            done += 1
            changed.add(rid)
            d = details[str(rid)]
            log.info("补全 #%s %s（食材%d 步骤%d）", rid, titles[str(rid)]["t"], len(d["ingredients"]), len(d["steps"]))
            drop_queue(rid)
        elif args.auto:
            log.warning("解析失败 #%s，跳过", rid)
        else:
            bump_queue(rid, "parse failed")
        if args.auto:
            state["cursor_id"] = max(int(state.get("cursor_id") or 0), rid)

    written = save_details(details, changed)
    # 详情文件已带标题，只有标题/封面变化明显时才更新 titles 分片
    if title_changed:
        save_titles(titles)
    save(STATE, state)
    log.info("本次补全 %d 条（写 %d 个详情文件，更新 %d 条标题）；详情共 %d 条",
             done, written, len(title_changed), len(details))
    return 0 if done else 2


if __name__ == "__main__":
    sys.exit(main())
