"""振动模型上线前 · 标定记录核查核心逻辑（纯 Python，无外部依赖）。

业务流程（与网页、API 语义一致）：

1. 现场端在**浏览器内**读取 CSV：恰好四项原振动特征 + 一列实测烈度，
   原始明细不上传服务器。填写“组数上限” ``max_groups`` 后，按记录原顺序
   连续、均衡地把全部记录切成 ``G = min(max_groups, floor(n/2))`` 组，
   每组至少 2 条；下载的摘要只含每组条数与各列 ``min / max / mean``。
2. 评测端导入摘要（导入前必须通过 :func:`validate_summary` 校验，
   校验通过才允许替换当前摘要），选择一次**常规工况的成功训练**得到的
   含截距线性模型 ``y_hat = intercept + Σ coef_j · x_j``，填写绝对误差
   上限 ``L``。误差定义为 ``e = y_hat(含截距) - y_实测``。
3. 每组由各列极值推导保守误差区间：

   * 预测值在特征盒 ``∏[min_j, max_j]`` 上的区间按系数符号取端点；
   * 实测烈度区间为 ``[y_min, y_max]``；
   * 因而误差区间 ``[e_lo, e_hi] =
     [pred_lo - y_max, pred_hi - y_min]``。

   判定三分支（优先级从高到低）：

   * 任一组 ``|平均误差| > L`` → ``batch_out_of_tolerance``（**整批超差**）；
   * 否则若存在组的极值误差区间不完全落在 ``[-L, L]`` 内 →
     ``needs_subdivision``（列出越界组，供站点提高组数上限细分后重报）；
   * 否则 → ``pass``（全部通过）。

平均误差可由各列均值精确得到：
``ē_g = intercept + Σ coef_j · mean_{g,j} - mean_{g,y}``
（线性模型下组内平均误差等于逐行误差的平均）。
"""

from __future__ import annotations

import csv
import hashlib
import io
import math
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

CALIBRATION_SUMMARY_SCHEMA = "vibration-calibration-summary/v1"
CALIBRATION_EVALUATION_SCHEMA = "vibration-calibration-evaluation/v1"

N_RAW_FEATURES = 4
MIN_GROUP_SIZE = 2
DEFAULT_FEATURE_NAMES = [
    "rms_velocity_mms",
    "peak_accel_ms2",
    "crest_factor",
    "dominant_freq_100hz",
]
DEFAULT_TARGET_NAME = "vibration_level"

# 边界比较容差（吸收浮点舍入），相对尺度 + 绝对下限。
_EPS_REL = 1e-9
_EPS_ABS = 1e-12


class SummaryValidationError(ValueError):
    """摘要校验失败；``errors`` 为全部可读问题（不短路，便于前端一次性展示）。"""

    def __init__(self, errors: list[str]):
        self.errors = errors
        super().__init__("摘要校验失败：" + "；".join(errors))


# --------------------------------------------------------------------------- #
# 基础数值工具
# --------------------------------------------------------------------------- #

def is_finite_number(v: Any) -> bool:
    """是否为真正的有限数值（排除 bool、字符串、None、NaN/Inf）。"""
    if isinstance(v, bool):
        return False
    if not isinstance(v, (int, float)):
        return False
    return math.isfinite(float(v))


def _tol(*values: float) -> float:
    scale = max([1.0, *(abs(float(v)) for v in values if is_finite_number(v))])
    return _EPS_ABS + _EPS_REL * scale


def column_stats(values: list[float]) -> dict[str, float | int]:
    """返回一列数值的 count/min/max/mean（顺序求和，与前端 JS 一致）。"""
    n = len(values)
    if n == 0:
        raise ValueError("空列无法计算统计量")
    lo = min(values)
    hi = max(values)
    mean = sum(values) / n
    return {"count": n, "min": float(lo), "max": float(hi), "mean": float(mean)}


# --------------------------------------------------------------------------- #
# CSV 解析（Python 侧用于内置示例；现场 CSV 的正式解析在浏览器完成）
# --------------------------------------------------------------------------- #

def detect_delimiter(text: str) -> str:
    """在表头行上猜测分隔符（逗号/分号/制表符），默认逗号。"""
    first_line = ""
    for line in text.splitlines():
        if line.strip():
            first_line = line
            break
    candidates = [",", ";", "\t", "|"]
    counts = {d: first_line.count(d) for d in candidates}
    best = max(candidates, key=lambda d: counts[d])
    return best if counts[best] > 0 else ","


def parse_csv_text(text: str, delimiter: str | None = None) -> tuple[list[str], list[dict[str, str]]]:
    """解析 CSV 文本为 ``(headers, rows)``；保留原始字符串，数值转换由调用方做。

    支持 BOM、CRLF、引号包裹与引号内逗号/换行。空行跳过。
    """
    if text is None:
        raise ValueError("CSV 内容为空")
    if text.startswith("﻿"):
        text = text[1:]
    if delimiter is None:
        delimiter = detect_delimiter(text)
    reader = csv.reader(io.StringIO(text), delimiter=delimiter)
    raw_rows = [row for row in reader if any(cell.strip() for cell in row)]
    if not raw_rows:
        raise ValueError("CSV 没有任何数据行")
    headers = [h.strip() for h in raw_rows[0]]
    if len(headers) < 2 or any(not h for h in headers):
        raise ValueError("CSV 表头不能为空，且至少需要一列")
    rows: list[dict[str, str]] = []
    for line_no, raw in enumerate(raw_rows[1:], start=2):
        if len(raw) != len(headers):
            raise ValueError(
                f"CSV 第 {line_no} 行有 {len(raw)} 个字段，与表头 {len(headers)} 列不一致"
            )
        rows.append({headers[i]: raw[i].strip() for i in range(len(headers))})
    if not rows:
        raise ValueError("CSV 只有表头，没有记录")
    return headers, rows


def numeric_columns_from_csv(
    text: str,
    feature_columns: list[str] | None = None,
    target_column: str | None = None,
) -> tuple[list[str], str, dict[str, list[float]], int]:
    """把 CSV 解析并转为数值列。

    默认前 4 列为四项振动特征、最后一列为实测烈度；也可显式指定角色列名。
    返回 ``(feature_columns, target_column, columns_data, n_records)``。
    """
    headers, rows = parse_csv_text(text)
    if feature_columns is None or target_column is None:
        if len(headers) != N_RAW_FEATURES + 1:
            raise ValueError(
                f"CSV 应有 {N_RAW_FEATURES + 1} 列（四项原振动特征 + 实测烈度），"
                f"实际 {len(headers)} 列：{headers}"
            )
        feature_columns = headers[:N_RAW_FEATURES]
        target_column = headers[N_RAW_FEATURES]
    role_cols = list(feature_columns) + [target_column]
    missing = [c for c in role_cols if c not in headers]
    if missing:
        raise ValueError(f"CSV 缺少指定列：{missing}；表头为 {headers}")

    columns: dict[str, list[float]] = {}
    for col in role_cols:
        vals: list[float] = []
        for i, row in enumerate(rows, start=2):
            raw = row[col]
            try:
                v = float(raw)
            except (TypeError, ValueError) as exc:
                raise ValueError(f"列「{col}」第 {i} 行不是数值：{raw!r}") from exc
            if not math.isfinite(v):
                raise ValueError(f"列「{col}」第 {i} 行不是有限数值：{raw!r}")
            vals.append(v)
        columns[col] = vals
    n = len(rows)
    if n < MIN_GROUP_SIZE:
        raise ValueError(f"记录数至少为 {MIN_GROUP_SIZE}（每组至少 2 条），实际 {n} 条")
    return list(feature_columns), target_column, columns, n


# --------------------------------------------------------------------------- #
# 分组与摘要构建
# --------------------------------------------------------------------------- #

def plan_group_sizes(n_records: int, max_groups: int) -> list[int]:
    """按“组数上限”把 ``n`` 条记录连续、均衡切分，每组至少 2 条。

    实际组数 ``G = min(max_groups, n // 2)``（上限语义：只少不多；
    当上限大到无法保证每组 2 条时收敛到最大可行组数）。
    组大小相差不超过 1，较大的组排在前面，严格保持 CSV 原顺序。
    """
    if not isinstance(max_groups, int) or isinstance(max_groups, bool):
        raise ValueError("组数上限必须是整数")
    if max_groups < 1:
        raise ValueError("组数上限必须 ≥ 1")
    if not isinstance(n_records, int) or isinstance(n_records, bool) or n_records < MIN_GROUP_SIZE:
        raise ValueError(f"记录数至少为 {MIN_GROUP_SIZE}，才能保证每组至少 2 条")
    g = min(max_groups, n_records // MIN_GROUP_SIZE)
    base, rem = divmod(n_records, g)
    return [base + (1 if i < rem else 0) for i in range(g)]


def make_summary_id(payload: dict[str, Any]) -> str:
    """由摘要内容生成短 id（同内容同 id，便于核查结果引用）。"""
    canon = repr(sorted(payload.get("groups", []), key=lambda g: g.get("index", 0))).encode("utf-8")
    digest = hashlib.sha1(canon).hexdigest()[:12]
    return f"sum-{digest}"


def build_summary(
    columns: dict[str, list[float]],
    feature_columns: list[str],
    target_column: str,
    max_groups: int,
    *,
    source: dict[str, Any] | None = None,
    created_at: str | None = None,
    summary_id: str | None = None,
) -> dict[str, Any]:
    """构建只含“组条数 + 各列极值/均值”的摘要对象（绝不含原始明细行）。"""
    role_cols = list(feature_columns) + [target_column]
    n_records = len(columns[target_column])
    for col in role_cols:
        if len(columns[col]) != n_records:
            raise ValueError(f"列「{col}」长度与目标列不一致")

    sizes = plan_group_sizes(n_records, max_groups)
    groups: list[dict[str, Any]] = []
    cursor = 0
    for idx, size in enumerate(sizes):
        start = cursor
        end = cursor + size  # 半开区间
        stats: dict[str, dict[str, float]] = {}
        for col in role_cols:
            seg = columns[col][start:end]
            st = column_stats(seg)
            stats[col] = {"min": st["min"], "max": st["max"], "mean": st["mean"]}
        groups.append(
            {
                "group_id": f"G{idx + 1:02d}",
                "index": idx,
                "size": size,
                "record_range": [start + 1, end],  # 1 基闭区间，仅用于页面定位
                "stats": stats,
            }
        )
        cursor = end

    summary: dict[str, Any] = {
        "schema": CALIBRATION_SUMMARY_SCHEMA,
        "summary_id": summary_id or "",
        "created_at": created_at or datetime.now(timezone.utc).isoformat(),
        "generator": {"app": "vibration-calibration-platform", "mode": "browser-csv-summary"},
        "source": source or {"type": "unknown"},
        "feature_columns": list(feature_columns),
        "target_column": target_column,
        "columns": [
            {"name": c, "role": "feature" if c in feature_columns else "target", "order": i}
            for i, c in enumerate(role_cols)
        ],
        "n_records": n_records,
        "n_columns": len(role_cols),
        "grouping": {
            "max_groups_requested": max_groups,
            "group_count": len(groups),
            "min_group_size": MIN_GROUP_SIZE,
            "strategy": "contiguous-balanced-in-original-order",
            "sizes": sizes,
            "clamped_to_min_size": max_groups > n_records // MIN_GROUP_SIZE,
        },
        "groups": groups,
    }
    if not summary["summary_id"]:
        summary["summary_id"] = make_summary_id(summary)
    # 构建后立即自校验，保证产出的摘要一定合法。
    validate_summary(summary)
    return summary


# --------------------------------------------------------------------------- #
# 摘要校验 / 规范化（导入时“通过校验才替换”）
# --------------------------------------------------------------------------- #

def _as_number_stat(node: Any, path: str, errors: list[str]) -> dict[str, float] | None:
    if not isinstance(node, dict):
        errors.append(f"{path} 应为包含 min/max/mean 的对象")
        return None
    out: dict[str, float] = {}
    for key in ("min", "max", "mean"):
        if key not in node:
            errors.append(f"{path} 缺少 {key}")
            continue
        v = node[key]
        if not is_finite_number(v):
            errors.append(f"{path}.{key} 必须是有限数值，实际为 {v!r}")
        else:
            out[key] = float(v)
    if len(out) == 3:
        t = _tol(out["min"], out["max"], out["mean"])
        if out["min"] > out["max"] + t:
            errors.append(f"{path} 的 min({out['min']}) > max({out['max']})")
        if out["mean"] < out["min"] - t or out["mean"] > out["max"] + t:
            errors.append(
                f"{path} 的 mean({out['mean']}) 不在 [min({out['min']}), max({out['max']})] 内"
            )
    return out if len(out) == 3 else None


def _pick_role_columns(obj: dict[str, Any], errors: list[str]) -> tuple[list[str], str] | None:
    """从多种可能的摘要写法中识别 4 个特征列与 1 个目标列。"""
    feat = obj.get("feature_columns") or obj.get("features") or obj.get("featureNames")
    target = obj.get("target_column") or obj.get("target") or obj.get("target_name") or obj.get("y_column")

    # 优先使用显式 columns 元数据（role 标注）。
    cols_meta = obj.get("columns")
    if isinstance(cols_meta, list) and cols_meta and all(isinstance(c, dict) and "name" in c for c in cols_meta):
        feat_meta = [c["name"] for c in cols_meta if c.get("role") == "feature"]
        tgt_meta = [c["name"] for c in cols_meta if c.get("role") == "target"]
        if len(feat_meta) == N_RAW_FEATURES and len(tgt_meta) == 1:
            return feat_meta, tgt_meta[0]

    if isinstance(feat, list) and isinstance(target, str):
        feat = [str(c) for c in feat]
        if len(feat) == N_RAW_FEATURES and target:
            return feat, target
        errors.append(f"特征列应为 {N_RAW_FEATURES} 列，实际 {len(feat)}；目标列「{target}」")
        return None

    # 退化：从第一组统计键推断 5 列，最后一列（或名为 y/target/level/烈度 的列）作目标。
    groups = obj.get("groups")
    if isinstance(groups, list) and groups and isinstance(groups[0], dict):
        stats0 = groups[0].get("stats") or groups[0].get("columns") or groups[0].get("column_stats")
        if isinstance(stats0, dict) and len(stats0) == N_RAW_FEATURES + 1:
            keys = list(stats0.keys())
            target_idx = next(
                (i for i, k in enumerate(keys)
                 if any(tok in str(k).lower() for tok in ("target", "level", "y", "intensity", "烈度"))),
                N_RAW_FEATURES,
            )
            target_col = keys[target_idx]
            feat_cols = [k for i, k in enumerate(keys) if i != target_idx]
            return feat_cols, target_col

    errors.append("摘要缺少 feature_columns（4 列）/ target_column（1 列）角色声明")
    return None


def validate_summary(obj: Any) -> dict[str, Any]:
    """校验摘要并返回规范化的标准摘要；不合法抛 :class:`SummaryValidationError`。

    规范化会统一组大小键（size/count）与统计容器键（stats/columns），
    便于评测端与前端使用同一套字段。
    """
    if not isinstance(obj, dict):
        raise SummaryValidationError(["摘要根节点必须是 JSON 对象"])
    errors: list[str] = []

    groups_raw = obj.get("groups")
    if not isinstance(groups_raw, list) or not groups_raw:
        raise SummaryValidationError(["摘要必须包含非空 groups 数组"])

    roles = _pick_role_columns(obj, errors)
    if roles is None:
        # 角色都无法识别时，后续检查无意义。
        raise SummaryValidationError(errors or ["无法识别摘要的列角色"])
    feature_columns, target_column = roles
    role_cols = list(feature_columns) + [target_column]

    canon_groups: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    total_size = 0
    for i, g in enumerate(groups_raw):
        path = f"groups[{i}]"
        if not isinstance(g, dict):
            errors.append(f"{path} 必须是对象")
            continue
        size = g.get("size", g.get("count", g.get("n", g.get("record_count"))))
        if isinstance(size, bool) or not isinstance(size, int):
            errors.append(f"{path}.size 必须是整数（每组条数），实际 {size!r}")
        elif size < MIN_GROUP_SIZE:
            errors.append(f"{path}.size={size} 小于 {MIN_GROUP_SIZE}（每组至少 2 条）")
        else:
            total_size += size

        gid = g.get("group_id") or g.get("id") or f"G{i + 1:02d}"
        if not isinstance(gid, str):
            gid = str(gid)
        if gid in seen_ids:
            errors.append(f"{path} group_id 重复：{gid}")
        seen_ids.add(gid)

        stats_container = g.get("stats", g.get("columns", g.get("column_stats")))
        if not isinstance(stats_container, dict):
            errors.append(f"{path}.stats 必须是各列 min/max/mean 的对象")
            continue
        canon_stats: dict[str, dict[str, float]] = {}
        for col in role_cols:
            if col not in stats_container:
                errors.append(f"{path}.stats 缺少列「{col}」")
                continue
            st = _as_number_stat(stats_container[col], f"{path}.stats.{col}", errors)
            if st is not None:
                canon_stats[col] = st
        canon_groups.append(
            {
                "group_id": gid,
                "index": i,
                "size": size if isinstance(size, int) and not isinstance(size, bool) else None,
                "record_range": g.get("record_range"),
                "stats": canon_stats,
            }
        )

    n_records = obj.get("n_records")
    if is_finite_number(n_records):
        if int(n_records) != total_size:
            errors.append(
                f"n_records={int(n_records)} 与各组条数之和 {total_size} 不一致"
            )
    elif n_records is not None:
        errors.append(f"n_records 必须是整数，实际 {n_records!r}")

    schema = obj.get("schema")
    if schema is not None and schema != CALIBRATION_SUMMARY_SCHEMA:
        # 不拒绝其它 schema 字符串（宽容导入），但记录为提示性错误？——按“通过校验”
        # 的严格语义，未知 schema 仍允许，只要结构合法；此处不加入 errors。
        pass

    if errors:
        raise SummaryValidationError(errors)

    return {
        "schema": CALIBRATION_SUMMARY_SCHEMA,
        "summary_id": str(obj.get("summary_id") or make_summary_id({"groups": canon_groups})),
        "created_at": obj.get("created_at"),
        "source": obj.get("source") if isinstance(obj.get("source"), dict) else {"type": "imported-json"},
        "feature_columns": feature_columns,
        "target_column": target_column,
        "n_records": total_size,
        "grouping": obj.get("grouping") if isinstance(obj.get("grouping"), dict) else {},
        "groups": canon_groups,
    }


# --------------------------------------------------------------------------- #
# 模型规范化
# --------------------------------------------------------------------------- #

@dataclass
class ModelSpec:
    feature_names: list[str]
    coefficients: list[float]
    intercept: float
    model_id: str | None = None
    label: str | None = None
    dataset_key: str | None = None
    trained_at: str | None = None
    config: dict[str, Any] = field(default_factory=dict)
    extra: dict[str, Any] = field(default_factory=dict)


def _finite_float_list(v: Any, name: str) -> list[float]:
    if not isinstance(v, list) or not v:
        raise ValueError(f"{name} 必须是非空数值数组")
    out: list[float] = []
    for i, x in enumerate(v):
        if not is_finite_number(x):
            raise ValueError(f"{name}[{i}] 必须是有限数值，实际 {x!r}")
        out.append(float(x))
    return out


def coerce_model(model: dict[str, Any]) -> ModelSpec:
    """把前端/API 传入的模型描述规范化为含截距线性模型。

    支持三种写法：

    * ``{coefficients:[4], intercept:b, feature_names:[...4]}``（评测页主路径，
      由训练报告 ``final_state.weights`` 拆分 bias 列得到）；
    * ``{weights:[c0,c1,c2,c3,b]}``（训练报告权重原样，末位为 bias）；
    * ``{weights:[c0..c3], intercept:b}`` 或显式 ``bias_index``。
    """
    if not isinstance(model, dict):
        raise ValueError("model 必须是对象")

    names = model.get("feature_names")
    if names is not None:
        if not isinstance(names, list) or any(not isinstance(n, str) for n in names):
            raise ValueError("model.feature_names 必须是字符串数组")
        names = list(names)

    coefficients = model.get("coefficients")
    intercept = model.get("intercept")

    if coefficients is not None:
        coef = _finite_float_list(coefficients, "model.coefficients")
        if not is_finite_number(intercept):
            raise ValueError("含截距模型必须提供 model.intercept（不能省略）")
        b = float(intercept)
        if names is None:
            names = DEFAULT_FEATURE_NAMES[: len(coef)]
        if len(names) != len(coef):
            raise ValueError(
                f"feature_names 长度({len(names)})与 coefficients 长度({len(coef)})不一致"
            )
    elif model.get("weights") is not None:
        w = _finite_float_list(model["weights"], "model.weights")
        bias_index = model.get("bias_index")
        if bias_index is not None:
            if isinstance(bias_index, bool) or not isinstance(bias_index, int):
                raise ValueError("model.bias_index 必须是整数")
            if not (0 <= bias_index < len(w)):
                raise ValueError(f"bias_index={bias_index} 超出 weights 范围 0..{len(w) - 1}")
            b = w[bias_index]
            coef = [v for i, v in enumerate(w) if i != bias_index]
            if names is None:
                names = [f"feature_{i + 1}" for i in range(len(coef))]
            elif len(names) == len(w):
                # 训练报告的特征名含 bias：按同一索引剔除。
                names = [n for i, n in enumerate(names) if i != bias_index]
        elif len(w) == N_RAW_FEATURES + 1:
            # 与 app.samples 的 [四项原特征..., bias] 顺序一致。
            b = w[-1]
            coef = w[:N_RAW_FEATURES]
            if names is None:
                names = list(DEFAULT_FEATURE_NAMES)
            elif len(names) == N_RAW_FEATURES + 1:
                names = [n for n in names if n != "bias"]
        elif len(w) == N_RAW_FEATURES:
            coef = w
            if not is_finite_number(intercept):
                raise ValueError("4 个权重对应四项特征时，必须另给 model.intercept")
            b = float(intercept)
            if names is None:
                names = list(DEFAULT_FEATURE_NAMES)
        else:
            raise ValueError(
                f"无法从 weights（长度 {len(w)}）识别截距：支持长度 5（4 特征+bias，"
                "末位为截距）、长度 4（需另给 intercept）或配合 bias_index"
            )
        if len(names) != len(coef):
            raise ValueError("feature_names 与拆分后的 coefficients 长度不一致")
    else:
        raise ValueError("model 必须提供 coefficients+intercept 或 weights")

    if len(coef) != N_RAW_FEATURES:
        raise ValueError(f"标定核查固定为 {N_RAW_FEATURES} 项原振动特征，实际系数 {len(coef)} 个")
    if len(set(names)) != len(names):
        raise ValueError("model.feature_names 存在重名")

    return ModelSpec(
        feature_names=names,
        coefficients=coef,
        intercept=b,
        model_id=model.get("model_id") if isinstance(model.get("model_id"), str) else None,
        label=model.get("label") if isinstance(model.get("label"), str) else None,
        dataset_key=model.get("dataset_key") if isinstance(model.get("dataset_key"), str) else None,
        trained_at=model.get("trained_at") if isinstance(model.get("trained_at"), str) else None,
        config=model.get("config") if isinstance(model.get("config"), dict) else {},
        extra={k: v for k, v in model.items() if k not in {
            "feature_names", "coefficients", "intercept", "weights", "bias_index",
            "model_id", "label", "dataset_key", "trained_at", "config",
        }},
    )


# --------------------------------------------------------------------------- #
# 列名映射
# --------------------------------------------------------------------------- #

def _norm_name(s: str) -> str:
    return "".join(ch.lower() for ch in str(s) if ch.isalnum() or "一" <= ch <= "鿿")


def resolve_column_map(
    spec: ModelSpec,
    summary: dict[str, Any],
    explicit: dict[str, str] | None = None,
) -> tuple[list[str], str]:
    """把模型的 4 个特征名映射到摘要中的实际统计列名，返回每特征对应的摘要列。"""
    feat_cols = list(summary["feature_columns"])
    target = summary["target_column"]
    all_cols = feat_cols + [target]
    stats_keys = set(summary["groups"][0]["stats"].keys()) if summary["groups"] else set()

    explicit = explicit or {}
    mapping: list[str] = []
    match_by: list[str] = []
    norm_feat = {_norm_name(c): c for c in feat_cols}

    for j, mf in enumerate(spec.feature_names):
        chosen: str | None = None
        how = "name"
        if mf in explicit:
            chosen = explicit[mf]
            how = "mapping"
        elif mf in feat_cols:
            chosen = mf
        elif _norm_name(mf) in norm_feat:
            chosen = norm_feat[_norm_name(mf)]
            how = "name-normalized"
        elif len(feat_cols) == len(spec.feature_names):
            chosen = feat_cols[j]
            how = "order"
        if chosen is None:
            raise ValueError(
                f"模型特征「{mf}」无法在摘要特征列 {feat_cols} 中找到对应列，"
                "请在评测页确认列映射"
            )
        if chosen not in all_cols:
            raise ValueError(f"列映射目标「{chosen}」不在摘要列 {all_cols} 中")
        if chosen not in stats_keys:
            raise ValueError(f"摘要各组统计中缺少列「{chosen}」")
        mapping.append(chosen)
        match_by.append(how)

    if target not in stats_keys:
        raise ValueError(f"摘要各组统计中缺少实测烈度列「{target}」")
    return mapping, "name" if all(h == "name" for h in match_by) else (
        "order" if all(h == "order" for h in match_by) else "mixed"
    )


# --------------------------------------------------------------------------- #
# 核查判定
# --------------------------------------------------------------------------- #

VERDICT_PASS = "pass"
VERDICT_NEEDS_SUBDIVISION = "needs_subdivision"
VERDICT_BATCH_REJECTED = "batch_out_of_tolerance"

VERDICT_LABELS = {
    VERDICT_PASS: "核查通过",
    VERDICT_NEEDS_SUBDIVISION: "需细分后重报",
    VERDICT_BATCH_REJECTED: "整批超差",
}


def _within_signed(value: float, limit: float) -> bool:
    return abs(value) <= limit + _tol(limit, value)


def evaluate_summary(
    summary_obj: dict[str, Any],
    model_obj: dict[str, Any] | ModelSpec,
    limit: float,
    column_map: dict[str, str] | None = None,
) -> dict[str, Any]:
    """执行三分支核查，返回完整、可直接渲染/归档的报告。"""
    if not is_finite_number(limit) or float(limit) <= 0:
        raise ValueError("绝对误差上限必须是 > 0 的有限数值")
    limit = float(limit)

    summary = validate_summary(summary_obj)
    spec = model_obj if isinstance(model_obj, ModelSpec) else coerce_model(model_obj)
    mapped_cols, match_by = resolve_column_map(spec, summary, column_map)

    group_reports: list[dict[str, Any]] = []
    mean_breach: list[dict[str, Any]] = []
    interval_breach: list[dict[str, Any]] = []

    for g in summary["groups"]:
        stats = g["stats"]
        intercept = spec.intercept

        pred_lo = intercept
        pred_hi = intercept
        mean_pred = intercept
        contributions: list[dict[str, Any]] = []
        for j, mf in enumerate(spec.feature_names):
            col = mapped_cols[j]
            st = stats[col]
            c = spec.coefficients[j]
            mn, mx, mean = st["min"], st["max"], st["mean"]
            if c >= 0:
                pred_lo += c * mn
                pred_hi += c * mx
            else:
                pred_lo += c * mx
                pred_hi += c * mn
            mean_pred += c * mean
            contributions.append(
                {"model_feature": mf, "summary_column": col, "coefficient": c,
                 "min": mn, "max": mx, "mean": mean}
            )

        yst = stats[summary["target_column"]]
        y_min, y_max, y_mean = yst["min"], yst["max"], yst["mean"]

        # e = y_hat - y；区间端点由预测区间与实测区间的极值组合得到。
        e_lo = pred_lo - y_max
        e_hi = pred_hi - y_min
        mean_error = mean_pred - y_mean
        abs_mean_error = abs(mean_error)

        mean_within = _within_signed(mean_error, limit)
        lower_within = e_lo >= -limit - _tol(limit, e_lo)
        upper_within = e_hi <= limit + _tol(limit, e_hi)
        interval_within = lower_within and upper_within

        breaches: list[str] = []
        if not mean_within:
            breaches.append("mean_abs")
        if not lower_within:
            breaches.append("interval_lower")
        if not upper_within:
            breaches.append("interval_upper")

        rec = {
            "group_id": g["group_id"],
            "index": g["index"],
            "size": g["size"],
            "record_range": g.get("record_range"),
            "mean_prediction": float(mean_pred),
            "mean_measured": float(y_mean),
            "mean_error": float(mean_error),
            "abs_mean_error": float(abs_mean_error),
            "mean_within_limit": bool(mean_within),
            "prediction_interval": [float(pred_lo), float(pred_hi)],
            "measured_interval": [float(y_min), float(y_max)],
            "error_interval": [float(e_lo), float(e_hi)],
            "interval_within_limit": bool(interval_within),
            "lower_bound_within": bool(lower_within),
            "upper_bound_within": bool(upper_within),
            "max_abs_interval_end": float(max(abs(e_lo), abs(e_hi))),
            "breaches": breaches,
            "contributions": contributions,
        }
        group_reports.append(rec)

        if not mean_within:
            mean_breach.append({
                "group_id": g["group_id"], "index": g["index"], "size": g["size"],
                "mean_error": rec["mean_error"], "abs_mean_error": rec["abs_mean_error"],
                "limit": limit,
            })
        if not interval_within:
            interval_breach.append({
                "group_id": g["group_id"], "index": g["index"], "size": g["size"],
                "error_interval": [e_lo, e_hi],
                "max_abs_interval_end": rec["max_abs_interval_end"],
                "reasons": [b for b in breaches if b.startswith("interval")],
                "limit": limit,
            })

    # 优先级：平均误差超限 → 整批超差；否则区间越界 → 细分重报；否则通过。
    if mean_breach:
        verdict = VERDICT_BATCH_REJECTED
    elif interval_breach:
        verdict = VERDICT_NEEDS_SUBDIVISION
    else:
        verdict = VERDICT_PASS

    column_map_resolved = {
        spec.feature_names[j]: mapped_cols[j] for j in range(len(spec.feature_names))
    }
    report = {
        "app": "vibration-calibration-platform",
        "schema": CALIBRATION_EVALUATION_SCHEMA,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "verdict": verdict,
        "verdict_label": VERDICT_LABELS[verdict],
        "passed": verdict == VERDICT_PASS,
        "limit": limit,
        "error_definition": "e = y_hat(含截距) - y_实测；平均误差由各组均值线性计算，"
                            "误差区间由各列 min/max 按系数符号组合推导",
        "summary_ref": {
            "schema": summary.get("schema"),
            "summary_id": summary["summary_id"],
            "created_at": summary.get("created_at"),
            "source": summary.get("source"),
            "n_records": summary["n_records"],
            "group_count": len(summary["groups"]),
            "feature_columns": summary["feature_columns"],
            "target_column": summary["target_column"],
            "grouping": summary.get("grouping", {}),
        },
        "model_ref": {
            "model_id": spec.model_id,
            "label": spec.label,
            "dataset_key": spec.dataset_key,
            "trained_at": spec.trained_at,
            "config": spec.config,
            "feature_names": spec.feature_names,
            "coefficients": spec.coefficients,
            "intercept": spec.intercept,
            "column_map": column_map_resolved,
            "column_match": match_by,
        },
        "counts": {
            "groups": len(group_reports),
            "mean_breach_groups": len(mean_breach),
            "interval_breach_groups": len(interval_breach),
        },
        "mean_breach_groups": mean_breach,
        "out_of_bound_groups": interval_breach,
        "groups": group_reports,
        "decision_rule": {
            "pass": "所有组的极值误差区间均包含于 [-L, L] 且所有组 |平均误差| ≤ L",
            "batch_out_of_tolerance": "任一组 |平均误差| > L，整批判超差",
            "needs_subdivision": "所有组 |平均误差| ≤ L，但存在极值误差区间越界的组，"
                                 "列出越界组供站点提高组数上限细分后重报",
        },
    }
    return report


# --------------------------------------------------------------------------- #
# 内置示例（来自 app.samples 的确定性常规工况数据；仅用于页面示例与自测）
# --------------------------------------------------------------------------- #

def build_sample_csv_text() -> str:
    """用内置常规工况数据集生成与现场同构的 5 列示例 CSV（.17g 保证往返一致）。"""
    from .samples import get_dataset  # 延迟导入避免循环

    ds = get_dataset("vibration_normal")
    raw_names = [n for n in ds.feature_names if n != "bias"]
    header = raw_names + [ds.target_name]
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(header)
    bias_idx = ds.feature_names.index("bias")
    raw_idx = [ds.feature_names.index(n) for n in raw_names]
    for i in range(ds.n_samples):
        row = [format(float(ds.X[i, j]), ".17g") for j in raw_idx]
        row.append(format(float(ds.y[i]), ".17g"))
        writer.writerow(row)
    return buf.getvalue()


def build_sample_summary(max_groups: int = 8) -> dict[str, Any]:
    """从示例 CSV 文本解析后构建示例摘要（与浏览器走同一套解析/分组规则）。"""
    csv_text = build_sample_csv_text()
    feature_columns, target_column, columns, n = numeric_columns_from_csv(csv_text)
    source = {
        "type": "built-in-sample",
        "filename": "vibration_normal_calibration.csv",
        "note": "由内置确定性常规工况数据集生成的示例 CSV，非现场原始明细",
    }
    return build_summary(
        columns,
        feature_columns,
        target_column,
        max_groups,
        source=source,
        created_at=datetime(2026, 12, 7, tzinfo=timezone.utc).isoformat(),
        summary_id="sum-sample-vibration-normal",
    )
