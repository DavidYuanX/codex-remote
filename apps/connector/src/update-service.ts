import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONNECTOR_INSTALL_MODE } from "./build-info.js";
import { ConnectorError } from "./errors.js";
import { installRootFromModule } from "./install-root.js";

function envWithNodePath(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") || "PATH";
  env[pathKey] = `${path.dirname(process.execPath)}${path.delimiter}${env[pathKey] || ""}`;
  return env;
}

export class ConnectorUpdateService {
  constructor(private readonly serverUrl: string) {}

  start(): { started: true; installMode: "installer" } {
    if (CONNECTOR_INSTALL_MODE !== "installer") {
      throw new ConnectorError(
        "BAD_REQUEST",
        "This Connector is running from a source deployment; update it through the source deployment workflow",
      );
    }
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    const installRoot = installRootFromModule(moduleDir);
    const launcher = path.join(installRoot, "launcher", "dist", "index.js");
    if (!existsSync(launcher)) {
      throw new ConnectorError(
        "BAD_REQUEST",
        "Stable launcher is not installed. Run the standard Connector installer once before using online updates.",
      );
    }
    mkdirSync(installRoot, { recursive: true });
    const logFd = openSync(path.join(installRoot, "update.log"), "a", 0o600);
    try {
      const child = spawn(
        process.execPath,
        [
          launcher,
          "update",
          "--kind",
          "connector",
          "--server",
          this.serverUrl.replace(/\/$/, ""),
          "--install-root",
          installRoot,
        ],
        {
          detached: true,
          windowsHide: true,
          stdio: ["ignore", logFd, logFd],
          env: {
            ...envWithNodePath(),
            CODEX_REMOTE_INSTALL_MODE: "installer",
            CODEX_REMOTE_HOME: installRoot,
          },
        },
      );
      child.unref();
    } finally {
      closeSync(logFd);
    }
    return { started: true, installMode: "installer" };
  }
}
