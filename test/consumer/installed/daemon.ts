import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";

const GRACE_MS = 5000;

/** A daemon child this check owns: SIGTERM, a 5 s grace period, then SIGKILL (Go ownedDaemon). */
export class OwnedDaemon {
  readonly child: ChildProcess;
  readonly done: Promise<void>;
  #exited = false;
  #code: number | null = null;
  #signal: NodeJS.Signals | null = null;
  #stopping: Promise<void> | undefined;

  constructor(child: ChildProcess) {
    this.child = child;
    this.done = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        this.#exited = true;
        this.#code = code;
        this.#signal = signal;
        resolve();
      });
    });
  }

  get exited(): boolean {
    return this.#exited;
  }

  /** Idempotent; rejects when the child exited on its own or would not stop gracefully. */
  stop(): Promise<void> {
    this.#stopping ??= this.#stop();
    return this.#stopping;
  }

  async #stop(): Promise<void> {
    if (this.#exited) {
      throw new Error(
        `daemon exited before intended shutdown (code ${this.#code}, signal ${this.#signal})`,
      );
    }
    this.child.kill("SIGTERM");
    const graceful = await Promise.race([
      this.done.then(() => true),
      delay(GRACE_MS).then(() => false),
    ]);
    if (graceful) {
      if (this.#code !== 0 && this.#signal !== "SIGTERM") {
        throw new Error(`daemon shutdown failed (code ${this.#code}, signal ${this.#signal})`);
      }
      return;
    }
    this.child.kill("SIGKILL");
    const reaped = await Promise.race([
      this.done.then(() => true),
      delay(GRACE_MS).then(() => false),
    ]);
    throw new Error(
      reaped
        ? "daemon graceful shutdown exceeded 5 seconds; force kill required"
        : "owned daemon was not reaped after force kill",
    );
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

export async function startDaemon(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  logPath: string,
): Promise<OwnedDaemon> {
  const log = createWriteStream(logPath, { mode: 0o600 });
  await once(log, "open");
  const child = spawn(binary, args, { env, stdio: ["ignore", log, log] });
  const daemon = new OwnedDaemon(child);
  void daemon.done.then(() => log.end());
  return daemon;
}
