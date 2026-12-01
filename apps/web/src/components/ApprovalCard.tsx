import { AlertTriangle, Check, ShieldCheck, X } from "lucide-react";
import type { ApprovalDecision, ApprovalView } from "@codex-remote/protocol";

type ApprovalCardProps = {
  approval: ApprovalView;
  busy: boolean;
  onDecision: (decision: ApprovalDecision) => void;
};

export function ApprovalCard({ approval, busy, onDecision }: ApprovalCardProps) {
  return (
    <section className="approval-card">
      <div className="approval-head">
        <span className="approval-icon"><AlertTriangle size={18} /></span>
        <div>
          <h3>{approval.title}</h3>
          <div className="muted">{approval.reason || "Codex 正在等待你的决定"}</div>
        </div>
      </div>

      {approval.command ? (
        <pre className="code-block approval-command">{approval.command}</pre>
      ) : null}

      {approval.cwd ? <div className="path-line">{approval.cwd}</div> : null}
      {approval.grantRoot ? (
        <div className="approval-note">请求写入范围：{approval.grantRoot}</div>
      ) : null}

      {approval.permissions ? (
        <details className="approval-permissions">
          <summary>权限详情</summary>
          <pre className="code-block">{JSON.stringify(approval.permissions, null, 2)}</pre>
        </details>
      ) : null}

      {approval.proposedExecpolicyAmendment?.length ? (
        <details className="approval-permissions">
          <summary>建议的永久规则</summary>
          <pre className="code-block">{approval.proposedExecpolicyAmendment.join("\n")}</pre>
        </details>
      ) : null}

      <div className="approval-actions">
        <button className="button primary" disabled={busy} onClick={() => onDecision("accept")}>
          <Check size={16} /> 仅本次允许
        </button>
        <button className="button secondary" disabled={busy} onClick={() => onDecision("acceptForSession")}>
          <ShieldCheck size={16} /> 本会话允许
        </button>
        <button className="button ghost danger" disabled={busy} onClick={() => onDecision("decline")}>
          <X size={16} /> 拒绝
        </button>
        <button className="button ghost danger" disabled={busy} onClick={() => onDecision("cancel")}>
          拒绝并停止
        </button>
      </div>
    </section>
  );
}
