const PREFERRED_DEVICE_PREFIX = "codex-remote:preferred-device:v1:";

function key(scope: string): string {
  return `${PREFERRED_DEVICE_PREFIX}${scope}`;
}

export function readPreferredDeviceId(scope: string): string {
  try {
    return window.localStorage.getItem(key(scope)) || "";
  } catch {
    return "";
  }
}

export function writePreferredDeviceId(scope: string, deviceId: string): void {
  try {
    if (deviceId) window.localStorage.setItem(key(scope), deviceId);
    else window.localStorage.removeItem(key(scope));
  } catch {
    // Device preference is best-effort.
  }
}
