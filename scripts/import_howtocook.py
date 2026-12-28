#!/usr/bin/env python3
"""从 GitHub 开源菜谱库 Anduin2017/HowToCook 增量导入菜谱（不爬取商业站点）。

数据源：https://github.com/Anduin2017/HowToCook （Unlicense / 公有领域）
特点：
    - 只通过 GitHub API 读取上游 git tree，按 blob SHA 只拉取“有变化”的 Markdown；
    - 每道菜写入 data/extra/howtocook-YYYY-MM-DD.json + data/details/<id>.json；
    - 封面图从上游仓库下载并压缩为 640px WebP 存到 static/images/recipes/；
    - 上游没有变化时（所有 blob SHA 一致）一个菜谱都不下载，零重复工作。

用法：
    python scripts/import_howtocook.py
    python scripts/import_howtocook.py --limit 3 --skip-images   # 本地快速验证
    GITHUB_TOKEN=... python scripts/import_howtocook.py          # Actions 中避免 API 限流
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import logging
import os
import posixpath
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE = os.path.join(ROOT, "data", "howtocook_state.json")
EXTRA_DIR = os.path.join(ROOT, "data", "extra")
DETAILS_DIR = os.path.join(ROOT, "data", "details")
IMAGE_DIR = os.path.join(ROOT, "static", "images", "recipes")

REPO = "Anduin2017/HowToCook"
BRANCH = "master"
API = "https://api.github.com"
TOKEN = os.getenv("GITHUB_TOKEN") or os.getenv("GH_TOKEN") or ""
ID_BASE = 700000000
IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp")

CATEGORY_MAP = {
    "aquatic": "水产",
    "meat_dish": "肉类",
    "vegetable_dish": "素菜",
    "staple": "主食",
    "breakfast": "早餐",
    "soup": "汤羹",
    "drink": "饮品",
    "dessert": "甜品",
    "condiment": "调料",
    "semi-finished": "半成品",
}

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("howtocook")


def _headers(accept: str = "application/vnd.github+json") -> dict:
    h = {"Accept": accept, "User-Agent": "diancan-howtocook-import"}
    if TOKEN:
        h["Authorization"] = f"Bearer {TOKEN}"
    return h


def gh_json(path: str):
    req = urllib.request.Request(API + path, headers=_headers())
    with urllib.request.urlopen(req, timeout=45) as r:
        return json.loads(r.read().decode("utf-8"))


def gh_blob(sha: str) -> bytes:
    req = urllib.request.Request(
        f"{API}/repos/{REPO}/git/blobs/{sha}",
        headers=_headers("application/vnd.github.raw+json"),
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()


def load_json(path: str, default):
    if not os.path.exists(path):
        return default
    try:
        return json.load(open(path, encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return default


def save_json(path: str, obj) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))


def recipe_id(path: str) -> int:
    return ID_BASE + int(hashlib.sha1(path.encode("utf-8")).hexdigest()[:8], 16) % 100000000


def _clean_md(text: str) -> str:
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = text.replace("`", "").replace("**", "").replace("__", "")
    return re.sub(r"\s+", " ", text).strip()


def _split_sections(text: str) -> tuple[str, list[str], dict[str, str]]:
    title = ""
    intro: list[str] = []
    sections: dict[str, str] = {}
    cur = None
    buf: list[str] = []
    for line in text.splitlines():
        if line.startswith("# ") and not title:
            title = _clean_md(line[2:])
            continue
        if line.startswith("## "):
            if cur is not None:
                sections[cur] = "\n".join(buf)
            cur = _clean_md(line[3:])
            buf = []
            continue
        (intro if cur is None else buf).append(line)
    if cur is not None:
        sections[cur] = "\n".join(buf)
    return title, intro, sections


def _bullets(body: str) -> list[str]:
    out: list[str] = []
    for raw in body.splitlines():
        m = re.match(r"^\s*[*\-+]\s+(.+?)\s*$", raw)
        if not m:
            continue
        txt = _clean_md(m.group(1))
        if txt and not txt.endswith(("：", ":")) and txt not in out:
            out.append(txt[:80])
    return out[:40]


def _steps(body: str) -> list[str]:
    out: list[str] = []
    for raw in body.splitlines():
        m = re.match(r"^\s*\d+[.、)]\s+(.+?)\s*$", raw)
        if not m:
            continue
        txt = _clean_md(m.group(1))
        if txt and txt not in out:
            out.append(txt[:500])
    return out[:40]


def parse_markdown(text: str) -> dict | None:
    """解析 HowToCook 的 Markdown 菜谱，返回 {title,ingredients,steps,description}。"""
    title, intro, sections = _split_sections(text)
    if not title:
        return None
    title = re.sub(r"的做法$", "", title).strip()
    if not title:
        return None
    ingredients = _bullets(sections.get("计算", ""))
    if not ingredients:
        ingredients = _bullets(sections.get("必备原料和工具", ""))
    steps = _steps(sections.get("操作", "")) or _steps(sections.get("步骤", ""))
    if not ingredients or not steps:
        return None
    desc_parts = [_clean_md(x) for x in intro]
    desc_parts = [x for x in desc_parts if x and not x.startswith(("预估", "难度"))]
    description = " ".join(desc_parts)[:600] or None
    return {
        "title": title,
        "ingredients": ingredients,
        "steps": steps,
        "description": description,
    }


def find_image_ref(text: str) -> str | None:
    for m in re.finditer(r"!\[[^\]]*\]\(([^)]+)\)", text):
        ref = m.group(1).strip().split()[0].strip("<>\"'")
        if ref:
            return ref
    return None


def resolve_image(md_path: str, ref: str | None, blobs: dict) -> tuple[str, str] | None:
    """返回 ("remote", url) 或 ("blob", tree_path)。"""
    if ref:
        if ref.startswith(("http://", "https://")):
            return ("remote", ref)
        clean = urllib.parse.unquote(ref.split("#")[0].split("?")[0])
        if clean.startswith("/"):
            p = clean.lstrip("/")
        else:
            p = posixpath.normpath(posixpath.join(posixpath.dirname(md_path), clean))
        if p in blobs and p.lower().endswith(IMAGE_EXTS):
            return ("blob", p)
    # 兜底：同目录下与 md 同名或任意一张图
    d = posixpath.dirname(md_path)
    stem = os.path.splitext(os.path.basename(md_path))[0]
    cands = sorted(p for p in blobs if posixpath.dirname(p) == d and p.lower().endswith(IMAGE_EXTS))
    if not cands:
        return None
    exact = [p for p in cands if os.path.splitext(os.path.basename(p))[0] == stem]
    return ("blob", (exact or cands)[0])


def save_cover(data: bytes, rid: int, src_path: str) -> str | None:
    """压缩封面为 640px WebP；没有 Pillow 时原样保存，保证流程可用。"""
    os.makedirs(IMAGE_DIR, exist_ok=True)
    try:
        from PIL import Image  # type: ignore
        im = Image.open(io.BytesIO(data))
        im = im.convert("RGB")
        maxw = 640
        if im.width > maxw:
            im = im.resize((maxw, max(1, int(im.height * maxw / im.width))), Image.LANCZOS)
        name = f"htc-{rid}.webp"
        im.save(os.path.join(IMAGE_DIR, name), "WEBP", quality=74, method=4)
        return name
    except Exception as exc:  # noqa: BLE001
        log.warning("封面转换失败，改为原图保存 #%s: %s", rid, exc)
        ext = os.path.splitext(src_path)[1].lower()
        if ext not in (".jpg", ".jpeg", ".png", ".webp", ".gif"):
            ext = ".jpg"
        name = f"htc-{rid}{ext}"
        with open(os.path.join(IMAGE_DIR, name), "wb") as f:
            f.write(data)
        return name


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0, help="本次最多处理几道菜（0=全部）")
    ap.add_argument("--force", action="store_true", help="忽略上游 SHA 缓存强制重导")
    ap.add_argument("--skip-images", action="store_true")
    args = ap.parse_args()

    try:
        tree = gh_json(f"/repos/{REPO}/git/trees/{BRANCH}?recursive=1")
    except Exception as exc:  # noqa: BLE001
        log.error("读取上游 tree 失败（可设置 GITHUB_TOKEN 提高限额）: %s", exc)
        return 2
    if tree.get("truncated"):
        log.warning("上游 tree 返回被截断，可能漏掉部分菜谱")

    blobs = {e["path"]: e for e in tree.get("tree", []) if e.get("type") == "blob"}
    md_paths = sorted(
        p for p in blobs
        if p.startswith("dishes/") and p.endswith(".md") and "/template/" not in p
    )
    state = load_json(STATE, {})
    files_state: dict = state.get("files") or {}
    images_state: dict = state.get("images") or {}

    changed = [p for p in md_paths if files_state.get(p) != blobs[p].get("sha")]
    if not args.force and not changed:
        log.info("上游没有变化（%d 道菜全部已同步），跳过，不下载任何菜谱", len(md_paths))
        return 0
    if args.limit:
        changed = changed[: args.limit]
    log.info("上游 %d 道菜，本次需要处理 %d 道", len(md_paths), len(changed))

    entries: list[dict] = []
    processed = 0
    for md_path in changed:
        sha = blobs[md_path].get("sha")
        try:
            text = gh_blob(sha).decode("utf-8", "ignore")
        except Exception as exc:  # noqa: BLE001
            log.warning("读取 %s 失败: %s", md_path, exc)
            continue
        parsed = parse_markdown(text)
        if not parsed:
            log.warning("解析失败，跳过: %s", md_path)
            files_state[md_path] = sha
            continue
        rid = recipe_id(md_path)
        cat = CATEGORY_MAP.get(md_path.split("/")[1], "其他") if "/" in md_path else "其他"
        source_url = f"https://github.com/{REPO}/blob/{BRANCH}/{urllib.parse.quote(md_path)}"
        img = None
        if not args.skip_images:
            resolved = resolve_image(md_path, find_image_ref(text), blobs)
            if resolved:
                kind, target = resolved
                if kind == "remote":
                    img = target
                else:
                    img_sha = blobs[target].get("sha")
                    cached = images_state.get(target) or {}
                    existing = cached.get("name")
                    if cached.get("sha") == img_sha and existing and os.path.exists(os.path.join(IMAGE_DIR, existing)):
                        img = existing
                    else:
                        try:
                            data = gh_blob(img_sha)
                            name = save_cover(data, rid, target)
                            if name:
                                img = name
                                images_state[target] = {"sha": img_sha, "name": name}
                        except Exception as exc:  # noqa: BLE001
                            log.warning("下载封面失败 %s: %s", target, exc)
        entry = {
            "id": rid,
            "title": parsed["title"],
            "category": cat,
            "source": "howtocook",
            "source_url": source_url,
            "img": img,
        }
        detail = {
            "ingredients": parsed["ingredients"],
            "steps": parsed["steps"],
            "description": parsed["description"],
            "title": parsed["title"],
            "img": img,
            "category": cat,
        }
        save_json(os.path.join(DETAILS_DIR, f"{rid}.json"), detail)
        entries.append(entry)
        files_state[md_path] = sha
        processed += 1
        if processed % 20 == 0:
            log.info("进度 %d/%d", processed, len(changed))
            time.sleep(0.1)

    if entries:
        day = time.strftime("%Y-%m-%d", time.gmtime())
        batch_path = os.path.join(EXTRA_DIR, f"howtocook-{day}.json")
        batch = {
            str(x["id"]): x
            for x in load_json(batch_path, [])
            if isinstance(x, dict) and x.get("id") is not None
        }
        for e in entries:
            batch[str(e["id"])] = e
        save_json(batch_path, sorted(batch.values(), key=lambda x: int(x["id"])))

    state.update({
        "repo": REPO,
        "branch": BRANCH,
        "tree_sha": tree.get("sha"),
        "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "count": len(md_paths),
        "files": files_state,
        "images": images_state,
    })
    save_json(STATE, state)
    log.info("完成：本次导入/更新 %d 道，状态文件已记录 %d 道", len(entries), len(files_state))
    return 0 if entries else 2


if __name__ == "__main__":
    sys.exit(main())
