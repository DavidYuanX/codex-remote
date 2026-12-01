import path from "node:path";

export function installRootFromModule(moduleDir: string): string {
  const appRoot = path.resolve(moduleDir, "../../..");
  const parent = path.dirname(appRoot);
  return path.basename(parent) === "releases" ? path.dirname(parent) : parent;
}

export function connectorHealthPath(installRoot: string): string {
  return path.join(installRoot, "connector-health.json");
}
