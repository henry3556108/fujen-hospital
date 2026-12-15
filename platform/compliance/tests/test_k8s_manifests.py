"""platform/deploy/k8s 的靜態檢查：兩個 overlay 都能產生、設定與 compose 同步、ConfigMap 不含密碼、
所有平台 Pod 在 cpu-web（Ollama 例外，在 GPU 池）且有資源限制與探針、每個服務都有 NetworkPolicy、對外只有 Gateway 與 Keycloak、
映像清單與 compose 一致、production 沒有開發用的東西。需要 kubectl（內建 kustomize）；沒有就略過。"""
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

from compliance.discover import parse_image

PLATFORM = Path(__file__).resolve().parents[2]
K8S = PLATFORM / "deploy/k8s"
LOCAL = PLATFORM / "deploy/local"
NEEDS_KUBECTL = pytest.mark.skipif(shutil.which("kubectl") is None, reason="需要 kubectl")
# create-secrets.sh --dev 的值（與 compose 相同）：不可出現在任何 ConfigMap
DEV_SECRETS = ["platform-dev", "kcadmin-dev", "api-secret-dev", "Admin01-dev!", "orthanc-api-dev", "orthanc-gw-dev",
               "Z2F0ZXdheTpvcnRoYW5jLWd3LWRldg==", "pacs-dev", "minio-dev-secret", "platform-api-dev-secret",
               "inference-admin-dev", "wiki-svc-dev", "platform-app-dev", "orthanc-autolabel-dev"]
WORKLOADS = ("Deployment", "StatefulSet", "CronJob")
# 唯一不在 cpu-web 的平台 Pod：production 的 LLM 模型服務，排在 GPU 共享池、要一張 GPU（份）
GPU_WORKLOADS = {"ollama": {"platform/pool": "gpu-shared"}, "monai-label": {"platform/pool": "gpu-shared"}}


def build(overlay: str) -> list[dict]:
    out = subprocess.run(["kubectl", "kustomize", str(K8S / "overlays" / overlay)], check=True, capture_output=True,
                         text=True).stdout
    return [d for d in yaml.safe_load_all(out) if d]


def pod_spec(doc: dict) -> dict:
    spec = doc["spec"]
    if doc["kind"] == "CronJob":
        spec = spec["jobTemplate"]["spec"]
    return spec["template"]["spec"]


def pod_labels(doc: dict) -> dict:
    spec = doc["spec"]["jobTemplate"]["spec"] if doc["kind"] == "CronJob" else doc["spec"]
    return spec["template"]["metadata"]["labels"]


@pytest.fixture(scope="module", params=["kind", "production"])
def rendered(request):
    if shutil.which("kubectl") is None:
        pytest.skip("需要 kubectl")
    return request.param, build(request.param)


def test_config_is_in_sync_with_compose_sources():
    result = subprocess.run([sys.executable, str(K8S / "render-config.py"), "--check"], capture_output=True, text=True)
    assert result.returncode == 0, result.stdout + result.stderr


def test_fhir_is_only_reachable_through_the_project_route():
    """招標十一-1／十一-2（C-03-2）：外部只能經 /fhir/projects/{pid}/…（forward-auth）到 HAPI；
    其他 /fhir 路徑由 Gateway 直接回 404，不交給 HAPI，也不會被網頁路由接走回首頁。"""
    text = (K8S / "base/config/apisix.yaml").read_text(encoding="utf-8").replace("\n#END", "\n")
    routes = {r["id"]: r for r in yaml.safe_load(text)["routes"]}
    to_hapi = [rid for rid, r in routes.items() if "hapi" in str((r.get("upstream") or {}).get("service_name", ""))
               or any("hapi" in n for n in ((r.get("upstream") or {}).get("nodes") or {}))]
    assert to_hapi == ["fhir-rest"]
    assert routes["fhir-rest"]["uri"] == "/fhir/projects/*"
    assert "forward-auth" in routes["fhir-rest"]["plugins"]
    other = routes["fhir-other"]
    assert set(other["uris"]) == {"/fhir", "/fhir/*"} and "upstream" not in other
    assert routes["web"]["priority"] < other["priority"] < routes["fhir-rest"].get("priority", 0)
    assert "exit(404" in other["plugins"]["serverless-pre-function"]["functions"][0]
    # 招標十一-2：metadata 交給平台 API（由 API 驗身分與權限），API 把 CapabilityStatement 的網址改成對外位址
    meta = routes["fhir-metadata"]
    assert meta["priority"] > routes["fhir-rest"].get("priority", 0) and meta["methods"] == ["GET", "HEAD"]
    assert meta["vars"] == [["uri", "~~", "^/fhir/projects/[0-9]+/metadata$"]]
    assert meta["plugins"]["proxy-rewrite"]["regex_uri"][1] == "/api/projects/$1/fhir/gateway-metadata"
    # 招標十一-1：HAPI 的 _getpages 分頁快取不分租戶 → 搜尋改以 _offset 翻頁；表單本文帶 _getpages 直接拒絕
    # （查詢字串帶 _getpages 的由 forward-auth 拒絕）
    fn = routes["fhir-rest"]["plugins"]["serverless-post-function"]
    assert fn["phase"] == "access"
    code = fn["functions"][0]
    assert "_offset=0" in code and "_total=accurate" in code and "upstream_uri" in code
    assert "'_getpages'" in code and "exit(403" in code
    assert list(meta["upstream"]["nodes"]) == ["api.ai-platform.svc.cluster.local:8000"]


JOBS_POLICY = ("NetworkPolicy", "jobs-egress-api-only")
# 只在 kind：WSL2 開發機的真 GPU 節點，改時間片份數要改 kube-system 的 device plugin 設定（overlays/kind/rbac-fake-gpu.yaml）
GPU_PLUGIN_ROLE = "ai-platform-api-gpu-plugin"
# 路由檢查（招標九-4）：平台命名空間的 Pod、Deployment、StatefulSet 只讀
ROUTING_ROLE = "ai-platform-api-routing"


def test_every_resource_is_in_the_platform_namespace(rendered):
    _, docs = rendered
    cluster_scoped = {"Namespace", "ClusterRole", "ClusterRoleBinding"}
    for d in docs:
        if d["kind"] in cluster_scoped:
            continue
        jobs = d["kind"] in ("Role", "RoleBinding") or (d["kind"], d["metadata"]["name"]) == JOBS_POLICY
        expected = "platform-jobs" if jobs else "ai-platform"
        if d["metadata"]["name"] == GPU_PLUGIN_ROLE:
            expected = "kube-system"
        if d["metadata"]["name"] == ROUTING_ROLE:
            expected = "ai-platform"
        assert d["metadata"].get("namespace") == expected, (d["kind"], d["metadata"]["name"])


def test_configmaps_hold_no_secrets(rendered):
    _, docs = rendered
    for d in docs:
        if d["kind"] != "ConfigMap":
            continue
        text = yaml.safe_dump(d.get("data", {}), allow_unicode=True)
        leaked = [s for s in DEV_SECRETS if s in text]
        assert leaked == [], (d["metadata"]["name"], leaked)


def test_secret_values_only_come_from_the_platform_secret(rendered):
    _, docs = rendered
    assert not [d for d in docs if d["kind"] == "Secret"], "Secret 不進版控，由 create-secrets.sh 建立"
    for d in docs:
        if d["kind"] not in WORKLOADS:
            continue
        for c in pod_spec(d)["containers"]:
            for e in c.get("env", []):
                value = str(e.get("value", ""))
                assert not any(s in value for s in DEV_SECRETS), (d["metadata"]["name"], e["name"])


def test_platform_pods_run_on_cpu_web_with_limits(rendered):
    _, docs = rendered
    for d in docs:
        if d["kind"] not in WORKLOADS:
            continue
        spec = pod_spec(d)
        name = d["metadata"]["name"]
        assert spec.get("enableServiceLinks") is False, name   # 服務連結的環境變數會蓋掉 MLFLOW_PORT 之類的設定
        if name in GPU_WORKLOADS:
            assert spec.get("nodeSelector") == GPU_WORKLOADS[name], name
            assert {"key": "nvidia.com/gpu", "operator": "Exists", "effect": "NoSchedule"} in spec["tolerations"]
            for c in spec["containers"]:
                assert c["resources"]["limits"].get("nvidia.com/gpu") == 1, (name, c["name"])
                assert "memory" in c["resources"]["limits"] and "cpu" in c["resources"]["limits"], (name, c["name"])
            continue
        assert spec.get("nodeSelector") == {"platform/pool": "cpu-web"}, name
        for c in spec["containers"]:
            limits = c.get("resources", {}).get("limits", {})
            assert "memory" in limits and "cpu" in limits, (name, c["name"])
            # 監控的 HighPodCpu 告警門檻是 0.8 核：平台 Pod 的 CPU 上限不超過它
            cpu = limits["cpu"]
            assert (int(cpu[:-1]) / 1000 if cpu.endswith("m") else float(cpu)) <= 0.8, (name, cpu)


def test_long_running_services_have_probes(rendered):
    _, docs = rendered
    for d in docs:
        if d["kind"] not in ("Deployment", "StatefulSet") or d["metadata"]["name"] == "fhir-worker":
            continue
        for c in pod_spec(d)["containers"]:
            assert "readinessProbe" in c and "livenessProbe" in c, d["metadata"]["name"]
            # 主機忙碌時 1 秒的預設逾時會讓健康的服務被重啟（開發機實際發生過）
            for probe in ("readinessProbe", "livenessProbe"):
                assert c[probe].get("timeoutSeconds", 1) >= 5, (d["metadata"]["name"], probe)
            assert c["livenessProbe"].get("failureThreshold", 3) >= 6, d["metadata"]["name"]


def test_only_the_api_and_its_jobs_get_a_service_account_token(rendered):
    _, docs = rendered
    for d in docs:
        if d["kind"] not in WORKLOADS:
            continue
        spec = pod_spec(d)
        if spec.get("serviceAccountName") == "platform-api":
            assert d["metadata"]["name"] in ("api", "seed", "bootstrap-admin"), d["metadata"]["name"]
        else:
            assert spec.get("automountServiceAccountToken") is False, d["metadata"]["name"]


def test_every_service_has_an_ingress_allow_list(rendered):
    _, docs = rendered
    policies = [d for d in docs if d["kind"] == "NetworkPolicy"]
    assert any(p["metadata"]["name"] == "default-deny-ingress" and p["spec"]["podSelector"] == {} for p in policies)

    def selects(policy: dict, app: str) -> bool:
        sel = policy["spec"]["podSelector"]
        if sel.get("matchLabels", {}).get("app") == app:
            return True
        return any(e["key"] == "app" and e["operator"] == "In" and app in e["values"]
                   for e in sel.get("matchExpressions", []))

    apps = {d["spec"]["selector"]["app"] for d in docs if d["kind"] == "Service"}
    missing = [a for a in sorted(apps) if not any(selects(p, a) and p["spec"].get("ingress") for p in policies)]
    assert missing == []
    open_to_all = sorted({p["spec"]["podSelector"].get("matchLabels", {}).get("app") for p in policies
                          for rule in p["spec"].get("ingress", []) if "from" not in rule})
    overlay = rendered[0]
    assert open_to_all == (["apisix", "keycloak", "mailpit", "orthanc-pacs"] if overlay == "kind" else ["apisix", "keycloak"])


def test_only_gateway_and_keycloak_are_exposed(rendered):
    overlay, docs = rendered
    exposed = sorted(d["spec"]["selector"]["app"] for d in docs
                     if d["kind"] == "Service" and d["spec"].get("type") in ("NodePort", "LoadBalancer"))
    if overlay == "kind":
        assert exposed == ["apisix", "keycloak", "mailpit", "orthanc-pacs"]   # 後兩個是開發與驗收用
    else:
        assert exposed == []
        backends = sorted(p["backend"]["service"]["name"] for d in docs if d["kind"] == "Ingress"
                          for r in d["spec"]["rules"] for p in r["http"]["paths"])
        assert backends == ["apisix", "apisix", "keycloak"]


def test_api_rbac_is_least_privilege(rendered):
    overlay, docs = rendered
    rules = [(d["kind"], d["metadata"]["name"], r) for d in docs if d["kind"] in ("Role", "ClusterRole")
             for r in d["rules"]]
    for _, _, r in rules:
        assert "*" not in r["verbs"] and "*" not in r["resources"]
        assert "secrets" not in r["resources"]
    resources = sorted(res for _, _, r in rules for res in r["resources"])
    # kind 另有：假 GPU 份數（nodes/status）、真 GPU 節點的 device plugin 設定（只限那一個 ConfigMap 與 DaemonSet）
    kind_only = ["nodes/status", "configmaps", "daemonsets"]
    # GPU 區塊（docs/specs/gpu-ticket-vram.md 9.3）：放行前檢查讀寫 Workload 狀態與 AdmissionCheck 的 Active 條件，
    # 依區塊設定改節點自訂資源（nodes、nodes/status patch）與兩個 GPU ClusterQueue 的配額
    blocks = ["workloads", "workloads/status", "admissionchecks", "admissionchecks/status", "nodes", "nodes/status",
              "clusterqueues", "nodes"]
    expected = ["clusterqueues", "jobs", "nodes", "pods"] + ["deployments", "pods", "statefulsets"] + blocks \
        + (kind_only if overlay == "kind" else [])
    assert resources == sorted(expected)
    for _, _, r in rules:
        if r["resources"] == ["admissionchecks/status"]:
            assert r["resourceNames"] == ["platform-gpu-placement"]
        if "nodes/status" in r["resources"] or r["resources"] == ["workloads/status"]:
            assert "delete" not in r["verbs"] and "create" not in r["verbs"]
    for _, name, r in rules:
        if name == GPU_PLUGIN_ROLE:
            assert sorted(r["verbs"]) == ["get", "patch"]
            assert r["resourceNames"] in (["nvdp-config"], ["nvidia-device-plugin-daemonset"])
    for _, name, r in rules:
        if name == ROUTING_ROLE:
            assert sorted(r["verbs"]) == ["get", "list"]
    patchable = [r for _, _, r in rules if r["resources"] == ["clusterqueues"] and "patch" in r["verbs"]]
    assert len(patchable) == 1 and sorted(patchable[0]["resourceNames"]) == ["gpu-exclusive", "gpu-shared"]
    assert sorted(patchable[0]["verbs"]) == ["get", "patch"]


def test_api_uses_in_cluster_config(rendered):
    _, docs = rendered
    [api] = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "api"]
    env_names = {e["name"] for c in pod_spec(api)["containers"] for e in c.get("env", [])}
    [api_env] = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"].startswith("api-env")]
    assert "KUBECONFIG" not in env_names and "KUBECONFIG" not in api_env["data"]
    assert api_env["data"]["JOB_BACKEND"] == "kubernetes"
    issuer = next(e["value"] for e in pod_spec(api)["containers"][0]["env"] if e["name"] == "OIDC_ISSUER")
    assert issuer == "$(KC_HOSTNAME)/realms/ai-platform"


def test_production_has_no_development_parts():
    if shutil.which("kubectl") is None:
        pytest.skip("需要 kubectl")
    docs = build("production")
    names = {(d["kind"], d["metadata"]["name"]) for d in docs}
    for dev in ["fake-llm", "autolabel", "mailpit", "orthanc-pacs", "seed"]:
        assert not [n for n in names if n[1] == dev], dev
    images = [c["image"] for d in docs if d["kind"] in WORKLOADS for c in pod_spec(d)["containers"]]
    assert not [i for i in images if "fakes" in i or "mailpit" in i]
    [realm] = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"].startswith("keycloak-realm")]
    clients = yaml.safe_load(realm["data"]["realm-ai-platform.json"])["clients"]
    assert all(not c.get("directAccessGrantsEnabled") for c in clients if c.get("publicClient"))
    # B12：implicit 授權一律不開（Keycloak 匯入時沒寫就是關閉）；機密 client（API）也不開密碼授權
    assert not [c["clientId"] for c in clients if c.get("implicitFlowEnabled")]
    assert not [c["clientId"] for c in clients if c.get("directAccessGrantsEnabled")]
    [api_env] = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"].startswith("api-env")]
    assert api_env["data"]["LLM_MODEL_SOURCE"] == "huggingface"   # fake 模型來源只在 kind
    assert api_env["data"]["LLM_BASE_URL"] == "http://ollama:11434"
    [ollama] = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "ollama"]
    assert ollama["spec"]["ingress"] == [{"from": [{"podSelector": {"matchLabels": {"app": "api"}}}],
                                          "ports": [{"port": 11434, "protocol": "TCP"}]}]
    assert not [p for p in docs if p["kind"] == "NetworkPolicy" and p["metadata"]["name"] == "backend-only"
                and "ollama" in str(p["spec"]["podSelector"])]


def test_upstream_images_match_compose():
    """映像版本只改 components/images；compose 換了版本而這裡沒跟上（或反過來）就失敗。"""
    component = yaml.safe_load((K8S / "components/images/kustomization.yaml").read_text(encoding="utf-8"))
    k8s = {str(parse_image(e["newName"] + (f":{e['newTag']}" if e.get("newTag") else "")
                           + (f"@{e['digest']}" if e.get("digest") else "")))
           for e in component["images"] if not e["newName"].startswith("platform-")}
    compose = set()
    for path in LOCAL.glob("compose*.yaml"):
        for svc in (yaml.safe_load(path.read_text(encoding="utf-8")).get("services") or {}).values():
            if "image" in svc and not str(svc["image"]).startswith("platform-"):
                compose.add(str(parse_image(svc["image"])))
    # compose 的 postgres:16-alpine 只用在沒有 LLM 疊加檔時與 fhir-db-init；叢集一律用 pgvector（含 LLM）
    assert k8s == compose - {"docker.io/library/postgres:16-alpine"}


PLATFORM_DB = "@postgres:5432/platform"


def _env(container: dict) -> dict:
    return {e["name"]: e.get("value", e.get("valueFrom")) for e in container.get("env", [])}


def test_tc_ss_07_platform_programs_use_the_app_database_account(rendered):
    """TC-SS-07：連平台資料庫的程式（api、fhir-worker、bootstrap-admin、seed）一律用 platform_app；
    擁有者 platform 只出現在 db-init（建表與授權）。"""
    _, docs = rendered
    seen = set()
    for d in docs:
        if d["kind"] not in WORKLOADS:
            continue
        spec = pod_spec(d)
        for c in spec.get("initContainers", []) + spec["containers"]:
            env = _env(c)
            for name, value in env.items():
                if not isinstance(value, str) or PLATFORM_DB not in value:
                    continue
                if (d["metadata"]["name"], name) == ("db-init", "DATABASE_OWNER_URL"):
                    assert value.startswith("postgresql+psycopg://platform:$(POSTGRES_PASSWORD)@")
                    assert env["APP_DB_USER"] == "platform_app"
                    assert env["APP_DB_PASSWORD"] == {"secretKeyRef": {"name": "platform-secrets",
                                                                      "key": "POSTGRES_APP_PASSWORD"}}
                    seen.add("db-init")
                    continue
                assert name == "DATABASE_URL", (d["metadata"]["name"], name)
                assert value.startswith("postgresql+psycopg://platform_app:$(POSTGRES_APP_PASSWORD)@"), d["metadata"]
                assert "POSTGRES_PASSWORD" not in env, (d["metadata"]["name"], "不需要擁有者密碼")
                seen.add(d["metadata"]["name"])
    assert {"db-init", "api", "fhir-worker", "bootstrap-admin"} <= seen


def test_db_init_creates_tables_before_the_api_needs_them(rendered):
    _, docs = rendered
    (job,) = [d for d in docs if d["kind"] == "CronJob" and d["metadata"]["name"] == "db-init"]
    spec = pod_spec(job)
    assert [c["name"] for c in spec["initContainers"]] == ["databases"]
    (main,) = spec["containers"]
    assert main["command"][-2:] == ["-m", "app.db_init"]
    assert main["image"].split("@")[0].split(":")[0].endswith("api")
    assert main["securityContext"]["runAsNonRoot"] is True


def test_create_secrets_has_the_app_database_password():
    text = (K8S / "create-secrets.sh").read_text(encoding="utf-8")
    keys = subprocess.run(["bash", str(K8S / "create-secrets.sh"), "--print-keys"], capture_output=True,
                          text=True, check=True).stdout.split()
    assert "POSTGRES_APP_PASSWORD" in keys
    assert "[POSTGRES_APP_PASSWORD]=platform-app-dev" in text


def test_compose_platform_programs_use_the_app_database_account():
    compose = yaml.safe_load((LOCAL / "compose.yaml").read_text(encoding="utf-8"))["services"]
    fhir = yaml.safe_load((LOCAL / "compose.fhir.yaml").read_text(encoding="utf-8"))["services"]
    for service in (compose["api"], fhir["fhir-worker"]):
        assert service["environment"]["DATABASE_URL"].startswith("postgresql+psycopg://platform_app:")
        assert service["depends_on"]["db-init"] == {"condition": "service_completed_successfully"}
    init = compose["db-init"]
    assert init["command"][-2:] == ["-m", "app.db_init"]
    assert init["environment"]["DATABASE_OWNER_URL"].startswith("postgresql+psycopg://platform:")


def test_jobs_can_only_reach_dns_and_the_api(rendered):
    """M2 缺口 1：訓練與推論 Job 可能跑使用者匯入的程式，對外只能連 DNS 與平台 API 的工作 I/O。"""
    _, docs = rendered
    [policy] = [d for d in docs if (d["kind"], d["metadata"]["name"]) == JOBS_POLICY]
    spec = policy["spec"]
    assert policy["metadata"]["namespace"] == "platform-jobs" and spec["podSelector"] == {}
    assert sorted(spec["policyTypes"]) == ["Egress", "Ingress"] and not spec.get("ingress")
    rules = {(r["to"][0]["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"],
              tuple(sorted(r["to"][0]["podSelector"]["matchLabels"].items())),
              tuple(sorted((p["port"], p["protocol"]) for p in r["ports"]))) for r in spec["egress"]}
    assert rules == {("kube-system", (("k8s-app", "kube-dns"),), ((53, "TCP"), (53, "UDP"))),
                     ("ai-platform", (("app", "api"),), ((8000, "TCP"),))}
    assert all(len(r["to"]) == 1 for r in spec["egress"])
    others = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"].get("namespace") == "platform-jobs"
              and d is not policy]
    assert others == [], "platform-jobs 不能有其他放寬的政策"


# 水平擴充元件（招標九-4、十一-11）：只給確認可多份的無狀態服務
AUTOSCALED = {"api", "web", "apisix", "hapi", "fhir-worker", "ohif"}


def test_autoscaling_component_targets_only_stateless_services(tmp_path):
    if shutil.which("kubectl") is None:
        pytest.skip("需要 kubectl")
    import os
    rel = lambda p: os.path.relpath(p, tmp_path)   # noqa: E731
    (tmp_path / "kustomization.yaml").write_text(
        "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\n"
        f"resources: [{rel(K8S / 'overlays/production')}]\n"
        f"components: [{rel(K8S / 'components/autoscaling')}]\n", encoding="utf-8")
    out = subprocess.run(["kubectl", "kustomize", str(tmp_path)], check=True, capture_output=True, text=True).stdout
    docs = [d for d in yaml.safe_load_all(out) if d]
    hpas = {d["metadata"]["name"]: d for d in docs if d["kind"] == "HorizontalPodAutoscaler"}
    assert set(hpas) == AUTOSCALED
    deployments = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Deployment"}
    for name, hpa in hpas.items():
        assert hpa["metadata"]["namespace"] == "ai-platform"
        assert hpa["spec"]["scaleTargetRef"] == {"apiVersion": "apps/v1", "kind": "Deployment", "name": name}
        assert (hpa["spec"]["minReplicas"], hpa["spec"]["maxReplicas"]) == (1, 3)
        assert hpa["spec"]["metrics"] == [{"type": "Resource", "resource": {
            "name": "cpu", "target": {"type": "Utilization", "averageUtilization": 70}}}]
        # 份數交給 HPA（helm upgrade 不會改回 1）；HPA 以 requests 為分母，每個容器都要有 CPU requests
        assert "replicas" not in deployments[name]["spec"], name
        for c in pod_spec(deployments[name])["containers"]:
            assert c["resources"]["requests"]["cpu"], (name, c["name"])
    # 有狀態或份數另有限制的服務不自動擴充，仍固定 1 份
    for name in ("keycloak", "wiki", "inference", "monai-autolabel", "ollama", "monai-label"):
        assert deployments[name]["spec"]["replicas"] == 1, name
    assert not [d for d in docs if d["kind"] == "StatefulSet" and d["metadata"]["name"] in hpas]


def test_grpc_inference_component_only_lets_traefik_reach_the_grpc_port(tmp_path):
    """招標七-8：gRPC 推論介面。api 開 50051（GRPC_PORT）、Traefik 入口 grpc 以 h2c 轉進來、網路政策只開給 Traefik。"""
    if shutil.which("kubectl") is None:
        pytest.skip("需要 kubectl")
    import os
    rel = lambda p: os.path.relpath(p, tmp_path)   # noqa: E731
    (tmp_path / "kustomization.yaml").write_text(
        "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\n"
        f"resources: [{rel(K8S / 'overlays/production')}]\n"
        f"components: [{rel(K8S / 'components/grpc-inference')}]\n", encoding="utf-8")
    out = subprocess.run(["kubectl", "kustomize", str(tmp_path)], check=True, capture_output=True, text=True).stdout
    docs = [d for d in yaml.safe_load_all(out) if d]
    find = lambda kind, name: next(d for d in docs if d["kind"] == kind and d["metadata"]["name"] == name)  # noqa: E731
    [api] = pod_spec(find("Deployment", "api"))["containers"]
    assert {"name": "GRPC_PORT", "value": "50051"} in api["env"]
    assert {"name": "grpc", "containerPort": 50051, "protocol": "TCP"} in api["ports"]
    svc = find("Service", "api-grpc")
    assert svc["metadata"]["namespace"] == "ai-platform" and svc["spec"].get("type", "ClusterIP") == "ClusterIP"
    assert svc["metadata"]["annotations"]["traefik.ingress.kubernetes.io/service.serversscheme"] == "h2c"
    assert [p["port"] for p in svc["spec"]["ports"]] == [50051]
    ing = find("Ingress", "ai-platform-grpc")
    notes = ing["metadata"]["annotations"]
    assert notes["traefik.ingress.kubernetes.io/router.tls"] == "true"
    traefik = yaml.safe_load(yaml.safe_load(
        (PLATFORM / "deploy/production-monitoring/traefik-config.yaml").read_text(encoding="utf-8"))
        ["spec"]["valuesContent"])["ports"]
    entry = traefik[notes["traefik.ingress.kubernetes.io/router.entrypoints"]]
    assert entry["exposedPort"] == 50051 and entry["http"]["tls"]["enabled"] is True
    assert ing["spec"]["rules"][0]["http"]["paths"][0]["backend"]["service"] == {"name": "api-grpc", "port": {"number": 50051}}
    # 50051 只有 Traefik 能連；其他允許連 api 的政策都只開 8000
    for policy in (d for d in docs if d["kind"] == "NetworkPolicy"
                   and d["spec"]["podSelector"].get("matchLabels", {}).get("app") == "api"):
        for rule in policy["spec"]["ingress"]:
            ports = {p["port"] for p in rule["ports"]}
            if 50051 in ports:
                assert policy["metadata"]["name"] == "api-grpc-from-traefik" and ports == {50051}
                assert rule["from"] == [{"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "kube-system"}},
                                         "podSelector": {"matchLabels": {"app.kubernetes.io/name": "traefik"}}}]
            else:
                assert ports == {8000}, policy["metadata"]["name"]


def test_hl7_mllp_component_only_opens_mllp_to_hospital_networks(tmp_path):
    """院方介接：HL7 V2 MLLP 接收（預設不啟用）。NodePort 保留來源 IP、只放行院內私有網段、與其他平台 Pod 同樣的限制。"""
    if shutil.which("kubectl") is None:
        pytest.skip("需要 kubectl")
    import os
    rel = lambda p: os.path.relpath(p, tmp_path)   # noqa: E731
    (tmp_path / "kustomization.yaml").write_text(
        "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\n"
        f"resources: [{rel(K8S / 'overlays/production')}]\n"
        f"components: [{rel(K8S / 'components/hl7-mllp')}]\n", encoding="utf-8")
    out = subprocess.run(["kubectl", "kustomize", str(tmp_path)], check=True, capture_output=True, text=True).stdout
    docs = [d for d in yaml.safe_load_all(out) if d]
    find = lambda kind, name: next(d for d in docs if d["kind"] == kind and d["metadata"]["name"] == name)  # noqa: E731
    deployment = find("Deployment", "hl7-mllp")
    spec = pod_spec(deployment)
    [c] = spec["containers"]
    assert deployment["metadata"]["namespace"] == "ai-platform"
    # 與平台 API 同一個映像（元件放進 overlay 的 components 時，images 元件會換成同一個版本）
    assert c["command"][-2:] == ["-m", "app.fhir.mllp"] and c["image"].split(":")[0].endswith("ai-platform/api")
    assert spec["nodeSelector"] == {"platform/pool": "cpu-web"} and spec["automountServiceAccountToken"] is False
    assert spec["enableServiceLinks"] is False and "cpu" in c["resources"]["limits"]
    assert "readinessProbe" in c and c["livenessProbe"]["failureThreshold"] >= 6
    assert "platform_app" in next(e["value"] for e in c["env"] if e["name"] == "DATABASE_URL")
    svc = find("Service", "hl7-mllp")
    assert svc["spec"]["type"] == "NodePort" and svc["spec"]["externalTrafficPolicy"] == "Local"
    assert [(p["port"], p["nodePort"]) for p in svc["spec"]["ports"]] == [(2575, 30575)]
    policy = find("NetworkPolicy", "hl7-mllp-from-hospital")
    [rule] = policy["spec"]["ingress"]
    assert [p["port"] for p in rule["ports"]] == [2575]
    assert {b["ipBlock"]["cidr"] for b in rule["from"]} == {"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"}
    assert all(set(b) == {"ipBlock"} for b in rule["from"])


def test_fhir_ingest_component_sends_platform_writes_to_a_private_hapi(tmp_path):
    """十一-3：平台自己的 FHIR 寫入改送 hapi-ingest（不跑請求驗證，平台送出前已驗證）；Gateway 的 FHIR REST 仍到 hapi
    （請求驗證開著、照舊 HPA）。hapi-ingest 只有平台程式連得到，與 hapi 相同的映像、資料庫與資源限制。"""
    if shutil.which("kubectl") is None:
        pytest.skip("需要 kubectl")
    import os
    rel = lambda p: os.path.relpath(p, tmp_path)   # noqa: E731
    (tmp_path / "kustomization.yaml").write_text(
        "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\n"
        f"resources: [{rel(K8S / 'overlays/production')}]\n"
        f"components: [{rel(K8S / 'components/fhir-ingest')}]\n", encoding="utf-8")
    out = subprocess.run(["kubectl", "kustomize", str(tmp_path)], check=True, capture_output=True, text=True).stdout
    docs = [d for d in yaml.safe_load_all(out) if d]
    find = lambda kind, name: next(d for d in docs if d["kind"] == kind and d["metadata"]["name"] == name)  # noqa: E731
    env = lambda d: {e["name"]: e.get("value") for e in pod_spec(d)["containers"][0]["env"]}  # noqa: E731
    ingest, gateway = find("Deployment", "hapi-ingest"), find("Deployment", "hapi")
    assert ingest["metadata"]["namespace"] == "ai-platform" and ingest["spec"]["replicas"] == 1
    assert env(ingest)["hapi.fhir.validation.requests_enabled"] == "false"
    assert env(gateway)["hapi.fhir.validation.requests_enabled"] == "true"
    # 除了請求驗證，設定與 hapi 相同（同一個資料庫、同樣的多租戶設定與資源限制）
    differ = {k for k in env(ingest).keys() | env(gateway).keys() if env(ingest).get(k) != env(gateway).get(k)}
    assert differ == {"hapi.fhir.validation.requests_enabled"}
    [ci], [cg] = pod_spec(ingest)["containers"], pod_spec(gateway)["containers"]
    assert ci["resources"] == cg["resources"] and ci["image"].split(":")[0].endswith("hapi")
    assert pod_spec(ingest)["nodeSelector"] == {"platform/pool": "cpu-web"}
    # 平台程式的 FHIR_URL 指向 hapi-ingest；Gateway 的上游仍是 hapi
    api_env = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"].startswith("api-env"))
    assert api_env["data"]["FHIR_URL"] == "http://hapi-ingest:8080/fhir"
    # 只有平台程式（platform/backend）連得到，Gateway 連不到
    [rule] = find("NetworkPolicy", "hapi-ingest")["spec"]["ingress"]
    assert rule["from"] == [{"podSelector": {"matchLabels": {"platform/backend": "true"}}}]
    assert [p["port"] for p in rule["ports"]] == [8080]
    assert find("Service", "hapi-ingest")["spec"]["selector"] == {"app": "hapi-ingest"}
