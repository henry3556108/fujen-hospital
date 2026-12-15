# platform-trainer：訓練 Job（python -m trainer.runner）與推論服務（uvicorn trainer.serve:app）共用的映像。
# Build context 是 platform/（需要 libs/tabular）：
#   docker build -f training/Dockerfile -t platform-trainer:dev platform/
#
# 兩階段：建置階段用 uv 安裝鎖定的套件（含 TensorFlow CPU）；最終映像只有 Python 執行環境與 .venv，
# 不含 uv、pip 與套件快取，並在建置時套用 Debian 已發布的安全更新（漏洞掃描見 platform/compliance）。
FROM python:3.12-slim-trixie AS build
COPY --from=ghcr.io/astral-sh/uv:0.11 /uv /usr/local/bin/uv
WORKDIR /app
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never UV_NO_CACHE=1
COPY libs/tabular /libs/tabular
COPY training/pyproject.toml training/uv.lock training/README.md ./
RUN uv sync --frozen --no-dev --no-editable --extra keras --no-install-project
COPY training/trainer ./trainer
RUN uv sync --frozen --no-dev --no-editable --extra keras

FROM python:3.12-slim-trixie AS base
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
 && apt-get clean && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/log/apt /var/log/dpkg.log \
 && python -m pip uninstall -y -q pip && rm -rf /root/.cache \
 && useradd --uid 10001 --no-create-home app && mkdir -p /work && chown app /work
WORKDIR /app
ENV TF_CPP_MIN_LOG_LEVEL=2 CUDA_VISIBLE_DEVICES="" PATH=/app/.venv/bin:$PATH

FROM base AS runtime
COPY --from=build /app/.venv /app/.venv

# 發行版（客戶安裝包）：trainer 與結構式資料函式庫編譯成機器碼（.so）。
# 訓練範本（trainer/templates）保持明文：契約要求使用者可匯出、修改後再執行。
# trainer/vram_guard 也保持明文：sitecustomize 要是 .py，Python 啟動時才會自動匯入（runner 把這個目錄放進子程式 PYTHONPATH；
# 編成 .so 會以套件名稱 trainer.vram_guard.sitecustomize 編譯，當成頂層 sitecustomize 自動匯入不可靠，VRAM 框架上限可能失效）。
FROM build AS compile
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev && rm -rf /var/lib/apt/lists/* \
 && uv pip install --python /app/.venv/bin/python -q cython setuptools
COPY release/compile_py.py /tmp/compile_py.py
RUN SITE=$(/app/.venv/bin/python -c "import site;print(site.getsitepackages()[0])") \
 && /app/.venv/bin/python /tmp/compile_py.py "$SITE/trainer" --keep templates --keep vram_guard \
 && /app/.venv/bin/python /tmp/compile_py.py "$SITE/tabular" \
 && uv pip uninstall --python /app/.venv/bin/python -q cython setuptools \
 && cp -r "$SITE/trainer" /app/trainer-compiled

FROM base AS release
COPY --from=compile /app/.venv /app/.venv
COPY --from=compile /app/trainer-compiled ./trainer
USER app
WORKDIR /work
CMD ["python", "-m", "trainer.runner"]

# 開發版（預設）：原始碼
FROM runtime
COPY training/trainer ./trainer
USER app
WORKDIR /work
CMD ["python", "-m", "trainer.runner"]
