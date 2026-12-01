export type PreferredModel = {
  modelId: string;
  reasoningEffort: string | null;
  updatedAt: number;
};

function preferredModelKey(deviceId: string): string {
  return `codex-remote:preferred-model:${deviceId}`;
}

function favoriteModelsKey(deviceId: string): string {
  return `codex-remote:favorite-models:${deviceId}`;
}

function parsePreferredModel(value: string | null): PreferredModel | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<PreferredModel>;
    if (typeof parsed.modelId !== "string" || !parsed.modelId.trim()) return null;
    return {
      modelId: parsed.modelId.trim(),
      reasoningEffort:
        typeof parsed.reasoningEffort === "string" && parsed.reasoningEffort.trim()
          ? parsed.reasoningEffort.trim()
          : null,
      updatedAt:
        typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : 0,
    };
  } catch {
    return null;
  }
}

export function readPreferredModel(deviceId: string): PreferredModel | null {
  if (!deviceId) return null;
  try {
    return parsePreferredModel(window.localStorage.getItem(preferredModelKey(deviceId)));
  } catch {
    return null;
  }
}

export function writePreferredModel(
  deviceId: string,
  modelId: string,
  reasoningEffort: string | null,
): PreferredModel | null {
  if (!deviceId || !modelId.trim()) return null;
  const value: PreferredModel = {
    modelId: modelId.trim(),
    reasoningEffort: reasoningEffort?.trim() || null,
    updatedAt: Date.now(),
  };
  try {
    window.localStorage.setItem(preferredModelKey(deviceId), JSON.stringify(value));
    return value;
  } catch {
    return null;
  }
}

export function clearPreferredModel(deviceId: string): void {
  if (!deviceId) return;
  try {
    window.localStorage.removeItem(preferredModelKey(deviceId));
  } catch {
    // Local preference persistence is best-effort.
  }
}

export function readFavoriteModels(deviceId: string): string[] {
  if (!deviceId) return [];
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(favoriteModelsKey(deviceId)) || "[]",
    );
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((value): value is string => typeof value === "string" && Boolean(value.trim())).map((value) => value.trim()))];
  } catch {
    return [];
  }
}

export function writeFavoriteModels(deviceId: string, modelIds: string[]): string[] {
  const next = [...new Set(modelIds.filter(Boolean))];
  if (!deviceId) return next;
  try {
    window.localStorage.setItem(favoriteModelsKey(deviceId), JSON.stringify(next));
  } catch {
    // Local preference persistence is best-effort.
  }
  return next;
}

export function toggleFavoriteModel(deviceId: string, modelId: string): string[] {
  const favorites = readFavoriteModels(deviceId);
  const next = favorites.includes(modelId)
    ? favorites.filter((entry) => entry !== modelId)
    : [...favorites, modelId];
  return writeFavoriteModels(deviceId, next);
}
