"""GitHub-only 架构的测试：Issue 后端脚本 + Pages 构建产物 + 数据一致性。

不依赖任何外部服务：所有用例都在本地文件系统上跑，测试结束后清理自己产生的数据。
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PY = sys.executable
GH_BACKEND = os.path.join(ROOT, "scripts", "gh_backend.py")

def _backend(tmp_path):
    """旧版脚本以自身路径定位仓库；隔离至空目录，永不读取或写入真实账户、队列。"""
    script = tmp_path / 'scripts/gh_backend.py'
    script.parent.mkdir()
    shutil.copyfile(GH_BACKEND, script)

    def run(args):
        return subprocess.run([PY, str(script), *args], capture_output=True, text=True,
                              env={'PYTHONUTF8': '1'}, cwd=tmp_path)
    return run


def _pbkdf2(password: str, salt_hex: str) -> str:
    return hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt_hex), 150000, 32).hex()


# --------------------------------------------------------------------------- #
# Issue 后端脚本
# --------------------------------------------------------------------------- #
def test_command_unknown(tmp_path):
    r = _backend(tmp_path)(["--command", "[瞎写] abc"])
    assert "未知指令" in r.stdout


def test_register_login_and_order_flow(tmp_path):
    _run = _backend(tmp_path)
    uname = "pytest_u1"

    r = _run(["--command", f"[注册] {uname} / {uname}@example.com / password123"])
    assert "注册成功" in r.stdout, r.stdout + r.stderr

    r = _run(["--command", f"[登录] {uname} / password123"])
    assert "验证通过" in r.stdout
    r = _run(["--command", f"[登录] {uname} / wrong-pass"])
    assert "用户名或密码错误" in r.stdout

    r = _run(["--command", f"[下单] {uname}|1:2,3:1"])
    assert "下单成功" in r.stdout, r.stdout + r.stderr
    oid = r.stdout.split("#")[-1].split("，")[0].strip()

    r = _run(["--command", f"[确认订单] {oid}", "--actor", "liziwei626"])
    assert "已确认" in r.stdout
    r = _run(["--command", f"[确认订单] {oid}", "--actor", "someoneelse"])
    assert "需要管理员权限" in r.stdout
    r = _run(["--command", f"[重置订单] {oid}", "--actor", "someoneelse"])
    assert "需要管理员权限" in r.stdout
    r = _run(["--command", f"[重置订单] {oid}", "--actor", "liziwei626"])
    assert "已重置为待确认" in r.stdout
    r = _run(["--command", f"[确认订单] {oid}", "--actor", "liziwei626"])
    assert "已确认" in r.stdout

    r = _run(["--command", f"[保存搭配] {uname}|周末餐|1,3,5"])
    assert "搭配已保存" in r.stdout, r.stdout + r.stderr
    cid = r.stdout.split("#")[-1].split("，")[0].strip()

    db = _json(tmp_path / 'data/store/db.json')
    assert uname in db["users"]
    assert oid in db["orders"] and db["orders"][oid]["status"] == "confirmed"
    assert cid in db["combos"]


def test_register_accepts_precomputed_hash(tmp_path):
    """网页端不传明文密码：只传 salt/hash（JSON body）。"""
    _run = _backend(tmp_path)
    uname = "pytest_u2"
    salt = "00112233445566778899aabbccddeeff"
    pwd_hash = _pbkdf2("password456", salt)
    body = json.dumps({"email": "u2@example.com", "salt": salt, "hash": pwd_hash, "iterations": 150000})
    r = _run(["--command", f"[注册] {uname}", "--body", body, "--actor", "gh-user-2"])
    assert "注册成功" in r.stdout, r.stdout + r.stderr
    u = _json(tmp_path / f'data/store/users/{uname}.json')
    assert u["hash"] == pwd_hash and u["github_login"] == "gh-user-2"
    # 其他 GitHub 账号不能冒用这个用户名下单
    r = _run(["--command", f"[下单] {uname}", "--body",
              json.dumps({"items": [{"recipe_id": 1, "quantity": 1}]}), "--actor", "attacker"])
    assert "身份不符" in r.stdout
    # 本人账号可以
    r = _run(["--command", f"[下单] {uname}", "--body",
              json.dumps({"items": [{"recipe_id": 1, "quantity": 1}]}), "--actor", "gh-user-2"])
    assert "下单成功" in r.stdout, r.stdout + r.stderr
    oid = r.stdout.split("#")[-1].split("，")[0].strip()
    assert (tmp_path / f'data/store/orders/{oid}.json').is_file()


def test_queue_command(tmp_path):
    r = _backend(tmp_path)(["--command", "[补全] 424242"])
    assert "已加入补全队列" in r.stdout
    assert (tmp_path / 'data/queue/424242.json').is_file()


def test_live_sync_feeds_build_data(tmp_path, monkeypatch):
    """采集/精选导入写入 data/extra + data/details 后，构建能合并进浏览索引。"""
    from scripts import build_static_site as bs
    from scripts import scrape_recipes as sr

    index = [
        {"id": 1, "title": "旧菜", "category": "家常菜", "source": "douguo",
         "source_url": "https://x/1", "img": "a.jpg"},
    ]
    (tmp_path / "index.json").write_text(json.dumps(index, ensure_ascii=False), encoding="utf-8")
    monkeypatch.setattr(sr, "INDEX_FILE", str(tmp_path / "index.json"))
    monkeypatch.setattr(sr, "EXTRA_DIR", str(tmp_path / "extra"))
    monkeypatch.setattr(sr, "DETAILS_DIR", str(tmp_path / "details"))
    stats = sr.sync_live([
        {"title": "覆盖旧菜", "category": "素菜", "source": "douguo",
         "source_url": "https://x/1", "ingredients": ["茄子"], "steps": ["炒"],
         "image_path": "https://cdn/y.jpg"},
        {"title": "新菜", "category": "汤羹", "source": "xiangha",
         "source_url": "https://www.xiangha.cn/caipu/9999999.html",
         "ingredients": ["土豆"], "steps": ["炖"], "image_path": "https://cdn/x.jpg"},
    ])
    assert stats == {"updated": 2, "added": 1}
    assert (tmp_path / "details" / "1.json").exists()
    assert (tmp_path / "details" / "9999999.json").exists()
    assert any((tmp_path / "extra").glob("batch-*.json"))

    monkeypatch.setattr(bs, "DATA", str(tmp_path))
    (tmp_path / "titles").mkdir()
    (tmp_path / "details").mkdir(exist_ok=True)
    items, details = bs.load_data()
    assert len(items) == 2 and "9999999" in details
    item1 = next(x for x in items if x["id"] == 1)
    assert item1["title"] == "覆盖旧菜" and item1["category"] == "素菜"


def test_howtocook_markdown_parser():
    """开源菜谱库 HowToCook 的 Markdown 能解析成 ingredients / steps。"""
    from scripts.import_howtocook import parse_markdown, recipe_id

    md = """# 番茄炒蛋的做法

番茄炒蛋是一道家常菜。

预估烹饪难度：★

## 必备原料和工具

* 番茄
* 鸡蛋
* 炒锅

## 计算

* 番茄 2 个
* 鸡蛋 3 个

## 操作

1. 番茄切块。
2. ![步骤图](./step.jpg)
3. 鸡蛋打散后炒熟，再放入番茄翻炒。

## 附加内容

按个人口味加盐。
"""
    parsed = parse_markdown(md)
    assert parsed["title"] == "番茄炒蛋"
    assert parsed["ingredients"] == ["番茄 2 个", "鸡蛋 3 个"]
    assert parsed["steps"] == ["番茄切块。", "鸡蛋打散后炒熟，再放入番茄翻炒。"]
    assert parsed["description"] == "番茄炒蛋是一道家常菜。"
    assert recipe_id("dishes/vegetable_dish/番茄炒蛋.md") >= 700000000


def test_rebuild_empty_db(tmp_path):
    r = _backend(tmp_path)(['--rebuild-db'])
    assert r.returncode == 0, r.stderr
    db = _json(tmp_path / 'data/store/db.json')
    assert all(db[key] == {} for key in ('users', 'orders', 'combos'))


# --------------------------------------------------------------------------- #
# 数据与构建产物
# --------------------------------------------------------------------------- #
def test_index_has_recipes():
    idx = json.load(open(os.path.join(ROOT, "data", "index.json"), encoding="utf-8"))
    assert len(idx) >= 100000
    titled = [x for x in idx if x.get("title") and not x["title"].startswith("菜谱 #")]
    assert len(titled) >= 10000
    details_dir = os.path.join(ROOT, "data", "details")
    detail_files = [f for f in os.listdir(details_dir) if f.endswith(".json")] if os.path.isdir(details_dir) else []
    assert len(detail_files) >= 1000
    sample = json.load(open(os.path.join(details_dir, detail_files[0]), encoding="utf-8"))
    assert "ingredients" in sample and "steps" in sample
    titles_dir = os.path.join(ROOT, "data", "titles")
    assert os.path.isdir(titles_dir) and os.listdir(titles_dir)


def _json(path):
    return json.loads(path.read_text(encoding='utf-8'))


def _catalog_sample(out):
    """同名跨分类、食材互斥、25+ 变体及高频食材，用于验证先匹配再合并。"""
    from scripts import build_static_site as bs

    items = [{'id': 1, 'title': '煎蛋', 'category': '家常菜'},
             {'id': 2, 'title': '煎蛋（葱香）', 'category': '早餐'},
             {'id': 3, 'title': '待补全', 'category': '家常菜'}]
    details = {
        '1': {'ingredients': ['主料', '鸡蛋 2 个 相克食物', '鸡蛋 2个', '盐 适量'],
              'steps': ['1. 打蛋', '打蛋', '2、煎熟'], 'description': '煎蛋的详细做法步骤：…'},
        '2': {'ingredients': ['葱花', '【配料】盐 少许', '鸡蛋 1 个', '<a>相克食物</a>'], 'steps': ['煎']},
    }
    for rid in range(4, 4106):
        items.append({'id': rid, 'title': f'凉菜（{rid}）', 'category': '冷盘'})
        details[str(rid)] = {'ingredients': ['盐', '醋'], 'steps': ['凉拌']}
    return bs.build_data(str(out), items, details)


def test_catalog_matching(tmp_path):
    out = tmp_path / 'sample'
    mf = _catalog_sample(out)
    index = out / 'data/index'
    assert mf['total'] == mf['search_count'] == 4105
    assert mf['ready_count'] == 2 and mf['missing_count'] == 1 and mf['group_count'] == 3
    assert _json(out / 'data/details/1.json') == {
        'ingredients': ['鸡蛋 2 个', '盐 适量'], 'steps': ['打蛋', '煎熟'], 'description': None}
    assert _json(out / 'data/details/2.json')['ingredients'] == ['葱花', '盐 少许', '鸡蛋 1 个']

    def rows(name, ch):
        for path in _json(index / f'{name}.json')['parts'][ch]:
            yield from _json(index / path)

    lookup = {}
    prev = 0
    for lo, hi, rel in mf['lookup']:
        part = _json(index / rel)
        assert prev < lo == part[0][0] and hi == part[-1][0]
        prev = hi
        lookup.update({r[0]: r for r in part})
    assert len(lookup) == 4105
    assert lookup[1][4] == lookup[2][4] and lookup[1][7:] == [2, 1]
    assert lookup[3][-1] == 0
    assert [r for r in rows('search', '葱') if '葱' in r[1]] == [
        [2, '煎蛋（葱香）', '早餐', lookup[2][4], 1]]
    cats = mf['categories']
    breakfast = next(i for i, c in enumerate(cats) if c['name'] == '早餐')
    assert _json(out / cats[breakfast]['files'][0][0])[0][0] == 2
    assert [r for r in rows('ingredients', '葱') if '葱' in r[0]] == [['葱花', [2], [1], [breakfast]]]
    salt = [x for key, ids, groups, categories in rows('ingredients', '盐') if key == '盐' for x in ids]
    assert salt == [1, 2, *range(4, 4106)]
    gid = lookup[4][4]
    group = _json(out / f'data/variants/part-{gid[:2]}.json')[gid]
    assert group['n'] == len(group['v']) == 4102
    assert group['v'][-1][0] == 4105


def test_build_site(tmp_path):
    from scripts import build_static_site as bs

    out = tmp_path / 'site'
    r = subprocess.run([PY, os.path.join(ROOT, 'scripts', 'build_static_site.py'),
                        '--out', str(out), '--skip-images'], capture_output=True, text=True, cwd=ROOT)
    assert r.returncode == 0, r.stdout + r.stderr
    assert not (out / 'data/store').exists()
    assert not (out / 'setup.html').exists()
    assert (out / '.nojekyll').is_file()
    assert {p.name for p in out.glob('*.html')} == {
        'index.html', 'recipe.html', 'login.html', 'register.html',
        'cart.html', 'orders.html', 'admin.html', 'combo.html'}
    assets = []
    for path in ('css/style.css', 'js/github-store.js', 'js/sync.js', 'js/app.js'):
        version = hashlib.sha256((out / 'static' / path).read_bytes()).hexdigest()[:12]
        assets.append(f'static/{path}?v={version}')
    for page in out.glob('*.html'):
        html = page.read_text(encoding='utf-8')
        assert '/setup' not in html and '存储设置' not in html
        assert 'window.__CATS__=' in html and 'window.__MANIFEST__=' in html
        assert not any(pat in html for pat in bs.FORBIDDEN)
        positions = [html.index(path) for path in assets]
        assert positions == sorted(positions)
    app = (out / 'static/js/app.js').read_text(encoding='utf-8')
    assert not any(pat in app for pat in bs.FORBIDDEN)
    assert 'recipe.html?id=' in app and 'cart.html' in app

    index = out / 'data/index'
    cats = _json(index / 'cats.json')
    assert cats['total'] >= 100000 and cats['group_count'] >= 1000
    assert cats['categories'] and cats['missing_count'] + cats['ready_count'] == cats['group_count']
    manifest = _json(index / 'manifest.json')
    assert manifest['search_count'] == manifest['total']
    assert manifest['all'] and manifest['all'][0][1] > 0
    assert manifest['categories'][0]['files'][0][0].startswith('data/index/cards/')
    assert (out / manifest['all'][0][0]).stat().st_size < 1_500_000
    assert manifest['lookup'] and (index / manifest['lookup'][0][2]).is_file()
    first_detail = next((out / 'data/details').glob('*.json'))
    assert set(_json(first_detail)) == {'ingredients', 'steps', 'description'}
    for name in ('search', 'ingredients'):
        parts = _json(index / f'{name}.json')['parts']
        assert parts and all(parts.values())
        files = {index / rel for paths in parts.values() for rel in paths}
        assert len(files) > 1 and max(p.stat().st_size for p in files) <= bs.INDEX_BYTES
    assert (out / 'data/variants').is_dir()
