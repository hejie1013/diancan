# 🍳 菜谱小站 Recipe Hub

从 **下厨房 / 豆果美食 / 香哈** 采集文字菜谱与图片，建成可检索的菜谱库；提供菜谱浏览、按食材反查、购物车、点餐下单、管理员接单、自由搭配。

**全部运行在 GitHub 上**：没有服务器、没有数据库、没有任何外部部署。

- 站点：`https://liziwei626.github.io/diancan/`（GitHub Pages）
- 存储：GitHub 仓库文件（`data/`）
- 写入：GitHub Issues → Actions（`scripts/gh_backend.py`）→ `data/store/*.json`
- 采集 / 补全 / 通知：GitHub Actions 定时任务

---

## 一、架构

| 组件 | 位置 | 说明 |
| :--- | :--- | :--- |
| 前端 | GitHub Pages | 原生 HTML/CSS/JS，静态托管（`static/` → `site/`） |
| 读数据 | `data/index/*` 分片 + `data/extra/*` 增量 + `data/details/<id>.json` + `data/store/db.json` | 浏览器直读，零令牌；Pages 同源，raw 仅作兜底 |
| 写数据 | GitHub Issues | 网页生成预填好的 Issue，用户点 Create 提交 |
| 业务后端 | Actions + `scripts/gh_backend.py` | 监听 `issues: [opened]`，执行指令并回评论、关 Issue |
| 菜谱采集 | Actions + `scripts/scrape_recipes.py` / `build_index.py` | 每日 / 按需抓取，提交回仓库 |
| 自动补全 | Actions + `scripts/enrich.py` | `[补全]` Issue 立即抓取（约 1 分钟）；`--auto` 每 15 分钟兜底 |
| 订单通知 | Actions + `scripts/notify_new_orders.py` | 每 10 分钟推送 QQ / 企业微信 |

```
static/*.html                 页面
static/js/github-store.js     浏览器端存储层（拦截 /api/*，读静态文件 + 生成 Issue）
static/js/app.js              UI 公共逻辑
scripts/build_static_site.py  Pages 构建（分片、同名合并、路径改写、db.json 聚合）
scripts/gh_backend.py         Issue 后端（注册/下单/确认/搭配/补全）
scripts/scrape_recipes.py     采集
scripts/import_howtocook.py   GitHub 开源菜谱库 HowToCook 增量导入
scripts/enrich.py             详情补全（recipe-scrapers 兜底 + BeautifulSoup）
scripts/fill_titles.py        标题/封面批量补全
scripts/notify_new_orders.py  订单通知
scripts/make_user.py          本地生成用户文件（PBKDF2）
data/index.json               20 万条轻量索引 {id,title,category,source,source_url,img}
data/extra/batch-*.json       每日采集/精选导入的增量索引（构建时叠加到 index.json）
data/extra/howtocook-*.json   GitHub 开源菜谱库 HowToCook 的增量索引
data/howtocook_state.json     HowToCook 已同步文件/图片的 blob SHA（用于增量跳过）
data/details/<id>.json        每条一个详情文件（含 ingredients/steps/title/img），Pages 同源优先、raw 兜底
data/titles/part-NN.json      后台补全的标题/封面/分类分片
data/store/users/*.json       用户
data/store/orders/*.json      订单
data/store/combos/*.json      搭配
data/store/db.json            上面三者的聚合（网页一次读取）
data/queue/*.json             按需补全队列
```

---

## 二、全部都在 GitHub 上（核心机制）

### 读（匿名、零令牌）

站点是纯静态的，`data/index/manifest.json` + `data/index/cards/*`（每片 1000 条）、
`data/details/<id>.json`、`data/variants/*`、`data/store/db.json` 按需从 Pages 直接提供；
详情和 db 在 Pages 未更新或缺失时回退 `raw.githubusercontent.com`（带超时）。
首屏只拉第一片卡片和第一页卡片分片，搜索时才加载搜索表。

### 写（零令牌，用 GitHub 账号）

网页不持有任何 PAT。任何写操作都会生成一个**预填好的 GitHub Issue 链接**，
用户点按钮打开 → 点绿色 **Create** → Actions 处理 → 在 Issue 里回结果并关闭：

| 操作 | Issue 标题 | 写入位置 |
| :--- | :--- | :--- |
| 注册 | `[注册] 用户名` | `data/store/users/<用户名>.json`（salt + PBKDF2-SHA256，150000 次） |
| 下单 | `[下单] 用户名` | `data/store/orders/<时间戳>.json` |
| 确认 / 取消订单 | `[确认订单] ID` / `[取消订单] ID` | 对应订单 `status`（只认管理员 GitHub 账号） |
| 保存搭配 | `[保存搭配] 用户名` | `data/store/combos/<ID>.json` |
| 补全详情 | `[补全] 菜谱ID` | `data/queue/<ID>.json` |

安全约束：
- 注册时密码在浏览器本地做 PBKDF2，Issue body 里只有 `salt` / `hash`，**明文密码不离开浏览器**。
- 注册会记录 Issue 作者的 GitHub 账号（`github_login`），后续下单 / 保存搭配只接受同一个 GitHub 账号提交的 Issue。
- 确认 / 取消订单只接受 `ADMIN_USERNAME`（默认 `liziwei626`）提交的 Issue。
- 登录在浏览器本地读 `db.json` 的 hash 校验，不经过任何服务器。

### 预置管理员

`data/store/users/liziwei626.json`（角色 admin）。改密码：

```bash
python scripts/make_user.py --username liziwei626 --password 新密码 --role admin
```

> 网页登录时 `db.json` 优先读取同源 Pages；数据工作流完成后 Pages 通过 `workflow_run` 自动重建（约 1~2 分钟），raw 仅作兜底。

---

## 三、页面

| 路径 | 说明 |
| :--- | :--- |
| `/` | 菜谱浏览、关键词搜索、按食材反查、分类胶囊、待补全筛选 |
| `/recipe?id=` | 菜谱详情；同名多做法用 `做法1 / 做法2 / …` 标签页 |
| `/login` `/register` | 登录（本地校验）/ 注册（生成 `[注册]` Issue） |
| `/cart` | 购物车（localStorage）；结算生成 `[下单]` Issue |
| `/orders` | 我的订单与状态（读 `db.json`） |
| `/admin/orders` | 管理员接单；确认/取消生成对应 Issue |
| `/combo` | 自由搭配：跨分类勾选 → 合并食材清单 → 加购 / 保存搭配 |

### 手机 / 平板适配

- **手机（≤760px）**：双列卡片、分类/筛选横向滚动、输入框 16px（避免 iOS 自动放大）、触控目标 ≥42px、底部安全区、购物车表格自动变成卡片列表。
- **平板（761–1080px）**：3–4 列卡片、食材两列、搭配页双栏；更宽屏保持桌面布局。
- 图片懒加载 + `aspect-ratio` 固定占位，滚动不跳动；导航栏可横向滑动不换行。

---

## 四、数据管道

### 1. 数据源策略：不再重复抓取

参考了多个开源菜谱项目：

| 项目 | 特点 | 是否采用 |
| :--- | :--- | :--- |
| [Anduin2017/HowToCook](https://github.com/Anduin2017/HowToCook) | 374 道中文菜谱，Markdown + 图片，Unlicense，持续更新 | ✅ 作为零抓取主数据源 |
| HowToCook-mcp / CookEverything | 基于 HowToCook 的 JSON/MCP 二次封装 | 参考其结构化字段 |
| dspray95/open-recipe | 英文开放菜谱数据集 | 语种不匹配，未采用 |

**三层数据源（全部在 GitHub 内）**：

1. **Tier A 开源菜谱（零抓取）**：`scripts/import_howtocook.py` 通过 GitHub API 读取上游 `git tree`，按 blob SHA 只拉取有变化的 Markdown；上游没变化时一次请求后直接跳过，不下载任何菜谱。封面从上游仓库下载并压缩成 640px WebP（`static/images/recipes/htc-*.webp`），写入 `data/extra/howtocook-*.json` + `data/details/<id>.json`。
2. **Tier B 轻量索引**：`scripts/scrape_recipes.py --list-only` 只扫香哈列表页，补标题/封面/分类，不进入详情页；`scrape.yml` 每周一次。新条目先以“待补全”卡片出现。
3. **Tier C 按需详情**：用户点开某道菜 → 生成 `[补全]` Issue → Actions 只抓这一条并永久写入 `data/details`。抓过一次之后所有人直接读缓存，不重复抓。

> 结果：每天只做 1 次 GitHub API tree 比对；香哈列表每周扫一次；详情只在用户真正点开时抓一次。

### 2. 采集（`scripts/scrape_recipes.py` / `scripts/build_index.py`）
- 香哈 sitemap 47 个分片，每片 1 万 URL，20 次请求拿到 20 万条索引
- 下厨房 / 豆果有风控，走 `data/curated_recipes.json` + `scripts/import_curated.py`
- `scrape.yml` 每周日 03:00 UTC 运行，默认 `--list-only`，可 `workflow_dispatch` 指定来源/页数/条数/是否抓详情
- 新抓到的菜谱直接写 `data/extra/batch-YYYY-MM-DD.json`（小增量）和 `data/details/<id>.json`，不再只写站点不读的 `data/recipes.json`；构建时自动叠加到 `index.json` 之上
- `import_howtocook.py` 的增量状态存 `data/howtocook_state.json`；上游文件 blob SHA 不变就跳过

### 3. 按需补全（`scripts/enrich.py`）
- 队列 `data/queue/*.json`（详情页点「抓取完整做法」→ `[补全]` Issue 写入）
- **不再等定时任务**：`issue_backend.yml` 在同一个 Issue 工作流里立即抓取这一条并提交，约 1 分钟
- 解析优先 `recipe-scrapers`（离线 `scrape_html(html, online=False)`），失败回退 BeautifulSoup
- 写入 `data/details/<id>.json`（每条一个文件，约 1.5KB，互不覆盖）+ `data/titles/part-NN.json` 分片；**默认不再把封面下载进仓库**
- 网页读详情优先走 Pages 同源的 `data/details/<id>.json`（随数据工作流完成自动重建）；`raw.githubusercontent.com` 与最新提交 SHA 作为新鲜度兜底，且请求带超时，不会卡住页面
- `--auto` 模式：`auto_enrich.yml` 每 30 分钟 60 条慢速兜底（游标 `data/details_state.json`）
- `--reparse`：离线重解析已有 HTML，不发请求

### 4. 标题批量补全（`scripts/fill_titles.py`）
- 香哈最新菜谱分页，1 次请求 24 条标题/封面/分类
- 只写 `data/titles/part-*.json` 与 `data/index/backfill_state.json`，构建时合并
- `backfill_titles.yml` 每 4 小时 1500 页（并发 4）
- 没有待补标题时直接退出；整轮翻不到剩余标题的条目写入 `skipped_ids`，不再每 4 小时空翻 1500 页

### 5. 同名菜合并（`做法1 / 做法2 / …`）
- 构建时按归一化菜名（去括号、去空格、去「的做法 / 家常版 / 正宗」等后缀）分组
- 同名合并为一张卡片标注「N 种做法」，详情页标签页切换
- 产物：`data/variants/part-XX.json`；卡片带 `g`（组 ID）与 `n`（做法数）
- 做法很多时（如可乐鸡翅 300+ 种）只渲染前 24 个标签，**点到哪一条才下载哪一条的详情**

### 6. 订单通知（`scripts/notify_new_orders.py`）
- `notify.yml` 每 10 分钟扫 `data/store/orders/*.json` 中 `status=pending` 且 `notified_at` 为空
- 按 `NOTIFY_CHANNEL=qq|wecom` 推送；成功后回写 `notified_at` 并重建 `db.json`
- 幂等：`notified_at` 去重
- 本地预览：`python scripts/notify_new_orders.py --dry-run`
- 手动标记：`python scripts/notify_new_orders.py --mark-notified`

---

## 五、GitHub Actions 清单

| Workflow | 触发 | 作用 |
| :--- | :--- | :--- |
| `ci.yml` | push / PR | `pytest -q` |
| `pages.yml` | push main / 数据工作流完成（workflow_run）/ 每 6 小时 / 手动 | 构建并发布 Pages |
| `issue_backend.yml` | `issues: [opened]` | 执行 Issue 指令、回评论、关 Issue、提交 `data/store` |
| `scrape.yml` | 每周日 03:00 UTC / 手动 | 轻量扫描香哈列表（默认不抓详情） |
| `import_howtocook.yml` | 每日 04:00 UTC / 手动 | 增量导入 HowToCook 开源菜谱（无变化零下载） |
| `auto_enrich.yml` | 每 30 分钟 / 手动 | 慢速补全 60 条详情（主要补全靠按需） |
| `enrich.yml` | 每 15 分钟 / `data/queue/**` 变更 / 手动 | 处理按需补全队列（失败重试 3 次后放弃，不阻塞队列） |
| `backfill_titles.yml` | 每 4 小时 / 手动 | 批量补标题/封面/分类 |
| `notify.yml` | 每 10 分钟 / 手动 | 新订单推送 QQ / 企业微信 |

### Secrets 清单

| Secret | 用途 |
| :--- | :--- |
| `ADMIN_USERNAME` | 管理员 GitHub 用户名（默认 `liziwei626`） |
| `NOTIFY_CHANNEL` | `qq` 或 `wecom` |
| `QQ_BOT_APPID` / `QQ_BOT_SECRET` / `QQ_GROUP_ID` | QQ 机器人 |
| `WECOM_CORP_ID` / `WECOM_AGENT_ID` / `WECOM_SECRET` / `WECOM_TO_USER` | 企业微信 |
| `XCF_COOKIE` / `DOUGUO_COOKIE` / `XIANGHA_COOKIE` | 采集遇到验证码时使用（可选） |
| `SCRAPE_PROXY` | 采集代理（可选） |

> QQ 群主动消息每月仅 4 条，只适合低频提醒；企业微信无此限制。

---

## 六、本地开发与测试

```bash
pip install -r requirements.txt
python scripts/build_static_site.py --out site --skip-images   # 构建（--skip-images 本地快速预览）
python -m http.server -d site 8000                             # 本地预览（相对路径可用）
pytest -q                                                      # 测试脚本 + 构建产物
```

Issue 后端本地调试（不联网）：

```bash
python scripts/gh_backend.py --command "[注册] alice / a@b.com / 12345678"
python scripts/gh_backend.py --command "[登录] alice / 12345678"
python scripts/gh_backend.py --command "[下单] alice|1:2,3:1"
python scripts/gh_backend.py --command "[确认订单] <订单号>" --actor liziwei626
python scripts/gh_backend.py --command "[保存搭配] alice|周末餐|1,3,5"
python scripts/gh_backend.py --command "[补全] 12345"
python scripts/gh_backend.py --rebuild-db           # 重建 data/store/db.json
```

> 本地调试会在 `data/store/` 生成测试数据，提交前请删除或 `git checkout -- data/store`。

---

## 七、数据现状

- 索引：**200,000 条**（`data/index.json`，30MB，仅仓库内部使用）
- 有标题：199,998 条（合并 `data/titles/part-*.json` 后的可浏览菜品）
- 按 `source_url` 去重 1,334 条重复后：198,666 条；同名合并后：**135,171 道菜**，多做法分组在 `data/variants/`
- 完整详情：11,673 条（`data/details/<id>.json`，随按需补全增长，每条约 1.5KB）
- 图片：历史 10,015 张约 259MB 留在仓库，其中仅 8,411 张被引用；**Pages 只复制被引用的图片**，新增菜谱不下载图片，直接用源站 CDN

## 八、速度与体积（本轮优化）

| 问题 | 原因 | 现在 |
| :--- | :--- | :--- |
| 分类加载慢 | 切分类要下全部 40 片索引（约 28MB + 40 次请求） | 预生成分类卡片分片（1000 条/片，约 30KB gzip），**切分类只下 1 个文件** |
| 首页慢 | 首屏依赖分片顺序 | 分类摘要与分片清单**内联进 HTML**，首屏只剩 1 个约 30KB 的卡片分片请求 |
| 食材反查慢 | 每次下 9.6MB `details.json` | 预生成 `ingredients.json`（600KB 倒排表） |
| 详情页要整份数据 | 单文件 10MB | `data/details/<id>.json` 约 1.5KB，Pages 同源优先、raw 兜底 |
| 每日采集不生效 | `scrape.py` 只写站点不读的 `recipes.json` | 写 `data/extra/*` 增量 + `data/details`，构建自动合并 |
| 数据更新滞后 6 小时 | Actions 提交不触发 push，Pages 只能定时重建 | `pages.yml` 监听数据工作流的 `workflow_run`，完成后立即重建 |
| 国内 raw 不通导致详情/登录卡住 | 详情与 db.json 都直读 raw | 优先同源 Pages，raw/最新 SHA 仅兜底，所有请求 6 秒超时 |
| 标题补全空跑 | 2 条下架老菜谱也让 1500 页/4 小时反复翻 | 无待办直接退出；翻不到写入 `skipped_ids` |
| Actions checkout 慢 | 高频任务每次拉 260MB 历史图片 | 高频工作流 sparse-checkout 跳过图片目录，测试/发布按需取 |
| Pages 体积大 | 复制全部 10,015 张图片 | 只复制被引用的 8,411 张，跳过 1,604 张未引用图（约 48MB） |
| 重复菜谱 | 旧数据 1,334 条与香哈原 ID 指向同一 source_url | 构建时按 source_url 去重，优先保留有详情/本地封面的一条 |
| 手机/平板难用 | 导航不换行溢出、搜索框固定 260px、购物车表格超宽 | 双列卡片、横向滚动分类、表格变卡片、触控目标 ≥42px、安全区适配 |
| 每天重复抓取上千请求 | 每日抓列表 + 最多 900 条详情 | HowToCook 按 blob SHA 增量导入；香哈 list-only 每周一次；详情按需抓一次永久缓存 |
| 仓库体积涨得快 | 每次补全都重写 10MB 详情 + 24MB 标题 | 详情按条、标题分片（每条一行），一次补全只产生几十 KB 的 diff |
| 补全要等 15 分钟 | 只靠 `*/15` 定时任务 | `[补全]` Issue 在同一个工作流里**立即抓取**，约 1 分钟 |
| 补全后页面不刷新 | 要等 Pages 重建（最长 6 小时） | 数据工作流完成即触发 Pages 重建；详情页轮询优先同源详情，raw/最新 SHA 兜底 |
| 仓库越来越大 | 每个新菜谱都把封面下载进仓库（已 280MB） | `enrich.py` / `scrape_recipes.py` 默认保留 CDN 地址（`--download-cover` 才下载） |

**关于"数据源太大"**：不追求把三家全站搬进仓库，而是分层——仓库只存**轻量索引 + 标题 + 已点开的详情**；
图片放源站 CDN；详情按需抓取。索引 20 万条已经覆盖三家公开菜谱的绝大部分，仓库体积保持可控。
