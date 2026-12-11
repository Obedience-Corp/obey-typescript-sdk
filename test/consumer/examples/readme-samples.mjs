// Writes each ```ts block of a Markdown file to <out>/readme-<n>.ts. Every block must be a
// complete program, so each one can be type-checked and run as written.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [markdown, out] = process.argv.slice(2);
const blocks = [...readFileSync(markdown, "utf8").matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map(
  (m) => m[1],
);
if (blocks.length === 0) {
  throw new Error(`no ts blocks in ${markdown}`);
}
mkdirSync(out, { recursive: true });
blocks.forEach((code, i) => {
  if (!code.startsWith("import ")) {
    throw new Error(`README sample ${i + 1} is not a complete program`);
  }
  writeFileSync(join(out, `readme-${i + 1}.ts`), code);
});
console.log(blocks.length);
