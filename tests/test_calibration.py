"""标定核查台测试：分组/摘要校验/三分支判定 + 新页面与 API 端到端。"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import calibration as calib  # noqa: E402
from app.main import app  # noqa: E402
from app.engine import run_training  # noqa: E402
from app.samples import get_dataset  # noqa: E402


# --------------------------------------------------------------------------- #
# 纯引擎
# --------------------------------------------------------------------------- #

def test_plan_group_sizes_balanced_and_min_size():
    assert calib.plan_group_sizes(48, 8) == [6] * 8
    assert calib.plan_group_sizes(48, 3) == [16, 16, 16]
    assert calib.plan_group_sizes(10, 3) == [4, 3, 3]
    sizes = calib.plan_group_sizes(48, 10)
    assert len(sizes) == 10 and sum(sizes) == 48 and all(s >= 2 for s in sizes)
    # 上限语义：过大时收敛到 n//2 个二人组
    assert calib.plan_group_sizes(48, 100) == [2] * 24
    assert calib.plan_group_sizes(2, 1) == [2]
    with pytest.raises(ValueError):
        calib.plan_group_sizes(1, 1)
    with pytest.raises(ValueError):
        calib.plan_group_sizes(10, 0)


def test_parse_csv_quoting_bom_and_numeric():
    text = "﻿f1,f2,f3,f4,y\r\n1,2,3,4,10\r\n\"a,b\",5,6,7,20\r\n"
    headers, rows = calib.parse_csv_text(text)
    assert headers == ["f1", "f2", "f3", "f4", "y"]
    assert rows[1]["f1"] == "a,b"
    assert calib.detect_delimiter("a\tb\tc") == "\t"

    feat, target, cols, n = calib.numeric_columns_from_csv(
        "f1,f2,f3,f4,y\n1,2,3,4,10\n5,6,7,8,20\n"
    )
    assert feat == ["f1", "f2", "f3", "f4"] and target == "y" and n == 2
    assert cols["y"] == [10.0, 20.0]

    with pytest.raises(ValueError, match="第 2 行"):
        calib.numeric_columns_from_csv("a,b,c,d,y\n1,x,3,4,5\n")
    with pytest.raises(ValueError, match="5 列"):
        calib.numeric_columns_from_csv("a,b\n1,2\n")


def _toy_summary():
    """两组玩具摘要：G1 窄、G2 宽；列名 f1..f4 + y。"""
    zero = {"min": 0.0, "max": 0.0, "mean": 0.0}

    def grp(gid, size, f1, y):
        stats = {f"f{j}": dict(zero) for j in range(1, 5)}
        stats["f1"] = f1
        stats["y"] = y
        return {"group_id": gid, "index": int(gid[-1]) - 1, "size": size, "stats": stats}

    return {
        "schema": calib.CALIBRATION_SUMMARY_SCHEMA,
        "summary_id": "sum-toy",
        "feature_columns": ["f1", "f2", "f3", "f4"],
        "target_column": "y",
        "n_records": 4,
        "groups": [
            grp("G1", 2, {"min": 0, "max": 1, "mean": 0.5}, {"min": 0, "max": 1, "mean": 0.5}),
            grp("G2", 2, {"min": 0, "max": 10, "mean": 5}, {"min": 0, "max": 10, "mean": 5}),
        ],
    }


def test_validate_summary_rejects_bad_structures():
    ok = calib.validate_summary(_toy_summary())
    assert ok["summary_id"] == "sum-toy" and len(ok["groups"]) == 2

    bad_size = _toy_summary()
    bad_size["groups"][0]["size"] = 1
    with pytest.raises(calib.SummaryValidationError) as ei:
        calib.validate_summary(bad_size)
    assert any("每组至少 2 条" in e for e in ei.value.errors)

    bad_mean = _toy_summary()
    bad_mean["groups"][0]["stats"]["f1"]["mean"] = 999
    with pytest.raises(calib.SummaryValidationError):
        calib.validate_summary(bad_mean)

    missing_col = _toy_summary()
    del missing_col["groups"][0]["stats"]["f2"]
    with pytest.raises(calib.SummaryValidationError, match="缺少列"):
        calib.validate_summary(missing_col)

    with pytest.raises(calib.SummaryValidationError):
        calib.validate_summary({"groups": []})


def test_evaluate_boundary_pass_and_subdivision():
    s = _toy_summary()
    model = {"feature_names": ["f1", "f2", "f3", "f4"], "coefficients": [1.0, 0, 0, 0], "intercept": 0.0}
    # G1: f1∈[0,1], y∈[0,1] -> e∈[-1,1]；G2: e∈[-10,10]
    r = calib.evaluate_summary(s, model, 2.0)
    assert r["verdict"] == calib.VERDICT_NEEDS_SUBDIVISION
    assert [g["group_id"] for g in r["out_of_bound_groups"]] == ["G2"]
    assert r["groups"][0]["error_interval"] == pytest.approx([-1.0, 1.0])

    r_big = calib.evaluate_summary(s, model, 10.0)
    assert r_big["verdict"] == calib.VERDICT_PASS
    assert r_big["passed"] is True
    # 边界相等（L=10 恰为 G2 端点）仍算在限内
    assert r_big["groups"][1]["interval_within_limit"] is True


def test_evaluate_negative_coefficient_sign_aware():
    # 单组：c=-1, f1∈[0,1], y∈[0,1] => pred∈[-1,0], e∈[-2,0]
    s1 = {
        "feature_columns": ["f1", "f2", "f3", "f4"], "target_column": "y",
        "groups": [{
            "group_id": "G1", "index": 0, "size": 2,
            "stats": {
                "f1": {"min": 0, "max": 1, "mean": 0.5},
                "f2": {"min": 0, "max": 0, "mean": 0},
                "f3": {"min": 0, "max": 0, "mean": 0},
                "f4": {"min": 0, "max": 0, "mean": 0},
                "y": {"min": 0, "max": 1, "mean": 0.5},
            },
        }],
    }
    neg = {"feature_names": ["f1", "f2", "f3", "f4"], "coefficients": [-1.0, 0, 0, 0], "intercept": 0.0}
    r = calib.evaluate_summary(s1, neg, 2.0)
    g1 = r["groups"][0]
    assert g1["error_interval"] == pytest.approx([-2.0, 0.0])
    assert g1["interval_within_limit"] is True  # [-2,0] ⊆ [-2,2]，边界相等
    assert r["verdict"] == calib.VERDICT_PASS

    r3 = calib.evaluate_summary(s1, neg, 1.9)
    assert r3["verdict"] == calib.VERDICT_NEEDS_SUBDIVISION
    assert r3["groups"][0]["breaches"] == ["interval_lower"]


def test_mean_breach_priority_in_multi_group():
    # G1 完全合格；G2 平均误差=3 超限，同时极值区间 [-10,10] 也越界。
    z = {"min": 0.0, "max": 0.0, "mean": 0.0}
    s = {
        "feature_columns": ["f1", "f2", "f3", "f4"], "target_column": "y",
        "groups": [
            {"group_id": "G1", "index": 0, "size": 2, "stats": {
                "f1": {"min": 0, "max": 1, "mean": 0.5}, "f2": dict(z),
                "f3": dict(z), "f4": dict(z), "y": {"min": 0, "max": 1, "mean": 0.5}}},
            {"group_id": "G2", "index": 1, "size": 2, "stats": {
                "f1": {"min": 0, "max": 10, "mean": 8}, "f2": dict(z),
                "f3": dict(z), "f4": dict(z), "y": {"min": 0, "max": 10, "mean": 5}}},
        ],
    }
    model = {"feature_names": ["f1", "f2", "f3", "f4"], "coefficients": [1.0, 0, 0, 0], "intercept": 0.0}
    r = calib.evaluate_summary(s, model, 2.0)
    # 平均误差规则优先：整批超差（而不是细分重报）
    assert r["verdict"] == calib.VERDICT_BATCH_REJECTED
    assert [g["group_id"] for g in r["mean_breach_groups"]] == ["G2"]
    assert r["mean_breach_groups"][0]["mean_error"] == pytest.approx(3.0)
    # 区间越界信息仍保留在报告中
    assert [g["group_id"] for g in r["out_of_bound_groups"]] == ["G2"]
    assert "mean_abs" in r["groups"][1]["breaches"]
    assert "interval_lower" in r["groups"][1]["breaches"] and "interval_upper" in r["groups"][1]["breaches"]


def test_evaluate_mean_breach_is_batch_rejected():
    s = _toy_summary()
    # 让 G1 平均误差=2（f1 mean 0.5*? 这里改用自定义摘要）
    s2 = {
        "feature_columns": ["f1", "f2", "f3", "f4"], "target_column": "y",
        "groups": [{
            "group_id": "G1", "index": 0, "size": 4,
            "stats": {
                "f1": {"min": 0, "max": 4, "mean": 2},
                "f2": {"min": 0, "max": 0, "mean": 0},
                "f3": {"min": 0, "max": 0, "mean": 0},
                "f4": {"min": 0, "max": 0, "mean": 0},
                "y": {"min": -1, "max": 1, "mean": 0},
            },
        }],
    }
    model = {"feature_names": ["f1", "f2", "f3", "f4"], "coefficients": [1.0, 0, 0, 0], "intercept": 0.0}
    r = calib.evaluate_summary(s2, model, 1.5)
    assert r["verdict"] == calib.VERDICT_BATCH_REJECTED
    assert r["counts"]["mean_breach_groups"] == 1
    assert r["mean_breach_groups"][0]["group_id"] == "G1"
    assert r["groups"][0]["mean_error"] == pytest.approx(2.0)
    # 报告必须标明模型与摘要
    assert r["summary_ref"]["summary_id"]
    assert r["model_ref"]["coefficients"] == [1.0, 0, 0, 0]


def test_model_weights_five_vector_and_column_order_mapping():
    s = {
        "feature_columns": ["a", "b", "c", "d"], "target_column": "y",
        "groups": [{
            "group_id": "G1", "index": 0, "size": 2,
            "stats": {
                "a": {"min": 0, "max": 2, "mean": 1},
                "b": {"min": 0, "max": 0, "mean": 0},
                "c": {"min": 0, "max": 0, "mean": 0},
                "d": {"min": 0, "max": 0, "mean": 0},
                "y": {"min": 0, "max": 2, "mean": 1},
            },
        }],
    }
    r = calib.evaluate_summary(s, {"weights": [1.0, 0, 0, 0, 0.0]}, 2.0)
    assert r["verdict"] == "pass"
    assert r["model_ref"]["column_match"] == "order"
    assert r["model_ref"]["column_map"]["rms_velocity_mms"] == "a"

    with pytest.raises(ValueError, match="intercept"):
        calib.coerce_model({"coefficients": [1, 2, 3, 4]})
    with pytest.raises(ValueError, match="4 项"):
        calib.coerce_model({"coefficients": [1, 2], "intercept": 0})


def test_sample_artifacts_and_determinism():
    csv_text = calib.build_sample_csv_text()
    lines = csv_text.strip().splitlines()
    assert len(lines) == 49  # 表头 + 48 条
    assert lines[0] == "rms_velocity_mms,peak_accel_ms2,crest_factor,dominant_freq_100hz,vibration_level"
    s8 = calib.build_sample_summary(8)
    assert len(s8["groups"]) == 8 and s8["grouping"]["sizes"] == [6] * 8
    assert s8["summary_id"] == "sum-sample-vibration-normal"
    # 示例摘要必须通过自身校验
    assert calib.validate_summary(s8)["n_records"] == 48


def test_sample_flow_verdicts_with_real_trained_model():
    ds = get_dataset("vibration_normal")
    good = run_training(ds, batch_size=8, learning_rate=0.001, momentum=0.9)
    w = good["final_state"]["weights"]
    model = {
        "model_id": "pytest-good", "label": "pytest 推荐预设",
        "dataset_key": "vibration_normal",
        "feature_names": ds.feature_names[:4],
        "coefficients": w[:4], "intercept": w[4],
    }
    s8 = calib.build_sample_summary(8)
    assert calib.evaluate_summary(s8, model, 10.0)["verdict"] == "pass"
    sub = calib.evaluate_summary(calib.build_sample_summary(1), model, 2.0)
    assert sub["verdict"] == "needs_subdivision"
    assert [g["group_id"] for g in sub["out_of_bound_groups"]] == ["G01"]

    default = run_training(ds, batch_size=8, learning_rate=3e-5, momentum=0.9)
    w0 = default["final_state"]["weights"]
    weak = dict(model, model_id="pytest-default", coefficients=w0[:4], intercept=w0[4])
    rej = calib.evaluate_summary(s8, weak, 2.0)
    assert rej["verdict"] == "batch_out_of_tolerance"
    assert rej["counts"]["mean_breach_groups"] == 8


# --------------------------------------------------------------------------- #
# HTTP / 页面
# --------------------------------------------------------------------------- #

@pytest.fixture(scope="module")
def client():
    with TestClient(app) as c:
        yield c


def test_new_pages_and_nav(client):
    r = client.get("/summary")
    assert r.status_code == 200 and "组数上限" in r.text and "calib-core.js" in r.text
    r = client.get("/evaluate")
    assert r.status_code == 200 and "绝对误差上限" in r.text and "calib-core.js" in r.text
    # 旧入口仍在根路径且保留原标题与新导航
    r = client.get("/")
    assert r.status_code == 200 and "溢出复现台" in r.text and 'href="/summary"' in r.text
    assert client.get("/calibration", follow_redirects=False).status_code == 302
    assert client.get("/static/calib-core.js").status_code == 200
    assert client.get("/static/calib.css").status_code == 200
    assert client.get("/static/summary.js").status_code == 200
    assert client.get("/static/evaluate.js").status_code == 200


def test_health_lists_calibration_entries(client):
    data = client.get("/api/health").json()
    assert data["status"] == "ok"
    assert data["calibration"]["entries"] == ["/summary", "/evaluate"]
    assert data["calibration"]["raw_csv_upload"] is False


def test_sample_csv_and_summary_endpoints(client):
    r = client.get("/api/calibration/sample-csv")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/csv")
    assert "vibration_level" in r.text.splitlines()[0]

    r = client.get("/api/calibration/sample-summary", params={"max_groups": 8})
    assert r.status_code == 200
    s = r.json()
    assert s["schema"] == calib.CALIBRATION_SUMMARY_SCHEMA
    assert len(s["groups"]) == 8
    assert client.get("/api/calibration/sample-summary", params={"max_groups": 0}).status_code == 422


def test_validate_summary_endpoint(client):
    s = calib.build_sample_summary(4)
    r = client.post("/api/calibration/validate-summary", json={"summary": s})
    assert r.status_code == 200, r.text
    assert r.json()["valid"] is True
    assert r.json()["meta"]["group_count"] == 4

    bad = {"groups": [{"size": 1, "stats": {}}]}
    r = client.post("/api/calibration/validate-summary", json={"summary": bad})
    assert r.status_code == 400
    assert isinstance(r.json()["detail"], list) and r.json()["detail"]


def test_evaluate_api_end_to_end(client):
    train = client.post("/api/train", json={
        "dataset_key": "vibration_normal", "batch_size": 8,
        "learning_rate": 0.001, "momentum": 0.9,
    }).json()
    w = train["final_state"]["weights"]
    s = client.get("/api/calibration/sample-summary", params={"max_groups": 8}).json()
    model = {
        "model_id": "api-m1", "label": "API 训练模型",
        "dataset_key": "vibration_normal",
        "feature_names": train["dataset"]["feature_names"][:4],
        "coefficients": w[:4], "intercept": w[4],
    }
    r = client.post("/api/calibration/evaluate", json={"summary": s, "model": model, "limit": 10.0})
    assert r.status_code == 200, r.text
    rep = r.json()
    assert rep["verdict"] == "pass"
    assert rep["summary_ref"]["summary_id"] == s["summary_id"]
    assert rep["model_ref"]["model_id"] == "api-m1"
    assert len(rep["groups"]) == 8
    # 严格 JSON 可序列化（TestClient 已解析；再显式验证无 NaN）
    import json
    json.dumps(rep, allow_nan=False)

    # 限差非法 -> 422
    rbad = client.post("/api/calibration/evaluate", json={"summary": s, "model": model, "limit": 0})
    assert rbad.status_code == 422

    # 坏摘要 -> 400 且返回错误列表
    rbad2 = client.post("/api/calibration/evaluate",
                        json={"summary": {"groups": []}, "model": model, "limit": 1})
    assert rbad2.status_code == 400

    # 模型维度不匹配 -> 400
    rbad3 = client.post("/api/calibration/evaluate", json={
        "summary": s, "limit": 1,
        "model": {"coefficients": [1, 2], "intercept": 0},
    })
    assert rbad3.status_code == 400


def test_evaluate_api_accepts_training_weights_vector(client):
    train = client.post("/api/train", json={"dataset_key": "vibration_normal", "batch_size": 8}).json()
    w = train["final_state"]["weights"]  # 长度 5，末位 bias
    s = client.get("/api/calibration/sample-summary", params={"max_groups": 1}).json()
    r = client.post("/api/calibration/evaluate", json={
        "summary": s, "limit": 2.0,
        "model": {"weights": w, "feature_names": train["dataset"]["feature_names"]},
    })
    assert r.status_code == 200, r.text
    rep = r.json()
    # 默认弱模型 + 单组摘要 L=2：平均误差约 -3.7 -> 整批超差
    assert rep["verdict"] == "batch_out_of_tolerance"
    assert rep["model_ref"]["intercept"] == pytest.approx(w[4])
