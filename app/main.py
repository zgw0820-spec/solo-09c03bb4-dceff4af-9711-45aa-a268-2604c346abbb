"""FastAPI 网页服务：设备振动模型平台。

包含两套网页入口（均可在浏览器操作）：

* ``/`` —— float16 梯度溢出复现台（训练过程调查、最小组合重放）；
* ``/summary`` —— 标定摘要生成入口（现场端：浏览器内读 CSV → 分组 → 下载摘要）；
* ``/evaluate`` —— 标定误差评测入口（评测端：导入摘要 → 选常规工况成功训练
  得到的含截距模型 → 填绝对误差上限 → 三分支核查判定）。

启动（本地）：
    python3 -m uvicorn app.main:app --host 0.0.0.0 --port 8000
或使用 Docker Compose：
    docker compose up --build
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import calibration as calib
from .engine import MAX_BATCH_SIZE, dataset_overview, run_replay, run_training
from .samples import get_dataset, list_datasets

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "static"

app = FastAPI(
    title="设备振动模型平台 · 标定核查 + float16 溢出复现",
    version="2.0.0",
    description=(
        "振动模型上线前的标定记录核查工作台：现场端在浏览器内读取四项原振动特征与"
        "实测烈度 CSV，按组数上限分组并下载仅含条数/极值/均值的摘要；评测端导入摘要、"
        "选择常规工况的一次成功训练（含截距线性模型）与绝对误差上限，按极值误差区间与"
        "组平均误差给出 通过 / 整批超差 / 需细分重报 三种结论。另保留 float16 梯度"
        "溢出复现与网页重放能力。"
    ),
)

app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


class TrainRequest(BaseModel):
    dataset_key: str = Field(..., description="内置样本集 key")
    batch_size: int = Field(8, ge=1, le=MAX_BATCH_SIZE, description="每批样本数，最多 8")
    learning_rate: float = Field(3e-5, gt=0.0, le=10.0)
    momentum: float = Field(0.9, ge=0.0, lt=1.0)
    initial_weights: list[float] | None = Field(
        None, description="可选初始权重（长度=特征数）；默认零初始化"
    )


class ReplayRequest(BaseModel):
    dataset_key: str
    sample_ids: list[int] = Field(
        ..., min_length=1, description="要重放的样本编号（1 基），服务端按升序恢复原相对顺序"
    )
    weights_before: list[float] = Field(..., description="失败批次的批前权重")
    momentum_before: list[float] | None = Field(None, description="失败批次的批前动量")


@app.get("/", include_in_schema=False)
def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/summary", include_in_schema=False)
def summary_page() -> FileResponse:
    """入口一：现场端 · 标定摘要生成（CSV 只在浏览器内读取）。"""
    return FileResponse(STATIC_DIR / "summary.html")


@app.get("/evaluate", include_in_schema=False)
def evaluate_page() -> FileResponse:
    """入口二：评测端 · 标定摘要导入与误差核查。"""
    return FileResponse(STATIC_DIR / "evaluate.html")


@app.get("/check", include_in_schema=False)
def check_alias() -> FileResponse:
    """评测入口别名。"""
    return FileResponse(STATIC_DIR / "evaluate.html")


@app.get("/calibration", include_in_schema=False)
def calibration_hub() -> RedirectResponse:
    return RedirectResponse(url="/summary", status_code=302)


@app.get("/calibration/summary", include_in_schema=False)
def calibration_summary_alias() -> FileResponse:
    return FileResponse(STATIC_DIR / "summary.html")


@app.get("/calibration/evaluate", include_in_schema=False)
def calibration_evaluate_alias() -> FileResponse:
    return FileResponse(STATIC_DIR / "evaluate.html")


@app.get("/api/health")
def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "service": "vibration-calibration-platform",
        "numpy": np.__version__,
        "max_batch_size": MAX_BATCH_SIZE,
        "accum_dtype": "float16",
        "fp16_max_finite": float(np.finfo(np.float16).max),
        "datasets": [ds.key for ds in list_datasets()],
        "calibration": {
            "summary_schema": calib.CALIBRATION_SUMMARY_SCHEMA,
            "evaluation_schema": calib.CALIBRATION_EVALUATION_SCHEMA,
            "entries": ["/summary", "/evaluate"],
            "raw_csv_upload": False,
            "note": "原始 CSV 仅在浏览器中解析；服务端只接收摘要 JSON 与模型参数",
        },
    }


@app.get("/api/datasets")
def api_datasets() -> dict[str, Any]:
    return {"datasets": [dataset_overview(ds) for ds in list_datasets()]}


@app.get("/api/datasets/{dataset_key}")
def api_dataset(dataset_key: str) -> dict[str, Any]:
    ds = get_dataset(dataset_key)
    if ds is None:
        raise HTTPException(status_code=404, detail=f"未知内置样本集: {dataset_key}")
    return dataset_overview(ds)


@app.post("/api/train")
def api_train(req: TrainRequest) -> dict[str, Any]:
    ds = get_dataset(req.dataset_key)
    if ds is None:
        raise HTTPException(status_code=404, detail=f"未知内置样本集: {req.dataset_key}")
    try:
        return run_training(
            ds,
            batch_size=req.batch_size,
            learning_rate=req.learning_rate,
            momentum=req.momentum,
            initial_weights=req.initial_weights,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/replay")
def api_replay(req: ReplayRequest) -> dict[str, Any]:
    ds = get_dataset(req.dataset_key)
    if ds is None:
        raise HTTPException(status_code=404, detail=f"未知内置样本集: {req.dataset_key}")
    try:
        return run_replay(
            ds,
            sample_ids=req.sample_ids,
            weights_before=req.weights_before,
            momentum_before=req.momentum_before,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# --------------------------------------------------------------------------- #
# 标定记录核查（摘要生成在浏览器完成；服务端提供示例、校验与核查计算）
# --------------------------------------------------------------------------- #

class ValidateSummaryRequest(BaseModel):
    summary: dict[str, Any] = Field(..., description="导入的标定摘要 JSON")


class CalibrationModelRequest(BaseModel):
    model_id: str | None = None
    label: str | None = None
    dataset_key: str | None = None
    trained_at: str | None = None
    config: dict[str, Any] | None = None
    feature_names: list[str] | None = None
    coefficients: list[float] | None = None
    intercept: float | None = None
    weights: list[float] | None = None
    bias_index: int | None = None


class EvaluateRequest(BaseModel):
    summary: dict[str, Any] = Field(..., description="通过校验的标定摘要 JSON")
    model: CalibrationModelRequest = Field(..., description="常规工况一次成功训练得到的含截距模型")
    limit: float = Field(..., gt=0, description="绝对误差上限 L（与实测烈度同单位）")
    column_map: dict[str, str] | None = Field(
        None, description="可选：模型特征名 -> 摘要列名 的显式映射"
    )


@app.get("/api/calibration/sample-csv")
def calibration_sample_csv() -> Response:
    """下载与现场同构的示例 CSV（内置确定性常规工况数据，非现场明细）。"""
    csv_text = calib.build_sample_csv_text()
    return Response(
        content=csv_text,
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition":
                'attachment; filename="vibration_normal_calibration.csv"'
        },
    )


@app.get("/api/calibration/sample-summary")
def calibration_sample_summary(max_groups: int = Query(8, ge=1, le=10000)) -> dict[str, Any]:
    """返回示例摘要（与汇总页用同一套解析/分组/统计规则生成）。"""
    try:
        return calib.build_sample_summary(max_groups=max_groups)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/calibration/validate-summary")
def calibration_validate_summary(req: ValidateSummaryRequest) -> dict[str, Any]:
    """校验导入摘要；通过则返回规范化摘要与元信息，否则 400 + 全部错误。"""
    try:
        canon = calib.validate_summary(req.summary)
    except calib.SummaryValidationError as exc:
        raise HTTPException(status_code=400, detail=exc.errors) from exc
    return {
        "valid": True,
        "summary": canon,
        "meta": {
            "summary_id": canon["summary_id"],
            "n_records": canon["n_records"],
            "group_count": len(canon["groups"]),
            "feature_columns": canon["feature_columns"],
            "target_column": canon["target_column"],
        },
    }


@app.post("/api/calibration/evaluate")
def calibration_evaluate(req: EvaluateRequest) -> dict[str, Any]:
    """按“极值误差区间 + 组平均误差”三分支规则执行核查。"""
    try:
        return calib.evaluate_summary(
            req.summary,
            req.model.model_dump(exclude_none=True),
            limit=req.limit,
            column_map=req.column_map,
        )
    except calib.SummaryValidationError as exc:
        raise HTTPException(status_code=400, detail=exc.errors) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
