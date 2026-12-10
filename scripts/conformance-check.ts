import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..", "test", "conformance");
const fixtures = join(root, "fixtures");

const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as {
  sha256?: Record<string, string>;
};
const expected = manifest.sha256;
if (expected === undefined || typeof expected !== "object") {
  console.error("manifest.json has no sha256 map");
  process.exit(1);
}

const problems: string[] = [];
const present = new Set(readdirSync(fixtures));
for (const [name, hash] of Object.entries(expected)) {
  if (!present.has(name)) {
    problems.push(`missing: ${name}`);
    continue;
  }
  const actual = createHash("sha256")
    .update(readFileSync(join(fixtures, name)))
    .digest("hex");
  if (actual !== hash) {
    problems.push(`hash mismatch: ${name} manifest=${hash} actual=${actual}`);
  }
}
for (const name of present) {
  if (!Object.hasOwn(expected, name)) {
    problems.push(`not in manifest: ${name}`);
  }
}

const source = JSON.parse(readFileSync(join(root, "source.json"), "utf8")) as {
  repository: string;
  commit: string;
};
if (problems.length > 0) {
  for (const problem of problems) {
    console.error(problem);
  }
  console.error(`conformance corpus drift: ${problems.length} problem(s)`);
  process.exit(1);
}
console.log(
  `conformance corpus ok: ${Object.keys(expected).length} fixtures match manifest (${source.repository}@${source.commit})`,
);
