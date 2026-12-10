#!/usr/bin/env node
// Fake `obey` for the container process lane. FAKE_OBEY_PLAN names a JSON file mapping a
// subcommand to the step it plays; FAKE_OBEY_LOG collects one line per invocation.
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const rest = args[0] === "--socket" ? args.slice(2) : args;
const command = rest[0];
const plan = JSON.parse(readFileSync(process.env.FAKE_OBEY_PLAN, "utf8"));
const keys = [];
if (command === "doctor" && rest.includes("--capabilities-only")) {
  keys.push("doctor --capabilities-only");
}
if (rest[1] !== undefined && !rest[1].startsWith("-")) {
  keys.push(`${command} ${rest[1]}`);
}
keys.push(command);
const key = keys.find((k) => plan[k] !== undefined);
const step = key === undefined ? { exit: 64, stderr: `unexpected command ${keys[0]}` } : plan[key];

if (process.env.FAKE_OBEY_LOG) {
  appendFileSync(
    process.env.FAKE_OBEY_LOG,
    `${JSON.stringify({ command: key ?? command, args, pid: process.pid, value: process.env.FAKE_OBEY_VALUE ?? null })}\n`,
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
process.stdout.on("error", () => process.exit(141));
const write = (stream, data) =>
  new Promise((resolve) => {
    if (stream.write(data)) {
      resolve();
    } else {
      stream.once("drain", resolve);
    }
  });
const flushed = (stream) => new Promise((resolve) => stream.write("", resolve));
const out = (data) => write(process.stdout, data);
const err = (data) => write(process.stderr, data);
const exit = async (code) => {
  await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
  process.exit(code);
};

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function main() {
  if (step.ignoreTerm) {
    process.on("SIGTERM", () => {});
  }
  let terminated = false;
  let onTerm = () => {};
  if (step.termLines !== undefined) {
    process.on("SIGTERM", () => {
      terminated = true;
      onTerm();
    });
  }
  if (step.skipStdin) {
    process.stdin.destroy();
  } else {
    const input = await readStdin();
    if (step.echo) {
      await out(
        `${JSON.stringify({ args, stdinHex: input.toString("hex"), value: process.env.FAKE_OBEY_VALUE ?? null })}\n`,
      );
    }
  }
  if (step.delayMs) {
    await sleep(step.delayMs);
  }
  if (step.stderrRepeat) {
    await err("z".repeat(step.stderrRepeat));
  }
  if (step.stderr) {
    await err(step.stderr);
  }
  for (const chunk of step.chunksHex ?? []) {
    await out(Buffer.from(chunk.hex, "hex"));
    await sleep(chunk.delayMs ?? 0);
  }
  const calls = process.env.FAKE_OBEY_LOG
    ? readFileSync(process.env.FAKE_OBEY_LOG, "utf8")
        .split("\n")
        .filter((line) => line !== "" && JSON.parse(line).command === key).length
    : 0;
  for (const template of step.lines ?? []) {
    const line = template.replaceAll("{call}", String(calls));
    await out(`${line}\n`);
  }
  if (step.count) {
    const pad = "x".repeat(step.padBytes ?? 0);
    for (let i = 0; i < step.count; i++) {
      await out(`${i}:${pad}\n`);
    }
  }
  if (step.hugeBytes) {
    const chunk = Buffer.alloc(32 * 1024, 0x78);
    for (let written = 0; written < step.hugeBytes; written += chunk.length) {
      await out(chunk);
    }
  }
  if (step.flood) {
    const line = `${"x".repeat(4096)}\n`;
    for (;;) {
      await out(line);
    }
  }
  if (step.termLines !== undefined) {
    if (!terminated) {
      const keepAlive = setInterval(() => {}, 60_000);
      await new Promise((resolve) => {
        onTerm = resolve;
      });
      clearInterval(keepAlive);
    }
    for (const line of step.termLines) {
      await out(`${line}\n`);
    }
    if (step.termStderr) {
      await err(step.termStderr);
    }
    await exit(step.termExit ?? 0);
  }
  if (step.hang) {
    setInterval(() => {}, 60_000);
    return;
  }
  await exit(step.exit ?? 0);
}

main();
