import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const RELEASE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA1FRND2+KSI1DKsHwIQwYI87QbBszV35lP1YMOfTerzo=
-----END PUBLIC KEY-----`;

const ACTIVE_UPDATE_STATUSES = new Set<ConnectorUpdateState["status"]>([
  "downloading",
  "verifying",
  "preflight",
  "activating",
  "waiting-health",
]);

const TERMINAL_UPDATE_STATUSES = new Set<ConnectorUpdateState["status"]>([
  "healthy",
  "failed",
  "rolled-back",
]);

export type LauncherKind = "connector" | "relay";

export type ConnectorUpdateStatus =
  | "downloading"
  | "verifying"
  | "preflight"
  | "activating"
  | "waiting-health"
  | "healthy"
  | "failed"
  | "rolled-back";

export type ConnectorUpdateState = {
  attemptId: string;
  status: ConnectorUpdateStatus;
  fromVersion: string | null;
  toVersion: string | null;
  startedAt: number;
  updatedAt: number;
  error?: string | null;
  message?: string | null;
};

export type CurrentPointer = {
  version: string;
  releasePath: string;
  updatedAt: number;
  attemptId?: string | null;
};

type ReleaseArtifact = {
  version: string;
  platform: string;
  arch: string;
  url: string;
  sha256: string;
};

type ReleaseManifest = {
  releaseVersion: string;
  connectors: ReleaseArtifact[];
  relays: ReleaseArtifact[];
};

type LauncherPaths = {
  current: string;
  launcherState: string;
  updateState: string;
  updateLog: string;
  restartRequest: string;
  updateLock: string;
  connectorHealth: string;
  relayHealth: string;
  releases: string;
};

function launcherPaths(installRoot: string): LauncherPaths {
  return {
    current: path.join(installRoot, "current.json"),
    launcherState: path.join(installRoot, "launcher-state.json"),
    updateState: path.join(installRoot, "update-state.json"),
    updateLog: path.join(installRoot, "update.log"),
    restartRequest: path.join(installRoot, "restart-request.json"),
    updateLock: path.join(installRoot, "update.lock"),
    connectorHealth: path.join(installRoot, "connector-health.json"),
    relayHealth: path.join(installRoot, "relay-health.json"),
    releases: path.join(installRoot, "releases"),
  };
}

export function isActiveUpdateStatus(status: ConnectorUpdateStatus): boolean {
  return ACTIVE_UPDATE_STATUSES.has(status);
}

export function isTerminalUpdateStatus(status: ConnectorUpdateStatus): boolean {
  return TERMINAL_UPDATE_STATUSES.has(status);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as T;
  } catch {
    return null;
  }
}

function writeJsonAtomic(file: string, value: unknown, mode = 0o600): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  try {
    renameSync(temp, file);
  } catch (error) {
    if (process.platform !== "win32" || !["EEXIST", "EPERM"].includes((error as NodeJS.ErrnoException).code || "")) {
      throw error;
    }
    rmSync(file, { force: true });
    renameSync(temp, file);
  }
}

export function readCurrentPointer(installRoot: string): CurrentPointer | null {
  const pointer = readJson<CurrentPointer>(launcherPaths(installRoot).current);
  if (!pointer?.version || !pointer.releasePath) return null;
  return pointer;
}

export function writeCurrentPointer(installRoot: string, pointer: CurrentPointer): void {
  writeJsonAtomic(launcherPaths(installRoot).current, pointer, 0o644);
}

export function readUpdateState(installRoot: string): ConnectorUpdateState | null {
  return readJson<ConnectorUpdateState>(launcherPaths(installRoot).updateState);
}

export function writeUpdateState(
  installRoot: string,
  state: ConnectorUpdateState,
): void {
  writeJsonAtomic(launcherPaths(installRoot).updateState, state);
}

export function selectReleaseArtifact(
  manifest: ReleaseManifest,
  kind: LauncherKind,
  platform: NodeJS.Platform,
  arch: string,
): ReleaseArtifact {
  const artifacts = kind === "connector" ? manifest.connectors : manifest.relays;
  const artifact = artifacts.find(
    (entry) =>
      entry.version === manifest.releaseVersion &&
      entry.platform === platform &&
      entry.arch === arch,
  );
  if (!artifact) {
    throw new Error(`No ${platform}/${arch} ${kind} artifact in release ${manifest.releaseVersion}`);
  }
  return artifact;
}

function appendUpdateLog(installRoot: string, message: string): void {
  try {
    mkdirSync(installRoot, { recursive: true });
    appendFileSync(launcherPaths(installRoot).updateLog, `${new Date().toISOString()} ${message}\n`, {
      mode: 0o600,
    });
  } catch {
    // Logging must not break the updater.
  }
}

function updateState(
  installRoot: string,
  base: ConnectorUpdateState,
  status: ConnectorUpdateStatus,
  input: { message?: string; error?: string | null } = {},
): ConnectorUpdateState {
  const next: ConnectorUpdateState = {
    ...base,
    status,
    updatedAt: Date.now(),
    message: input.message || null,
    error: input.error || null,
  };
  writeUpdateState(installRoot, next);
  appendUpdateLog(
    installRoot,
    `${next.attemptId} ${status}${input.message ? `: ${input.message}` : ""}${input.error ? `: ${input.error}` : ""}`,
  );
  return next;
}

function currentEntry(
  installRoot: string,
  pointer: CurrentPointer,
  kind: LauncherKind,
): { entry: string; args: string[] } {
  const releaseRoot = path.resolve(installRoot, pointer.releasePath);
  if (kind === "relay") {
    return { entry: path.join(releaseRoot, "server", "dist", "index.js"), args: [] };
  }
  return {
    entry: path.join(releaseRoot, "apps", "connector", "dist", "index.js"),
    args: ["run"],
  };
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`Download failed: ${url} HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function runChecked(
  command: string,
  args: string[],
  options: { timeout?: number; env?: NodeJS.ProcessEnv } = {},
): void {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: options.timeout,
    env: options.env || process.env,
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} failed (${result.status ?? "signal"}): ${result.stderr || result.stdout || "unknown error"}`,
    );
  }
}

function powershellQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function extractArtifact(
  archivePath: string,
  destination: string,
  artifactUrl: string,
): void {
  mkdirSync(destination, { recursive: true });
  if (process.platform === "win32" && /\.zip$/i.test(artifactUrl)) {
    const script =
      `Expand-Archive -LiteralPath ${powershellQuote(archivePath)} ` +
      `-DestinationPath ${powershellQuote(destination)} -Force`;
    runChecked(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
      { timeout: 120_000 },
    );
    return;
  }
  runChecked("tar", ["-xzf", archivePath, "-C", destination], { timeout: 120_000 });
}

function readHealth(
  installRoot: string,
  kind: LauncherKind,
): { version?: string; connectedAt?: number; updatedAt?: number } | null {
  return readJson(
    kind === "relay"
      ? launcherPaths(installRoot).relayHealth
      : launcherPaths(installRoot).connectorHealth,
  );
}

async function waitForHealth(
  installRoot: string,
  kind: LauncherKind,
  version: string,
  startedAt: number,
  timeoutMs = 45_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = readHealth(installRoot, kind);
    const healthAt = Number(health?.connectedAt || health?.updatedAt || 0);
    if (health?.version === version && healthAt >= startedAt - 2_000) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(
    `${kind === "relay" ? "Relay" : "Connector"} ${version} did not become healthy within ${Math.round(timeoutMs / 1000)}s`,
  );
}

function requestRestart(installRoot: string, version: string, attemptId: string): void {
  writeJsonAtomic(
    launcherPaths(installRoot).restartRequest,
    { version, attemptId, requestedAt: Date.now() },
  );
}

function acquireUpdateLock(installRoot: string): () => void {
  const lockPath = launcherPaths(installRoot).updateLock;
  mkdirSync(installRoot, { recursive: true });
  try {
    const fd = openSync(lockPath, "wx", 0o600);
    writeFileSync(fd, `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`);
    closeSync(fd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    let stale = false;
    try {
      stale = Date.now() - statSync(lockPath).mtimeMs > 15 * 60_000;
    } catch {
      stale = true;
    }
    if (!stale) throw new Error("Another Connector update is already running");
    unlinkSync(lockPath);
    const fd = openSync(lockPath, "wx", 0o600);
    writeFileSync(fd, `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`);
    closeSync(fd);
  }
  return () => {
    try {
      unlinkSync(lockPath);
    } catch {
      // Best effort.
    }
  };
}

export async function performUpdate(options: {
  serverUrl: string;
  installRoot: string;
  kind: LauncherKind;
}): Promise<void> {
  const installRoot = path.resolve(options.installRoot);
  const releaseLock = acquireUpdateLock(installRoot);
  const attemptId = `${Date.now()}-${process.pid}`;
  const startedAt = Date.now();
  const previous = readCurrentPointer(installRoot);
  let state: ConnectorUpdateState = {
    attemptId,
    status: "downloading",
    fromVersion: previous?.version || null,
    toVersion: null,
    startedAt,
    updatedAt: startedAt,
    error: null,
    message: null,
  };
  let activated: { previous: CurrentPointer | null; target: CurrentPointer } | null = null;
  let stageDir: string | null = null;
  try {
    updateState(installRoot, state, "downloading", { message: "Fetching release manifest" });
    const server = options.serverUrl.replace(/\/$/, "");
    const manifestUrl = `${server}/releases/index.json`;
    const manifestBytes = await download(manifestUrl);
    const signature = (await download(`${manifestUrl}.sig`)).toString("utf8").trim();
    updateState(installRoot, state, "verifying", { message: "Verifying manifest signature" });
    if (
      !verify(
        null,
        manifestBytes,
        createPublicKey(RELEASE_PUBLIC_KEY),
        Buffer.from(signature, "base64"),
      )
    ) {
      throw new Error("Release manifest signature verification failed");
    }
    const manifest = JSON.parse(manifestBytes.toString("utf8")) as ReleaseManifest;
    state = { ...state, toVersion: manifest.releaseVersion };
    writeUpdateState(installRoot, state);
    const artifact = selectReleaseArtifact(manifest, options.kind, process.platform, process.arch);
    const archive = await download(`${server}/${artifact.url.replace(/^\//, "")}`);
    updateState(installRoot, state, "verifying", { message: "Verifying connector checksum" });
    if (sha256(archive) !== artifact.sha256) {
      throw new Error("Connector artifact checksum mismatch");
    }

    const paths = launcherPaths(installRoot);
    mkdirSync(paths.releases, { recursive: true });
    stageDir = path.join(paths.releases, `.staging-${attemptId}`);
    rmSync(stageDir, { recursive: true, force: true });
    mkdirSync(stageDir, { recursive: true });
    const archivePath = path.join(stageDir, /\.zip$/i.test(artifact.url) ? "connector.zip" : "connector.tar.gz");
    writeFileSync(archivePath, archive, { mode: 0o600 });
    extractArtifact(archivePath, stageDir, artifact.url);
    rmSync(archivePath, { force: true });

    const buildInfoPath =
      options.kind === "relay"
        ? path.join(stageDir, "relay", "relay-build.json")
        : path.join(stageDir, "apps", "connector", "connector-build.json");
    const buildInfo = readJson<{ version?: string }>(buildInfoPath);
    if (buildInfo?.version !== manifest.releaseVersion) {
      throw new Error(`${options.kind} artifact version ${buildInfo?.version || "unknown"} does not match ${manifest.releaseVersion}`);
    }
    const relayEntry = path.join(stageDir, "relay", "server", "dist", "index.js");
    const relayWeb = path.join(stageDir, "relay", "web", "index.html");
    const connectorEntry = path.join(stageDir, "apps", "connector", "dist", "index.js");
    if (options.kind === "relay" && (!existsSync(relayEntry) || !existsSync(relayWeb))) {
      throw new Error("Relay artifact is missing server or web files");
    }
    if (options.kind === "connector" && !existsSync(connectorEntry)) {
      throw new Error("Connector artifact is missing dist/index.js");
    }

    updateState(installRoot, state, "preflight", { message: `Preflighting ${manifest.releaseVersion}` });
    if (options.kind === "connector") {
      runChecked(process.execPath, [connectorEntry, "preflight"], {
        timeout: 90_000,
        env: { ...process.env, CODEX_REMOTE_INSTALL_MODE: "installer" },
      });
    } else {
      runChecked(process.execPath, ["--check", relayEntry], { timeout: 30_000 });
    }

    const targetDir = path.join(paths.releases, manifest.releaseVersion);
    if (existsSync(targetDir)) {
      if (previous && path.resolve(installRoot, previous.releasePath) === targetDir) {
        throw new Error(`Version ${manifest.releaseVersion} is already active`);
      }
      rmSync(targetDir, { recursive: true, force: true });
    }
    if (options.kind === "relay") {
      mv(path.join(stageDir, "relay"), targetDir);
      rmSync(stageDir, { recursive: true, force: true });
    } else {
      mv(stageDir, targetDir);
    }
    const target: CurrentPointer = {
      version: manifest.releaseVersion,
      releasePath: path.relative(installRoot, targetDir),
      updatedAt: Date.now(),
      attemptId,
    };
    updateState(installRoot, state, "activating", { message: `Activating ${manifest.releaseVersion}` });
    writeCurrentPointer(installRoot, target);
    activated = { previous, target };
    const healthStartedAt = Date.now();
    requestRestart(installRoot, manifest.releaseVersion, attemptId);
    updateState(installRoot, state, "waiting-health", {
      message: `Waiting for ${options.kind === "relay" ? "Relay" : "Connector"} health`,
    });
    await waitForHealth(installRoot, options.kind, manifest.releaseVersion, healthStartedAt);
    updateState(installRoot, state, "healthy", {
      message: `${options.kind === "relay" ? "Relay" : "Connector"} ${manifest.releaseVersion} is healthy`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    updateState(installRoot, state, "failed", { error: message });
    if (activated) {
      try {
        if (activated.previous) writeCurrentPointer(installRoot, activated.previous);
        else rmSync(launcherPaths(installRoot).current, { force: true });
        const rollbackStartedAt = Date.now();
        requestRestart(installRoot, activated.previous?.version || "previous", attemptId);
        if (activated.previous) {
          await waitForHealth(installRoot, options.kind, activated.previous.version, rollbackStartedAt);
        }
        updateState(installRoot, state, "rolled-back", {
          message: `Rolled back to ${activated.previous?.version || "previous connector"}`,
          error: message,
        });
      } catch (rollbackError) {
        updateState(installRoot, state, "failed", {
          error: `${message}; rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        });
      }
    }
    throw error;
  } finally {
    if (!activated && stageDir) {
      rmSync(stageDir, { recursive: true, force: true });
    }
    releaseLock();
  }
}

function mv(source: string, destination: string): void {
  mkdirSync(path.dirname(destination), { recursive: true });
  renameSync(source, destination);
}

function writeLauncherState(
  installRoot: string,
  input: { connectorPid: number | null; version: string | null },
): void {
  writeJsonAtomic(launcherPaths(installRoot).launcherState, {
    launcherPid: process.pid,
    connectorPid: input.connectorPid,
    version: input.version,
    updatedAt: Date.now(),
  });
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  if (process.platform === "win32" && child.pid) {
    spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGTERM");
  }
  await Promise.race([
    exited,
    new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null && process.platform !== "win32") {
    child.kill("SIGKILL");
    await Promise.race([
      exited,
      new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
    ]);
  }
}

export async function runSupervisor(installRootInput: string, kind: LauncherKind): Promise<void> {
  const installRoot = path.resolve(installRootInput);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CODEX_REMOTE_INSTALL_MODE: "installer",
  };
  let child: ChildProcess | null = null;
  let stopping = false;
  let restarting = false;
  let pollBusy = false;

  const launch = (): void => {
    const pointer = readCurrentPointer(installRoot);
    if (!pointer) {
      console.error(`[launcher] current.json is missing or invalid under ${installRoot}`);
      setTimeout(launch, 3_000);
      return;
    }
    const target = currentEntry(installRoot, pointer, kind);
    if (!existsSync(target.entry)) {
      console.error(`[launcher] ${kind} entry is missing: ${target.entry}`);
      setTimeout(launch, 3_000);
      return;
    }
    console.log(`[launcher] starting ${kind === "relay" ? "Relay" : "Connector"} ${pointer.version}`);
    child = spawn(process.execPath, [target.entry, ...target.args], {
      env,
      stdio: "inherit",
      windowsHide: true,
    });
    writeLauncherState(installRoot, { connectorPid: child.pid || null, version: pointer.version });
    child.once("exit", (code, signal) => {
      const exitedPid = child?.pid || null;
      child = null;
      writeLauncherState(installRoot, { connectorPid: null, version: null });
      if (stopping || restarting) return;
      console.error(`[launcher] ${kind} exited code=${code} signal=${signal} pid=${exitedPid}`);
      setTimeout(launch, 1_500);
    });
  };

  const restart = async (): Promise<void> => {
    if (restarting || stopping) return;
    restarting = true;
    try {
      await stopChild(child);
      child = null;
      writeLauncherState(installRoot, { connectorPid: null, version: null });
      if (!stopping) launch();
    } finally {
      restarting = false;
    }
  };

  const shutdown = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await stopChild(child);
    writeLauncherState(installRoot, { connectorPid: null, version: null });
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  launch();
  const timer = setInterval(() => {
    if (pollBusy || stopping || restarting) return;
    pollBusy = true;
    try {
      if (existsSync(launcherPaths(installRoot).restartRequest)) {
        rmSync(launcherPaths(installRoot).restartRequest, { force: true });
        void restart();
      }
    } finally {
      pollBusy = false;
    }
  }, 750);
  await new Promise<void>(() => {});
}

function status(installRootInput: string): void {
  const installRoot = path.resolve(installRootInput);
  console.log(
    JSON.stringify(
      {
        installRoot,
        current: readCurrentPointer(installRoot),
        update: readUpdateState(installRoot),
        launcher: readJson(launcherPaths(installRoot).launcherState),
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  const parsed = parseArgs({
    allowPositionals: true,
    options: {
      "install-root": { type: "string" },
      server: { type: "string" },
      kind: { type: "string" },
    },
  });
  const command = parsed.positionals[0] || "status";
  const kind: LauncherKind = parsed.values.kind === "relay" ? "relay" : "connector";
  const installRoot =
    parsed.values["install-root"] ||
    process.env.CODEX_REMOTE_HOME ||
    path.resolve(path.dirname(process.argv[1] || "."), "..");
  if (command === "run") {
    await runSupervisor(String(installRoot), kind);
    return;
  }
  if (command === "update") {
    const server = String(parsed.values.server || "");
    if (!server) throw new Error("update requires --server");
    await performUpdate({ serverUrl: server, installRoot: String(installRoot), kind });
    return;
  }
  if (command === "status") {
    status(String(installRoot));
    return;
  }
  throw new Error(`Unknown launcher command: ${command}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exitCode = 1;
  });
}
