# GPU 用量代理（agent.py，docs/specs/gpu-ticket-vram.md 9.5）。nvidia-smi 不在映像內：k3s 預設 runtime 是 nvidia，
# 容器設 NVIDIA_VISIBLE_DEVICES=all、NVIDIA_DRIVER_CAPABILITIES=utility 時由 NVIDIA Container Toolkit 掛入主機的 nvidia-smi。
# 部署定義：platform/deploy/production-monitoring/gpu-usage-agent.yaml（監控堆疊一起套用）。
# 建置並匯入正式機 k3s（tag 與 gpu-usage-agent.yaml 的 image 相同）：
#   docker build -t platform-gpu-usage-agent:20261215a platform/gpu-usage-agent
#   docker save platform-gpu-usage-agent:20261215a | sudo k3s ctr -n k8s.io images import -
FROM python:3.12-slim
WORKDIR /app
COPY agent.py /app/agent.py
ENV PYTHONUNBUFFERED=1
EXPOSE 9411
ENTRYPOINT ["python", "/app/agent.py"]
