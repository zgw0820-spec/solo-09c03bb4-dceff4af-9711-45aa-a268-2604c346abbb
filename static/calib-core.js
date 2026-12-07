/* ============================================================================
 * 振动模型标定核查台 · 共享前端核心（原生 JS，无依赖、无外部 CDN）
 *
 * 同时服务两个入口页面：
 *   - summary.html  现场端：浏览器内解析 CSV → 分组 → 下载仅含统计量的摘要
 *   - evaluate.html 评测端：导入摘要 → 选训练模型 → 调后端 /api/calibration/evaluate
 *
 * 本文件为纯逻辑 + 少量 DOM 辅助；在浏览器挂载 window.CalibCore，
 * 在 Node 下通过 module.exports 导出，供 scripts/test_calib_core.js 做一致性自测。
 * ========================================================================== */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.CalibCore = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const SUMMARY_SCHEMA = "vibration-calibration-summary/v1";
  const EVALUATION_SCHEMA = "vibration-calibration-evaluation/v1";
  const N_RAW_FEATURES = 4;
  const MIN_GROUP_SIZE = 2;
  const DEFAULT_FEATURE_NAMES = [
    "rms_velocity_mms",
    "peak_accel_ms2",
    "crest_factor",
    "dominant_freq_100hz",
  ];
  const DEFAULT_TARGET_NAME = "vibration_level";
  const EPS_REL = 1e-9;
  const EPS_ABS = 1e-12;

  // ------------------------------------------------------------------ 数值
  function isFiniteNum(v) {
    return typeof v === "number" && Number.isFinite(v);
  }

  function tol() {
    let scale = 1;
    for (const v of arguments) {
      if (isFiniteNum(v)) scale = Math.max(scale, Math.abs(v));
    }
    return EPS_ABS + EPS_REL * scale;
  }

  function fmt(v, digits) {
    if (v === null || v === undefined || !isFiniteNum(v)) return "—";
    const d = digits == null ? 4 : digits;
    const a = Math.abs(v);
    if (a !== 0 && (a < 1e-4 || a >= 1e7)) return v.toExponential(2);
    const p = Math.pow(10, d);
    return String(Math.round(v * p) / p);
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  // ------------------------------------------------------------------ CSV
  function detectDelimiter(text) {
    const firstLine = String(text).split(/\r?\n/).find((l) => l.trim() !== "") || "";
    const candidates = [",", ";", "\t", "|"];
    let best = ",";
    let bestCount = -1;
    for (const d of candidates) {
      const c = firstLine.split(d).length - 1;
      if (c > bestCount) { bestCount = c; best = d; }
    }
    return bestCount > 0 ? best : ",";
  }

  /**  RFC4180 风格解析：支持引号、引号内逗号/换行、CRLF、BOM、空行跳过。 */
  function parseCSV(text, delimiter) {
    if (text == null || String(text).length === 0) throw new Error("CSV 内容为空");
    let s = String(text);
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    const delim = delimiter || detectDelimiter(s);

    const records = [];
    let field = "";
    let record = [];
    let inQuotes = false;
    let i = 0;
    const pushField = () => { record.push(field); field = ""; };
    const pushRecord = () => {
      pushField();
      if (record.some((c) => String(c).trim() !== "")) records.push(record);
      record = [];
    };

    while (i < s.length) {
      const ch = s[i];
      if (inQuotes) {
        if (ch === '"') {
          if (s[i + 1] === '"') { field += '"'; i += 2; continue; }
          inQuotes = false; i += 1; continue;
        }
        field += ch; i += 1; continue;
      }
      if (ch === '"') { inQuotes = true; i += 1; continue; }
      if (ch === delim) { pushField(); i += 1; continue; }
      if (ch === "\r") {
        if (s[i + 1] === "\n") i += 1;
        pushRecord(); i += 1; continue;
      }
      if (ch === "\n") { pushRecord(); i += 1; continue; }
      field += ch; i += 1;
    }
    if (inQuotes) throw new Error("CSV 引号未闭合");
    pushRecord();

    if (records.length === 0) throw new Error("CSV 没有任何数据行");
    const headers = records[0].map((h) => h.trim());
    if (headers.some((h) => h === "") || headers.length < 2) {
      throw new Error("CSV 表头不能为空，且至少需要一列");
    }
    const rows = [];
    for (let r = 1; r < records.length; r += 1) {
      const raw = records[r];
      if (raw.length !== headers.length) {
        throw new Error(`CSV 第 ${r + 1} 行有 ${raw.length} 个字段，与表头 ${headers.length} 列不一致`);
      }
      const row = {};
      headers.forEach((h, j) => { row[h] = raw[j].trim(); });
      rows.push(row);
    }
    if (rows.length === 0) throw new Error("CSV 只有表头，没有记录");
    return { headers, rows, delimiter: delim };
  }

  /** 把解析后的行按角色列转为数值数组；默认前 4 列特征、最后一列实测烈度。 */
  function numericColumns(parsed, featureColumns, targetColumn) {
    const headers = parsed.headers;
    let feat = featureColumns;
    let tgt = targetColumn;
    if (!feat || !tgt) {
      if (headers.length !== N_RAW_FEATURES + 1) {
        throw new Error(
          `CSV 应有 ${N_RAW_FEATURES + 1} 列（四项原振动特征 + 实测烈度），实际 ${headers.length} 列：${headers.join(", ")}`
        );
      }
      feat = headers.slice(0, N_RAW_FEATURES);
      tgt = headers[N_RAW_FEATURES];
    }
    const roleCols = feat.concat([tgt]);
    const missing = roleCols.filter((c) => !headers.includes(c));
    if (missing.length) throw new Error(`CSV 缺少指定列：${missing.join("、")}；表头为 ${headers.join(", ")}`);

    const columns = {};
    for (const col of roleCols) {
      const vals = [];
      for (let i = 0; i < parsed.rows.length; i += 1) {
        const raw = parsed.rows[i][col];
        const v = Number(raw);
        if (raw === "" || !Number.isFinite(v)) {
          throw new Error(`列「${col}」第 ${i + 2} 行不是有限数值：${JSON.stringify(raw)}`);
        }
        vals.push(v);
      }
      columns[col] = vals;
    }
    const n = parsed.rows.length;
    if (n < MIN_GROUP_SIZE) {
      throw new Error(`记录数至少为 ${MIN_GROUP_SIZE}（每组至少 2 条），实际 ${n} 条`);
    }
    return { featureColumns: feat, targetColumn: tgt, columns, n };
  }

  // ------------------------------------------------------------------ 分组
  function columnStats(values) {
    const n = values.length;
    if (n === 0) throw new Error("空列无法计算统计量");
    let min = Infinity; let max = -Infinity; let sum = 0;
    for (const v of values) {
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
    }
    return { count: n, min, max, mean: sum / n };
  }

  /** 实际组数 G=min(maxGroups, floor(n/2))，连续均衡、大组在前。 */
  function planGroupSizes(nRecords, maxGroups) {
    if (!Number.isInteger(maxGroups) || maxGroups < 1) {
      throw new Error("组数上限必须是 ≥ 1 的整数");
    }
    if (!Number.isInteger(nRecords) || nRecords < MIN_GROUP_SIZE) {
      throw new Error(`记录数至少为 ${MIN_GROUP_SIZE}，才能保证每组至少 2 条`);
    }
    const g = Math.min(maxGroups, Math.floor(nRecords / MIN_GROUP_SIZE));
    const base = Math.floor(nRecords / g);
    const rem = nRecords % g;
    const sizes = [];
    for (let i = 0; i < g; i += 1) sizes.push(base + (i < rem ? 1 : 0));
    return sizes;
  }

  function randomId(prefix) {
    const rand = (typeof crypto !== "undefined" && crypto && crypto.randomUUID)
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
    return `${prefix}-${Date.now().toString(36)}-${rand}`;
  }

  /** 构建标准摘要（仅条数与各列 min/max/mean，不含原始行）。 */
  function buildSummary(opts) {
    const columns = opts.columns;
    const featureColumns = opts.featureColumns;
    const targetColumn = opts.targetColumn;
    const maxGroups = opts.maxGroups;
    const source = opts.source || { type: "browser-csv" };
    const roleCols = featureColumns.concat([targetColumn]);
    const nRecords = columns[targetColumn].length;
    for (const c of roleCols) {
      if (!columns[c] || columns[c].length !== nRecords) {
        throw new Error(`列「${c}」长度与目标列不一致`);
      }
    }
    const sizes = planGroupSizes(nRecords, maxGroups);
    const groups = [];
    let cursor = 0;
    sizes.forEach((size, idx) => {
      const start = cursor;
      const end = cursor + size;
      const stats = {};
      for (const col of roleCols) {
        const st = columnStats(columns[col].slice(start, end));
        stats[col] = { min: st.min, max: st.max, mean: st.mean };
      }
      groups.push({
        group_id: `G${String(idx + 1).padStart(2, "0")}`,
        index: idx,
        size,
        record_range: [start + 1, end],
        stats,
      });
      cursor = end;
    });
    const summary = {
      schema: SUMMARY_SCHEMA,
      summary_id: opts.summaryId || randomId("sum"),
      created_at: opts.createdAt || new Date().toISOString(),
      generator: { app: "vibration-calibration-platform", mode: "browser-csv-summary" },
      source,
      feature_columns: featureColumns,
      target_column: targetColumn,
      columns: roleCols.map((name, i) => ({
        name, role: featureColumns.includes(name) ? "feature" : "target", order: i,
      })),
      n_records: nRecords,
      n_columns: roleCols.length,
      grouping: {
        max_groups_requested: maxGroups,
        group_count: groups.length,
        min_group_size: MIN_GROUP_SIZE,
        strategy: "contiguous-balanced-in-original-order",
        sizes,
        clamped_to_min_size: maxGroups > Math.floor(nRecords / MIN_GROUP_SIZE),
      },
      groups,
    };
    const checked = validateSummary(summary);
    if (!checked.ok) throw new Error("生成的摘要未通过自检：" + checked.errors.join("；"));
    return checked.summary;
  }

  // ------------------------------------------------------------------ 校验
  function asNumberStat(node, path, errors) {
    if (!node || typeof node !== "object") {
      errors.push(`${path} 应为包含 min/max/mean 的对象`);
      return null;
    }
    const out = {};
    let complete = true;
    for (const key of ["min", "max", "mean"]) {
      if (!(key in node) || !isFiniteNum(node[key])) {
        errors.push(`${path}.${key} 必须是有限数值`);
        complete = false;
      } else {
        out[key] = node[key];
      }
    }
    if (complete) {
      const t = tol(out.min, out.max, out.mean);
      if (out.min > out.max + t) errors.push(`${path} 的 min(${out.min}) > max(${out.max})`);
      if (out.mean < out.min - t || out.mean > out.max + t) {
        errors.push(`${path} 的 mean(${out.mean}) 不在 [min, max] 内`);
      }
    }
    return complete ? out : null;
  }

  function pickRoleColumns(obj, errors) {
    const colsMeta = obj.columns;
    if (Array.isArray(colsMeta) && colsMeta.length && colsMeta.every((c) => c && typeof c === "object" && "name" in c)) {
      const featMeta = colsMeta.filter((c) => c.role === "feature").map((c) => String(c.name));
      const tgtMeta = colsMeta.filter((c) => c.role === "target").map((c) => String(c.name));
      if (featMeta.length === N_RAW_FEATURES && tgtMeta.length === 1) {
        return { featureColumns: featMeta, targetColumn: tgtMeta[0] };
      }
    }
    let feat = obj.feature_columns || obj.features || obj.featureNames;
    let target = obj.target_column || obj.target || obj.target_name || obj.y_column;
    if (Array.isArray(feat) && typeof target === "string" && target) {
      feat = feat.map(String);
      if (feat.length === N_RAW_FEATURES) return { featureColumns: feat, targetColumn: target };
      errors.push(`特征列应为 ${N_RAW_FEATURES} 列，实际 ${feat.length}；目标列「${target}」`);
      return null;
    }
    const groups = obj.groups;
    if (Array.isArray(groups) && groups.length && groups[0]) {
      const stats0 = groups[0].stats || groups[0].columns || groups[0].column_stats;
      if (stats0 && typeof stats0 === "object" && Object.keys(stats0).length === N_RAW_FEATURES + 1) {
        const keys = Object.keys(stats0);
        let targetIdx = keys.findIndex((k) => /target|level|^y$|intensity|烈度/i.test(k));
        if (targetIdx < 0) targetIdx = N_RAW_FEATURES;
        return {
          featureColumns: keys.filter((_, i) => i !== targetIdx),
          targetColumn: keys[targetIdx],
        };
      }
    }
    errors.push("摘要缺少 feature_columns（4 列）/ target_column（1 列）角色声明");
    return null;
  }

  /** 校验并规范化摘要；返回 {ok, errors, summary}。 */
  function validateSummary(obj) {
    const errors = [];
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      return { ok: false, errors: ["摘要根节点必须是 JSON 对象"], summary: null };
    }
    const groupsRaw = obj.groups;
    if (!Array.isArray(groupsRaw) || groupsRaw.length === 0) {
      return { ok: false, errors: ["摘要必须包含非空 groups 数组"], summary: null };
    }
    const roles = pickRoleColumns(obj, errors);
    if (!roles) return { ok: false, errors, summary: null };
    const roleCols = roles.featureColumns.concat([roles.targetColumn]);

    const canonGroups = [];
    const seenIds = new Set();
    let totalSize = 0;
    groupsRaw.forEach((g, i) => {
      const path = `groups[${i}]`;
      if (!g || typeof g !== "object") { errors.push(`${path} 必须是对象`); return; }
      let size = g.size != null ? g.size : (g.count != null ? g.count : (g.n != null ? g.n : g.record_count));
      if (!Number.isInteger(size) || size < MIN_GROUP_SIZE) {
        errors.push(`${path}.size 必须是 ≥ ${MIN_GROUP_SIZE} 的整数（每组至少 2 条），实际 ${JSON.stringify(size)}`);
        size = null;
      } else {
        totalSize += size;
      }
      let gid = g.group_id || g.id || `G${String(i + 1).padStart(2, "0")}`;
      gid = String(gid);
      if (seenIds.has(gid)) errors.push(`${path} group_id 重复：${gid}`);
      seenIds.add(gid);

      const container = g.stats || g.columns || g.column_stats;
      if (!container || typeof container !== "object") {
        errors.push(`${path}.stats 必须是各列 min/max/mean 的对象`);
        return;
      }
      const canonStats = {};
      for (const col of roleCols) {
        if (!(col in container)) { errors.push(`${path}.stats 缺少列「${col}」`); continue; }
        const st = asNumberStat(container[col], `${path}.stats.${col}`, errors);
        if (st) canonStats[col] = st;
      }
      canonGroups.push({
        group_id: gid, index: i, size,
        record_range: g.record_range || null,
        stats: canonStats,
      });
    });

    if (obj.n_records != null) {
      if (Number.isFinite(Number(obj.n_records)) && Number.isInteger(Number(obj.n_records))) {
        if (Number(obj.n_records) !== totalSize) {
          errors.push(`n_records=${obj.n_records} 与各组条数之和 ${totalSize} 不一致`);
        }
      } else {
        errors.push(`n_records 必须是整数，实际 ${JSON.stringify(obj.n_records)}`);
      }
    }
    if (errors.length) return { ok: false, errors, summary: null };

    return {
      ok: true,
      errors: [],
      summary: {
        schema: SUMMARY_SCHEMA,
        summary_id: String(obj.summary_id || `sum-${totalSize}-${canonGroups.length}`),
        created_at: obj.created_at || null,
        source: obj.source && typeof obj.source === "object" ? obj.source : { type: "imported-json" },
        feature_columns: roles.featureColumns,
        target_column: roles.targetColumn,
        n_records: totalSize,
        grouping: obj.grouping && typeof obj.grouping === "object" ? obj.grouping : {},
        groups: canonGroups,
      },
    };
  }

  // ------------------------------------------------------------------ 模型
  function finiteList(v, name) {
    if (!Array.isArray(v) || v.length === 0) throw new Error(`${name} 必须是非空数值数组`);
    return v.map((x, i) => {
      if (!isFiniteNum(x)) throw new Error(`${name}[${i}] 必须是有限数值，实际 ${JSON.stringify(x)}`);
      return x;
    });
  }

  function coerceModel(model) {
    if (!model || typeof model !== "object") throw new Error("model 必须是对象");
    let names = Array.isArray(model.feature_names) ? model.feature_names.map(String) : null;
    let coef; let intercept;

    if (model.coefficients != null) {
      coef = finiteList(model.coefficients, "model.coefficients");
      if (!isFiniteNum(model.intercept)) throw new Error("含截距模型必须提供 model.intercept（不能省略）");
      intercept = model.intercept;
      if (!names) names = DEFAULT_FEATURE_NAMES.slice(0, coef.length);
      if (names.length !== coef.length) throw new Error("feature_names 与 coefficients 长度不一致");
    } else if (model.weights != null) {
      const w = finiteList(model.weights, "model.weights");
      if (model.bias_index != null) {
        const bi = model.bias_index;
        if (!Number.isInteger(bi) || bi < 0 || bi >= w.length) {
          throw new Error(`bias_index=${bi} 超出 weights 范围`);
        }
        intercept = w[bi];
        coef = w.filter((_, i) => i !== bi);
        if (!names) names = coef.map((_, i) => `feature_${i + 1}`);
        else if (names.length === w.length) names = names.filter((_, i) => i !== bi);
      } else if (w.length === N_RAW_FEATURES + 1) {
        intercept = w[w.length - 1];
        coef = w.slice(0, N_RAW_FEATURES);
        if (!names) names = DEFAULT_FEATURE_NAMES.slice();
        else if (names.length === N_RAW_FEATURES + 1) names = names.filter((n) => n !== "bias");
      } else if (w.length === N_RAW_FEATURES) {
        coef = w;
        if (!isFiniteNum(model.intercept)) throw new Error("4 个权重对应四项特征时必须另给 intercept");
        intercept = model.intercept;
        if (!names) names = DEFAULT_FEATURE_NAMES.slice();
      } else {
        throw new Error(`无法从 weights（长度 ${w.length}）识别截距`);
      }
      if (names.length !== coef.length) throw new Error("feature_names 与拆分后的 coefficients 长度不一致");
    } else {
      throw new Error("model 必须提供 coefficients+intercept 或 weights");
    }
    if (coef.length !== N_RAW_FEATURES) {
      throw new Error(`标定核查固定为 ${N_RAW_FEATURES} 项原振动特征，实际系数 ${coef.length} 个`);
    }
    if (new Set(names).size !== names.length) throw new Error("model.feature_names 存在重名");
    return {
      feature_names: names, coefficients: coef, intercept,
      model_id: model.model_id || null, label: model.label || null,
      dataset_key: model.dataset_key || null, trained_at: model.trained_at || null,
      config: model.config && typeof model.config === "object" ? model.config : {},
    };
  }

  function normName(s) {
    return String(s).toLowerCase().replace(/[^a-z0-9一-鿿]/g, "");
  }

  function resolveColumnMap(spec, summary, explicit) {
    const featCols = summary.feature_columns;
    const target = summary.target_column;
    const statsKeys = new Set((summary.groups[0] && summary.groups[0].stats ? Object.keys(summary.groups[0].stats) : []));
    const explicitMap = explicit || {};
    const normFeat = new Map(featCols.map((c) => [normName(c), c]));
    const mapping = [];
    const hows = [];
    spec.feature_names.forEach((mf, j) => {
      let chosen = null; let how = "name";
      if (mf in explicitMap) { chosen = explicitMap[mf]; how = "mapping"; }
      else if (featCols.includes(mf)) { chosen = mf; }
      else if (normFeat.has(normName(mf))) { chosen = normFeat.get(normName(mf)); how = "name-normalized"; }
      else if (featCols.length === spec.feature_names.length) { chosen = featCols[j]; how = "order"; }
      if (!chosen) throw new Error(`模型特征「${mf}」无法在摘要特征列 ${featCols.join("、")} 中找到对应列`);
      if (!featCols.concat([target]).includes(chosen)) throw new Error(`列映射目标「${chosen}」不在摘要列中`);
      if (!statsKeys.has(chosen)) throw new Error(`摘要各组统计中缺少列「${chosen}」`);
      mapping.push(chosen); hows.push(how);
    });
    if (!statsKeys.has(target)) throw new Error(`摘要各组统计中缺少实测烈度列「${target}」`);
    const matchBy = hows.every((h) => h === "name") ? "name"
      : hows.every((h) => h === "order") ? "order" : "mixed";
    return { mapping, matchBy };
  }

  /** JS 版核查（与 app/calibration.py 同规则；浏览器主路径调用后端，此函数用于自测/离线）。 */
  function evaluate(summaryObj, modelObj, limit, columnMap) {
    if (!isFiniteNum(limit) || limit <= 0) throw new Error("绝对误差上限必须是 > 0 的有限数值");
    const checked = validateSummary(summaryObj);
    if (!checked.ok) throw new Error(checked.errors.join("；"));
    const summary = checked.summary;
    const spec = coerceModel(modelObj);
    const { mapping, matchBy } = resolveColumnMap(spec, summary, columnMap);

    const groups = [];
    const meanBreach = [];
    const intervalBreach = [];
    for (const g of summary.groups) {
      const st = g.stats;
      let predLo = spec.intercept; let predHi = spec.intercept; let meanPred = spec.intercept;
      const contributions = [];
      spec.feature_names.forEach((mf, j) => {
        const col = mapping[j];
        const s = st[col];
        const c = spec.coefficients[j];
        if (c >= 0) { predLo += c * s.min; predHi += c * s.max; }
        else { predLo += c * s.max; predHi += c * s.min; }
        meanPred += c * s.mean;
        contributions.push({ model_feature: mf, summary_column: col, coefficient: c, min: s.min, max: s.max, mean: s.mean });
      });
      const yst = st[summary.target_column];
      const eLo = predLo - yst.max;
      const eHi = predHi - yst.min;
      const meanError = meanPred - yst.mean;
      const absMean = Math.abs(meanError);
      const meanWithin = Math.abs(meanError) <= limit + tol(limit, meanError);
      const lowerWithin = eLo >= -limit - tol(limit, eLo);
      const upperWithin = eHi <= limit + tol(limit, eHi);
      const intervalWithin = lowerWithin && upperWithin;
      const breaches = [];
      if (!meanWithin) breaches.push("mean_abs");
      if (!lowerWithin) breaches.push("interval_lower");
      if (!upperWithin) breaches.push("interval_upper");
      const rec = {
        group_id: g.group_id, index: g.index, size: g.size, record_range: g.record_range,
        mean_prediction: meanPred, mean_measured: yst.mean, mean_error: meanError,
        abs_mean_error: absMean, mean_within_limit: meanWithin,
        prediction_interval: [predLo, predHi], measured_interval: [yst.min, yst.max],
        error_interval: [eLo, eHi], interval_within_limit: intervalWithin,
        lower_bound_within: lowerWithin, upper_bound_within: upperWithin,
        max_abs_interval_end: Math.max(Math.abs(eLo), Math.abs(eHi)),
        breaches, contributions,
      };
      groups.push(rec);
      if (!meanWithin) meanBreach.push({ group_id: g.group_id, index: g.index, size: g.size, mean_error: meanError, abs_mean_error: absMean, limit });
      if (!intervalWithin) intervalBreach.push({
        group_id: g.group_id, index: g.index, size: g.size,
        error_interval: [eLo, eHi], max_abs_interval_end: rec.max_abs_interval_end,
        reasons: breaches.filter((b) => b.startsWith("interval")), limit,
      });
    }
    let verdict;
    if (meanBreach.length) verdict = "batch_out_of_tolerance";
    else if (intervalBreach.length) verdict = "needs_subdivision";
    else verdict = "pass";
    const verdictLabels = { pass: "核查通过", needs_subdivision: "需细分后重报", batch_out_of_tolerance: "整批超差" };
    const columnMapResolved = {};
    spec.feature_names.forEach((mf, j) => { columnMapResolved[mf] = mapping[j]; });
    return {
      app: "vibration-calibration-platform",
      schema: EVALUATION_SCHEMA,
      generated_at: new Date().toISOString(),
      verdict, verdict_label: verdictLabels[verdict], passed: verdict === "pass",
      limit,
      error_definition: "e = y_hat(含截距) - y_实测",
      summary_ref: {
        schema: summary.schema, summary_id: summary.summary_id, created_at: summary.created_at,
        source: summary.source, n_records: summary.n_records, group_count: summary.groups.length,
        feature_columns: summary.feature_columns, target_column: summary.target_column,
        grouping: summary.grouping,
      },
      model_ref: {
        model_id: spec.model_id, label: spec.label, dataset_key: spec.dataset_key,
        trained_at: spec.trained_at, config: spec.config, feature_names: spec.feature_names,
        coefficients: spec.coefficients, intercept: spec.intercept,
        column_map: columnMapResolved, column_match: matchBy,
      },
      counts: {
        groups: groups.length,
        mean_breach_groups: meanBreach.length,
        interval_breach_groups: intervalBreach.length,
      },
      mean_breach_groups: meanBreach,
      out_of_bound_groups: intervalBreach,
      groups,
      decision_rule: {
        pass: "所有组的极值误差区间均包含于 [-L, L] 且所有组 |平均误差| ≤ L",
        batch_out_of_tolerance: "任一组 |平均误差| > L，整批判超差",
        needs_subdivision: "所有组 |平均误差| ≤ L，但存在极值误差区间越界的组",
      },
    };
  }

  // ------------------------------------------------------------------ DOM/IO
  async function api(pathUrl, options) {
    const resp = await fetch(pathUrl, Object.assign(
      { headers: { "Content-Type": "application/json" } }, options
    ));
    const text = await resp.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = { detail: text }; }
    if (!resp.ok) {
      let msg = "请求失败（HTTP " + resp.status + "）";
      if (data) {
        if (Array.isArray(data.detail)) {
          msg = data.detail.map((d) => (typeof d === "string" ? d : `${(d.loc || []).slice(1).join(".")}: ${d.msg}`)).join("\n");
        } else if (typeof data.detail === "string") msg = data.detail;
        else if (data.message) msg = data.message;
      }
      const err = new Error(msg);
      err.status = resp.status;
      throw err;
    }
    return data;
  }

  function downloadJSON(filename, obj) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  let toastTimer = null;
  function toast(msg, kind) {
    if (typeof document === "undefined") return;
    let el = document.querySelector(".toast");
    if (!el) {
      el = document.createElement("div");
      el.className = "toast";
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = "toast show " + (kind === "err" ? "toast-err" : "toast-ok");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = "toast"; }, 3000);
  }

  const STORAGE_KEY = "vibration-calibration.currentSummary.v1";

  return {
    SCHEMA_SUMMARY: SUMMARY_SCHEMA,
    SCHEMA_EVALUATION: EVALUATION_SCHEMA,
    N_RAW_FEATURES,
    MIN_GROUP_SIZE,
    DEFAULT_FEATURE_NAMES,
    DEFAULT_TARGET_NAME,
    isFiniteNum, fmt, esc,
    detectDelimiter, parseCSV, numericColumns,
    columnStats, planGroupSizes, buildSummary, validateSummary,
    coerceModel, resolveColumnMap, evaluate,
    api, downloadJSON, toast, randomId,
    STORAGE_KEY,
  };
});
