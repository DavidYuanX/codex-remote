export const CLIENT_REQUEST_METHODS = [
  "sessions.list",
  "session.history",
  "session.create",
  "session.settings",
  "session.rename",
  "session.archive",
  "connector.update",
  "attachment.upload",
  "attachment.read",
  "file.read",
  "file.open",
  "handoff.export",
  "handoff.import",
  "message.send",
  "turn.interrupt",
  "approval.respond",
  "runtime.catalog",
  "model.config.get",
  "model.config.save",
  "usage.query",
  "terminal.list",
  "terminal.create",
  "terminal.snapshot",
  "terminal.write",
  "terminal.resize",
  "terminal.rename",
  "terminal.close",
  "job.list",
  "job.start",
  "job.snapshot",
  "job.kill",
  "plugin.list",
  "plugin.install",
  "plugin.uninstall",
  "plugin.invoke",
  "ping",
] as const;

export type ClientRequestMethod = (typeof CLIENT_REQUEST_METHODS)[number];

export const APPROVAL_DECISIONS = [
  "accept",
  "acceptForSession",
  "decline",
  "cancel",
] as const;

export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

export const PERMISSION_MODES = [
  "request-approval",
  "auto-review",
  "full-access",
] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];
