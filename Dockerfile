FROM scratch AS source
ADD hanchang-server-20261217.tar.gz /src/

FROM node:24-bookworm-slim AS builder
WORKDIR /app
ENV npm_config_jobs=1 npm_config_maxsockets=4 npm_config_update_notifier=false GOMAXPROCS=1
COPY --from=source /src/hanchang-server/deploy/public/web/package*.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund --include=optional
COPY --from=source /src/hanchang-server/client/ ./client/
COPY --from=source /src/hanchang-server/shared/ ./shared/
COPY --from=source /src/hanchang-server/server/audioshift/LICENSE* ./server/audioshift/
COPY --from=source /src/hanchang-server/THIRD-PARTY-NOTICES.md ./
COPY --from=source /src/hanchang-server/scripts/build.mjs ./scripts/build.mjs
RUN npm run build && test -s dist/index.html && test -s dist/app.js && test -s dist/app.css && test -s dist/capture-worklet.js

FROM node:24-bookworm-slim
WORKDIR /app
# Keep the two build stages sequential on small hosts.
COPY --from=builder /app/dist/ ./dist/
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3220 DATA_DIR=/var/lib/han-sing \
    PYTHON=/opt/venv/bin/python RECORDING_PYTHON=/opt/venv/bin/python \
    PYTHONDONTWRITEBYTECODE=1 PYTHONUTF8=1 PYTHONUNBUFFERED=1 \
    OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 \
    HAN_PROGRAMME_KBPS=320 HAN_DEFER_EXPORTS=1 \
    npm_config_jobs=1 npm_config_maxsockets=4 npm_config_update_notifier=false
COPY --from=source /src/hanchang-server/deploy/public/api/package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates python3 python3-venv ffmpeg libopus0 libsndfile1 libgomp1 fonts-noto-cjk util-linux \
    && rm -rf /var/lib/apt/lists/* && python3 -m venv /opt/venv
COPY --from=source /src/hanchang-server/requirements.txt ./
RUN /opt/venv/bin/python -m pip install --no-cache-dir --disable-pip-version-check --only-binary=:all: -r requirements.txt \
    && install -d -m 0700 -o node -g node /var/lib/han-sing \
    && install -m 0600 -o node -g node /dev/null /var/lib/han-sing/.volume
COPY --from=source /src/hanchang-server/server/ ./server/
COPY --from=source /src/hanchang-server/shared/ ./shared/
COPY --from=source /src/hanchang-server/deploy/public/smoke.mjs ./smoke.mjs
USER node
RUN node smoke.mjs
EXPOSE 3220
CMD ["node","--max-old-space-size=256","server/index.mjs"]
