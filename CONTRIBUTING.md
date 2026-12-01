# Contributing

感谢你改进 Codex Remote。

## 提交前

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

## 规则

- 不要提交 `.env`、真实 Token、Cookie、私钥或运行数据
- 不要把公司内网地址、真实域名和生产部署配置提交到本仓库
- 插件必须明确声明动作类型和所需权限
- 安全相关改动需要说明威胁模型和失败时的行为
- 尽量保持 Relay、Connector、协议包和 Web 之间的边界清晰
