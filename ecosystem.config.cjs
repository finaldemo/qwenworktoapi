// PM2 配置样例。
// 注意：客户端版本默认交给「自动发现」（lib/runtime.mjs 会扫本机已安装的千问办公客户端）。
// 只有自动发现失败（比如只放了单个 wasm、或装在非常规路径）时，才需要手动取消下面两行注释并改成你的版本；
// 写死版本后，一旦客户端升级，请求头与签名组件版本不一致会被上游 403。
module.exports = {
  apps: [{
    // 已部署的实例叫 qwenwork2api（老名字），这里保持一致，避免 pm2 里出现两个同名服务；
    // 新装可以直接改成 qwenworktoapi。
    name: 'qwenwork2api',
    script: 'server.mjs',
    cwd: __dirname,
    node_args: '--enable-source-maps',
    env: {
      PORT: '12345',
      NODE_ENV: 'production',
      TZ: 'Asia/Shanghai',
      // QWENWORK_CLIENT_VERSION: '2.6.2',
      // QWENWORK_RELEASE_VERSION: '2.6.2-26121502',
      REFRESH_MS: '600000'
    },
    autorestart: true,
    max_restarts: 20,
    restart_delay: 3000,
    // 优雅退出：Linux/macOS 下 SIGTERM 会等在途请求收尾（Windows 下 PM2 是强杀，靠原子写兜底）
    kill_timeout: 20000,
    // 内存异常（例如日志/媒体任务泄漏）时主动重启，而不是拖到 OOM
    max_memory_restart: '300M',
    exp_backoff_restart_delay: 100,
    time: true
  }]
}
