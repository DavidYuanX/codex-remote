# 插件开发

Codex Remote 的插件运行在 Connector 侧。Relay 只转发经过权限校验的请求，不直接执行插件代码。

## 生命周期

1. 管理员在设备插件页选择插件
2. Connector 下载插件包并校验摘要
3. Connector 检查最低版本、工作区文件和兼容性
4. 用户调用插件声明的动作
5. Connector 执行动作并把结果返回 Web

## 插件包结构

```text
<plugin-id>/<version>/
├─ plugin.json
└─ index.js
```

`plugin.json` 示例：

```json
{
  "id": "example.workspace-tool",
  "name": "Workspace Tool",
  "version": "1.0.0",
  "description": "Example workspace plugin",
  "entry": "index.js",
  "minConnectorVersion": "0.4.0",
  "requirements": {
    "workspaceFiles": ["workspace-tool/package.json"]
  },
  "actions": [
    {
      "id": "status",
      "name": "查看状态",
      "description": "读取工作区状态",
      "kind": "read"
    }
  ]
}
```

`index.js` 必须导出 `createPlugin(context)`：

```js
export function createPlugin(context) {
  return {
    manifest: {
      id: "example.workspace-tool",
      name: "Workspace Tool",
      version: "1.0.0",
      description: "Example workspace plugin",
      actions: [
        { id: "status", name: "查看状态", description: "读取工作区状态", kind: "read" }
      ]
    },
    isAvailable() {
      return Boolean(context.workspaceRoot);
    },
    async invoke(action) {
      return {
        action,
        workspaceRoot: context.workspaceRoot
      };
    }
  };
}
```

## 安全边界

- 插件必须声明可执行动作，写入动作应由部署者明确审查
- 插件不能绕过 Connector 的 `allowedRoots`
- 不要把账号密码、Cookie、Token 或私钥写进插件包
- 生产插件应当固定版本并校验 SHA-256
- 业务插件可以放在私有仓库中分发，不需要进入本仓库
