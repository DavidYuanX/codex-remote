import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CONNECTOR_INSTALL_MODE, CONNECTOR_VERSION } from "./build-info.js";
import { connectorHealthPath, installRootFromModule } from "./install-root.js";
import { CodexAppServer } from "./codex-app-server.js";
import { CodexProviderRouter } from "./codex-provider-router.js";
import { JobFollowUpDispatcher } from "./job-followup-dispatcher.js";
import { JobManager } from "./job-manager.js";
import {
  configPath,
  loadConfig,
  normalizeAllowedRoots,
  normalizeServerUrl,
  saveConfig,
  type ConnectorConfig,
} from "./config.js";
import { RelayClient } from "./relay-client.js";
import { ModelConfigService } from "./model-config-service.js";
import { PluginManager } from "./plugins/manager.js";
import { SessionManager } from "./session-manager.js";
import { TerminalManager } from "./terminal-manager.js";
import { readConnectorUpdateState } from "./update-state.js";

const HELP = `Codex Remote Connector

Usage:
  codex-remote-connector connect --server <url> --code <code> [options]
  codex-remote-connector run
  codex-remote-connector status
  codex-remote-connector preflight

Options for connect:
  --server <url>             Relay server URL, for example https://codex.example.com
  --code <code>              One-time pairing code from the web UI
  --name <name>              Name shown for this workstation
  --allowed-root <path>      Workspace root the remote UI may control (repeatable)
  --no-run                   Save pairing config and exit without starting Connector

Environment:
  CODEX_BIN                  Path to the Codex executable (default: codex)
  CODEX_REMOTE_CONFIG        Override the connector config path
`;

function parseConnectorArgs(): {
  command: string;
  values: Record<string, unknown>;
} {
  const parsed = parseArgs({
    allowPositionals: true,
    options: {
      server: { type: "string" },
      code: { type: "string" },
      name: { type: "string" },
      "allowed-root": { type: "string", multiple: true },
      "no-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  return {
    command: parsed.positionals[0] || "help",
    values: parsed.values as Record<string, unknown>,
  };
}

async function claimPairing(input: {
  serverUrl: string;
  code: string;
  name: string;
}): Promise<{ deviceId: string; token: string }> {
  const response = await fetch(new URL("/api/pairing/claim", input.serverUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: input.code, name: input.name }),
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, any>;
  if (!response.ok) {
    throw new Error(String(payload.error || `Pairing failed with HTTP ${response.status}`));
  }
  if (!payload.deviceId || !payload.token) {
    throw new Error("Pairing response did not include device credentials");
  }
  return { deviceId: String(payload.deviceId), token: String(payload.token) };
}

async function connect(values: Record<string, unknown>): Promise<void> {
  const server = values.server ? String(values.server) : "";
  const code = values.code ? String(values.code) : "";
  if (!server || !code) {
    throw new Error("connect requires --server and --code");
  }
  const serverUrl = normalizeServerUrl(server);
  const name = values.name ? String(values.name) : os.hostname();
  const roots = normalizeAllowedRoots((values["allowed-root"] as string[] | undefined) || []);
  const credentials = await claimPairing({ serverUrl, code, name });
  const config: ConnectorConfig = {
    serverUrl,
    deviceId: credentials.deviceId,
    token: credentials.token,
    deviceName: name,
    allowedRoots: roots,
    createdAt: Date.now(),
  };
  saveConfig(config);
  console.log(`[connector] paired as ${credentials.deviceId}`);
  console.log(`[connector] config saved to ${configPath()}`);
  if (values["no-run"]) return;
  await runConnector(config);
}

async function preflight(): Promise<void> {
  const config = loadConfig();
  const modelConfig = new ModelConfigService();
  const codex = new CodexAppServer({
    launch: () => modelConfig.launchConfig(),
    onNotification: () => {},
    onServerRequest: () => {},
    onExit: () => {},
  });
  try {
    await codex.start();
    console.log(
      `[connector] preflight passed version=${CONNECTOR_VERSION} server=${config.serverUrl}`,
    );
  } finally {
    await codex.stop();
  }
}

function status(): void {
  const file = configPath();
  try {
    const config = loadConfig(file);
    console.log(
      JSON.stringify(
        {
          config: file,
          serverUrl: config.serverUrl,
          deviceId: config.deviceId,
          deviceName: config.deviceName,
          allowedRoots: config.allowedRoots,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

async function runConnector(config: ConnectorConfig): Promise<void> {
  let manager: SessionManager | null = null;
  let shuttingDown = false;
  const modelConfig = new ModelConfigService();
  const codex = new CodexProviderRouter(modelConfig, {
    onNotification: (method, params) => manager?.handleNotification(method, params),
    onServerRequest: (id, method, params) =>
      manager?.handleServerRequest(id, method, params),
    onProviderExit: (threadIds) => manager?.handleProviderExit(threadIds),
  });

  manager = new SessionManager(codex, config.deviceId, config.allowedRoots, undefined, undefined, modelConfig);
  const terminals = new TerminalManager(
    manager,
    config.deviceId,
    config.allowedRoots,
  );
  const jobs = new JobManager(manager, modelConfig, config.allowedRoots);
  const plugins = new PluginManager({
    sessionManager: manager,
    allowedRoots: config.allowedRoots,
  }, {
    serverUrl: config.serverUrl,
    connectorVersion: CONNECTOR_VERSION,
  });
  const installRoot = installRootFromModule(path.dirname(fileURLToPath(import.meta.url)));
  const healthPath = connectorHealthPath(installRoot);
  const relay = new RelayClient(config, manager, terminals, jobs, modelConfig, plugins, () => {
    if (CONNECTOR_INSTALL_MODE !== "installer") return;
    try {
      mkdirSync(path.dirname(healthPath), { recursive: true });
      writeFileSync(
        healthPath,
        `${JSON.stringify({
          version: CONNECTOR_VERSION,
          deviceId: config.deviceId,
          connectedAt: Date.now(),
        }, null, 2)}
`,
        { mode: 0o600 },
      );
    } catch (error) {
      console.error(`[connector] failed to write health state: ${String(error)}`);
    }
  }, () => readConnectorUpdateState(installRoot));
  const followups = new JobFollowUpDispatcher({
    probeParentActivity: (threadId) => manager.probeParentActivity(threadId),
    sendFollowUp: async (threadId, text, clientMessageId) => {
      return manager.sendAutomatedMessage(threadId, text, clientMessageId);
    },
  }, {
    emit: (event) => relay.sendEvent(event),
  });
  manager.onEvent = (event) => relay.sendEvent(event);
  manager.onSessions = (sessions) => relay.sendSessions(sessions);
  manager.onThreadIdle = (threadId) => {
    void followups.handleThreadIdle(threadId);
  };
  manager.onUserMessage = (threadId) => {
    void followups.handleUserMessage(threadId);
  };
  terminals.onEvent = (event) => relay.sendTerminal(event);
  jobs.onEvent = (event) => relay.sendJob(event);
  jobs.onSettled = (job) => {
    relay.sendEvent({
      eventId: `job-settled-${job.jobId}-${job.finishedAt || Date.now()}`,
      threadId: job.threadId,
      kind: "job.settled",
      at: job.finishedAt || Date.now(),
      payload: { job },
    });
    const output = jobs.snapshot(job.jobId).output;
    void followups.enqueue(job, output).catch((error) => {
      console.error(`[connector] failed to queue background follow-up: ${String(error)}`);
    });
  };

  await codex.start();
  console.log("[connector] Codex app-server initialized");
  await manager.refreshAndPublish();
  relay.start();
  await plugins.startAll();

  const refreshTimer = setInterval(() => {
    void manager?.refreshAndPublish().catch((error) => {
      console.error(`[connector] session refresh failed: ${error.message}`);
    });
  }, 30_000);
  refreshTimer.unref();

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(refreshTimer);
    await plugins.stopAll();
    relay.stop();
    terminals.shutdown();
    await jobs.stopAll();
    await codex.stop();
  };
  process.once("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });

  await new Promise<void>(() => {});
}

async function main(): Promise<void> {
  const { command, values } = parseConnectorArgs();
  if (values.help || command === "help" || command === "--help") {
    console.log(HELP);
    return;
  }
  if (command === "connect") {
    await connect(values);
    return;
  }
  if (command === "run") {
    await runConnector(loadConfig());
    return;
  }
  if (command === "status") {
    status();
    return;
  }
  if (command === "preflight") {
    await preflight();
    return;
  }
  console.error(`Unknown command: ${command}\n`);
  console.log(HELP);
  process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
