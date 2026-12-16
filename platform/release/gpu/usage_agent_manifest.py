"""由正式機的 gpu-usage-agent.yaml 產生安裝包（kind）用的版本，避免兩份定義分岔。
kind 的平台 API 在 compose（kind 的 Docker 網路），連不到 Pod IP：代理改用 hostNetwork，API 以 http://ai-platform-gpu:9411 查詢。"""
import sys

import yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1], encoding="utf-8")) if d]
out = []
for d in docs:
    if d["kind"] == "DaemonSet":
        s = d["spec"]["template"]["spec"]
        s["hostNetwork"] = True
        s["dnsPolicy"] = "ClusterFirstWithHostNet"
        c = s["containers"][0]
        c["image"] = "docker.io/library/platform-gpu-usage-agent:release"
        c["imagePullPolicy"] = "Never"
    out.append(d)
sys.stdout.write("# 由 build-release.sh 從 deploy/production-monitoring/gpu-usage-agent.yaml 產生，請勿手改\n")
sys.stdout.write(yaml.safe_dump_all(out, allow_unicode=True, sort_keys=False))
