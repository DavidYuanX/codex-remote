import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = [
  "package.json",
  "packages/protocol/package.json",
  "apps/connector/package.json",
  "apps/launcher/package.json",
  "apps/server/package.json",
  "apps/web/package.json",
];
const current = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const input = process.argv[2];
if (!input) throw new Error("usage: bump-version.mjs <patch|minor|major|x.y.z>");
let next;
if (/^\d+\.\d+\.\d+$/.test(input)) {
  next = input;
} else {
  const parts = current.split(".").map(Number);
  if (input === "major") next = `${parts[0] + 1}.0.0`;
  else if (input === "minor") next = `${parts[0]}.${parts[1] + 1}.0`;
  else if (input === "patch") next = `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
  else throw new Error(`invalid version bump: ${input}`);
}
for (const file of files) {
  const full = path.join(root, file);
  const data = JSON.parse(readFileSync(full, "utf8"));
  data.version = next;
  writeFileSync(full, `${JSON.stringify(data, null, 2)}\n`);
}
console.log(`${current} -> ${next}`);
