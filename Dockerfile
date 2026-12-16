# QwenWork Gateway —— 最小镜像（纯 Node，无第三方依赖）
#
# 构建：docker build -t qwenworktoapi .
# 运行：docker run -d -p 12345:12345 \
#         -v "$PWD/data:/data" \
#         -v "$PWD/qoder_auth_wasm_bg.wasm:/app/qoder_auth_wasm_bg.wasm:ro" \
#         qwenworktoapi
#
# 说明：签名组件（*.wasm）受上游许可限制，不随镜像分发。首次运行前先在宿主机执行
#   node scripts/fetch-wasm.mjs
# 或从已安装的千问办公客户端里拷出 qoder_auth_wasm_bg.wasm。
FROM node:22-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=12345 \
    QW_DATA_DIR=/data

WORKDIR /app

# 零依赖：只拷运行期需要的文件，node_modules 不存在
COPY package.json ./
COPY server.mjs panel.html panel_theme.css ./
COPY lib ./lib

RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 12345

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||12345)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]