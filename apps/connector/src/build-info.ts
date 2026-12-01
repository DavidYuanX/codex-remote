import path from "node:path";
import { fileURLToPath } from "node:url";

export {
  CONNECTOR_BUILD_TIME,
  CONNECTOR_COMMIT,
  CONNECTOR_PROTOCOL_VERSION,
  CONNECTOR_VERSION,
} from "./build-info.generated.js";

export const CONNECTOR_INSTALL_MODE: "installer" | "source" =
  process.env.CODEX_REMOTE_INSTALL_MODE === "installer" ||
  path.basename(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")) === "app"
    ? "installer"
    : "source";
