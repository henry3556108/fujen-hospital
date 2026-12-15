# Build context 是 platform/（需要 libs/tabular）：
#   docker build -f api/Dockerfile platform/    或    docker compose build api
#
# 兩階段：建置階段用 uv 安裝鎖定的套件；最終映像只有 Python 執行環境、.venv 與程式，
# 不含 uv、pip 與套件快取，並在建置時套用 Debian 已發布的安全更新（漏洞掃描見 platform/compliance）。
FROM python:3.12-slim-trixie AS build
COPY --from=ghcr.io/astral-sh/uv:0.11 /uv /usr/local/bin/uv
WORKDIR /app
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never UV_NO_CACHE=1
# pyproject 以 ../libs/tabular 路徑相依；映像內以一般（非 editable）方式安裝進 .venv
COPY libs/tabular /libs/tabular
COPY api/pyproject.toml api/uv.lock ./
RUN uv sync --frozen --no-dev --no-editable

# 批次匯入程式（platform/tools/importer）：依 uv.lock 下載相依套件（純 Python wheel），打包成院內電腦可離線安裝的 zip。
# 只把 zip、README、importer.json（約 0.6 MB）放進最終映像，網頁「匯入資料」的「下載批次匯入程式」由 API 提供。
FROM python:3.12-slim-trixie AS importer
COPY --from=ghcr.io/astral-sh/uv:0.11 /uv /usr/local/bin/uv
WORKDIR /src
COPY tools/importer/pyproject.toml tools/importer/uv.lock tools/importer/README.md tools/importer/package.py ./
COPY tools/importer/importer ./importer
COPY tools/importer/dist-files ./dist-files
RUN uv export --frozen --no-dev --no-emit-project -q -o /tmp/requirements.txt \
 && python -m pip download -q --disable-pip-version-check --require-hashes --only-binary=:all: --no-deps \
      -r /tmp/requirements.txt -d /tmp/wheels \
 && python package.py --wheels /tmp/wheels --out /importer-dist

FROM python:3.12-slim-trixie AS base
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
 && apt-get clean && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/log/apt /var/log/dpkg.log \
 && python -m pip uninstall -y -q pip && rm -rf /root/.cache \
 && useradd --uid 10001 --no-create-home app && mkdir -p /data/objects && chown app /data/objects
WORKDIR /app

FROM base AS runtime
COPY --from=build /app/.venv /app/.venv

# 發行版（客戶安裝包）：平台程式與結構式資料函式庫編譯成機器碼（.so），映像內沒有 .py 原始檔。
#   docker build -f api/Dockerfile --target release platform/      （見 platform/release/build-release.sh）
FROM build AS compile
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev && rm -rf /var/lib/apt/lists/* \
 && uv pip install --python /app/.venv/bin/python -q cython setuptools
COPY release/compile_py.py /tmp/compile_py.py
COPY api/app /app/app
RUN SITE=$(/app/.venv/bin/python -c "import tabular,os;print(os.path.dirname(tabular.__file__))") \
 && /app/.venv/bin/python /tmp/compile_py.py /app/app "$SITE" \
 && uv pip uninstall --python /app/.venv/bin/python -q cython setuptools

FROM base AS release
COPY --from=compile /app/.venv /app/.venv
COPY --from=compile /app/app ./app
COPY training/trainer/templates /app/training-templates
ENV TRAINING_TEMPLATES_DIR=/app/training-templates
COPY --from=importer /importer-dist /app/importer-dist
ENV IMPORTER_DIST_DIR=/app/importer-dist
USER app
CMD ["/app/.venv/bin/uvicorn", "app.asgi:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers"]

# 開發版（預設，compose build 用）：原始碼
FROM runtime
COPY api/app ./app
# WP5b：匯出訓練原始碼時打包的範本
COPY training/trainer/templates /app/training-templates
ENV TRAINING_TEMPLATES_DIR=/app/training-templates
# 四-1：網頁下載的批次匯入程式（版本與這個映像建置時的原始碼一致）
COPY --from=importer /importer-dist /app/importer-dist
ENV IMPORTER_DIST_DIR=/app/importer-dist
USER app
CMD ["/app/.venv/bin/uvicorn", "app.asgi:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers"]
