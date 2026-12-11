// Checks the exact contents of the npm package against this source tree.
//
//   node scripts/check-package.mjs <unpacked-package-dir>   check a tarball already unpacked
//   node scripts/check-package.mjs                          pack (prepack builds dist/), unpack, check
//
// It runs as prepublishOnly, so `npm publish` refuses to upload a tarball that is missing code,
// ships unexpected files, has maps pointing at unshipped sources, or is marked private. It does
// not stop an owner from publishing on purpose.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";

const source = process.cwd();
const failures = [];
const fail = (message) => failures.push(message);

function files(root, dir = root) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(root, path) : [relative(root, path).split(sep).join("/")];
  });
}

function expected() {
  const sources = files(source, join(source, "src")).filter((file) => file.endsWith(".ts"));
  const dist = sources.flatMap((file) => {
    const module = file.slice("src/".length, -".ts".length);
    return [".js", ".js.map", ".d.ts", ".d.ts.map"].map((ext) => `dist/${module}${ext}`);
  });
  return ["package.json", "README.md", "LICENSE", ...sources, ...dist].sort();
}

function check(pkg) {
  const actual = files(pkg).sort();
  const want = expected();
  for (const file of want.filter((f) => !actual.includes(f))) fail(`missing ${file}`);
  for (const file of actual.filter((f) => !want.includes(f))) fail(`unexpected ${file}`);

  if (!readFileSync(join(pkg, "LICENSE")).equals(readFileSync(join(source, "LICENSE")))) {
    fail("LICENSE differs from the source LICENSE");
  }
  const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
  const own = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  if (manifest.name !== own.name || manifest.version !== own.version) {
    fail(`packed ${manifest.name}@${manifest.version} is not ${own.name}@${own.version}`);
  }
  if (manifest.private === true) fail("packed package.json is private");
  if (manifest.license !== "Apache-2.0") fail(`packed license is ${manifest.license}`);
  if (manifest.publishConfig?.access !== "public") fail("publishConfig.access is not public");
  if (Object.keys(manifest.dependencies ?? {}).length > 0) fail("runtime dependencies present");

  let maps = 0;
  for (const file of actual.filter((f) => f.startsWith("dist/") && f.endsWith(".map"))) {
    for (const target of JSON.parse(readFileSync(join(pkg, file), "utf8")).sources) {
      if (!existsSync(join(pkg, dirname(file), target)))
        fail(`${file} points at missing ${target}`);
    }
    maps++;
  }
  return { files: actual.length, maps, version: manifest.version };
}

let pkg = process.argv[2];
let scratch;
if (pkg === undefined) {
  scratch = mkdtempSync(join(tmpdir(), "obey-sdk-pack-"));
  // A nested pack under `npm publish --dry-run` would inherit dry-run and write nothing.
  const env = { ...process.env };
  delete env.npm_config_dry_run;
  const out = execFileSync("npm", ["pack", "--json", "--pack-destination", scratch], {
    cwd: source,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const tarball = join(scratch, JSON.parse(out)[0].filename);
  execFileSync("tar", ["-xzf", tarball, "-C", scratch]);
  pkg = join(scratch, "package");
}
try {
  const summary = check(pkg);
  if (failures.length > 0) {
    console.error(`package check failed:\n  ${failures.join("\n  ")}`);
    process.exitCode = 1;
  } else {
    console.log(
      `package check passed: ${summary.version}, ${summary.files} files (package.json, README.md, LICENSE, dist/, src/), ${summary.maps} maps resolve, public, no runtime dependencies`,
    );
  }
} finally {
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
}
