import type { RelayError } from "@codex-remote/protocol";

export class ConnectorError extends Error {
  constructor(
    readonly code: RelayError["code"],
    message: string,
  ) {
    super(message);
    this.name = "ConnectorError";
  }
}
