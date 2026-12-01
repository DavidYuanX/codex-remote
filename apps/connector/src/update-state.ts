import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ConnectorUpdateState } from "@codex-remote/protocol";

export function readConnectorUpdateState(installRoot: string): ConnectorUpdateState | null {
  const file = path.join(installRoot, "update-state.json");
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as ConnectorUpdateState;
  } catch {
    return null;
  }
}
