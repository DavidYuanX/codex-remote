import { spawn } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ConnectorUpdateState } from "@codex-remote/protocol";
import type { ServerConfig } from "./config.js";
import type { Store } from "./store.js";

type ReleaseArtifact = {
  version: string;
  platform: string;
  arch: string;
  url: string;
  sha256: string;
};

type ReleaseManifest = {
  schemaVersion: number;
  releaseVersion: string;
  connectors: ReleaseArtifact[];
  relays: ReleaseArtifact[];
  plugins?: Array<{ id: string; version: string; minConnectorVersion?: string | null }>;
};

export type ReleaseApproval = {
  version: string;
  channel: "stable" | "beta";
  approvedAt: number;
  approvedBy: string;
};

export type ReleaseQueryResult = {
  sourceUrl: string;
  channel: "stable" | "beta";
  currentVersion: string;
  availableVersion: string | null;
  signatureValid: boolean;
  approvedAt: number | null;
  relayArtifact: ReleaseArtifact | null;
  connectorArtifacts: number;
  relayArtifacts: number;
};

const CONTROL_VERSION_KEY = "release_control_version";
const CONTROL_CHANNEL_KEY = "release_control_channel";
const CONTROL_APPROVED_AT_KEY = "release_control_approved_at";
const CONTROL_APPROVED_BY_KEY = "release_control_approved_by";
const SOURCE_URL_KEY = "release_source_url";
const SOURCE_CHANNEL_KEY = "release_source_channel";

function normalizeChannel(value: string | null | undefined): "stable" | "beta" {
  return value === "beta" ? "beta" : "stable";
}

function normalizeSourceUrl(value: string): string {
  const trimmed = value.trim();
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  const parsed = new URL(candidate);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Update source must use HTTP or HTTPS");
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/$/, "");
}

export class ReleaseService {
  constructor(
    private readonly config: ServerConfig,
    private readonly store: Store,
  ) {}

  get controlEnabled(): boolean {
    return this.config.releaseControlEnabled;
  }

  private readManifest(): { manifest: ReleaseManifest; manifestBytes: Buffer; signature: Buffer; publicKey: string } {
    const manifestPath = path.join(this.config.releasesDir, "index.json");
    const signaturePath = path.join(this.config.releasesDir, "index.json.sig");
    const publicKeyPath = path.join(this.config.releasesDir, "public-key.pem");
    if (!existsSync(manifestPath) || !existsSync(signaturePath) || !existsSync(publicKeyPath)) {
      throw new Error("Local signed release manifest is incomplete");
    }
    const manifestBytes = readFileSync(manifestPath);
    const signature = Buffer.from(readFileSync(signaturePath, "utf8").trim(), "base64");
    const publicKey = readFileSync(publicKeyPath, "utf8");
    if (!verify(null, manifestBytes, createPublicKey(publicKey), signature)) {
      throw new Error("Local release manifest signature is invalid");
    }
    const manifest = JSON.parse(manifestBytes.toString("utf8")) as ReleaseManifest;
    if (!manifest.releaseVersion || !Array.isArray(manifest.connectors) || !Array.isArray(manifest.relays)) {
      throw new Error("Local release manifest is malformed");
    }
    return { manifest, manifestBytes, signature, publicKey };
  }

  private installRoot(): string {
    const root = process.env.CODEX_REMOTE_HOME?.trim();
    if (!root) {
      throw new Error("CODEX_REMOTE_HOME is required for Relay self-updates");
    }
    return path.resolve(root);
  }

  private readUpdateState(): ConnectorUpdateState | null {
    try {
      const file = path.join(this.installRoot(), "update-state.json");
      if (!existsSync(file)) return null;
      return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as ConnectorUpdateState;
    } catch {
      return null;
    }
  }

  status() {
    if (!this.controlEnabled) {
      return {
        mode: "source" as const,
        currentVersion: this.config.version,
        sourceUrl: this.store.getSetting(SOURCE_URL_KEY) || "",
        channel: normalizeChannel(this.store.getSetting(SOURCE_CHANNEL_KEY)),
        updateState: this.readUpdateState(),
      };
    }
    const local = this.readManifest();
    return {
      mode: "control" as const,
      currentVersion: this.config.version,
      releaseVersion: local.manifest.releaseVersion,
      approved: this.getApproval(),
      channels: ["stable", "beta"] as const,
    };
  }

  getApproval(): ReleaseApproval | null {
    const version = this.store.getSetting(CONTROL_VERSION_KEY);
    if (!version) return null;
    return {
      version,
      channel: normalizeChannel(this.store.getSetting(CONTROL_CHANNEL_KEY)),
      approvedAt: Number(this.store.getSetting(CONTROL_APPROVED_AT_KEY) || 0),
      approvedBy: this.store.getSetting(CONTROL_APPROVED_BY_KEY) || "",
    };
  }

  approve(input: { version: string; channel: "stable" | "beta" }, actorId: string): ReleaseApproval {
    if (!this.controlEnabled) throw new Error("This Relay is not the release control node");
    const local = this.readManifest();
    if (input.version !== local.manifest.releaseVersion) {
      throw new Error(`Release ${input.version} is not staged on the control Relay`);
    }
    const approval: ReleaseApproval = {
      version: input.version,
      channel: input.channel,
      approvedAt: Date.now(),
      approvedBy: actorId,
    };
    this.store.setSetting(CONTROL_VERSION_KEY, approval.version);
    this.store.setSetting(CONTROL_CHANNEL_KEY, approval.channel);
    this.store.setSetting(CONTROL_APPROVED_AT_KEY, String(approval.approvedAt));
    this.store.setSetting(CONTROL_APPROVED_BY_KEY, approval.approvedBy);
    this.store.audit("release.approved", `${approval.version}:${approval.channel}`, actorId);
    return approval;
  }

  publicApproved(requestedChannel?: string) {
    if (!this.controlEnabled) return { approved: false as const };
    const approval = this.getApproval();
    if (!approval) return { approved: false as const };
    if (requestedChannel && normalizeChannel(requestedChannel) !== approval.channel) {
      return { approved: false as const, reason: `No approved ${normalizeChannel(requestedChannel)} release` };
    }
    const local = this.readManifest();
    if (local.manifest.releaseVersion !== approval.version) {
      return { approved: false as const, reason: "Approved release is not staged on the control Relay" };
    }
    return {
      approved: true as const,
      version: approval.version,
      channel: approval.channel,
      approvedAt: approval.approvedAt,
      manifestUrl: "/releases/index.json",
      signatureUrl: "/releases/index.json.sig",
    };
  }

  setSource(input: { sourceUrl: string; channel?: "stable" | "beta" }) {
    if (this.controlEnabled) throw new Error("The release control node does not use an upstream source");
    const sourceUrl = normalizeSourceUrl(input.sourceUrl);
    const channel = normalizeChannel(input.channel);
    this.store.setSetting(SOURCE_URL_KEY, sourceUrl);
    this.store.setSetting(SOURCE_CHANNEL_KEY, channel);
    return { sourceUrl, channel };
  }

  async upgradeFromSource(actorId: string): Promise<{
    started: true;
    fromVersion: string;
    toVersion: string;
  }> {
    if (this.controlEnabled) throw new Error("The release control node does not self-upgrade from a source");
    const result = await this.querySource(actorId);
    if (!result.availableVersion || !result.relayArtifact) {
      throw new Error("No compatible Relay release is available from the update source");
    }
    if (result.availableVersion === this.config.version) {
      throw new Error(`Relay is already running v${this.config.version}`);
    }
    const installRoot = this.installRoot();
    const launcher = path.join(installRoot, "launcher", "dist", "index.js");
    if (!existsSync(launcher)) {
      throw new Error("Stable Relay launcher is not installed; run the standard deployment once");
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
          "relay",
          "--server",
          result.sourceUrl,
          "--install-root",
          installRoot,
        ],
        {
          detached: true,
          windowsHide: true,
          stdio: ["ignore", logFd, logFd],
          env: {
            ...process.env,
            CODEX_REMOTE_HOME: installRoot,
          },
        },
      );
      child.unref();
    } finally {
      closeSync(logFd);
    }
    this.store.audit(
      "release.upgrade.started",
      `${result.sourceUrl}:${this.config.version}->${result.availableVersion}`,
      actorId,
    );
    return {
      started: true,
      fromVersion: this.config.version,
      toVersion: result.availableVersion,
    };
  }

  async querySource(actorId: string): Promise<ReleaseQueryResult> {
    if (this.controlEnabled) throw new Error("The release control node does not query an upstream source");
    const sourceUrl = normalizeSourceUrl(this.store.getSetting(SOURCE_URL_KEY) || "");
    const channel = normalizeChannel(this.store.getSetting(SOURCE_CHANNEL_KEY));
    const approvedResponse = await fetch(
      new URL(`/api/release/approved?channel=${encodeURIComponent(channel)}`, sourceUrl),
      { signal: AbortSignal.timeout(15_000) },
    );
    if (!approvedResponse.ok) {
      throw new Error(`Update source returned HTTP ${approvedResponse.status}`);
    }
    const approved = (await approvedResponse.json()) as Record<string, unknown>;
    if (!approved.approved) {
      return {
        sourceUrl,
        channel,
        currentVersion: this.config.version,
        availableVersion: null,
        signatureValid: false,
        approvedAt: null,
        relayArtifact: null,
        connectorArtifacts: 0,
        relayArtifacts: 0,
      };
    }

    const manifestUrl = new URL(String(approved.manifestUrl), sourceUrl);
    const signatureUrl = new URL(String(approved.signatureUrl), sourceUrl);
    const manifestResponse = await fetch(manifestUrl, { signal: AbortSignal.timeout(15_000) });
    const signatureResponse = await fetch(signatureUrl, { signal: AbortSignal.timeout(15_000) });
    if (!manifestResponse.ok || !signatureResponse.ok) {
      throw new Error("Unable to download the signed manifest from the update source");
    }
    const manifestBytes = Buffer.from(await manifestResponse.arrayBuffer());
    const signature = Buffer.from((await signatureResponse.text()).trim(), "base64");
    const localPublicKey = path.join(this.config.releasesDir, "public-key.pem");
    if (!existsSync(localPublicKey)) throw new Error("Local release public key is missing");
    if (!verify(null, manifestBytes, createPublicKey(readFileSync(localPublicKey, "utf8")), signature)) {
      throw new Error("Upstream release manifest signature is invalid");
    }
    const manifest = JSON.parse(manifestBytes.toString("utf8")) as ReleaseManifest;
    if (manifest.releaseVersion !== approved.version) {
      throw new Error("Approved version does not match the signed manifest");
    }
    const relayArtifact = manifest.relays.find(
      (item) =>
        item.version === manifest.releaseVersion &&
        item.platform === process.platform &&
        item.arch === process.arch,
    ) || null;
    const result: ReleaseQueryResult = {
      sourceUrl,
      channel,
      currentVersion: this.config.version,
      availableVersion: manifest.releaseVersion,
      signatureValid: true,
      approvedAt: Number(approved.approvedAt || 0) || null,
      relayArtifact,
      connectorArtifacts: manifest.connectors.length,
      relayArtifacts: manifest.relays.length,
    };
    this.store.audit(
      "release.query",
      `${sourceUrl}:${channel}:${result.availableVersion}`,
      actorId,
    );
    return result;
  }
}
