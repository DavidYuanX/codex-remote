import type { ApprovalView, JobView, RelayClientEvent } from "@codex-remote/protocol";

export type NotificationPermissionState =
  | NotificationPermission
  | "unsupported"
  | "insecure"
  | "error";

export function notificationPermission(): NotificationPermissionState {
  if (!window.isSecureContext) return "insecure";
  return "Notification" in window ? Notification.permission : "unsupported";
}

export async function requestNotificationPermission(): Promise<NotificationPermissionState> {
  const current = notificationPermission();
  if (current !== "default") return current;
  try {
    return await Notification.requestPermission();
  } catch {
    return "error";
  }
}

async function show(title: string, body: string, tag: string): Promise<void> {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const options: NotificationOptions = {
    body,
    tag,
    icon: "/icon.svg",
    badge: "/icon.svg",
  };
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    if (registration) {
      await registration.showNotification(title, options);
      return;
    }
  } catch {
    // Fall back to the page Notification API.
  }
  const notice = new Notification(title, options);
  notice.onclick = () => {
    window.focus();
    notice.close();
  };
}

export function notifyForEvent(event: RelayClientEvent): void {
  if (document.visibilityState === "visible") return;
  if (event.kind === "approval.requested") {
    const approval = event.payload as ApprovalView;
    void show(
      "Codex 正在等待审批",
      approval.command || approval.reason || approval.title,
      `approval-${approval.approvalKey}`,
    );
    return;
  }
  if (event.kind === "job.settled") {
    const job = (event.payload as { job?: JobView } | null)?.job;
    void show(
      job?.status === "succeeded" ? "后台任务完成" : "后台任务结束",
      job ? `${job.label} · ${job.status}` : "打开 Codex Remote 查看结果。",
      `job-${job?.jobId || event.eventId}`,
    );
    return;
  }
  if (event.kind === "job.followup.limit-reached") {
    const payload = event.payload as { message?: string; pendingJobIds?: string[] } | null;
    void show(
      "后台任务自动唤醒已暂停",
      payload?.message || `${payload?.pendingJobIds?.length || 0} 条任务结果仍在排队。`,
      `job-followup-limit-${event.eventId}`,
    );
    return;
  }
  if (event.kind === "job.followup.failed") {
    const payload = event.payload as { error?: string; message?: string } | null;
    void show(
      "后台任务结果回传失败",
      payload?.error || payload?.message || "打开 Codex Remote 查看并重试。",
      `job-followup-failed-${event.eventId}`,
    );
    return;
  }
  if (event.kind === "codex.notification") {
    const payload = event.payload as { method?: string };
    if (payload.method === "turn/completed") {
      void show("Codex 任务完成", "打开 Codex Remote 查看结果。", `turn-${event.threadId}`);
    }
  }
}
