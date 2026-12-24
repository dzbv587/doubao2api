FROM node:22-bookworm-slim

WORKDIR /app

# sharp 使用预编译原生二进制；glibc 基础镜像（bookworm-slim）比 alpine(musl) 更稳
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY src ./src
COPY public ./public
COPY cli ./cli

ENV NODE_ENV=production \
    DOB_HOST=0.0.0.0 \
    DOB_PORT=8787 \
    DOB_DATA_DIR=/app/data \
    TZ=Asia/Shanghai

VOLUME ["/app/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/health || exit 1

CMD ["node", "src/index.js"]
