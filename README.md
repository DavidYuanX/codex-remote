# Codex Remote

从手机或任意浏览器远程查看、继续和管理工作机上的 Codex 会话。

Codex Remote 是一个自托管的 Codex 远程控制框架：Relay 负责认证、授权和消息转发，Connector 运行在工作机上并主动连接 Relay，Codex 始终通过官方 `codex app-server` 的 stdio RPC 启动，不直接暴露公网端口。

> Codex Remote 是社区开源项目，不是 OpenAI 官方产品，也不代表 OpenAI 背书。

> **赞助商**
> Codex Remote 的持续维护由 [磐衡 AI 会员中心](https://vip.voyage2030.xyz/?utm_source=github&utm_medium=readme&utm_campaign=codex_remote) 赞助。磐衡提供 ChatGPT、Claude、Gemini、Grok 等 AI 会员与额度服务，支持支付宝付款。该链接为赞助推广，不影响项目的开源许可和代码独立性。

## 功能

- 多用户账号、设备归属和角色权限
- 设备级与会话级共享，支持只读和控制权限
- PWA 内实时查看 Codex 输出、工具调用和最终回复
- 新建会话、重命名、继续对话和中断执行
- 模型、推理强度、审批策略和终端操作
- 一次性配对码、设备撤销、审计日志和登录限流
- 跨机会话交接：把已有会话带到另一台工作机继续处理
- SQLite 持久化事件，支持断线续传
- 受控插件机制，可按 Connector 安装和更新独立插件包
- 通知、PWA 安装和移动端适配

## 它解决什么问题

- 离开电脑后，仍然可以查看 Codex 的实时输出和工具调用
- 命令需要审批时，不必回到工作机前操作
- 在手机上继续对话、中断任务或打开终端
- 不必为了远程控制给工作机开放公网入站端口
- 团队成员之间可以显式共享设备或单个会话
- 把已有任务交接给另一台工作机继续处理

## 为什么做 Codex Remote

Codex 很适合执行长任务，但任务运行后，人往往不能一直守在电脑前。实际使用中最常见的阻塞是：需要查看实时输出、确认一条命令、补充上下文，或者打开终端检查现场，而远程桌面和 SSH 都无法提供完整的 Codex 会话、审批和工具调用视图。

Codex Remote 因此把工作机上的 Codex 会话抽象成一个可远程访问的控制层。它不是 AI 聊天客户端，也不是云端 Agent 编排平台：Relay 负责认证和路由，Connector 在工作机上主动出站连接，并通过 stdio 管理官方 codex app-server。

目标是让用户离开工位后仍能继续处理任务，同时不要求工作机开放公网入站端口。

## 架构

```text
Browser / PWA
     │ HTTPS + WebSocket
     ▼
Relay
     ▲ WebSocket（Connector 主动连接）
     │
Connector
     │ stdio JSON-RPC
     ▼
codex app-server
```

Relay 不直接访问工作机文件系统。终端、会话、文件和审批能力都由 Connector 在其允许目录内执行，并由 Relay 再次校验权限。

## 环境要求

- Node.js `>= 22.13`，需要内置 `node:sqlite`
- pnpm `12.15.0`
- 支持 `codex app-server` 的 Codex CLI
- 使用公网域名时建议配置 HTTPS 反向代理

## 本地启动

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build

export ADMIN_USERNAME=admin
export ADMIN_PASSWORD='replace-with-a-long-random-password'
export COOKIE_SECURE=false

pnpm start:server
```

打开 `http://127.0.0.1:8787`，使用管理员账号登录。首次启动会把管理员密码哈希写入 SQLite；后续修改环境变量不会覆盖已保存的账号。

默认数据目录为 `./data`，也可以通过 `DATA_DIR` 指定。生产环境应使用 HTTPS、强密码和稳定的持久化目录。

## 配对 Connector

1. 在 Web 管理界面生成一次性配对码。
2. 在需要控制的工作机执行：

```bash
./scripts/codex-remote-connector connect \
  --server http://127.0.0.1:8787 \
  --code ABCD-EFGH \
  --name workstation \
  --allowed-root "$HOME/projects"
```

3. 配对完成后 Connector 会连接 Relay，并把设备显示在 Web 界面中。

`--allowed-root` 决定 Connector 可以访问的工作目录。不要直接授权整个用户主目录或系统根目录。

常驻运行：

```bash
./scripts/codex-remote-connector run
```

也可以通过 `CODEX_BIN` 指定 Codex 可执行文件：

```bash
CODEX_BIN="$HOME/.local/bin/codex" ./scripts/codex-remote-connector run
```

## 安全模型

- Relay 只负责认证、授权和消息转发
- Connector 主动出站连接，不要求开放入站端口
- 配对码一次性使用，并受时间限制
- 会话、终端、文件预览和审批请求均在服务端校验权限
- Connector 只能访问显式配置的 `allowedRoots`
- 支持登录限流、配对限流、CSP、设备撤销和审计日志
- 不在会话中引用时，默认不扫描 `.env`、SSH key 等凭据文件

安全问题和负责任披露方式见 [SECURITY.md](SECURITY.md)。

## 插件

插件运行在 Connector 侧，由 Relay 转发受控请求。插件可以声明所需的最低 Connector 版本、工作区文件和只读/写入动作。

插件开发说明见 [docs/plugins.md](docs/plugins.md)。插件代码由部署者自行审查和安装，核心仓库不内置任何业务插件。

## 跨机交接

跨机会话交接说明见 [docs/handoffs.md](docs/handoffs.md)。

## 开源范围

本仓库只包含框架源码、构建文件和开发文档，不包含：

- 私人或公司的生产部署配置
- 反向代理、systemd、launchd 和监控模板
- 内部业务插件
- 真实账号、域名、证书、Token 或运行数据

部署者需要根据自己的网络、安全策略和域名环境完成部署。

## 开发

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

开发入口：

```bash
pnpm dev:server
pnpm dev:web
pnpm dev:connector
```

## 贡献

欢迎提交 Issue、文档修正、插件接口改进和安全修复。提交前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

## License

本项目采用 [Apache License 2.0](LICENSE)。名称、Logo 和品牌使用规则见 [TRADEMARK.md](TRADEMARK.md)。
