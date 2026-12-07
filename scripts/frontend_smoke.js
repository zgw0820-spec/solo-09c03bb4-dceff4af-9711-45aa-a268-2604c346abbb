#!/usr/bin/env node
/* 两个网页入口的 jsdom DOM 交互冒烟（真实 uvicorn + 真实 static 脚本）。
 *
 * 用法：
 *   npm install jsdom@24 --prefix /tmp/jsdom-smoke   # 隔离目录安装
 *   node scripts/frontend_smoke.js
 * 可选：JSDOM_PATH=/path/to/jsdom SMOKE_BASE=http://127.0.0.1:8012 node scripts/frontend_smoke.js
 *
 * 退出码 0 表示全部断言通过且页面脚本无未捕获错误。
 */
"use strict";
const { spawn } = require("child_process");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const PORT = process.env.SMOKE_PORT || "8012";
const BASE = process.env.SMOKE_BASE || `http://127.0.0.1:${PORT}`;
const JSDOM_PATH = process.env.JSDOM_PATH || "/tmp/jsdom-smoke/node_modules/jsdom";

let JSDOM;
let VirtualConsole;
try {
  // 优先使用项目内 npm install 的 jsdom；否则使用隔离目录安装（见 README）。
  ({ JSDOM, VirtualConsole } = require("jsdom"));
} catch (e1) {
  try {
    ({ JSDOM, VirtualConsole } = require(JSDOM_PATH));
  } catch (e) {
    console.error("无法加载 jsdom（请先 npm install，或在隔离目录安装：npm install jsdom@24 --prefix /tmp/jsdom-smoke）：", e.message);
    process.exit(2);
  }
}

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`[PASS] ${name}`); }
  else { failed += 1; console.log(`[FAIL] ${name}${detail ? " — " + detail : ""}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 20000, label) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await sleep(120);
  }
  throw new Error("等待超时：" + (label || "condition") + (lastErr ? " (" + lastErr.message + ")" : ""));
}

function makeConsole(errors) {
  const vc = new VirtualConsole();
  vc.on("jsdomError", (err) => {
    const msg = err && err.message ? err.message : String(err);
    errors.push("jsdomError: " + msg);
  });
  return vc;
}

function beforeParse(window, errors) {
  // jsdom 不自带 fetch；用 Node 22 的全局 fetch 驱动页面真实 API 调用。
  window.fetch = (url, opts) => globalThis.fetch(new URL(url, window.location.href).href, opts);
  window.Element.prototype.scrollIntoView = function () {};
  window.HTMLElement.prototype.scrollIntoView = function () {};
  window.URL.createObjectURL = () => "blob:smoke/object";
  window.URL.revokeObjectURL = () => {};
  window.addEventListener("error", (e) => errors.push("window.error: " + (e.message || e.error)));
}

async function openPage(pagePath, errors, storageSeed) {
  const dom = await JSDOM.fromURL(BASE + pagePath, {
    runScripts: "dangerously",
    resources: "usable",
    pretendToBeVisual: true,
    virtualConsole: makeConsole(errors),
    beforeParse(window) {
      beforeParse(window, errors);
      if (storageSeed) {
        try { window.localStorage.setItem(storageSeed.key, storageSeed.value); } catch (_) {}
      }
    },
  });
  await waitFor(() => dom.window.document.readyState === "complete", 15000, "page load " + pagePath);
  await sleep(600); // 让脚本初始化与首个 fetch 完成
  return dom;
}

function click(doc, selector) {
  const el = doc.querySelector(selector);
  if (!el) throw new Error("找不到元素：" + selector);
  el.click();
  return el;
}
function setValue(doc, selector, value) {
  const el = doc.querySelector(selector);
  if (!el) throw new Error("找不到元素：" + selector);
  el.value = String(value);
  el.dispatchEvent(new el.ownerDocument.defaultView.Event("input", { bubbles: true }));
  return el;
}
const visible = (doc, selector) => {
  const el = doc.querySelector(selector);
  return !!el && !el.hidden && el.offsetParent !== null || (el && !el.hidden);
};

async function startServer() {
  if (process.env.SMOKE_BASE) return null;
  const proc = spawn("python3", ["-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", PORT], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => process.stdout.write("[uvicorn] " + d));
  proc.stderr.on("data", (d) => process.stderr.write("[uvicorn] " + d));
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(BASE + "/api/health");
      if (r.ok) return proc;
    } catch (_) {}
    await sleep(500);
  }
  proc.kill("SIGTERM");
  throw new Error("uvicorn 未能在 45s 内就绪");
}

async function summaryFlow(serverErrors) {
  console.log("\n=== 入口一 /summary：CSV → 分组 → 摘要 ===");
  const errors = [];
  const dom = await openPage("/summary", errors);
  const doc = dom.window.document;

  check("汇总页标题与导航", doc.title.includes("标定摘要生成") && !!doc.querySelector('a[href="/evaluate"]'));
  check("初始未选 CSV 时生成按钮禁用", doc.getElementById("generateBtn").disabled === true);

  click(doc, "#sampleLoadBtn");
  await waitFor(() => !doc.getElementById("csvFileMeta").hidden
    && doc.querySelectorAll(".role-select").length === 5, 15000, "示例 CSV 载入与角色表");
  check("示例 CSV 载入：48 条 × 5 列", doc.getElementById("csvFileMeta").textContent.includes("48 条") &&
    doc.getElementById("csvFileMeta").textContent.includes("5 列"), doc.getElementById("csvFileMeta").textContent);
  check("角色映射默认 4 特征 + 实测烈度",
    doc.querySelectorAll(".role-select").length === 5 &&
    doc.querySelector('.role-select[value="f0"]') == null); // select 无 value 属性，选项在下方校验
  const roleValues = Array.from(doc.querySelectorAll(".role-select")).map((s) => s.value);
  check("默认角色顺序 f0..f3,target", JSON.stringify(roleValues) === JSON.stringify(["f0", "f1", "f2", "f3", "target"]),
    JSON.stringify(roleValues));
  check("载入后生成按钮可用", doc.getElementById("generateBtn").disabled === false);
  check("分组计划默认 8 组", doc.getElementById("planBox").textContent.includes("实际分为 8 组"),
    doc.getElementById("planBox").textContent.slice(0, 80));

  setValue(doc, "#maxGroupsInput", "24");
  await sleep(100);
  check("上限 24 → 24 个二人组芯片", doc.querySelectorAll(".size-chip").length === 24,
    "chips=" + doc.querySelectorAll(".size-chip").length);
  setValue(doc, "#maxGroupsInput", "8");
  await sleep(100);

  // 非法上限：0 应给出错误且不生成
  setValue(doc, "#maxGroupsInput", "0");
  await sleep(100);
  click(doc, "#generateBtn");
  await waitFor(() => !doc.getElementById("summaryErrorBox").hidden, 5000, "错误框");
  check("组数上限 0 被拦截并提示", doc.getElementById("summaryErrorBox").textContent.includes("≥ 1"),
    doc.getElementById("summaryErrorBox").textContent);
  setValue(doc, "#maxGroupsInput", "8");

  click(doc, "#generateBtn");
  await waitFor(() => !doc.getElementById("summaryResult").hidden
    && doc.querySelectorAll("#summaryMatrix tbody tr.group-row").length === 8, 10000, "摘要矩阵 8 行");
  check("生成摘要：矩阵 8 个组行", doc.querySelectorAll("#summaryMatrix tbody tr.group-row").length === 8);
  check("矩阵含 min/max/mean 表头", doc.querySelectorAll("#summaryMatrix thead th").length >= 18);
  check("摘要元信息含 schema 与 id", doc.getElementById("summaryMetaBar").textContent.includes("vibration-calibration-summary/v1")
    && doc.getElementById("summaryMetaBar").textContent.includes("sum-"));
  check("下载按钮已启用", doc.getElementById("downloadBtn").disabled === false);

  const stored = dom.window.localStorage.getItem("vibration-calibration.currentSummary.v1");
  let storedSummary = null;
  try { storedSummary = JSON.parse(stored).summary; } catch (_) {}
  check("摘要已暂存 localStorage 供评测页一键导入", !!storedSummary && storedSummary.groups.length === 8
    && storedSummary.feature_columns.length === 4, stored ? stored.slice(0, 80) : "null");

  // 触发一次下载链路（Blob + anchor），不应抛错
  try { click(doc, "#downloadBtn"); await sleep(200); check("点击下载摘要未抛异常", true); }
  catch (e) { check("点击下载摘要未抛异常", false, e.message); }

  const pageErrors = errors.filter((m) => /calib-(core|summary)\.js|Uncaught|SyntaxError|TypeError|ReferenceError/.test(m));
  check("汇总页脚本无未捕获错误", pageErrors.length === 0, pageErrors.join(" | "));
  dom.window.close();
  return { storedKey: "vibration-calibration.currentSummary.v1", storedValue: stored };
}

async function evaluateFlow(seed) {
  console.log("\n=== 入口二 /evaluate：导入 → 训练 → 三分支核查 ===");
  const errors = [];
  const storageSeed = seed ? { key: seed.storedKey, value: seed.storedValue } : null;
  const dom = await openPage("/evaluate", errors, storageSeed);
  const doc = dom.window.document;

  check("评测页标题与导航", doc.title.includes("标定误差评测") && !!doc.querySelector('a[href="/summary"]'));
  check("初始核查按钮禁用（无摘要/模型/限差）", doc.getElementById("checkBtn").disabled === true);
  check("初始模型空状态", !!doc.querySelector(".model-empty"));

  // 1) 本浏览器汇总页暂存摘要一键导入
  const localBtn = doc.getElementById("loadLocalSummaryBtn");
  check("存在 localStorage 摘要时显示一键导入按钮", localBtn.hidden === false);
  click(doc, "#loadLocalSummaryBtn");
  await waitFor(() => !doc.getElementById("currentSummaryCard").hidden
    && doc.getElementById("currentSummaryCard").textContent.includes("校验通过"), 8000, "本地摘要导入");
  check("本地摘要导入：卡片显示 8 组与校验通过",
    doc.getElementById("currentSummaryCard").textContent.includes("8 组") &&
    doc.getElementById("currentSummaryCard").textContent.includes("本浏览器汇总页生成"));

  // 2) 训练常规工况模型（页面默认推荐预设 lr=1e-3）
  click(doc, "#trainModelBtn");
  await waitFor(() => doc.querySelectorAll(".model-card").length === 1, 30000, "训练完成模型卡片");
  await sleep(300);
  check("成功训练登记 1 个模型并自动选中",
    doc.querySelectorAll(".model-card").length === 1 &&
    doc.querySelector('.model-card input[type="radio"]').checked === true);
  check("模型卡片含 4 系数 + intercept 芯片", doc.querySelectorAll(".w-chip").length === 5);
  check("未填限差时核查仍禁用", doc.getElementById("checkBtn").disabled === true);

  // 3) L=10 → pass（与 selftest 同一确定性数值）
  setValue(doc, "#limitInput", "10");
  check("填限差后核查按钮可用", doc.getElementById("checkBtn").disabled === false);
  click(doc, "#checkBtn");
  await waitFor(() => doc.getElementById("verdictBanner").classList.contains("verdict-pass"), 20000, "pass 结论");
  check("L=10 判定「核查通过」", doc.querySelector("#verdictBanner h2").textContent.includes("核查通过"));
  check("明细表 8 组行", doc.querySelectorAll("#checkTable tbody tr").length === 8);
  check("依据条标明模型与摘要 id",
    doc.getElementById("evidenceBar").textContent.includes("常规工况成功训练 #1") &&
    doc.getElementById("evidenceBar").textContent.includes("sum-"));
  check("通过时无越界操作卡", doc.getElementById("subdivActions").hidden === true);

  // 4) L=2 → needs_subdivision + 越界组 + 细分指引
  setValue(doc, "#limitInput", "2");
  await waitFor(() => !doc.getElementById("staleBanner").hidden, 5000, "变更限差后失效提示");
  check("改 L 后旧结论标记失效", doc.getElementById("staleText").textContent.includes("L 已改为 2"));
  click(doc, "#checkBtn");
  await waitFor(() => doc.getElementById("verdictBanner").classList.contains("verdict-subdiv"), 20000, "subdiv 结论");
  check("L=2 判定「需细分后重报」", doc.querySelector("#verdictBanner h2").textContent.includes("细分"));
  check("越界组芯片 8 个（M=8 保守区间全部越界）", doc.querySelectorAll("#verdictBanner .breach-chip.amber").length === 8,
    "amber=" + doc.querySelectorAll("#verdictBanner .breach-chip.amber").length);
  check("细分操作卡显示并链接入口一", !doc.getElementById("subdivActions").hidden
    && doc.querySelector('#subdivActions a[href="/summary"]') != null);
  check("明细表出现琥珀越界行", doc.querySelectorAll("#checkTable tr.row-interval-bad").length === 8);

  // 5) L=0.5 → batch_out_of_tolerance（平均误差规则优先）
  setValue(doc, "#limitInput", "0.5");
  click(doc, "#checkBtn");
  await waitFor(() => doc.getElementById("verdictBanner").classList.contains("verdict-reject"), 20000, "reject 结论");
  check("L=0.5 判定「整批超差」", doc.querySelector("#verdictBanner h2").textContent.includes("整批超差"));
  const redChips = doc.querySelectorAll("#verdictBanner .breach-chip.red");
  check("平均误差超限组红芯片 5 个（确定性）", redChips.length === 5, "red=" + redChips.length +
    " " + Array.from(redChips).map((e) => e.textContent).join(","));
  check("红行（平均误差超限）数量与芯片一致", doc.querySelectorAll("#checkTable tr.row-mean-bad").length === 5);

  // 6) 改用服务端示例摘要（校验后替换）→ 依据切换；L=10 再核查 → pass
  click(doc, "#loadSampleSummaryBtn");
  await waitFor(() => doc.getElementById("currentSummaryCard").textContent.includes("服务端示例摘要"), 10000, "示例摘要替换");
  check("新摘要校验通过并替换当前摘要",
    doc.getElementById("currentSummaryCard").textContent.includes("sum-sample-vibration-normal") ||
    doc.getElementById("evidenceBar") == null);
  setValue(doc, "#limitInput", "10");
  click(doc, "#checkBtn");
  await waitFor(() => doc.getElementById("verdictBanner").classList.contains("verdict-pass"), 20000, "示例摘要 pass");
  check("换摘要后重新核查通过，依据为示例摘要 id",
    doc.getElementById("evidenceBar").textContent.includes("sum-sample-vibration-normal"));
  check("新核查后失效横幅隐藏", doc.getElementById("staleBanner").hidden === true);
  check("核查报告下载按钮已启用", doc.getElementById("downloadReportBtn2").disabled === false);

  const pageErrors = errors.filter((m) => /calib-(core|evaluate)\.js|Uncaught|SyntaxError|TypeError|ReferenceError/.test(m));
  check("评测页脚本无未捕获错误", pageErrors.length === 0, pageErrors.join(" | "));
  if (errors.length) console.log("  [jsdom 控制台事件]\n    " + errors.join("\n    "));
  dom.window.close();
}

async function rootEntryFlow() {
  console.log("\n=== 根页面 /：旧复现台 + 标定双入口 hero ===");
  const errors = [];
  const dom = await openPage("/", errors);
  const doc = dom.window.document;
  check("根页面保留 float16 复现台标题", doc.title.includes("float16") && doc.querySelector("#trainBtn") != null);
  const hero = doc.querySelector(".entry-hero");
  check("根页面展示标定双入口 hero", !!hero && hero.querySelectorAll(".entry-card").length === 2);
  check("hero 卡片分别链接 /summary 与 /evaluate",
    !!hero.querySelector('a.entry-card-summary[href="/summary"]') &&
    !!hero.querySelector('a.entry-card-eval[href="/evaluate"]'));
  check("顶部导航含两个入口", !!doc.querySelector('.main-nav a[href="/summary"]') &&
    !!doc.querySelector('.main-nav a[href="/evaluate"]'));
  const pageErrors = errors.filter((m) => /app\.js|calib-core|Uncaught|SyntaxError|TypeError|ReferenceError/.test(m));
  check("根页面脚本无未捕获错误", pageErrors.length === 0, pageErrors.join(" | "));
  dom.window.close();
}

async function main() {
  const server = await startServer();
  try {
    await rootEntryFlow();
    const seed = await summaryFlow([]);
    await evaluateFlow(seed);
  } finally {
    if (server) {
      server.kill("SIGTERM");
      await sleep(800);
      if (!server.killed) server.kill("SIGKILL");
    }
  }
  console.log(`\n前端 DOM 冒烟结果：${passed}/${passed + failed} 通过`);
  if (failed) { console.log("存在失败断言 ❌"); process.exit(1); }
  console.log("全部前端冒烟通过 ✅");
}

main().catch((e) => { console.error("冒烟脚本异常：", e); process.exit(1); });
