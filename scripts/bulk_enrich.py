#!/usr/bin/env python3
"""批量补全香哈索引里还没有详情的菜谱。

与网页按需补全共用 data/details/<id>.json 格式和解析器；按分片串行/并发抓取，
每补全一批就提交并推送一次，适合在 GitHub Actions 里分片跑完所有缺失项。

用法：
    python scripts/bulk_enrich.py --limit 5              # 本地抽样
    python scripts/bulk_enrich.py --shard-index 0 --shard-count 4 --workers 1 --delay 1.0
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import random
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from scripts.enrich import parse_html  # noqa: E402
from scripts.scrape_recipes import Session  # noqa: E402

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("bulk-enrich")

INDEX = os.path.join(ROOT, "data", "index.json")
EXTRA_DIR = os.path.join(ROOT, "data", "extra")
DETAILS_DIR = os.path.join(ROOT, "data", "details")

local = threading.local()
abort_event = threading.Event()
REQUEST_DELAY = 1.0


def _session() -> Session:
    if not hasattr(local, "s"):
        local.s = Session()
    return local.s


def load_entries() -> dict[str, dict]:
    """index.json 叠加 data/extra/*.json，按 id 返回当前全部索引条目。"""
    out: dict[str, dict] = {}
    if os.path.exists(INDEX):
        for x in json.load(open(INDEX, encoding="utf-8")):
            if isinstance(x, dict) and x.get("id") is not None:
                out[str(x["id"])] = x
    if os.path.isdir(EXTRA_DIR):
        for fn in sorted(os.listdir(EXTRA_DIR)):
            if not fn.endswith(".json"):
                continue
            try:
                data = json.load(open(os.path.join(EXTRA_DIR, fn), encoding="utf-8"))
            except Exception:  # noqa: BLE001
                continue
            for x in data if isinstance(data, list) else []:
                if isinstance(x, dict) and x.get("id") is not None:
                    out[str(x["id"])] = x
    return out


def missing_targets() -> list[tuple[int, str, dict]]:
    entries = load_entries()
    details = {
        fn[:-5] for fn in os.listdir(DETAILS_DIR)
        if fn.endswith(".json")
    } if os.path.isdir(DETAILS_DIR) else set()
    detailed_urls = {
        str(entries[sid].get("source_url") or "")
        for sid in details if sid in entries
    }
    seen_urls: set[str] = set()
    targets: list[tuple[int, str, dict]] = []
    for sid, entry in sorted(entries.items(), key=lambda kv: int(kv[0])):
        if sid in details:
            continue
        url = str(entry.get("source_url") or "")
        if not url and entry.get("source") == "xiangha":
            url = f"https://www.xiangha.cn/caipu/{sid}.html"
        if "/caipu/" not in url:
            continue  # 香哈详情页；其他来源（如下厨房/豆果）保留索引，不批量抓
        if url in detailed_urls or url in seen_urls:
            continue
        seen_urls.add(url)
        try:
            rid = int(sid)
        except ValueError:
            continue
        targets.append((rid, url, entry))
    return targets


def git(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args], cwd=ROOT, capture_output=True, text=True,
    )


def commit_and_push(done: int) -> bool:
    r = git("add", "data/details")
    if r.returncode != 0:
        log.warning("git add 失败: %s", (r.stderr or "").strip()[:300])
        return False
    if git("diff", "--cached", "--quiet").returncode == 0:
        return True
    msg = f"chore(bulk): 补全菜谱详情 {done} 条 ({time.strftime('%m-%dT%H:%M', time.gmtime())})"
    r = git("commit", "-m", msg)
    if r.returncode != 0:
        log.warning("git commit 失败: %s", (r.stderr or "").strip()[:300])
        return False
    for _ in range(3):
        git("fetch", "origin", "main")
        rb = git("rebase", "origin/main")
        if rb.returncode != 0:
            git("rebase", "--abort")
            git("merge", "-X", "ours", "origin/main", "-m", "merge: 同步远端")
        push = git("push", "origin", "HEAD:main")
        if push.returncode == 0:
            return True
        log.warning("git push 失败，重试: %s", (push.stderr or "").strip()[:200])
        time.sleep(2)
    return False


def fetch_one(item: tuple[int, str, dict]) -> tuple[int, dict | None, str | None]:
    rid, url, entry = item
    if abort_event.is_set():
        return rid, None, "aborted"
    # 每请求错峰，降低香哈风控触发概率
    time.sleep(random.uniform(REQUEST_DELAY * 0.5, REQUEST_DELAY * 1.5))
    try:
        html = _session().get(url, "xiangha", referer="https://www.xiangha.cn/", tries=1, timeout=15)
        if not html:
            return rid, None, "fetch failed"
        parsed = parse_html(html, url)
        if not parsed:
            # 源页面能打开但没有文字食材/步骤（多为视频/图解菜谱），写说明占位避免永远“待补全”
            parsed = {
                "title": entry.get("title") or f"菜谱 #{rid}",
                "ingredients": [],
                "steps": ["原页面为图解/视频菜谱，暂无文字食材与步骤，请点原文链接查看。"],
                "description": "香哈原页面未提供文字食材与步骤（可能为图解或视频菜谱），可点原文链接查看。",
                "cover": entry.get("img"),
            }
        title = parsed.get("title") or entry.get("title") or f"菜谱 #{rid}"
        detail = {
            "ingredients": parsed.get("ingredients") or [],
            "steps": parsed.get("steps") or [],
            "description": parsed.get("description"),
            "title": title,
            "img": parsed.get("cover") or entry.get("img"),
            "category": entry.get("category") or "其他",
        }
        if not detail["ingredients"] and not detail["steps"]:
            return rid, None, "empty detail"
        return rid, detail, None
    except Exception as exc:  # noqa: BLE001
        return rid, None, str(exc)[:200]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shard-index", type=int, default=0)
    ap.add_argument("--shard-count", type=int, default=1)
    ap.add_argument("--workers", type=int, default=1)
    ap.add_argument("--limit", type=int, default=0, help="本次最多处理几条（0=全部）")
    ap.add_argument("--commit-every", type=int, default=1500)
    ap.add_argument("--no-commit", action="store_true", help="本地抽样测试：只写文件不提交")
    ap.add_argument("--delay", type=float, default=1.0, help="每个请求前的平均间隔秒数")
    args = ap.parse_args()
    global REQUEST_DELAY
    REQUEST_DELAY = max(0.0, args.delay)
    if args.shard_count < 1 or not (0 <= args.shard_index < args.shard_count):
        log.error("shard 参数非法")
        return 2
    # Actions checkout 默认没有 git 身份；提前配置，避免每批 commit 失败
    git("config", "user.name", "github-actions[bot]")
    git("config", "user.email", "github-actions[bot]@users.noreply.github.com")

    targets = missing_targets()
    if args.shard_count > 1:
        targets = [x for i, x in enumerate(targets) if i % args.shard_count == args.shard_index]
    if args.limit:
        targets = targets[: args.limit]
    total = len(targets)
    log.info("缺失且可分片处理 %d 条（shard %d/%d，workers=%d）",
             total, args.shard_index, args.shard_count, args.workers)
    if not total:
        return 0

    os.makedirs(DETAILS_DIR, exist_ok=True)
    done = failed = processed = 0
    fail_streak = 0
    pending_commit = 0
    last_commit = time.time()
    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futures = {ex.submit(fetch_one, item): item for item in targets}
        for fut in as_completed(futures):
            processed += 1
            try:
                rid, detail, err = fut.result()
            except Exception as exc:  # noqa: BLE001
                rid, detail, err = 0, None, str(exc)
            if detail:
                with open(os.path.join(DETAILS_DIR, f"{rid}.json"), "w", encoding="utf-8") as f:
                    json.dump(detail, f, ensure_ascii=False, separators=(",", ":"))
                done += 1
                pending_commit += 1
                fail_streak = 0
            else:
                failed += 1
                fail_streak += 1
                log.debug("失败 #%s: %s", rid, err)

            # 香哈 503 限流时，连续失败 80 条就主动收手，等下一轮再续
            if fail_streak >= 80:
                log.warning("连续失败 %d 条（已成功 %d），可能被限流，提前结束", fail_streak, done)
                abort_event.set()
                break

            if pending_commit >= args.commit_every or (time.time() - last_commit > 300 and pending_commit):
                if not args.no_commit:
                    commit_and_push(done)
                pending_commit = 0
                last_commit = time.time()
                log.info("进度 %d/%d，成功 %d，失败 %d", processed, total, done, failed)
            elif processed % 300 == 0:
                log.info("进度 %d/%d，成功 %d，失败 %d", processed, total, done, failed)

    if pending_commit and not args.no_commit:
        commit_and_push(done)
    log.info("完成：成功 %d，失败 %d，共 %d", done, failed, total)
    return 0


if __name__ == "__main__":
    sys.exit(main())
