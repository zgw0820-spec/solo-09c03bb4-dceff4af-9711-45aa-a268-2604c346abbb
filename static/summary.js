/* 入口一 · 现场端「标定摘要生成」页面逻辑（原生 JS） */
(function () {
  "use strict";
  const C = window.CalibCore;
  const $ = (id) => document.getElementById(id);

  const state = {
    parsed: null,
    fileName: "",
    fileSize: null,
    isSample: false,
    summary: null,
  };

  // ------------------------------------------------------------- helpers
  function showError(msg) {
    const box = $("summaryErrorBox");
    box.hidden = false;
    box.textContent = msg;
  }
  function clearError() {
    const box = $("summaryErrorBox");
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

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(
        () => C.toast("摘要 JSON 已复制"),
        () => fallbackCopy(text)
      );
    }
    return Promise.resolve(fallbackCopy(text));
  }
  function fallbackCopy(text) {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); C.toast("摘要 JSON 已复制"); }
    catch (_) { C.toast("复制失败，请手动选择", "err"); }
    document.body.removeChild(ta);
  }

  function fileStem(name) {
    return String(name || "calibration").replace(/\.[^.]+$/, "").replace(/[^\w一-鿿-]+/g, "_").slice(0, 60) || "calibration";
  }

  // ------------------------------------------------------------- CSV ingest
  async function ingestText(text, fileName, isSample) {
    clearError();
    let parsed;
    try {
      parsed = C.parseCSV(text);
    } catch (e) {
      state.parsed = null;
      $("roleMapWrap").hidden = true;
      $("csvFileMeta").hidden = true;
      $("generateBtn").disabled = true;
      showError("CSV 解析失败：" + e.message);
      C.toast("CSV 解析失败", "err");
      return;
    }
    state.parsed = parsed;
    state.fileName = fileName;
    state.isSample = !!isSample;
    state.summary = null;

    const meta = $("csvFileMeta");
    meta.hidden = false;
    meta.innerHTML =
      `<div class="fm-row"><span class="fm-k">文件</span><span class="fm-v">${C.esc(fileName)}</span></div>` +
      `<div class="fm-row"><span class="fm-k">记录 / 列</span><span class="fm-v">${parsed.rows.length} 条 × ${parsed.headers.length} 列</span></div>` +
      `<div class="fm-row"><span class="fm-k">分隔符</span><span class="fm-v">${parsed.delimiter === "\t" ? "TAB" : C.esc(parsed.delimiter)}</span></div>` +
      (isSample ? `<div class="fm-row"><span class="fm-k">来源</span><span class="fm-v">内置确定性示例数据</span></div>` : "");

    renderRoleMap(parsed.headers);
    updatePlan();
    $("generateBtn").disabled = false;
    $("downloadBtn").disabled = true;
    $("summaryResult").hidden = true;
  }

  function renderRoleMap(headers) {
    const wrap = $("roleMapWrap");
    const body = $("roleMapBody");
    wrap.hidden = false;
    const roleOptions = [
      ["f0", "振动特征 1"], ["f1", "振动特征 2"], ["f2", "振动特征 3"], ["f3", "振动特征 4"],
      ["target", "实测烈度"], ["ignore", "— 不使用此列"],
    ];
    body.innerHTML = headers.map((h, i) => {
      // 默认：前 4 列依次为特征 1..4，第 5 列为实测烈度，其余列忽略。
      const def = i < C.N_RAW_FEATURES ? `f${i}` : (i === C.N_RAW_FEATURES ? "target" : "ignore");
      const opts = roleOptions.map(([v, label]) =>
        `<option value="${v}"${v === def ? " selected" : ""}>${label}</option>`).join("");
      return `<tr><td class="col-name" title="${C.esc(h)}">${C.esc(h)}</td>` +
        `<td><select class="control role-select" data-col="${C.esc(h)}" aria-label="列 ${C.esc(h)} 的用途">${opts}</select></td></tr>`;
    }).join("");
    body.querySelectorAll(".role-select").forEach((sel) => {
      sel.addEventListener("change", updatePlan);
    });
  }

  /** 读取角色选择，返回 {featureColumns:[4], targetColumn} 或抛出带中文消息的错误。 */
  function readRoleAssignment() {
    const selects = Array.from(document.querySelectorAll(".role-select"));
    const slotToCol = { f0: null, f1: null, f2: null, f3: null, target: null };
    for (const sel of selects) {
      const role = sel.value;
      if (role === "ignore") continue;
      const col = sel.dataset.col;
      if (slotToCol[role] !== null) {
        throw new Error(`角色「${sel.options[sel.selectedIndex].textContent}」被分配给了多列，请保证四项特征与实测烈度各占一列（多余列可选“不使用”）。`);
      }
      slotToCol[role] = col;
    }
    const missing = ["f0", "f1", "f2", "f3", "target"].filter((r) => !slotToCol[r]);
    if (missing.length) {
      throw new Error("请为全部 5 个角色（四项振动特征 + 实测烈度）各指定一列。");
    }
    return {
      featureColumns: [slotToCol.f0, slotToCol.f1, slotToCol.f2, slotToCol.f3],
      targetColumn: slotToCol.target,
    };
  }

  // ------------------------------------------------------------- plan hint
  function currentMaxGroups() {
    const v = Number($("maxGroupsInput").value);
    if (!Number.isInteger(v) || v < 1) {
      throw new Error("组数上限必须是 ≥ 1 的整数");
    }
    return v;
  }

  function updatePlan() {
    const box = $("planBox");
    if (!state.parsed) {
      box.className = "plan-box";
      box.textContent = "先选择 CSV，这里会显示实际分组与每组条数。";
      return;
    }
    const n = state.parsed.rows.length;
    let m;
    try { m = currentMaxGroups(); } catch (_) {
      box.className = "plan-box warn";
      box.textContent = "组数上限必须是 ≥ 1 的整数。";
      return;
    }
    let sizes;
    try { sizes = C.planGroupSizes(n, m); } catch (e) {
      box.className = "plan-box warn";
      box.textContent = e.message;
      return;
    }
    const clamped = m > Math.floor(n / C.MIN_GROUP_SIZE);
    box.className = "plan-box" + (clamped ? " warn" : "");
    box.innerHTML =
      `<div>共 <b>${n}</b> 条记录；上限 <b>${m}</b> → 实际分为 <b>${sizes.length}</b> 组` +
      `（每组 ${Math.min(...sizes)}–${Math.max(...sizes)} 条，均 ≥ 2）。</div>` +
      (clamped ? `<div style="margin-top:4px">上限超过每组至少 2 条允许的最大组数 ${Math.floor(n / 2)}，已收敛为 ${sizes.length} 组。</div>` : "") +
      `<div class="size-chips">${sizes.map((s, i) => `<span class="size-chip" title="G${String(i + 1).padStart(2, "0")}">${s}</span>`).join("")}</div>`;
  }

  // ------------------------------------------------------------- generate
  function onGenerate() {
    clearError();
    if (!state.parsed) { showError("请先选择或载入 CSV。"); return; }
    let roles; let m;
    try {
      roles = readRoleAssignment();
      m = currentMaxGroups();
    } catch (e) {
      showError(e.message);
      return;
    }
    let numeric;
    try {
      numeric = C.numericColumns(state.parsed, roles.featureColumns, roles.targetColumn);
    } catch (e) {
      showError("数值校验失败：" + e.message);
      C.toast("CSV 含非数值列", "err");
      return;
    }
    let summary;
    try {
      summary = C.buildSummary({
        columns: numeric.columns,
        featureColumns: numeric.featureColumns,
        targetColumn: numeric.targetColumn,
        maxGroups: m,
        source: {
          type: state.isSample ? "built-in-sample" : "browser-csv",
          filename: state.fileName,
          parsed_in: "browser",
          note: state.isSample ? "内置确定性常规工况示例数据" : "现场 CSV 原文仅在浏览器解析",
        },
      });
    } catch (e) {
      showError("摘要构建失败：" + e.message);
      return;
    }
    state.summary = summary;
    try {
      localStorage.setItem(C.STORAGE_KEY, JSON.stringify({ savedAt: new Date().toISOString(), summary }));
    } catch (_) { /* 隐私模式等场景下 localStorage 不可用不影响下载 */ }
    renderSummary(summary);
    $("downloadBtn").disabled = false;
    C.toast(`摘要已生成：${summary.groups.length} 个组，可下载或前往评测页`);
    $("summaryResult").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function renderSummary(s) {
    $("summaryWelcome").style.display = "none";
    $("summaryResult").hidden = false;
    $("matrixMeta").textContent =
      `共 ${s.n_records} 条记录 · ${s.groups.length} 组 · 摘要 id ${s.summary_id}`;

    const src = s.source || {};
    const chips = [
      `<span class="chip chip-ok">schema ${C.esc(s.schema)}</span>`,
      `<span class="chip">摘要 id：${C.esc(s.summary_id)}</span>`,
      `<span class="chip">来源：${C.esc(src.filename || src.type || "未知")}</span>`,
      `<span class="chip">生成时间：${C.fmtTime ? C.fmtTime(s.created_at) : C.esc((s.created_at || "").replace("T", " ").slice(0, 19))}</span>`,
      `<span class="chip">组数上限 ${s.grouping.max_groups_requested} → 实际 ${s.grouping.group_count}</span>`,
    ];
    $("summaryMetaBar").innerHTML = chips.join("");

    const cols = s.feature_columns.concat([s.target_column]);
    const headTop = ["<tr>", "<th rowspan=\"2\">组</th>", "<th rowspan=\"2\">条数</th>", "<th rowspan=\"2\">记录区间</th>"]
      .concat(cols.map((c) => {
        const isTarget = c === s.target_column;
        return `<th colspan="3" title="${C.esc(c)}">${C.esc(c)}${isTarget ? ' <span class="badge badge-warn" style="font-size:10px;padding:1px 7px">实测烈度</span>' : ""}</th>`;
      })).join("") + "</tr>";
    const headSub = "<tr>" + cols.map(() => "<th>min</th><th>max</th><th>mean</th>").join("") + "</tr>";

    const body = s.groups.map((g) => {
      const range = g.record_range ? `#${g.record_range[0]}–#${g.record_range[1]}` : "—";
      let tds = `<td class="group-col"><b>${g.group_id}</b></td><td>${g.size}</td><td class="muted">${range}</td>`;
      for (const c of cols) {
        const st = g.stats[c];
        tds += `<td>${C.fmt(st.min)}</td><td>${C.fmt(st.max)}</td><td>${C.fmt(st.mean)}</td>`;
      }
      return `<tr class="group-row">${tds}</tr>`;
    }).join("");
    $("summaryMatrix").innerHTML = `<thead>${headTop}${headSub}</thead><tbody>${body}</tbody>`;

    $("handoffNote").textContent =
      "摘要已暂存在本浏览器（localStorage）：在同一浏览器打开评测页可点「使用本浏览器生成的摘要」直接导入；" +
      "站点与评测岗位分离时，请下载 JSON 文件交接。";
  }

  function downloadCurrent() {
    if (!state.summary) { C.toast("请先生成摘要", "err"); return; }
    const s = state.summary;
    const stem = fileStem((s.source && s.source.filename) || state.fileName || "calibration");
    C.downloadJSON(`calibration-summary-${stem}-g${s.groups.length}.json`, s);
    C.toast("摘要 JSON 已下载（仅含组数与统计量）");
  }

  async function downloadSampleCsv() {
    try {
      const resp = await fetch("/api/calibration/sample-csv");
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const text = await resp.text();
      const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "vibration_normal_calibration.csv";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      C.toast("示例 CSV 已下载（48 条常规工况记录）");
    } catch (e) {
      C.toast("示例 CSV 下载失败：" + e.message, "err");
    }
  }

  async function loadSampleData() {
    try {
      const resp = await fetch("/api/calibration/sample-csv");
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const text = await resp.text();
      await ingestText(text, "vibration_normal_calibration.csv", true);
      C.toast("已载入示例数据：48 条常规工况记录");
    } catch (e) {
      showError("载入示例数据失败：" + e.message);
    }
  }

  // ------------------------------------------------------------- init
  function init() {
    const dz = $("csvDropzone");
    const fileInput = $("csvFile");
    dz.addEventListener("click", () => fileInput.click());
    dz.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput.click(); }
    });
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      try {
        const text = await readFileText(file);
        state.fileSize = file.size;
        await ingestText(text, file.name, false);
      } catch (e) {
        showError("读取文件失败：" + e.message);
      } finally {
        fileInput.value = "";
      }
    });
    ["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => {
      e.preventDefault(); dz.classList.add("dragover");
    }));
    ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => {
      e.preventDefault(); dz.classList.remove("dragover");
    }));
    dz.addEventListener("drop", async (e) => {
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!file) return;
      try {
        const text = await readFileText(file);
        await ingestText(text, file.name, false);
      } catch (err) {
        showError("读取拖入文件失败：" + err.message);
      }
    });

    $("maxGroupsInput").addEventListener("input", updatePlan);
    $("generateBtn").addEventListener("click", onGenerate);
    $("downloadBtn").addEventListener("click", downloadCurrent);
    $("downloadBtn2").addEventListener("click", downloadCurrent);
    $("copySummaryBtn").addEventListener("click", () => {
      if (state.summary) copyText(JSON.stringify(state.summary, null, 2));
    });
    $("sampleCsvBtn").addEventListener("click", downloadSampleCsv);
    $("sampleLoadBtn").addEventListener("click", loadSampleData);
    $("welcomeSampleBtn").addEventListener("click", loadSampleData);

    updatePlan();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
