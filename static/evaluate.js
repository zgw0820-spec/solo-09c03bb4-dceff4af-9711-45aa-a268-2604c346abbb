/* 入口二 · 评测端「标定误差核查」页面逻辑（原生 JS） */
(function () {
  "use strict";
  const C = window.CalibCore;
  const $ = (id) => document.getElementById(id);

  const state = {
    summary: null,        // 通过校验的规范化摘要
    summaryOrigin: "",    // 来源说明（文件名 / 示例 / 本地暂存）
    models: [],           // 成功训练登记的模型
    selectedModelId: null,
    report: null,         // 最近一次核查报告
    stale: false,         // 核查依据变更后旧结论是否失效
    modelSeq: 0,
  };

  // ------------------------------------------------------------- helpers
  function showError(msg) {
    const box = $("evalErrorBox");
    box.hidden = false;
    box.textContent = msg;
    box.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  function clearError() {
    const box = $("evalErrorBox");
    box.hidden = true;
    box.textContent = "";
  }

  function readFileText(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error("文件读取失败"));
      reader.readAsText(file, "utf-8");
    });
  }

  function fmtDate(iso) {
    if (!iso) return "—";
    try { return new Date(iso).toLocaleString("zh-CN", { hour12: false }); }
    catch (_) { return String(iso); }
  }

  function shortName(name) {
    return String(name || "").replace(/_/g, " ");
  }

  function limitValue() {
    const v = Number($("limitInput").value);
    return Number.isFinite(v) && v > 0 ? v : null;
  }

  function updateCheckButton() {
    const ok = !!state.summary && !!state.selectedModelId && limitValue() != null;
    $("checkBtn").disabled = !ok;
  }

  /** 核查依据（模型 / 摘要 / 限差）发生变化：旧报告标记失效，需重新核查。 */
  function markStale(reason) {
    if (!state.report) return;
    state.stale = true;
    const banner = $("staleBanner");
    banner.hidden = false;
    $("staleText").textContent =
      `核查依据已变更（${reason}），下方为上一次核查结果，已标记失效；请点击「开始核查 / 重新核查」。`;
    $("evalResult").classList.add("result-stale");
  }

  // ------------------------------------------------------------- summary import
  function applySummary(canonical, origin) {
    // 只有通过 validateSummary 的摘要才会走到这里（调用方已校验）。
    state.summary = canonical;
    state.summaryOrigin = origin;
    renderCurrentSummary();
    if (state.report) markStale("摘要已替换为「" + origin + "」");
    updateCheckButton();
    C.toast("摘要校验通过，已替换当前摘要（" + canonical.groups.length + " 组）");
  }

  function renderCurrentSummary() {
    const s = state.summary;
    const card = $("currentSummaryCard");
    if (!s) { card.hidden = true; return; }
    card.hidden = false;
    const src = s.source || {};
    card.innerHTML =
      `<div class="fm-row"><span class="fm-k">当前摘要</span><span class="fm-v" style="color:#8ff0cf">✓ 校验通过 · 已替换</span></div>` +
      `<div class="fm-row"><span class="fm-k">摘要 id</span><span class="fm-v">${C.esc(s.summary_id)}</span></div>` +
      `<div class="fm-row"><span class="fm-k">来源</span><span class="fm-v">${C.esc(state.summaryOrigin || src.filename || src.type || "—")}</span></div>` +
      `<div class="fm-row"><span class="fm-k">记录 / 分组</span><span class="fm-v">${s.n_records} 条 / ${s.groups.length} 组</span></div>` +
      `<div class="fm-row"><span class="fm-k">特征列</span><span class="fm-v">${s.feature_columns.map(C.esc).join(", ")}</span></div>` +
      `<div class="fm-row"><span class="fm-k">实测烈度</span><span class="fm-v">${C.esc(s.target_column)}</span></div>`;
  }

  async function importSummaryFile(file) {
    clearError();
    let text;
    try { text = await readFileText(file); }
    catch (e) { showError("读取摘要文件失败：" + e.message); return; }
    let obj;
    try { obj = JSON.parse(text); }
    catch (e) {
      showError("摘要不是合法 JSON：" + e.message + "\n当前摘要未被替换。");
      C.toast("摘要 JSON 解析失败", "err");
      return;
    }
    const checked = C.validateSummary(obj);
    if (!checked.ok) {
      // 校验失败：保留当前摘要，明确列出问题。
      showError("摘要校验未通过，当前摘要保持不变：\n• " + checked.errors.join("\n• "));
      C.toast("摘要校验失败，未替换", "err");
      return;
    }
    applySummary(checked.summary, file.name);
  }

  async function loadSampleSummary(maxGroups) {
    clearError();
    try {
      const q = maxGroups ? `?max_groups=${maxGroups}` : "";
      const data = await C.api("/api/calibration/sample-summary" + q);
      const checked = C.validateSummary(data);
      if (!checked.ok) throw new Error(checked.errors.join("；"));
      applySummary(checked.summary, `服务端示例摘要（${checked.summary.n_records} 条 / ${checked.summary.groups.length} 组）`);
    } catch (e) {
      showError("载入示例摘要失败：" + e.message);
    }
  }

  function loadLocalSummaryIfAny() {
    let raw = null;
    try { raw = localStorage.getItem(C.STORAGE_KEY); } catch (_) { return false; }
    if (!raw) return false;
    try {
      const parsed = JSON.parse(raw);
      const payload = parsed.summary || parsed;
      const checked = C.validateSummary(payload);
      if (!checked.ok) return false;
      applySummary(checked.summary, "本浏览器汇总页生成（localStorage 暂存）");
      return true;
    } catch (_) {
      return false;
    }
  }

  function refreshLocalButton() {
    const btn = $("loadLocalSummaryBtn");
    let available = false;
    try { available = !!localStorage.getItem(C.STORAGE_KEY); } catch (_) {}
    btn.hidden = !available;
  }

  // ------------------------------------------------------------- training
  function setTrainLoading(loading) {
    $("trainModelBtn").disabled = loading;
    $("trainSpinner").hidden = !loading;
    $("trainBtnText").textContent = loading ? "训练中…" : "训练常规工况模型";
  }

  async function onTrain() {
    clearError();
    const batchSize = Number($("trainBatchInput").value);
    const lr = Number($("trainLrInput").value);
    const momentum = Number($("trainMomentumInput").value);
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 8) {
      showError("每批样本数必须是 1..8 的整数。"); return;
    }
    if (!Number.isFinite(lr) || lr <= 0 || lr > 10) { showError("学习率需在 (0, 10] 之间。"); return; }
    if (!Number.isFinite(momentum) || momentum < 0 || momentum >= 1) { showError("动量需在 [0, 1) 之间。"); return; }

    setTrainLoading(true);
    try {
      const rep = await C.api("/api/train", {
        method: "POST",
        body: JSON.stringify({
          dataset_key: "vibration_normal",
          batch_size: batchSize,
          learning_rate: lr,
          momentum,
        }),
      });
      if (rep.status !== "completed" || !rep.final_state || !Array.isArray(rep.final_state.weights)) {
        showError("该次常规工况训练未成功完成（status=" + rep.status +
          "），按要求只能选择「常规工况的一次成功训练」；请调整学习率 / 批大小后重训。当前摘要保持不变。");
        C.toast("训练未成功，未登记模型", "err");
        return;
      }
      const names = rep.dataset.feature_names || C.DEFAULT_FEATURE_NAMES.concat(["bias"]);
      const w = rep.final_state.weights;
      const biasIdx = names.indexOf("bias");
      let intercept; let coefficients; let featureNames;
      if (biasIdx >= 0 && w.length === names.length) {
        intercept = w[biasIdx];
        coefficients = w.filter((_, i) => i !== biasIdx);
        featureNames = names.filter((n) => n !== "bias");
      } else {
        intercept = w[w.length - 1];
        coefficients = w.slice(0, -1);
        featureNames = names.slice(0, coefficients.length);
      }
      if (coefficients.length !== C.N_RAW_FEATURES) {
        showError(`训练返回权重维度异常：拆出 ${coefficients.length} 个特征系数（应为 4）。`);
        return;
      }
      state.modelSeq += 1;
      const lastCurve = rep.loss_curve && rep.loss_curve.length ? rep.loss_curve[rep.loss_curve.length - 1] : null;
      const model = {
        id: C.randomId("M"),
        seq: state.modelSeq,
        label: `常规工况成功训练 #${state.modelSeq}`,
        trainedAt: new Date().toISOString(),
        datasetKey: "vibration_normal",
        datasetName: rep.dataset.name || "设备振动 · 常规工况",
        config: { batch_size: batchSize, learning_rate: lr, momentum, accum_dtype: rep.config && rep.config.accum_dtype },
        featureNames,
        coefficients,
        intercept,
        initialLoss: rep.initial_loss_full,
        finalLoss: lastCurve ? lastCurve.loss_full_after : null,
        batches: rep.executed_batches,
      };
      state.models.push(model);
      state.selectedModelId = model.id; // 新训练自动选中；重训不清空摘要
      renderModelList();
      if (state.report) markStale("已换用新训练模型「" + model.label + "」");
      updateCheckButton();
      C.toast(`训练成功（${model.batches} 批，SSE ${C.fmt(model.finalLoss, 1)}），模型 #${model.seq} 已选中`);
    } catch (e) {
      showError("训练请求失败：" + e.message);
    } finally {
      setTrainLoading(false);
    }
  }

  function renderModelList() {
    const list = $("modelList");
    if (!state.models.length) {
      list.innerHTML = `<div class="model-empty">尚未训练模型。点击上方按钮完成一次常规工况训练后，在此选择作为核查依据的模型。</div>`;
      return;
    }
    list.innerHTML = state.models.map((m) => {
      const checked = m.id === state.selectedModelId ? "checked" : "";
      const chips = m.featureNames.map((n, j) =>
        `<span class="w-chip" title="系数 ${C.esc(n)}"><b>${C.esc(shortName(n))}</b> ${C.fmt(m.coefficients[j], 4)}</span>`
      ).join("") + `<span class="w-chip" title="截距 bias"><b>intercept</b> ${C.fmt(m.intercept, 4)}</span>`;
      return `<label class="model-card${checked ? " selected" : ""}" data-model="${C.esc(m.id)}">` +
        `<input type="radio" name="modelPick" value="${C.esc(m.id)}" ${checked} />` +
        `<div class="mc-body">` +
        `<div class="mc-title">${C.esc(m.label)}` +
        `<span class="badge badge-ok" style="font-size:10.5px;padding:2px 8px">成功完成</span></div>` +
        `<div class="mc-meta">${C.esc(m.datasetName)} · bs=${m.config.batch_size} · lr=${m.config.learning_rate} · μ=${m.config.momentum} · ` +
        `${m.batches} 批 · SSE ${C.fmt(m.initialLoss, 1)} → ${C.fmt(m.finalLoss, 1)} · ${fmtDate(m.trainedAt)}</div>` +
        `<div class="mc-weights">${chips}</div>` +
        `</div></label>`;
    }).join("");
    list.querySelectorAll(".model-card").forEach((card) => {
      card.addEventListener("click", () => {
        const id = card.dataset.model;
        if (id === state.selectedModelId) return;
        state.selectedModelId = id;
        renderModelList();
        if (state.report) markStale("已切换模型");
        updateCheckButton();
      });
    });
  }

  function selectedModel() {
    return state.models.find((m) => m.id === state.selectedModelId) || null;
  }

  // ------------------------------------------------------------- check
  async function onCheck() {
    clearError();
    const s = state.summary;
    const m = selectedModel();
    const L = limitValue();
    if (!s) { showError("请先导入通过校验的摘要。"); return; }
    if (!m) { showError("请先训练并选择一次常规工况的成功训练。"); return; }
    if (L == null) { showError("请填写 > 0 的绝对误差上限 L。"); return; }

    const btn = $("checkBtn");
    btn.disabled = true;
    const oldText = btn.textContent;
    btn.textContent = "核查计算中…";
    try {
      const report = await C.api("/api/calibration/evaluate", {
        method: "POST",
        body: JSON.stringify({
          summary: s,
          limit: L,
          model: {
            model_id: m.id,
            label: m.label,
            dataset_key: m.datasetKey,
            trained_at: m.trainedAt,
            config: m.config,
            feature_names: m.featureNames,
            coefficients: m.coefficients,
            intercept: m.intercept,
          },
        }),
      });
      state.report = report;
      state.stale = false;
      renderReport(report);
      $("evalResult").classList.remove("result-stale");
      $("staleBanner").hidden = true;
      $("downloadReportBtn").disabled = false;
      $("evalResult").scrollIntoView({ behavior: "smooth", block: "start" });
      C.toast("核查完成：" + report.verdict_label);
    } catch (e) {
      showError("核查失败：" + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
      updateCheckButton();
    }
  }

  function renderEvidence(report, model) {
    const sr = report.summary_ref;
    const mr = report.model_ref;
    const formula = mr.feature_names.map((n, j) =>
      `${C.fmt(mr.coefficients[j], 4)}·${C.esc(shortName(n))}`).join(" + ");
    $("evidenceBar").innerHTML =
      `<div class="evidence-item">
         <div class="ei-title">🧠 所用模型（常规工况成功训练）</div>
         <div class="ei-row"><span class="ei-k">模型</span><span class="ei-v strong">${C.esc(mr.label || model.label || mr.model_id || "—")}</span></div>
         <div class="ei-row"><span class="ei-k">模型 id</span><span class="ei-v">${C.esc(mr.model_id || "—")}</span></div>
         <div class="ei-row"><span class="ei-k">数据集 / 配置</span><span class="ei-v">${C.esc(mr.dataset_key || "vibration_normal")} · bs=${(mr.config || {}).batch_size ?? "?"} · lr=${(mr.config || {}).learning_rate ?? "?"} · μ=${(mr.config || {}).momentum ?? "?"}</span></div>
         <div class="ei-row"><span class="ei-k">训练时间</span><span class="ei-v">${fmtDate(mr.trained_at)}</span></div>
         <div class="ei-row"><span class="ei-k">含截距方程</span><span class="ei-v" style="font-size:11.5px">ŷ = ${C.fmt(mr.intercept, 4)} + ${formula}</span></div>
         <div class="ei-row"><span class="ei-k">列匹配</span><span class="ei-v">${C.esc(mr.column_match)}：${Object.entries(mr.column_map || {}).map(([a, b]) => `${C.esc(shortName(a))}→${C.esc(b)}`).join("，")}</span></div>
       </div>
       <div class="evidence-item">
         <div class="ei-title">📦 所用摘要（核查依据）</div>
         <div class="ei-row"><span class="ei-k">摘要 id</span><span class="ei-v strong">${C.esc(sr.summary_id)}</span></div>
         <div class="ei-row"><span class="ei-k">来源</span><span class="ei-v">${C.esc((sr.source && (sr.source.filename || sr.source.type)) || state.summaryOrigin || "—")}</span></div>
         <div class="ei-row"><span class="ei-k">生成时间</span><span class="ei-v">${fmtDate(sr.created_at)}</span></div>
         <div class="ei-row"><span class="ei-k">规模</span><span class="ei-v">${sr.n_records} 条记录 / ${sr.group_count} 组</span></div>
         <div class="ei-row"><span class="ei-k">特征列</span><span class="ei-v" style="font-size:11.5px">${sr.feature_columns.map(C.esc).join("、")}</span></div>
         <div class="ei-row"><span class="ei-k">实测烈度</span><span class="ei-v">${C.esc(sr.target_column)}</span></div>
       </div>`;
  }

  function reasonText(code, g, L) {
    if (code === "mean_abs") return `|平均误差| ${C.fmt(g.abs_mean_error, 3)} &gt; L=${L}`;
    if (code === "interval_lower") return `区间下限 ${C.fmt(g.error_interval[0], 3)} &lt; −L=${-L}`;
    if (code === "interval_upper") return `区间上限 ${C.fmt(g.error_interval[1], 3)} &gt; L=${L}`;
    return code;
  }

  function renderVerdict(report) {
    const box = $("verdictBanner");
    const L = report.limit;
    const c = report.counts;
    let cls; let icon; let title; let body;
    if (report.verdict === "pass") {
      cls = "verdict-pass"; icon = "✅"; title = "核查通过：全部组别在限内";
      body = `<p>全部 <strong>${c.groups}</strong> 个组由极值得出的误差区间都完整落在 <code>[−${L}, +${L}]</code> 内，` +
        `且各组平均误差绝对值均不超过上限。本次标定记录核查合格，结果可随模型与摘要标识归档。</p>`;
    } else if (report.verdict === "batch_out_of_tolerance") {
      cls = "verdict-reject"; icon = "🚫"; title = "整批超差：存在组平均误差超限";
      const chips = report.mean_breach_groups.map((g) =>
        `<span class="breach-chip red" title="平均误差 ${C.fmt(g.mean_error, 4)}">${g.group_id} · |ē|=${C.fmt(g.abs_mean_error, 3)}</span>`).join("");
      body = `<p>规则优先级：<strong>任一组平均误差绝对值 &gt; 绝对误差上限 ${L}</strong> 即判<strong>整批超差</strong>。` +
        `共 ${c.mean_breach_groups} / ${c.groups} 个组平均误差超限（下列组），本批记录不予通过，应排查模型 / 标定口径后整批重报：</p>` +
        `<div class="breach-chip-list">${chips}</div>`;
    } else {
      cls = "verdict-subdiv"; icon = "🔀"; title = "需细分后重报：列出越界组";
      const chips = report.out_of_bound_groups.map((g) =>
        `<span class="breach-chip amber" title="误差区间 [${C.fmt(g.error_interval[0],3)}, ${C.fmt(g.error_interval[1],3)}]">${g.group_id}</span>`).join("");
      body = `<p>所有组的平均误差绝对值均 ≤ ${L}，但有 <strong>${c.interval_breach_groups} / ${c.groups}</strong> 个组的极值误差区间不完全在 <code>[−${L}, +${L}]</code> 内。` +
        `请站点对下列<strong>越界组</strong>细分（回到入口一提高组数上限、重新分组生成新摘要）后重报；新摘要通过校验才会替换当前摘要：</p>` +
        `<div class="breach-chip-list">${chips}</div>`;
    }
    box.className = "verdict-banner " + cls;
    box.innerHTML = `<div class="v-icon">${icon}</div><div style="min-width:0;flex:1">` +
      `<h2>${C.esc(title)}</h2>${body}` +
      `<div class="v-detail"><span class="badge badge-info">上限 L=${L}</span>` +
      `<span class="badge">模型 ${C.esc(report.model_ref.label || report.model_ref.model_id || "?")}</span>` +
      `<span class="badge">摘要 ${C.esc(report.summary_ref.summary_id)}</span>` +
      `<span class="badge">核查时间 ${fmtDate(report.generated_at)}</span></div></div>`;
  }

  function renderSubdivActions(report) {
    const box = $("subdivActions");
    if (report.verdict !== "needs_subdivision") { box.hidden = true; box.innerHTML = ""; return; }
    const ids = report.out_of_bound_groups.map((g) => g.group_id).join("、");
    box.hidden = false;
    box.innerHTML =
      `<div class="step-head" style="margin-bottom:6px"><span class="step-num">↻</span>` +
      `<span class="step-title">站点细分重报指引（越界组：${C.esc(ids)}）</span></div>` +
      `<p class="tiny-note" style="font-size:13px;color:var(--text-dim);margin:0 0 10px">` +
      `在「入口一 · 标定摘要生成」中重新打开原始 CSV，把<strong>组数上限调大</strong>（每组仍 ≥ 2 条；越界组可被切得更细，列极值跨度随之收窄），` +
      `下载新摘要后回到本页导入；同一浏览器也可直接在汇总页生成后点左侧「使用本浏览器汇总页生成的摘要」。</p>` +
      `<div class="subdiv-actions">` +
      `<a class="btn btn-primary" href="/summary">前往入口一 · 提高组数上限</a>` +
      `<button type="button" id="subdivSampleBtn" class="btn btn-ghost">示例：换用 24 组示例摘要</button>` +
      `</div>`;
    const btn = $("subdivSampleBtn");
    if (btn) btn.addEventListener("click", () => loadSampleSummary(24));
  }

  function renderTable(report) {
    const L = report.limit;
    const thead = `<thead><tr>` +
      `<th>组</th><th class="num">条数</th><th class="num">平均预测 ŷ̄</th><th class="num">平均实测 ȳ</th>` +
      `<th class="num">平均误差 ē</th><th>平均误差判定</th><th>极值误差区间 [e_lo, e_hi]</th><th>区间判定</th><th>越界原因</th>` +
      `</tr></thead>`;
    const tbody = "<tbody>" + report.groups.map((g) => {
      const rowCls = !g.mean_within_limit ? "row-mean-bad"
        : (!g.interval_within_limit ? "row-interval-bad" : "");
      const range = g.record_range ? ` <span class="muted" style="font-weight:400">#${g.record_range[0]}–${g.record_range[1]}</span>` : "";
      const meanPill = g.mean_within_limit
        ? `<span class="pill pill-ok">|ē|=${C.fmt(g.abs_mean_error, 3)} ≤ L</span>`
        : `<span class="pill pill-bad-red">|ē|=${C.fmt(g.abs_mean_error, 3)} &gt; L</span>`;
      const ivOver = !g.interval_within_limit;
      const ivCell = `<span class="interval-cell${!g.lower_bound_within || !g.upper_bound_within ? " over" : ""}">[${C.fmt(g.error_interval[0], 3)}, ${C.fmt(g.error_interval[1], 3)}]</span>`;
      const ivPill = g.interval_within_limit
        ? `<span class="pill pill-ok">区间在限内</span>`
        : `<span class="pill pill-bad-amber">区间越界</span>`;
      const reasons = g.breaches.length
        ? g.breaches.map((code) => `<div style="font-size:11.5px;color:${code === "mean_abs" ? "#ff9aa5" : "#ffd48a"};white-space:normal">${reasonText(code, g, L)}</div>`).join("")
        : `<span class="muted">—</span>`;
      const meanCls = g.mean_within_limit ? "num-ok" : "num-bad";
      return `<tr class="${rowCls}">` +
        `<td><b>${g.group_id}</b>${range}</td>` +
        `<td class="num">${g.size}</td>` +
        `<td class="num">${C.fmt(g.mean_prediction, 4)}</td>` +
        `<td class="num">${C.fmt(g.mean_measured, 4)}</td>` +
        `<td class="num ${meanCls}"><b>${g.mean_error >= 0 ? "+" : ""}${C.fmt(g.mean_error, 4)}</b></td>` +
        `<td>${meanPill}</td>` +
        `<td>${ivCell}</td>` +
        `<td>${ivPill}</td>` +
        `<td style="white-space:normal;min-width:170px">${reasons}</td>` +
        `</tr>`;
    }).join("") + "</tbody>";
    $("checkTable").innerHTML = thead + tbody;
    $("checkTableMeta").textContent =
      `L=${L} · ${report.counts.groups} 组 · 红行=平均误差超限（整批超差） · 琥珀行=仅极值区间越界（细分重报）`;
  }

  function renderReport(report) {
    $("evalWelcome").style.display = "none";
    $("evalResult").hidden = false;
    const m = selectedModel();
    renderEvidence(report, m || { label: report.model_ref.label });
    renderVerdict(report);
    renderSubdivActions(report);
    renderTable(report);
  }

  function downloadReport() {
    if (!state.report) { C.toast("尚无核查报告", "err"); return; }
    const r = state.report;
    C.downloadJSON(`calibration-check-${r.verdict}-${r.summary_ref.summary_id}.json`, r);
    C.toast("核查报告 JSON 已下载");
  }

  // ------------------------------------------------------------- init
  function init() {
    refreshLocalButton();
    // 若同一浏览器刚在汇总页生成过摘要，提示可一键导入（不自动替换用户当前选择）。
    if (state.summary === null) {
      const localBtn = $("loadLocalSummaryBtn");
      localBtn.addEventListener("click", () => {
        if (loadLocalSummaryIfAny()) refreshLocalButton();
        else C.toast("浏览器中没有可导入的暂存摘要", "err");
      });
    }

    const dz = $("summaryDropzone");
    const fileInput = $("summaryFile");
    dz.addEventListener("click", () => fileInput.click());
    dz.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput.click(); }
    });
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files && fileInput.files[0];
      if (file) await importSummaryFile(file);
      fileInput.value = "";
    });
    ["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => {
      e.preventDefault(); dz.classList.add("dragover");
    }));
    ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => {
      e.preventDefault(); dz.classList.remove("dragover");
    }));
    dz.addEventListener("drop", async (e) => {
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) await importSummaryFile(file);
    });

    $("loadSampleSummaryBtn").addEventListener("click", () => loadSampleSummary(8));
    $("trainModelBtn").addEventListener("click", onTrain);
    $("limitInput").addEventListener("input", () => {
      updateCheckButton();
      if (state.report && limitValue() != null && Number($("limitInput").value) !== state.report.limit) {
        markStale("绝对误差上限 L 已改为 " + $("limitInput").value);
      }
    });
    $("checkBtn").addEventListener("click", onCheck);
    $("recheckBtn").addEventListener("click", onCheck);
    $("downloadReportBtn").addEventListener("click", downloadReport);
    $("downloadReportBtn2").addEventListener("click", downloadReport);

    updateCheckButton();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
