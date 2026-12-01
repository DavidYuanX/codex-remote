import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const expected = String(process.argv[2] || "").replace(/^v/, "");
const actual = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
if (!expected || expected !== actual) {
  throw new Error(`Release tag version ${expected || "<missing>"} does not match package version ${actual}`);
}
console.log(`Release version ${actual} verified`);
