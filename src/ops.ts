import type { Envelope } from "./core/envelope.ts";
import type { ObeyError } from "./core/errors.ts";
import type { ProcessOutcome } from "./core/result.ts";
import type { ProcessLimits } from "./process/limits.ts";
import type { ChildHandle } from "./process/runner.ts";
import type { Scope } from "./scope.ts";

export interface MachineRequest {
  readonly args: readonly string[];
  readonly stdin?: Uint8Array;
  readonly operation: string;
  readonly name: string;
  readonly ref: Scope;
  readonly expectedCall?: string;
}

export interface MachineCall {
  readonly records: Envelope[];
  readonly error?: ObeyError;
  /** The request scope plus any identity the decoder learned. */
  readonly ref: Scope;
}

/** What sessions, turns and event streams need from their client. @internal */
export interface Ops {
  readonly limits: ProcessLimits;
  readonly cwd: string | undefined;
  readonly camp: string | undefined;
  readonly defaultCamp: string | undefined;
  checkOpen(): void;
  requireProtocol(
    key: string,
    name: string,
    version: number,
    signal: AbortSignal | undefined,
  ): Promise<void>;
  requireFeatures(features: readonly string[], signal: AbortSignal | undefined): Promise<void>;
  readJSON(
    args: readonly string[],
    operation: string,
    ref: Scope,
    signal: AbortSignal | undefined,
  ): Promise<string>;
  machineCall(request: MachineRequest, signal: AbortSignal | undefined): Promise<MachineCall>;
  start(args: readonly string[], signal: AbortSignal): Promise<ChildHandle>;
  invocationError(operation: string, out: ProcessOutcome): ObeyError;
}
