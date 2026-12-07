#!/usr/bin/env node
/* 标定核查共享核心（static/calib-core.js）的 Node 断言自测。
 * 运行：node scripts/test_calib_core.js
 * 与 tests/test_calibration.py 互为语言层对照。
 */
"use strict";
const path = require("path");
const C = require(path.join(__dirname, "..", "static", "calib-core.js"));

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`[PASS] ${name}`); }
  else { failed += 1; console.log(`[FAIL] ${name}${detail ? " — " + detail : ""}`); }
}
function approx(a, b, eps) { return Math.abs(a - b) <= (eps || 1e-9); }
function throws(fn, fragment) {
  try { fn(); return false; }
  catch (e) { return fragment ? String(e.message).includes(fragment) : true; }
}

// ---------------------------------------------------------------- CSV 解析
{
  const csv = "﻿f1,f2,f3,f4,y\r\n1,2,3,4,10\r\n\"a,b\",5,6,7,20\r\n";
  const p = C.parseCSV(csv);
  check("CSV 去 BOM / CRLF / 表头 5 列", p.headers.length === 5 && p.headers[0] === "f1", JSON.stringify(p.headers));
  check("CSV 引号内逗号正确解析", p.rows.length === 2 && p.rows[1].f1 === "a,b" && p.rows[1].y === "20", JSON.stringify(p.rows[1]));
  check("CSV 分隔符检测制表符", C.detectDelimiter("a\tb\tc") === "\t");
  const numParsed = C.parseCSV("f1,f2,f3,f4,y\n1,2,3,4,10\n5,6,7,8,20\n");
  const num = C.numericColumns(numParsed, ["f1", "f2", "f3", "f4"], "y");
  check("numericColumns 转数值且行数正确", num.n === 2 && num.columns.y[1] === 20 && num.columns.f1[0] === 1);
  check("非数值单元格报错带行号", throws(() => C.numericColumns(C.parseCSV("a,b,c,d,y\n1,x,3,4,5")), "第 2 行"));
  check("列数不符报错", throws(() => C.numericColumns(C.parseCSV("a,b\n1,2")), "5 列"));
}

// ---------------------------------------------------------------- 分组
{
  check("plan 48/8 -> 8 组各 6", JSON.stringify(C.planGroupSizes(48, 8)) === JSON.stringify([6, 6, 6, 6, 6, 6, 6, 6]));
  check("plan 48/3 -> [16,16,16]", JSON.stringify(C.planGroupSizes(48, 3)) === JSON.stringify([16, 16, 16]));
  check("plan 10/3 -> [4,3,3] 大组在前", JSON.stringify(C.planGroupSizes(10, 3)) === JSON.stringify([4, 3, 3]));
  check("plan 48/10 -> 10 组且每组>=2 且总和48", (() => { const s = C.planGroupSizes(48, 10); return s.length === 10 && s.every((x) => x >= 2) && s.reduce((a, b) => a + b, 0) === 48; })());
  check("上限过大收敛到 n/2 个二人组", JSON.stringify(C.planGroupSizes(48, 100)) === JSON.stringify(Array(24).fill(2)));
  check("n=2 上限1 -> [2]", JSON.stringify(C.planGroupSizes(2, 1)) === "[2]");
  check("n=1 拒绝", throws(() => C.planGroupSizes(1, 1), "至少为 2"));
  check("上限 0 拒绝", throws(() => C.planGroupSizes(10, 0), "≥ 1"));
}

// ---------------------------------------------------------------- 摘要构建/校验
{
  const cols = {
    f1: [1, 2, 3, 4, 5, 6], f2: [2, 2, 2, 2, 2, 2],
    f3: [0, 1, 0, 1, 0, 1], f4: [10, 20, 30, 40, 50, 60],
    y: [100, 101, 102, 103, 104, 105],
  };
  const s = C.buildSummary({ columns: cols, featureColumns: ["f1", "f2", "f3", "f4"], targetColumn: "y", maxGroups: 2, source: { type: "test" } });
  check("buildSummary 2 组各 3 条", s.groups.length === 2 && s.groups[0].size === 3 && s.groups[1].size === 3);
  check("组统计 min/max/mean 正确",
    approx(s.groups[0].stats.f1.min, 1) && approx(s.groups[0].stats.f1.max, 3) && approx(s.groups[0].stats.f1.mean, 2) &&
    approx(s.groups[1].stats.f4.mean, 50) && approx(s.groups[0].stats.y.max, 102));
  check("摘要不含原始明细键（仅 stats）", !JSON.stringify(s.groups).includes('"f1":[') && s.groups[0].stats.f1.min != null);
  const v = C.validateSummary(s);
  check("合法摘要校验通过", v.ok && v.summary.n_records === 6);

  const bad1 = JSON.parse(JSON.stringify(s));
  bad1.groups[0].size = 1;
  check("size=1 校验失败（每组至少2条）", C.validateSummary(bad1).ok === false);
  const bad2 = JSON.parse(JSON.stringify(s));
  bad2.groups[0].stats.f1.mean = 999;
  check("mean 超出 [min,max] 校验失败", C.validateSummary(bad2).ok === false);
  const bad3 = JSON.parse(JSON.stringify(s));
  delete bad3.groups[0].stats.f2;
  check("缺列校验失败", C.validateSummary(bad3).ok === false);
  check("非对象根节点拒绝", C.validateSummary(null).ok === false);
}

// ---------------------------------------------------------------- 核查数学
function makeSummary(groups, feat) {
  const featureColumns = feat || ["f1", "f2", "f3", "f4"];
  return {
    schema: C.SCHEMA_SUMMARY, summary_id: "sum-test", n_records: groups.reduce((a, g) => a + g.size, 0),
    feature_columns: featureColumns, target_column: "y",
    groups: groups.map((g, i) => ({ group_id: `G${i + 1}`, index: i, size: g.size, stats: g.stats })),
  };
}
const stat = (min, max, mean) => ({ min, max, mean });
const zeroFeat = () => ({ f1: stat(0, 0, 0), f2: stat(0, 0, 0), f3: stat(0, 0, 0), f4: stat(0, 0, 0) });
const posModel = { feature_names: ["f1", "f2", "f3", "f4"], coefficients: [1, 0, 0, 0], intercept: 0 };

{
  // 正系数 + 边界相等：误差区间恰为 [-2,2]，L=2 必须通过。
  const s = makeSummary([{ size: 2, stats: Object.assign(zeroFeat(), { f1: stat(0, 2, 1), y: stat(0, 2, 1) }) }]);
  const r2 = C.evaluate(s, posModel, 2);
  check("边界 L=2 区间[-2,2] 判定 pass", r2.verdict === "pass", r2.verdict + " " + JSON.stringify(r2.groups[0].error_interval));
  const r19 = C.evaluate(s, posModel, 1.9);
  check("L=1.9 均值合格但区间越界 -> needs_subdivision", r19.verdict === "needs_subdivision" &&
    r19.out_of_bound_groups.map((g) => g.group_id).join() === "G1", r19.verdict);
  check("误差区间端点精确", approx(r2.groups[0].error_interval[0], -2) && approx(r2.groups[0].error_interval[1], 2));
  check("平均误差由均值算出为 0", approx(r2.groups[0].mean_error, 0));
}

{
  // 负系数必须按符号取端点：c=-1, f1∈[0,2], y∈[0,2] => e 区间 [-4,0]。
  const s = makeSummary([{ size: 2, stats: Object.assign(zeroFeat(), { f1: stat(0, 2, 1), y: stat(0, 2, 1) }) }]);
  const neg = { feature_names: ["f1", "f2", "f3", "f4"], coefficients: [-1, 0, 0, 0], intercept: 0 };
  const r = C.evaluate(s, neg, 4);
  check("负系数符号感知区间 [-4,0] 且 L=4 通过", r.verdict === "pass" &&
    approx(r.groups[0].error_interval[0], -4) && approx(r.groups[0].error_interval[1], 0),
    JSON.stringify(r.groups[0].error_interval));
  const r3 = C.evaluate(s, neg, 3);
  check("负系数 L=3 -> 仅下限越界 -> subdiv", r3.verdict === "needs_subdivision" &&
    r3.groups[0].breaches.includes("interval_lower") && !r3.groups[0].breaches.includes("interval_upper"));
}

{
  // 平均误差超限优先级最高：meanE=2，L=1.5 -> 整批超差（即使区间也越界）。
  const s = makeSummary([{ size: 4, stats: Object.assign(zeroFeat(), { f1: stat(0, 4, 2), y: stat(-1, 1, 0) }) }]);
  const r = C.evaluate(s, posModel, 1.5);
  check("平均误差超限 -> batch_out_of_tolerance", r.verdict === "batch_out_of_tolerance" &&
    r.counts.mean_breach_groups === 1 && r.mean_breach_groups[0].group_id === "G1", r.verdict);
  check("报告标明摘要 id", r.summary_ref.summary_id === "sum-test" && r.model_ref.model_id === null);
}

{
  // 两组：G1 窄区间合格，G2 宽区间越界但均值合格 -> 只列 G2。
  const g1 = { size: 2, stats: Object.assign(zeroFeat(), { f1: stat(0, 1, 0.5), y: stat(0, 1, 0.5) }) };
  const g2 = { size: 2, stats: Object.assign(zeroFeat(), { f1: stat(0, 10, 5), y: stat(0, 10, 5) }) };
  const s = makeSummary([g1, g2]);
  const r = C.evaluate(s, posModel, 2);
  check("多组仅 G2 越界 -> needs_subdivision 且列表为 [G2]",
    r.verdict === "needs_subdivision" && JSON.stringify(r.out_of_bound_groups.map((g) => g.group_id)) === '["G2"]',
    r.verdict + " " + JSON.stringify(r.out_of_bound_groups));
  check("G1 区间 [-1,1] 在 L=2 内", r.groups[0].interval_within_limit === true);
  check("G2 区间 [-10,10] 越界", r.groups[1].interval_within_limit === false);
}

{
  // weights 五维（末位截距）路径 + 名称映射到不同摘要列名（按顺序）。
  const s = makeSummary([{ size: 2, stats: {
    a: stat(0, 2, 1), b: stat(0, 0, 0), c: stat(0, 0, 0), d: stat(0, 0, 0), y: stat(0, 2, 1),
  } }], ["a", "b", "c", "d"]);
  const r = C.evaluate(s, { weights: [1, 0, 0, 0, 0] }, 2);
  check("weights[4] 末位截距 + 顺序列映射 -> pass", r.verdict === "pass" &&
    r.model_ref.column_map["rms_velocity_mms"] === "a" && r.model_ref.column_match === "order",
    r.verdict + " " + JSON.stringify(r.model_ref.column_map) + " match=" + r.model_ref.column_match);
  check("非法 limit 抛错", throws(() => C.evaluate(s, posModel, 0), "上限"));
  check("系数维度错误抛错", throws(() => C.evaluate(s, { coefficients: [1, 2], intercept: 0 }, 2), "4 项"));
}

// ---------------------------------------------------------------- 汇总
console.log(`\ncalib-core 自测结果：${passed}/${passed + failed} 通过`);
if (failed) { process.exit(1); }
console.log("全部通过 ✅");
