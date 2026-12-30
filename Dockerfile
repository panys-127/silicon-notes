FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    DATA_FILE=/data/messages.json

COPY server.mjs ./
COPY src ./src
COPY public ./public
COPY data/messages.json /data/messages.json

# 说明：
# - Railway 的 Dockerfile 构建器不接受 VOLUME 指令，持久化由 Railway Volumes（挂载到 /data）负责。
# - Railway 以 root 身份挂载卷，容器因此保持 root 运行，保证 /data 可写（见 Railway Volumes 文档 Permissions）。
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O - "http://127.0.0.1:${PORT:-8787}/healthz" >/dev/null || exit 1

CMD ["node", "server.mjs"]
