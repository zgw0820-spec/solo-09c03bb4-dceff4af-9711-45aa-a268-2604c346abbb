# 设备振动模型平台 · 标定记录核查台（含 float16 溢出复现台）

> 振动模型上线前，站点用标定记录核查误差，**原始明细留在现场**。
> 本平台提供两个可在浏览器操作的入口：
>
> 1. **入口一「标定摘要生成」** `/summary`：网页只在浏览器中读取带**四项原振动特征**与**实测烈度**的 CSV；
>    填写**组数上限**后把全部记录分组（每组至少 2 条），下载的摘要**只含各组条数及各列极值和均值**。
> 2. **入口二「标定误差评测」** `/evaluate`：导入摘要（校验通过才替换），选择**常规工况的一次成功训练**得到的
>    含截距模型，填写**绝对误差上限**；按「极值误差区间 + 组平均误差」自动给出
>    **核查通过 / 整批超差 / 需细分后重报** 三种结论，结果标明所用模型与摘要，换模型或摘要后必须重新核查。
>
> 平台同时保留既有能力：`/` 的 **float16 梯度溢出复现台**（FastAPI + NumPy CPU + 原生网页，无外部 CDN、无构建步骤）。
> Docker Compose 一键启动，两个新入口与旧复现台均可在网页操作。

---

## 1. 标定核查业务规则（与需求逐条对应）

### 1.1 数据流与隐私边界

```
现场 CSV（四项振动特征 + 实测烈度，原始明细不出场）
   │  仅在浏览器内解析（static/calib-core.js 的 RFC4180 风格解析器）
   ▼
填写组数上限 M → 连续、均衡切分全部记录（G = min(M, ⌊n/2⌋)，每组 ≥ 2）
   │  浏览器本地计算每组每列 count/min/max/mean
   ▼
下载摘要 JSON（schema vibration-calibration-summary/v1）   ← 只有条数与统计量
   │  （文件交接；同一浏览器也可经 localStorage 一键传递）
   ▼
评测页导入 → 结构/数值校验（不通过则保留当前摘要并列出全部错误）
   │
   ├─ 训练面板：POST /api/train（dataset_key=vibration_normal，常规工况）
   │     仅 status=completed 的成功训练登记为可选模型；重训不清空当前摘要
   ├─ 选择模型（取训练报告 final_state.weights，末位 bias 拆为截距）
   └─ 填写绝对误差上限 L → POST /api/calibration/evaluate
         ▼
   三分支结论 + 逐组明细 + 模型/摘要标识 + 可下载核查报告
```

服务端**没有、也不会有接收原始 CSV 的接口**（`/api/health.calibration.raw_csv_upload=false`）；
服务端只接收摘要 JSON 与模型参数。现场 CSV 的解析、分组、统计全部在浏览器完成。

### 1.2 分组算法

- 输入记录数 `n` 与组数上限 `M`（整数 ≥ 1）。
- 实际组数 `G = min(M, ⌊n/2⌋)`：上限语义是“只少不多”；当 `M` 大到无法保证每组 2 条时收敛到最大可行组数，
  页面会给出琥珀色提示。
- 按 CSV 原顺序**连续**切分，组大小相差不超过 1、较大的组在前（`n=48,M=8 → 8×6`；`n=10,M=3 → [4,3,3]`；
  `n=48,M=100 → 24×2`）。页面实时显示每组条数芯片；摘要 `grouping.sizes` 记录实际切分。
- 页面提供列角色确认：默认前 4 列依次为四项振动特征、最后一列为实测烈度；若表头不同，可逐列指定
  `特征1..4 / 实测烈度`，保证四个特征槽位与目标列各占一列。

### 1.3 误差与区间数学

误差定义（严格按需求）：

```
e = ŷ(含截距) − y(实测烈度)
ŷ(x) = intercept + Σ_{j=1..4} coef_j · x_j        # 训练权重向量中 bias 列即截距
```

摘要只有各列 `[min, max, mean]`，因此对每组 `g` 做如下保守推导：

- 预测区间按系数符号取特征盒端点（负系数反转）：

```
pred_lo = b + Σ_{c_j≥0} c_j·min_{g,j} + Σ_{c_j<0} c_j·max_{g,j}
pred_hi = b + Σ_{c_j≥0} c_j·max_{g,j} + Σ_{c_j<0} c_j·min_{g,j}
```

- 实测烈度区间为 `[y_min, y_max]`，故**由极值得出的误差区间**：

```
[e_lo, e_hi] = [pred_lo − y_max, pred_hi − y_min]
```

- **组平均误差**可由均值线性精确得到（无需原始行）：

```
ē_g = b + Σ c_j·mean_{g,j} − mean_{g,y}
```

### 1.4 三分支判定（优先级从高到低）

| 结论 `verdict` | 触发条件 | 页面动作 |
|---|---|---|
| `batch_out_of_tolerance`（🚫 整批超差） | **任一组** `|ē_g| > L` | 红色横幅列出全部平均误差超限组及 `|ē|`；整批不予通过 |
| `needs_subdivision`（🔀 需细分后重报） | 所有组 `|ē_g| ≤ L`，但存在组的误差区间不完全包含于 `[−L, L]` | 琥珀横幅**列出越界组**；提供「前往入口一提高组数上限」与示例 24 组按钮；站点细分后重新上报 |
| `pass`（✅ 核查通过） | 所有组区间均在限内 **且** 所有组平均误差不超限 | 绿色横幅 + 逐组明细 + 可归档报告 |

边界相等（区间端点恰为 `±L`、`|ē|=L`）视为在限内；实现带 `1e-9` 相对容差吸收浮点舍入。
同一套规则在 Python（`app/calibration.py`，服务端权威计算）与 JS（`static/calib-core.js`，
浏览器内同构实现，供 Node 一致性自测）中各有一份并分别测试。

### 1.5 摘要校验与状态约束

- 评测页导入 JSON 后先经 `CalibCore.validateSummary`（浏览器）与
  `POST /api/calibration/validate-summary` / evaluate 内 `validate_summary`（服务端）双重校验：
  根对象、非空 `groups`、4 特征列 + 1 目标列角色、每组 `size ≥ 2`、五列齐全且
  `min ≤ mean ≤ max`（容差内）、`n_records` 与组条数之和一致、group_id 不重复。
- **校验失败不替换当前摘要**，错误逐条展示；校验通过才写入当前摘要并刷新「核查依据」卡片。
- 每次成功训练都会登记为一张可选模型卡（含 id、时间、配置、4 系数 + 截距、SSE）；新训练自动选中，
  **重训不触碰当前摘要**。
- 报告与页面依据条始终标明**所用模型**（id/标签/数据集/配置/系数/截距/列映射）与**所用摘要**
  （id/来源文件/生成时间/记录数/组数）。更换模型、替换摘要或修改 L 后，旧结论立即显示
  「已失效，请重新核查」横幅并置灰；点击「开始核查 / 重新核查」生成新报告。
- 「下载核查报告 JSON」导出完整判定报告（严格合法 JSON）。

---

## 2. 启动方式

### 2.1 Docker Compose（交付要求方式，本机已校验配置）

```bash
docker compose up --build
# 入口一：http://localhost:8000/summary
# 入口二：http://localhost:8000/evaluate
# 旧复现台：http://localhost:8000/
# 接口文档：http://localhost:8000/docs
```

Compose 构建 `python:3.11-slim` 镜像、安装 `requirements.txt` 锁定依赖、非 root 运行 uvicorn，
映射 `8000:8000`，带 `/api/health` 健康检查与 `restart: unless-stopped`。
`Dockerfile` 仅 COPY `requirements.txt`、`app/`、`static/`（新模块与新页面均在其中，无需新增依赖）。

### 2.2 本地直接运行（本环境已真实执行）

```bash
python3 -m pip install -r requirements.txt
python3 -m uvicorn app.main:app --host 0.0.0.0 --port 8000
```

### 2.3 零数据体验路径（页面内一键）

1. 打开 `/summary` → 点「载入示例数据（48 条）」（来自内置确定性常规工况数据集的同构 CSV，
   也可点「下载示例 CSV」取得 `vibration_normal_calibration.csv`）；
2. 组数上限保持 `8` → 「生成分组摘要」→「下载摘要 JSON」（或直接到 `/evaluate` 用
   「使用本浏览器汇总页生成的摘要」一键导入）；
3. 打开 `/evaluate` → 点「载入服务端示例摘要」或导入下载的 JSON；
4. 点「训练常规工况模型」（默认推荐标定预设 `lr=1e-3, μ=0.9, bs=8`，单轮 6 批，
   SSE 3678.5 → 93.0，RMSE≈1.39）→ 填 L（如 `10 / 2 / 0.5` 可分别观察三种结论）→「开始核查」。

---

## 3. HTTP API（新增部分；旧 API 全部保留）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/summary` `/evaluate` `/check` `/calibration/summary` `/calibration/evaluate` | 两个网页入口（`/check` 为评测别名） |
| GET | `/calibration` | 302 → `/summary` |
| GET | `/api/calibration/sample-csv` | 内置常规工况 48 条的示例 CSV（5 列，`.17g` 往返精度） |
| GET | `/api/calibration/sample-summary?max_groups=8` | 与浏览器同规则生成的示例摘要（固定 id `sum-sample-vibration-normal`） |
| POST | `/api/calibration/validate-summary` | 校验摘要；`{summary}` → `{valid, summary(规范化), meta}` 或 400 + 错误数组 |
| POST | `/api/calibration/evaluate` | 核查；body 见下 |

`POST /api/calibration/evaluate` 请求体：

```json
{
  "summary": { "schema": "vibration-calibration-summary/v1", "groups": [ /* 摘要对象 */ ] },
  "limit": 2.0,
  "model": {
    "model_id": "M1", "label": "常规工况成功训练 #1",
    "dataset_key": "vibration_normal", "trained_at": "2026-12-07T...",
    "config": {"batch_size": 8, "learning_rate": 0.001, "momentum": 0.9},
    "feature_names": ["rms_velocity_mms", "peak_accel_ms2", "crest_factor", "dominant_freq_100hz"],
    "coefficients": [0.4323, 0.3795, 0.3065, 0.5500],
    "intercept": 0.0987
  }
}
```

`model` 也接受训练报告原样权重：`{"weights":[c1,c2,c3,c4,b], "feature_names":[...4 特征...,"bias"]}`
（末位 bias 自动拆为截距），或 `{"weights":[c1..c4], "intercept": b}` / 显式 `bias_index`。
列名不一致时按归一化名称匹配，再按顺序映射，并在响应 `model_ref.column_match`
（`name / name-normalized / order / mapping / mixed`）与 `column_map` 中透明展示。

响应关键字段：`verdict`（三选一）、`verdict_label`、`passed`、`limit`、
`summary_ref`、`model_ref`、`counts`、`mean_breach_groups[]`、`out_of_bound_groups[]`、
`groups[]`（每组 `mean_error / error_interval / prediction_interval / 各判定布尔 / breaches / contributions`）、
`decision_rule`。响应严格合法 JSON（无 NaN/Infinity）。

```bash
curl -X POST http://localhost:8000/api/calibration/evaluate \
  -H 'Content-Type: application/json' \
  -d @check-request.json
```

既有 `/api/health`、`/api/datasets`、`/api/datasets/{key}`、`/api/train`、`/api/replay`
语义与响应保持不变（旧 18 项测试与 20 项 selftest 检查全部继续通过）。

---

## 4. 目录结构（改动后）

```
/workspace
├── app/
│   ├── main.py            # FastAPI：旧训练/重放路由 + 新页面路由 + 标定 API
│   ├── calibration.py     # 【新】CSV 解析、均衡分组、摘要构建/校验、模型规范化、三分支核查、示例产物
│   ├── engine.py          # 既有：fp16 顺序累加训练、溢出定位、最小组合、只读重放（未改语义）
│   ├── samples.py         # 既有：vibration_normal(48) 与 fp16_overflow_repro(16) 确定性数据
│   └── __init__.py
├── static/
│   ├── index.html         # 旧 float16 复现台页面（新增两入口导航与 calib.css）
│   ├── app.js             # 旧复现台前端（未改逻辑）
│   ├── styles.css         # 旧深色主题/组件样式（未改）
│   ├── calib-core.js      # 【新】两入口共享核心：CSV 解析/分组/校验/核查 JS 同构实现 + DOM/IO 辅助
│   ├── calib.css          # 【新】导航、拖放区、角色映射、三分支横幅、模型卡、明细表等样式
│   ├── summary.html       # 【新】入口一页面
│   ├── summary.js         # 【新】入口一交互
│   ├── evaluate.html      # 【新】入口二页面
│   └── evaluate.js        # 【新】入口二交互（导入校验、模型登记、失效管理、报告渲染）
├── tests/
│   ├── test_engine.py     # 既有引擎 9 断言（可直接 python 运行）
│   ├── test_api.py        # 既有 FastAPI 9 测试
│   └── test_calibration.py# 【新】标定引擎 + API + 页面 16 测试
├── scripts/
│   ├── selftest.py            # 端到端自测（已扩展到 36 项，含标定全流程真实 HTTP）
│   ├── test_calib_core.js     # 【新】calib-core.js 的 Node 断言 36 项
│   ├── frontend_smoke.js      # 【新】jsdom 双入口 + 根 hero DOM 冒烟 47 项（自启 uvicorn:8012）
│   └── reproduce_fp16_overflow.py
├── package.json           # 【新】前端零构建自测脚本与 jsdom 开发依赖（应用运行不需要 npm）
├── requirements.txt       # 运行时锁定依赖（未变，无新增）
├── requirements-dev.txt   # pytest / httpx（未变）
├── Dockerfile / docker-compose.yml / .dockerignore / .gitignore
└── README.md
```

---

## 5. 交付前实测结果（本环境真实执行，2026-12-07）

环境：Linux x86_64，Python 3.11.2，NumPy 2.4.6，FastAPI 0.165.2，Pydantic 2.14.4，
Uvicorn 0.55.0，Node v22.23.4，jsdom 24.1.3（已装入项目 `node_modules`，另在隔离临时目录备装）。
本快照初始无 pip/项目依赖，已用 get-pip + `pip install --user` 按锁定版本安装后验证。

1. **`python3 -m pytest tests/ -q` → `34 passed`**：原 18 项（引擎 9 + API 9）零回归，
   新增 `tests/test_calibration.py` 16 项全过（分组边界、CSV 解析、摘要校验各种坏结构、
   三分支判定、负系数符号区间、边界相等、权重向量映射、示例产物、真实训练模型三场景、
   新页面/别名/静态资源、示例 CSV/摘要、校验与 evaluate HTTP 200/400/422）。
2. **`python3 tests/test_engine.py` → `9/9 engine tests passed`**。
3. **`node scripts/test_calib_core.js` → `36/36 通过`**：JS 版 CSV 解析/分组/校验/核查与
   Python 同规则的手工算例（含 `[-2,2]` 边界、负系数 `[-4,0]`、均值优先、多组越界列表、
   五维权重顺序映射）。
4. **`python3 scripts/selftest.py` → `36/36 项通过`**：脚本以与 Docker CMD 相同的
   `python3 -m uvicorn app.main:app` 在 127.0.0.1:8011 拉起真实服务，标准库 urllib 核验
   旧 20 项 + 新增 16 项（两个页面、4 个新静态资源、示例 CSV 49 行、示例摘要 8×6、
   校验 200/400、推荐预设训练、`L=10→pass`、`M=1,L=2→needs_subdivision[G01]`、
   默认弱模型 `L=2→batch_out_of_tolerance` 且 8 组均值全超限、`L=0→422`、空摘要→400）。
5. **`node scripts/frontend_smoke.js`（或 `npm run smoke`）→ `47/47 通过`**：jsdom 中执行真实
   `app.js / calib-core.js / summary.js / evaluate.js` 并连通真实后端（脚本自启 uvicorn:8012）。覆盖：
   根页面 `/` 保留旧复现台且顶部新增标定双入口 hero（两张卡片分别链接 `/summary`、`/evaluate`，
   旧脚本无未捕获错误）；
   汇总页示例载入→角色默认映射（5 列时 `f0..f3,target`，多余列可“不使用”）→分组计划
   （8/24/非法 0）→生成 8 行矩阵→localStorage 暂存→下载链路；
   评测页本地摘要一键导入→训练登记 1 个模型并选中（5 个权重芯片）→
   `L=10` 绿色通过（8 行明细、依据条含模型/摘要 id）→`L=2` 失效提示 + 琥珀细分结论
   （8 个越界芯片、细分卡链接 `/summary`、8 个琥珀行）→`L=0.5` 红色整批超差
   （5 个红芯片与 5 个红行一致，为该确定性模型下的精确结果）→换服务端示例摘要后
   重新核查 pass 且依据为 `sum-sample-vibration-normal`；两页均无未捕获脚本错误。
6. **端口 8000（与 Compose 一致）curl/HTTP 实测**：`/api/health`、`/summary`、`/evaluate`、
   `/check`、`/calibration/summary`、`/calibration/evaluate` 均 200，`/calibration` 302→`/summary`，
   `/` 200（旧复现台）。完整业务流实测数值：

   ```
   示例 CSV：49 行（表头 + 48 条）
   推荐预设训练 lr=1e-3 μ=0.9 bs=8：completed，6 批，SSE 3678.5 → 93.0
     含截距模型 b=0.0987 coef=[0.4323, 0.3795, 0.3065, 0.5500]
   M=8,  L=10  → pass                         (meanBreach=0, intervalBreach=0)
   M=1,  L=2   → needs_subdivision            (intervalBreach=1: G01)
   M=8,  L=2   → needs_subdivision            (intervalBreach=8)
   M=8,  L=0.5 → batch_out_of_tolerance       (meanBreach=5, intervalBreach=8)
   默认 lr=3e-5 单轮欠拟合模型 M=8 L=2 → batch_out_of_tolerance
     平均误差超限组 G01..G08（平均误差约 -2.86 ~ -4.34）
   坏摘要校验 → HTTP 400 + 错误列表
   ```

   这组数字同时演示了产品语义：默认超参的单轮训练欠拟合时，平均误差规则会先判整批超差；
   换用推荐预设后，宽限差通过、中限差列出全部越界组供细分、严限差触发平均误差整批判定。
7. **静态/容器一致性核对**：所有 HTML 引用的 `/static/*` 资源均存在；`docker-compose.yml`
   经 PyYAML 解析成功（服务 `vibration-calibration-platform`、`8000:8000`、健康检查保留）；
   `Dockerfile` 的 `COPY requirements.txt app static` 路径均存在；全部 Python 文件
   `py_compile` 通过，4 个 JS 文件 `node --check` 通过。

### 如何复现前端冒烟

```bash
# Python 侧
python3 -m pytest tests/ -q
python3 scripts/selftest.py

# JS 核心断言（无需依赖）
node scripts/test_calib_core.js

# jsdom 双入口 DOM 冒烟（二选一）
npm install            # 按 package.json 安装 jsdom 到 ./node_modules，然后：
npm run smoke
# 或隔离安装后用默认路径：
npm install jsdom@24.1.3 --prefix /tmp/jsdom-smoke
node scripts/frontend_smoke.js
```

---

## 6. 未完成项 / 已知限制（如实说明）

- **本环境没有 Docker CLI / daemon**（`docker`、`docker-compose` 均不存在，无
  `/var/run/docker.sock`），因此**未在本机实际执行 `docker compose build/up`**。
  已完成的等价验证：Compose YAML 结构解析、Dockerfile 指令与拷贝路径核对、
  容器启动命令 `python -m uvicorn app.main:app --host 0.0.0.0 --port 8000`
  在本机 Python 3.11 下于 8000/8011/8012 三个端口真实运行并通过全部 HTTP/DOM 核验。
  在装有 Docker 的机器上应先执行 `docker compose up --build` 做一次容器级确认
  （镜像内依赖按 `requirements.txt` 锁定版本安装，新代码只使用标准库 + 既有 FastAPI/NumPy）。
- 环境无图形浏览器，未做真实浏览器截图与像素级视觉走查；已用 jsdom 24 执行真实页面脚本
  完成 47 项交互断言（含真实 fetch 后端与根页面 hero），CSS 布局/配色建议在浏览器中最终确认。
- **极值误差区间是保守包络**：摘要只有每列 min/max/mean，无法保留列间相关性与配对关系，
  区间按特征盒 × 实测极值组合推导，可能宽于真实逐行误差分布；这正是需求规定的口径，
  细分（增大组数上限、缩小组内跨度）会使区间收窄。判定严格按需求实现，未引入统计置信度。
- 评测页的模型来源是**页面内对内置 `vibration_normal` 常规工况集的一次成功训练**
  （需求所述“选常规工况的一次成功训练”）；站点若已有外部训练好的上线模型，可直接调用
  `POST /api/calibration/evaluate` 传入 `coefficients+intercept`（或 5 维权重）完成核查，
  但当前网页的模型选择卡只登记本页训练成功的运行（无服务端模型库/持久化）。
- 平台延续**无状态 / 本地内网工具**定位：训练报告与摘要状态保存在浏览器页面
  （摘要另可经 localStorage 在同浏览器两入口间传递），服务端无会话存储、鉴权与多用户隔离；
  跨岗位交接靠下载的摘要/报告 JSON 文件。
- 内置数据为固定种子的确定性合成振动样例（48 条，真值线性模型 + σ=0.25 噪声），
  用于演示与自测；接入真实 CSV 时浏览器解析器支持常见逗号/分号/Tab、引号与 BOM，
  并提供列角色映射，无需改服务端。
- 既有 float16 复现台的全部功能、标定证据与测试保持不变（见下节）；其 README 历史结论
  （18 项 pytest、20 项 selftest、jsdom 29 项等）在本次改动后仍由扩展后的同一套测试覆盖，
  数字已更新为本节的 34 / 36 / 42。

---

## 7. 附：float16 梯度溢出复现台（既有功能，仍在 `/`）

`/` 仍是原「设备振动模型 · float16 梯度溢出复现台」：FastAPI + NumPy CPU 带动量线性回归
（`y_hat=w·x`，X 含常数 bias 列），梯度逐条转 float16 并写入 float16 累加器按原顺序相加；
首次溢出即中止该批、保留批前 w/m；穷举失败批次子集给出最小复现编号并支持网页只读重放。

核心标定（固定种子数据，本次未改动）：

- 溢出夹具 `fp16_overflow_repro`（16 条）批大小 5–8 时，首批第 5 条（样本 #5，
  `impact_energy_index` 分量）首次溢出；最小复现基数 K=4，字典序最小组合
  `[1,2,3,5]`，K=4 全部组合 `[1,2,3,5] / [1,2,4,5] / [1,3,4,5] / [2,3,4,5]`；
  对照 `[1,2,3,4]` 终值 −64000 不溢出。
- 常规集 `vibration_normal`（48 条、四项原始特征 + bias + 目标 `vibration_level`）
  默认 `lr=3e-5, μ=0.9, bs=8` 共 6 批，float16 累加全程有限，全量 SSE 3678.5 → 745.6
  且逐批单调下降（该默认配置面向溢出复现台的损失曲线演示，单轮后模型欠拟合；
  标定评测页因此默认采用 `lr=1e-3` 推荐预设，并允许在高级参数中调整/重训）。

旧 API：`GET /api/datasets`、`GET /api/datasets/{key}`、`POST /api/train`
（`batch_size` 1..8，越界 422；未知集 404）、`POST /api/replay`（只读）。
命令行证据脚本：`python3 scripts/reproduce_fp16_overflow.py`。
