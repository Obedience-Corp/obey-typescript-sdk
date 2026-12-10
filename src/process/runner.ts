import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { NdjsonSplitter } from "../core/ndjson.ts";
import type { ProcessOutcome } from "../core/result.ts";
import { utf8Length } from "../core/text.ts";
import { compact } from "../core/values.ts";
import { abortCause, type CancelCause, CanceledRead, type RecordSource } from "./cancel.ts";
import type { ProcessLimits } from "./limits.ts";

export type StartFailureCode =
  | "closed_client"
  | "canceled"
  | "timeout"
  | "binary_not_found"
  | "command_error";

export class StartFailure extends Error {
  readonly code: StartFailureCode;

  constructor(code: StartFailureCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "StartFailure";
    this.code = code;
  }
}

export interface StartRequest {
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly stdin?: Uint8Array | undefined;
  readonly signal?: AbortSignal | undefined;
}

const SHUTDOWN_RECORD_OVERHEAD = 64;
const CLOSED: CancelCause = { kind: "abort", abort: "canceled", reason: undefined };

/**
 * Spawns the CLI with an argument array (never a shell) and owns every child it started
 * (Go execclient.Runner). Children are not detached, so a terminal interrupt reaches them.
 */
export class Runner {
  readonly #binary: string;
  readonly #limits: ProcessLimits;
  readonly #graceful: boolean;
  readonly #children = new Set<ChildHandle>();
  #closed = false;

  /** `platform` selects the shutdown contract; Windows has no graceful step, as in Go. */
  constructor(binary: string, limits: ProcessLimits, platform: string = process.platform) {
    this.#binary = binary;
    this.#limits = limits;
    this.#graceful = platform !== "win32";
  }

  get limits(): ProcessLimits {
    return this.#limits;
  }

  async start(request: StartRequest): Promise<ChildHandle> {
    if (this.#closed) {
      throw new StartFailure("closed_client", "process runner closed");
    }
    if (request.signal?.aborted === true) {
      const cause = abortCause(request.signal);
      throw new StartFailure(cause.abort, "aborted before start", cause.reason);
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.#binary, [...request.args], {
        cwd: request.cwd,
        env: request.env === undefined ? process.env : { ...process.env, ...request.env },
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch (cause) {
      throw new StartFailure("command_error", "start CLI", cause);
    }
    const handle: ChildHandle = new ChildHandle(child, this.#limits, this.#graceful, () =>
      this.#children.delete(handle),
    );
    this.#children.add(handle);
    await handle.started;
    handle.begin(request.stdin, request.signal);
    return handle;
  }

  /** Stops every child this runner started and waits for each to be reaped. Idempotent. */
  async close(): Promise<void> {
    this.#closed = true;
    const children = [...this.#children];
    for (const child of children) {
      child.cancel(CLOSED);
    }
    await Promise.all(children.map((child) => child.wait()));
  }
}

/**
 * One running CLI child (Go execclient.Process). Records flow through a bounded queue with
 * stdout backpressure; after cancellation the same reader spools into a bounded shutdown
 * buffer so the CLI's cleanup confirmation is kept. The outcome resolves on `close`.
 */
export class ChildHandle implements RecordSource {
  readonly started: Promise<void>;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #limits: ProcessLimits;
  readonly #graceful: boolean;
  readonly #onDone: () => void;
  readonly #splitter: NdjsonSplitter;
  readonly #done: Promise<ProcessOutcome>;
  #resolveDone!: (outcome: ProcessOutcome) => void;
  #resolveStarted!: () => void;
  #rejectStarted!: (error: unknown) => void;
  #spawned = false;
  #finished = false;
  #pending: string[] = [];
  #queued = 0;
  /** Records read past a full queue before cancel; Go's reader holds these blocked on send. */
  #held: string[] = [];
  #paused = false;
  #cancel: CancelCause | undefined;
  #discarding = false;
  #readLimit = false;
  #failure: unknown;
  #shutdownBytes = 0;
  #tail: Buffer = Buffer.alloc(0);
  #graceTimer: ReturnType<typeof setTimeout> | undefined;
  #waiters: (() => void)[] = [];
  #signal: AbortSignal | undefined;
  readonly #listeners: [NodeJS.EventEmitter, string, (...args: never[]) => void][] = [];

  constructor(
    child: ChildProcessWithoutNullStreams,
    limits: ProcessLimits,
    graceful: boolean,
    onDone: () => void,
  ) {
    this.#child = child;
    this.#limits = limits;
    this.#graceful = graceful;
    this.#onDone = onDone;
    this.#splitter = new NdjsonSplitter(limits.maxRecordBytes);
    this.started = new Promise((resolve, reject) => {
      this.#resolveStarted = resolve;
      this.#rejectStarted = reject;
    });
    this.#done = new Promise((resolve) => {
      this.#resolveDone = resolve;
    });
    this.#on(child, "spawn", () => {
      this.#spawned = true;
      if (this.#cancel !== undefined && this.#graceful) {
        this.#child.kill("SIGTERM");
      }
      this.#resolveStarted();
    });
    this.#on(child, "error", (error: Error) => this.#onChildError(error));
    this.#on(child, "close", (code: number | null) => this.#finish(code ?? -1));
    this.#on(child.stdout, "data", (chunk: Buffer) => this.#onData(chunk));
    this.#on(child.stdout, "end", () => this.#onEnd());
    this.#on(child.stdout, "error", (error: Error) => this.#onStreamError(error));
    this.#on(child.stderr, "data", (chunk: Buffer) => this.#onStderr(chunk));
    this.#on(child.stderr, "error", (error: Error) => this.#onStreamError(error));
    this.#on(child.stdin, "error", (error: NodeJS.ErrnoException) => this.#onStdinError(error));
  }

  /** Writes the stdin bytes, ends stdin and ties the caller's signal to cancellation. */
  begin(stdin: Uint8Array | undefined, signal: AbortSignal | undefined): void {
    if (signal !== undefined && !this.#finished) {
      this.#signal = signal;
      signal.addEventListener("abort", this.#onAbort, { once: true });
      if (signal.aborted) {
        this.#onAbort();
      }
    }
    if (this.#finished) {
      return;
    }
    if (stdin !== undefined && stdin.length > 0) {
      this.#child.stdin.end(Buffer.from(stdin.buffer, stdin.byteOffset, stdin.byteLength));
    } else {
      this.#child.stdin.end();
    }
  }

  get finished(): boolean {
    return this.#finished;
  }

  /** Records buffered in memory now, for backpressure checks. */
  get bufferedRecords(): number {
    return this.#pending.length + this.#held.length;
  }

  get stdoutPaused(): boolean {
    return this.#paused;
  }

  get pid(): number | undefined {
    return this.#child.pid;
  }

  /**
   * The next record, or undefined at end of output. After cancellation it returns records
   * queued before the cancel, then rejects with CanceledRead until the child is reaped; the
   * shutdown spool is read with drainNext (Go Process.Next).
   */
  async next(): Promise<string | undefined> {
    for (;;) {
      if (
        this.#pending.length > 0 &&
        (this.#cancel === undefined || this.#queued > 0 || this.#finished)
      ) {
        return this.#take();
      }
      if (this.#cancel !== undefined && !this.#finished) {
        throw new CanceledRead(this.#cancel);
      }
      if (this.#finished) {
        return undefined;
      }
      await this.#changed();
    }
  }

  /** The next record including the shutdown spool, waiting through the grace period. */
  async drainNext(): Promise<string | undefined> {
    for (;;) {
      if (this.#pending.length > 0) {
        return this.#take();
      }
      if (this.#finished) {
        return undefined;
      }
      await this.#changed();
    }
  }

  /** Resolves on `close` with the outcome. Never rejects. */
  wait(): Promise<ProcessOutcome> {
    return this.#done;
  }

  /** Starts bounded shutdown without waiting: SIGTERM, grace, then SIGKILL. */
  cancel(cause: CancelCause): void {
    if (this.#finished || this.#cancel !== undefined) {
      return;
    }
    this.#cancel = cause;
    const held = this.#held;
    this.#held = [];
    for (const record of held) {
      if (!this.#spool(record)) {
        break;
      }
    }
    this.#resume();
    if (this.#graceful && this.#spawned) {
      this.#child.kill("SIGTERM");
    }
    this.#graceTimer = setTimeout(() => {
      this.#graceTimer = undefined;
      this.#child.kill("SIGKILL");
      this.#child.stdout.destroy();
      this.#child.stderr.destroy();
    }, this.#limits.shutdownGraceMs);
    this.#notify();
  }

  /** Cancels and waits for the child to be reaped. */
  async close(): Promise<void> {
    this.cancel(CLOSED);
    await this.#done;
  }

  #on(emitter: NodeJS.EventEmitter, event: string, listener: (...args: never[]) => void): void {
    emitter.on(event, listener as (...args: unknown[]) => void);
    this.#listeners.push([emitter, event, listener]);
  }

  readonly #onAbort = (): void => {
    if (this.#signal !== undefined) {
      this.cancel(abortCause(this.#signal));
    }
  };

  #take(): string {
    const record = this.#pending.shift() as string;
    if (this.#queued > 0) {
      this.#queued--;
    }
    while (
      this.#held.length > 0 &&
      this.#cancel === undefined &&
      this.#queued < this.#limits.eventQueueSize
    ) {
      this.#pending.push(this.#held.shift() as string);
      this.#queued++;
    }
    if (
      this.#paused &&
      this.#cancel === undefined &&
      this.#held.length === 0 &&
      this.#queued < this.#limits.eventQueueSize
    ) {
      this.#resume();
    }
    return record;
  }

  #resume(): void {
    if (this.#paused) {
      this.#paused = false;
      this.#child.stdout.resume();
    }
  }

  #changed(): Promise<void> {
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  #notify(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  #onData(chunk: Buffer): void {
    if (this.#discarding) {
      return;
    }
    let start = 0;
    while (start < chunk.length && !this.#discarding) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline < 0 ? chunk.length : newline + 1;
      let records: string[];
      try {
        records = this.#splitter.push(chunk.subarray(start, end));
      } catch {
        this.#limitReached();
        return;
      }
      this.#acceptAll(records);
      start = end;
    }
  }

  #onEnd(): void {
    if (this.#discarding) {
      return;
    }
    let records: string[];
    try {
      records = this.#splitter.end();
    } catch {
      this.#limitReached();
      return;
    }
    this.#acceptAll(records);
  }

  #acceptAll(records: readonly string[]): void {
    for (const record of records) {
      if (!this.#accept(record)) {
        return;
      }
    }
    if (records.length > 0) {
      this.#notify();
    }
  }

  #accept(record: string): boolean {
    if (this.#cancel === undefined) {
      if (this.#queued < this.#limits.eventQueueSize && this.#held.length === 0) {
        this.#pending.push(record);
        this.#queued++;
      } else {
        // One stdout chunk can hold many records; those past the queue wait here, outside it.
        this.#held.push(record);
      }
      if (this.#queued >= this.#limits.eventQueueSize && !this.#paused) {
        this.#paused = true;
        this.#child.stdout.pause();
      }
      return true;
    }
    return this.#spool(record);
  }

  /** Go's shutdown spool: records read after cancel count against maxShutdownBytes. */
  #spool(record: string): boolean {
    const bytes = utf8Length(record);
    const remaining = this.#limits.maxShutdownBytes - this.#shutdownBytes;
    if (remaining < SHUTDOWN_RECORD_OVERHEAD || bytes > remaining - SHUTDOWN_RECORD_OVERHEAD) {
      this.#limitReached();
      return false;
    }
    this.#shutdownBytes += bytes + SHUTDOWN_RECORD_OVERHEAD;
    this.#pending.push(record);
    return true;
  }

  #limitReached(): void {
    this.#discarding = true;
    this.#readLimit = true;
    this.cancel({ kind: "output_limit" });
    this.#resume();
    this.#notify();
  }

  #onStderr(chunk: Buffer): void {
    const limit = this.#limits.stderrTailBytes;
    if (chunk.length >= limit) {
      this.#tail = Buffer.from(chunk.subarray(chunk.length - limit));
      return;
    }
    const joined = Buffer.concat([this.#tail, chunk]);
    this.#tail =
      joined.length > limit ? Buffer.from(joined.subarray(joined.length - limit)) : joined;
  }

  #onStdinError(error: NodeJS.ErrnoException): void {
    if (error.code === "EPIPE" || error.code === "EOF") {
      return;
    }
    this.#failure ??= error;
  }

  #onStreamError(error: Error): void {
    this.#failure ??= error;
  }

  #onChildError(error: Error): void {
    if (!this.#spawned) {
      this.#failure ??= error;
      this.#rejectStarted(spawnFailure(error));
      this.#finish(-1);
      return;
    }
    this.#failure ??= error;
  }

  #finish(exitCode: number): void {
    if (this.#finished) {
      return;
    }
    this.#finished = true;
    if (this.#graceTimer !== undefined) {
      clearTimeout(this.#graceTimer);
      this.#graceTimer = undefined;
    }
    this.#signal?.removeEventListener("abort", this.#onAbort);
    this.#signal = undefined;
    for (const [emitter, event, listener] of this.#listeners) {
      emitter.removeListener(event, listener as (...args: unknown[]) => void);
    }
    this.#child.on("error", ignore);
    this.#child.stdin.on("error", ignore);
    this.#child.stdin.destroy();
    this.#child.stdout.destroy();
    this.#child.stderr.destroy();
    const cause = this.#cancel;
    const outcome = compact({
      exitCode,
      stderrTail: this.#tail.toString("utf8"),
      abort: cause?.kind === "abort" ? cause.abort : undefined,
      abortReason: cause?.kind === "abort" ? cause.reason : undefined,
      outputLimit: this.#readLimit || cause?.kind === "output_limit" ? true : undefined,
      failure: cause?.kind === "failure" ? cause.error : this.#failure,
    }) as ProcessOutcome;
    this.#resolveDone(outcome);
    this.#onDone();
    this.#notify();
  }
}

function ignore(): void {}

function spawnFailure(error: Error): StartFailure {
  const code = (error as NodeJS.ErrnoException).code;
  return new StartFailure(
    code === "ENOENT" ? "binary_not_found" : "command_error",
    "start CLI",
    error,
  );
}
