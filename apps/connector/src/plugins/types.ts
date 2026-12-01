import type { PluginManifest } from "@codex-remote/protocol";
import type { SessionManager } from "../session-manager.js";

export type PluginActor = {
  userId: string;
  displayName: string;
};

export type PluginContext = {
  sessionManager: SessionManager;
  allowedRoots: string[];
  workspaceRoot?: string;
};

export interface ConnectorPlugin {
  readonly manifest: PluginManifest;
  isAvailable(): boolean;
  start?(): Promise<void>;
  stop?(): Promise<void>;
  invoke(
    action: string,
    input: Record<string, unknown>,
    actor: PluginActor,
  ): Promise<unknown>;
}
