"""正式機監控（platform/deploy/production-monitoring）與告警通知的靜態檢查（招標十-2、十-4、十一-9）。

- base/ 與 kind 的監控檔一致（正式機只以 patch 調整）
- 告警信寄到叢集內 Mailpit、Webhook 送到叢集內記錄器，兩者都會部署；網頁只經 Traefik（不開 NodePort）
- Grafana 儀表板：沒有開發用字樣、有記憶體曲線、GPU 面板接 DCGM 指標
- 告警 Webhook 記錄器（ConfigMap 內的 Python 程式）實際收送
"""
import json
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import pytest
import yaml

PLATFORM = Path(__file__).resolve().parents[2]
KIND = PLATFORM / "deploy/kind/monitoring"
PROD = PLATFORM / "deploy/production-monitoring"


def load(path: Path) -> list[dict]:
    return [d for d in yaml.safe_load_all(path.read_text(encoding="utf-8")) if d]


def find(docs: list[dict], kind: str, name: str) -> dict:
    [d] = [d for d in docs if d["kind"] == kind and d["metadata"]["name"] == name]
    return d


@pytest.fixture(scope="module")
def rendered() -> list[dict]:
    if shutil.which("kubectl") is None:
        pytest.skip("需要 kubectl")
    out = subprocess.run(["kubectl", "kustomize", str(PROD)], check=True, capture_output=True, text=True).stdout
    return [d for d in yaml.safe_load_all(out) if d]


def test_production_base_is_a_verbatim_copy_of_kind_monitoring():
    for f in sorted((PROD / "base").glob("*.yaml")):
        assert f.read_text(encoding="utf-8") == (KIND / f.name).read_text(encoding="utf-8"), \
            f"{f.name}：production-monitoring/base 要與 kind/monitoring 相同（改 kind 的檔再複製）"


def test_nothing_is_exposed_as_nodeport(rendered):
    for d in rendered:
        if d["kind"] == "Service":
            assert d["spec"].get("type", "ClusterIP") == "ClusterIP", d["metadata"]["name"]
            assert all("nodePort" not in p for p in d["spec"]["ports"]), d["metadata"]["name"]


def test_alert_mail_goes_to_the_deployed_mailpit_and_webhook_receiver(rendered):
    am = yaml.safe_load(find(rendered, "ConfigMap", "alertmanager-config")["data"]["alertmanager.yml"])
    assert am["global"]["smtp_smarthost"] == "mailpit.monitoring.svc:1025"
    [receiver] = [r for r in am["receivers"] if r["name"] == am["route"]["receiver"]]
    assert receiver["email_configs"] and receiver["webhook_configs"][0]["url"].startswith(
        "http://alert-webhook.monitoring.svc:8080/")
    mailpit = find(rendered, "Service", "mailpit")
    assert {p["port"] for p in mailpit["spec"]["ports"]} == {1025, 8025}
    find(rendered, "Deployment", "mailpit")
    find(rendered, "Deployment", "alert-webhook")
    assert find(rendered, "Service", "alert-webhook")["spec"]["ports"][0]["port"] == 8080


def test_web_uis_go_through_traefik_entrypoints_with_basic_auth(rendered):
    traefik = yaml.safe_load(load(PROD / "traefik-config.yaml")[0]["spec"]["valuesContent"])["ports"]
    for name, service, exposed in [("mailpit", "mailpit", 8025), ("alert-webhook", "alert-webhook", 8026)]:
        ing = find(rendered, "Ingress", name)
        notes = ing["metadata"]["annotations"]
        entry = notes["traefik.ingress.kubernetes.io/router.entrypoints"]
        assert traefik[entry]["exposedPort"] == exposed
        assert notes["traefik.ingress.kubernetes.io/router.middlewares"] == "monitoring-monitoring-ui-auth@kubernetescrd"
        assert ing["spec"]["rules"][0]["http"]["paths"][0]["backend"]["service"]["name"] == service
    assert find(rendered, "Middleware", "monitoring-ui-auth")["spec"]["basicAuth"]["secret"] == "monitoring-ui-auth"
    # 原有入口不變
    assert {k: traefik[k]["exposedPort"] for k in ("viewer", "keycloak", "grafana")} == \
        {"viewer": 8443, "keycloak": 9443, "grafana": 3443}


def test_dcgm_exporter_runs_on_every_gpu_node_and_is_scraped(rendered):
    ds = find(rendered, "DaemonSet", "dcgm-exporter")
    spec = ds["spec"]["template"]["spec"]
    [term] = spec["affinity"]["nodeAffinity"]["requiredDuringSchedulingIgnoredDuringExecution"]["nodeSelectorTerms"]
    # 與 NVIDIA device plugin 相同：共享池與獨占池的 GPU 節點（docs/delivery/正式環境新增節點.md）
    assert term["matchExpressions"] == [{"key": "platform/gpu-source", "operator": "In",
                                         "values": ["device-plugin", "device-plugin-exclusive"]}]
    [c] = spec["containers"]
    assert c["image"].startswith("nvcr.io/nvidia/k8s/dcgm-exporter:4.")
    assert "nvidia.com/gpu" not in json.dumps(c.get("resources", {}))   # 不佔 GPU 份數
    assert c["ports"][0]["name"] == "metrics"
    prom = yaml.safe_load(find(rendered, "ConfigMap", "prometheus-config")["data"]["prometheus.yml"])
    [job] = [j for j in prom["scrape_configs"] if j["job_name"] == "dcgm-exporter"]
    keep = {r["regex"] for r in job["relabel_configs"] if r.get("action") == "keep"}
    assert {"dcgm-exporter", "metrics"} <= keep


def dashboard() -> dict:
    cm = find(load(KIND / "grafana.yaml"), "ConfigMap", "grafana-dashboards")
    return json.loads(cm["data"]["platform-cluster.json"])


def test_dashboard_has_no_development_wording():
    text = json.dumps(dashboard(), ensure_ascii=False)
    for word in ("假", "fake", "kind", "Mac"):
        assert word not in text, word


def test_dashboard_has_node_and_service_memory_curves():
    panels = {p["title"]: p for p in dashboard()["panels"]}
    node = panels["各節點記憶體使用"]
    assert node["type"] == "timeseries" and node["fieldConfig"]["defaults"]["unit"] == "bytes"
    assert any("container_memory_working_set_bytes{id=\"/\"}" in t["expr"] for t in node["targets"])
    svc = panels["各服務記憶體使用"]
    assert svc["type"] == "timeseries" and "by (namespace, container)" in svc["targets"][0]["expr"]


def test_gpu_share_panel_says_allocated_out_of_total():
    """招標十-2：「已配置 4、可用 4」語意矛盾。總共＝節點可分配份數；已配置＝執行中 Pod 的請求；尚可配置＝相減。"""
    panels = {p["title"]: p for p in dashboard()["panels"]}
    panel = panels["GPU 份數：已配置／總共"]
    targets = {t["legendFormat"]: t["expr"] for t in panel["targets"]}
    assert list(targets) == ["已配置", "總共", "尚可配置"]
    assert "kube_pod_container_resource_requests" in targets["已配置"] and targets["已配置"].endswith("or vector(0)")
    assert targets["總共"] == 'sum(kube_node_status_allocatable{resource="nvidia_com_gpu"})'
    assert targets["尚可配置"].startswith("clamp_min(" + targets["總共"] + " - (")
    assert "可用" not in json.dumps(panel, ensure_ascii=False)


def test_gpu_panels_use_dcgm_metrics():
    exprs = " ".join(t["expr"] for p in dashboard()["panels"] for t in p["targets"])
    for metric in ("DCGM_FI_DEV_GPU_UTIL", "DCGM_FI_DEV_FB_USED", "DCGM_FI_DEV_GPU_TEMP", "DCGM_FI_DEV_POWER_USAGE"):
        assert metric in exprs, metric
    ids = [p["id"] for p in dashboard()["panels"]]
    assert len(ids) == len(set(ids))


# --- 告警 Webhook 記錄器 ---

def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture()
def receiver(tmp_path):
    script = find(load(KIND / "alert-webhook.yaml"), "ConfigMap", "alert-webhook")["data"]["receiver.py"]
    (tmp_path / "receiver.py").write_text(script, encoding="utf-8")
    port = free_port()
    proc = subprocess.Popen([sys.executable, "-I", "-B", str(tmp_path / "receiver.py"), str(port)],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    base = f"http://127.0.0.1:{port}"
    for _ in range(50):
        try:
            urllib.request.urlopen(base + "/healthz", timeout=1)
            break
        except OSError:
            time.sleep(0.1)
    yield base
    proc.terminate()
    proc.wait(5)


def post(url: str, body: dict) -> int:
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    return urllib.request.urlopen(req, timeout=5).status


def test_receiver_records_alertmanager_and_platform_messages(receiver):
    alertmanager = {"status": "firing", "receiver": "ops-webhook", "alerts": [
        {"status": "firing", "labels": {"alertname": "HighPodCpu", "category": "resource"},
         "annotations": {"summary": "ai-platform/api CPU 使用率超過 0.8 核"}}]}
    assert post(receiver + "/alertmanager", alertmanager) == 200
    assert post(receiver + "/platform", {"text": "[AI 平台] FHIR 流量異常\n\n門檻", "title": "t", "body": "b",
                                          "source": "ai-platform"}) == 200
    assert post(receiver + "/teams", {"type": "message", "attachments": [{"content": {"body": [
        {"type": "TextBlock", "text": "主旨"}, {"type": "TextBlock", "text": "內容"}]}}]}) == 200
    assert post(receiver + "/line", {"to": "U1", "messages": [{"type": "text", "text": "LINE 訊息"}]}) == 200
    items = json.loads(urllib.request.urlopen(receiver + "/api/messages", timeout=5).read())
    assert [i["source"] for i in items] == ["其他", "其他", "平台 API", "Alertmanager"]   # 新的在前
    assert items[3]["summary"].endswith("- [firing] HighPodCpu：ai-platform/api CPU 使用率超過 0.8 核（resource）")
    assert items[2]["summary"].startswith("[AI 平台] FHIR 流量異常")
    assert items[1]["summary"] == "主旨\n內容" and items[0]["summary"] == "LINE 訊息"
    page = urllib.request.urlopen(receiver + "/", timeout=5).read().decode()
    assert "告警 Webhook 記錄器" in page and "HighPodCpu" in page


def test_receiver_shows_alert_start_in_taiwan_time(receiver):
    alertmanager = {"status": "firing", "alerts": [
        {"status": "firing", "startsAt": "2026-12-03T03:04:05.123456789Z",
         "labels": {"alertname": "NodeNotReady", "category": "node"}, "annotations": {"summary": "節點失聯"}}]}
    assert post(receiver + "/alertmanager", alertmanager) == 200
    [item] = json.loads(urllib.request.urlopen(receiver + "/api/messages", timeout=5).read())
    assert item["summary"].endswith("（node），開始 2026-12-03 11:04:05（台灣時間）")
    assert item["received_at"].endswith("+08:00")


def test_alert_email_shows_taiwan_time():
    [cm] = [d for d in load(KIND / "alertmanager.yaml") if d["kind"] == "ConfigMap"]
    am = yaml.safe_load(cm["data"]["alertmanager.yml"])
    assert am["templates"] == ["/etc/alertmanager/*.tmpl"]
    assert 'tz "Asia/Taipei"' in cm["data"]["taipei.tmpl"]
    emails = [e for r in am["receivers"] for e in r.get("email_configs", [])]
    assert emails and all(e["html"] == '{{ template "taipei.email.html" . }}' for e in emails)
    [dep] = [d for d in load(KIND / "alertmanager.yaml") if d["kind"] == "Deployment"]
    assert {"name": "TZ", "value": "Asia/Taipei"} in dep["spec"]["template"]["spec"]["containers"][0]["env"]


def test_receiver_escapes_html_and_rejects_huge_bodies(receiver):
    post(receiver + "/x", {"text": "<script>alert(1)</script>"})
    page = urllib.request.urlopen(receiver + "/", timeout=5).read().decode()
    assert "<script>alert(1)</script>" not in page and "&lt;script&gt;" in page
    req = urllib.request.Request(receiver + "/x", data=b"x" * (300 * 1024))
    with pytest.raises(urllib.error.HTTPError) as err:
        urllib.request.urlopen(req, timeout=5)
    assert err.value.code == 413


def test_monitoring_namespace_denies_ingress_by_default(rendered):
    """Prometheus／Alertmanager／Mailpit 沒有登入：monitoring 命名空間預設拒絕連入，每個 Pod 都只開給需要的來源。"""
    policies = [d for d in rendered if d["kind"] == "NetworkPolicy"]
    deny = find(rendered, "NetworkPolicy", "default-deny-ingress")
    assert deny["spec"]["podSelector"] == {} and "ingress" not in deny["spec"]
    pods = {d["spec"]["template"]["metadata"]["labels"]["app"] for d in rendered
            if d["kind"] in ("Deployment", "DaemonSet")}

    def selects(policy, app):
        sel = policy["spec"]["podSelector"]
        if sel.get("matchLabels", {}).get("app") == app:
            return True
        return any(e["key"] == "app" and app in e["values"] for e in sel.get("matchExpressions", []))

    for app in pods:
        allowed = [p for p in policies if p["spec"].get("ingress") and selects(p, app)]
        assert allowed, f"{app} 沒有任何允許的來源"
        for p in allowed:
            for rule in p["spec"]["ingress"]:
                assert rule.get("from"), f"{p['metadata']['name']} 不可對所有來源開放"
    # Alertmanager 只收 Prometheus 與平台 API（送測試告警，只開 9093）；避免任何 Pod 建立靜音把告警藏起來
    am = [p for p in policies if p["spec"].get("ingress") and selects(p, "alertmanager")]
    platform_api = {"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "ai-platform"}},
                    "podSelector": {"matchLabels": {"app": "api"}}}
    for p in am:
        for r in p["spec"]["ingress"]:
            assert r["from"] in ([{"podSelector": {"matchLabels": {"app": "prometheus"}}}], [platform_api])
            if r["from"] == [platform_api]:
                assert r["ports"] == [{"port": 9093, "protocol": "TCP"}]
    assert any(r["from"] == [platform_api] for p in am for r in p["spec"]["ingress"])
