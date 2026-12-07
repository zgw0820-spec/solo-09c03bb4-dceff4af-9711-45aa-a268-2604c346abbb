#!/usr/bin/env python3
"""交付前端到端自测：

1. 引擎关键断言（溢出定位 / 最小组合 / 重放 / 常规收敛）；
2. 以与 Docker CMD 相同的方式启动 `uvicorn app.main:app`（127.0.0.1:8011）；
3. 用标准库 urllib 走真实 HTTP 核验页面、静态资源与全部 API（含 422 校验）。

用法：
    python3 scripts/selftest.py
退出码 0 表示全部通过。
"""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app.engine import run_replay, run_training  # noqa: E402
from app.samples import get_dataset  # noqa: E402

PORT = int(os.environ.get("SELFTEST_PORT", "8011"))
BASE = f"http://127.0.0.1:{PORT}"

CHECKS: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    CHECKS.append((name, bool(ok), detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f" — {detail}" if detail else ""))


def http(method: str, path: str, payload: dict | None = None, timeout: int = 10):
    url = BASE + path
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8")
            return resp.status, body
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8")


def wait_for_health(proc: subprocess.Popen, deadline: float = 40.0) -> bool:
    start = time.time()
    while time.time() - start < deadline:
        if proc.poll() is not None:
            return False
        try:
            status, _ = http("GET", "/api/health", timeout=3)
            if status == 200:
                return True
        except Exception:  # noqa: BLE001
            pass
        time.sleep(0.5)
    return False


def engine_checks() -> None:
    print("\n=== 1. 引擎层关键断言 ===")
    ov = get_dataset("fp16_overflow_repro")
    rep = run_training(ov, batch_size=8, learning_rate=3e-5, momentum=0.9)
    f = rep["failure"]
    check("溢出样例 bs=8 状态为 overflow", rep["status"] == "overflow")
    check("首次溢出在第 5 步 / 样本 #5",
          f["overflow_step"] == 5 and f["overflow_sample_id"] == 5,
          f"step={f['overflow_step']} sample=#{f['overflow_sample_id']}")
    check("溢出分量为 impact_energy_index = -∞",
          f["overflow_components"][0]["name"] == "impact_energy_index"
          and f["overflow_components"][0]["kind"] == "negative_inf")
    mn = f["minimal"]
    check("最小组合为 4 条且字典序最小是 [1,2,3,5]",
          mn["minimal_size"] == 4 and mn["primary"]["sample_ids"] == [1, 2, 3, 5],
          str(mn["primary"]["sample_ids"]))
    check("批前权重/动量保留为零，最终状态无成功批次",
          f["state_before"]["weights"] == [0.0] * 4
          and rep["final_state"]["last_successful_batch_number"] is None)

    w0 = f["state_before"]["weights"]
    rmin = run_replay(ov, [1, 2, 3, 5], w0, f["state_before"]["momentum"])
    check("引擎重放最小组合复现溢出（第 4 步）",
          rmin["reproduced_overflow"] and rmin["first_overflow"]["step"] == 4)
    rp = run_replay(ov, [1, 2, 3, 4], w0)
    check("对照前缀 #1-#4 不溢出（终值 -64000）",
          (not rp["reproduced_overflow"]) and rp["final_acc"][0] == -64000.0)

    nm = get_dataset("vibration_normal")
    rn = run_training(nm, batch_size=8, learning_rate=3e-5, momentum=0.9)
    full = [c["loss_full_after"] for c in rn["loss_curve"]]
    monotone = all(a > b for a, b in zip(full, full[1:]))
    check("常规样本完成且全量 SSE 单调下降",
          rn["status"] == "completed" and monotone
          and full[-1] < rn["initial_loss_full"] * 0.3,
          f"{rn['initial_loss_full']:.0f} -> {full[-1]:.0f}")

    json.dumps(rep, allow_nan=False)
    check("训练报告可严格 JSON 序列化（无 NaN/Infinity）", True)


def http_checks() -> None:
    print("\n=== 2. 真实 HTTP 服务核验（uvicorn app.main:app） ===")
    status, body = http("GET", "/api/health")
    check("GET /api/health -> 200", status == 200, body[:120])

    status, body = http("GET", "/")
    check("GET / 返回网页且含标题", status == 200 and "float16 梯度溢出复现台" in body)

    status, body = http("GET", "/static/app.js")
    check("GET /static/app.js -> 200 且含重放逻辑",
          status == 200 and "runReplay" in body and "/api/replay" in body)

    status, body = http("GET", "/static/styles.css")
    check("GET /static/styles.css -> 200", status == 200 and "status-overflow" in body)

    status, body = http("GET", "/api/datasets")
    keys = [d["key"] for d in json.loads(body)["datasets"]]
    check("GET /api/datasets 含两个内置集",
          status == 200 and keys == ["vibration_normal", "fp16_overflow_repro"], str(keys))

    status, body = http("POST", "/api/train", {
        "dataset_key": "fp16_overflow_repro", "batch_size": 8,
        "learning_rate": 0.00003, "momentum": 0.9})
    rep = json.loads(body) if status == 200 else {}
    check("POST /api/train 溢出夹具 bs=8 -> 200 且答案 [1,2,3,5]",
          status == 200
          and rep.get("failure", {}).get("minimal", {}).get("primary", {}).get("sample_ids") == [1, 2, 3, 5],
          f"http={status}")

    sb = rep.get("failure", {}).get("state_before", {})
    status, body = http("POST", "/api/replay", {
        "dataset_key": "fp16_overflow_repro",
        "sample_ids": [1, 2, 3, 5],
        "weights_before": sb.get("weights", [0.0] * 4),
        "momentum_before": sb.get("momentum", [0.0] * 4)})
    rr = json.loads(body) if status == 200 else {}
    check("POST /api/replay 最小组合 -> 复现",
          status == 200 and rr.get("reproduced_overflow") is True,
          f"http={status} step={rr.get('first_overflow', {}).get('step')}")

    status, _ = http("POST", "/api/train",
                      {"dataset_key": "fp16_overflow_repro", "batch_size": 9})
    check("batch_size=9 被 Pydantic 拒绝 -> 422", status == 422, f"http={status}")

    status, _ = http("POST", "/api/train",
                      {"dataset_key": "nope", "batch_size": 8})
    check("未知样本集 -> 404", status == 404, f"http={status}")

    status, body = http("POST", "/api/train", {
        "dataset_key": "vibration_normal", "batch_size": 8})
    rn = json.loads(body) if status == 200 else {}
    check("常规集默认参数训练完成 -> 200",
          status == 200 and rn.get("status") == "completed", f"http={status}")

    # ------------------------------------------------------- 标定核查新入口
    print("\n=== 2b. 标定摘要 / 核查 API 与两个网页入口 ===")
    status, body = http("GET", "/summary")
    check("GET /summary -> 200 且含组数上限/核心脚本",
          status == 200 and "组数上限" in body and "calib-core.js" in body
          and "summary.js" in body, f"http={status}")

    status, body = http("GET", "/evaluate")
    check("GET /evaluate -> 200 且含绝对误差上限/核心脚本",
          status == 200 and "绝对误差上限" in body and "calib-core.js" in body
          and "evaluate.js" in body, f"http={status}")

    for asset in ("/static/calib-core.js", "/static/calib.css",
                  "/static/summary.js", "/static/evaluate.js"):
        status, _ = http("GET", asset)
        check(f"GET {asset} -> 200", status == 200, f"http={status}")

    status, body = http("GET", "/api/calibration/sample-csv")
    csv_lines = body.splitlines() if status == 200 else []
    check("示例 CSV -> 200 且表头为四项特征+实测烈度（49 行）",
          status == 200 and len(csv_lines) == 49
          and csv_lines[0] == "rms_velocity_mms,peak_accel_ms2,crest_factor,"
                              "dominant_freq_100hz,vibration_level",
          f"http={status} lines={len(csv_lines)}")

    status, body = http("GET", "/api/calibration/sample-summary?max_groups=8")
    sum8 = json.loads(body) if status == 200 else {}
    check("示例摘要 M=8 -> 8 组各 6 条且含 min/max/mean",
          status == 200 and len(sum8.get("groups", [])) == 8
          and sum8["grouping"]["sizes"] == [6] * 8
          and set(sum8["groups"][0]["stats"]["vibration_level"]) == {"min", "max", "mean"},
          f"http={status}")

    status, body = http("POST", "/api/calibration/validate-summary",
                        {"summary": sum8})
    check("合法摘要校验 -> valid=true",
          status == 200 and json.loads(body).get("valid") is True, f"http={status}")

    status, body = http("POST", "/api/calibration/validate-summary",
                        {"summary": {"groups": [{"size": 1, "stats": {}}]}})
    check("非法摘要（每组 1 条/缺统计）-> 400 且错误列表",
          status == 400 and isinstance(json.loads(body).get("detail"), list),
          f"http={status}")

    # 推荐标定预设训练（lr=1e-3）得到较贴合的含截距模型
    status, body = http("POST", "/api/train", {
        "dataset_key": "vibration_normal", "batch_size": 8,
        "learning_rate": 0.001, "momentum": 0.9})
    good = json.loads(body) if status == 200 else {}
    gw = good.get("final_state", {}).get("weights", [])
    check("推荐预设常规训练成功且权重长度 5（4 系数+截距）",
          good.get("status") == "completed" and len(gw) == 5, f"http={status}")
    model_good = {
        "model_id": "selftest-good", "label": "selftest 推荐预设",
        "dataset_key": "vibration_normal",
        "feature_names": good["dataset"]["feature_names"][:4],
        "coefficients": gw[:4], "intercept": gw[4],
    }

    status, body = http("POST", "/api/calibration/evaluate",
                        {"summary": sum8, "model": model_good, "limit": 10.0})
    rep_pass = json.loads(body) if status == 200 else {}
    check("M=8 示例摘要 + 好模型 + L=10 -> pass（三分支之通过）",
          status == 200 and rep_pass.get("verdict") == "pass"
          and rep_pass.get("summary_ref", {}).get("summary_id") == sum8.get("summary_id")
          and rep_pass.get("model_ref", {}).get("model_id") == "selftest-good",
          f"http={status} verdict={rep_pass.get('verdict')}")

    status, body = http("GET", "/api/calibration/sample-summary?max_groups=1")
    sum1 = json.loads(body) if status == 200 else {}
    status, body = http("POST", "/api/calibration/evaluate",
                        {"summary": sum1, "model": model_good, "limit": 2.0})
    rep_sub = json.loads(body) if status == 200 else {}
    check("M=1 单组摘要 + L=2 -> needs_subdivision 且越界组 G01",
          status == 200 and rep_sub.get("verdict") == "needs_subdivision"
          and [g["group_id"] for g in rep_sub.get("out_of_bound_groups", [])] == ["G01"],
          f"http={status} verdict={rep_sub.get('verdict')}")

    # 平台默认弱训练（lr=3e-5 单轮欠拟合）+ L=2 -> 组平均误差超限 -> 整批超差
    weak = rn  # 前面默认参数训练的报告
    ww = weak.get("final_state", {}).get("weights", [])
    model_weak = {
        "model_id": "selftest-default", "label": "selftest 默认训练",
        "feature_names": weak["dataset"]["feature_names"][:4],
        "coefficients": ww[:4], "intercept": ww[4],
    }
    status, body = http("POST", "/api/calibration/evaluate",
                        {"summary": sum8, "model": model_weak, "limit": 2.0})
    rep_rej = json.loads(body) if status == 200 else {}
    check("欠拟合默认模型 + L=2 -> batch_out_of_tolerance（三分支之整批超差）",
          status == 200 and rep_rej.get("verdict") == "batch_out_of_tolerance"
          and rep_rej.get("counts", {}).get("mean_breach_groups") == 8,
          f"http={status} verdict={rep_rej.get('verdict')}")

    status, _ = http("POST", "/api/calibration/evaluate",
                     {"summary": sum8, "model": model_good, "limit": 0})
    check("绝对误差上限 L=0 被 Pydantic 拒绝 -> 422", status == 422, f"http={status}")

    status, body = http("POST", "/api/calibration/evaluate",
                         {"summary": {"groups": []},
                          "model": model_good, "limit": 1.0})
    check("空摘要核查 -> 400", status == 400, f"http={status}")


def main() -> int:
    engine_checks()

    print(f"\n=== 3. 启动 uvicorn（端口 {PORT}） ===")
    proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "app.main:app",
         "--host", "127.0.0.1", "--port", str(PORT)],
        cwd=str(ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        if not wait_for_health(proc):
            out = proc.stdout.read(2000) if proc.stdout else ""
            check("uvicorn 健康检查通过", False, "服务未在 40s 内就绪\n" + out)
            _summary()
            return 1
        check("uvicorn 已启动并通过 /api/health 轮询", True)
        http_checks()
    finally:
        proc.send_signal(signal.SIGTERM)
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()

    return _summary()


def _summary() -> int:
    total = len(CHECKS)
    passed = sum(1 for _, ok, _ in CHECKS if ok)
    print(f"\n{'='*60}\n自测结果：{passed}/{total} 项通过")
    if passed != total:
        print("失败项：")
        for name, ok, detail in CHECKS:
            if not ok:
                print(f"  - {name} {detail}")
        return 1
    print("全部自测通过 ✅")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
