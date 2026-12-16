# syntax=docker/dockerfile:1

# 自托管镜像：Next.js standalone 产物（node server.js），Node 24（node:sqlite 自 22.13 起免 flag，engines 要求 >=24）。
# 数据不进镜像：market.db / sim-trading.db / concept-data 全部运行时挂载（见 docker-compose.yml），
# 构建上下文经 .dockerignore 排除 dbdata/backups/concept-data/scripts，避免 standalone 文件追踪把 1.9G 库拷进产物。

# ---------- 依赖层 ----------
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# HUSKY=0：无 .git 的构建环境跳过钩子安装（husky 9 识别该变量直接返回）
RUN HUSKY=0 npm ci

# ---------- 构建层 ----------
FROM node:24-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# 全部数据页为 force-dynamic SSR，构建期不读 market.db / concept-data
RUN npm run build

# ---------- 运行层 ----------
FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    TZ=Asia/Shanghai
# wget：HEALTHCHECK 探针；tzdata：维护任务按本地时间判定交易日 / 收盘
RUN apk add --no-cache wget tzdata
COPY --from=build /app/public ./public
# standalone 产物不含 .next/static 与 public，需单独拷入；dbdata / concept-data 由 compose 挂载，不烤进镜像
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/healthz || exit 1
CMD ["node", "server.js"]
