import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { Relay } from "./relay.js";
import { Store } from "./store.js";
import { installWebSocketServer } from "./ws.js";

const config = loadConfig();
const store = new Store(config.dataDir, config.retentionDays);
store.ensureAdmin(config.adminUsername, config.adminPassword);
store.cleanup();

const relay = new Relay(store);
const app = buildApp(config, store, relay);
const closeWs = installWebSocketServer(app.server, relay, store, config);

const cleanupTimer = setInterval(() => {
  try {
    store.cleanup();
  } catch (error) {
    app.log.error(error, "event cleanup failed");
  }
}, 60 * 60_000);
cleanupTimer.unref();

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, "shutting down");
  clearInterval(cleanupTimer);
  closeWs();
  await app.close();
  store.close();
  process.exit(0);
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await app.listen({ host: config.host, port: config.port });
  const installRoot = process.env.CODEX_REMOTE_HOME;
  if (installRoot) {
    try {
      const healthPath = path.join(installRoot, "relay-health.json");
      mkdirSync(path.dirname(healthPath), { recursive: true });
      writeFileSync(
        healthPath,
        `${JSON.stringify(
          {
            version: config.version,
            updatedAt: Date.now(),
            host: config.host,
            port: config.port,
          },
          null,
          2,
        )}
`,
        { mode: 0o600 },
      );
    } catch (error) {
      app.log.error(error, "failed to write relay health state");
    }
  }
  app.log.info(
    {
      url: `http://${config.host}:${config.port}`,
      webDist: config.webDist,
      dataDir: config.dataDir,
    },
    "Codex Remote relay is ready",
  );
} catch (error) {
  app.log.error(error);
  store.close();
  process.exit(1);
}
