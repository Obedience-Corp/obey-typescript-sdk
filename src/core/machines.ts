import { arr, bool, element, readDocument, str, time } from "./document.ts";
import { ProtocolFailure } from "./failure.ts";
import { optStr } from "./fields.ts";
import { rawAt } from "./json.ts";
import { compact, deepFreeze } from "./values.ts";

export const MACHINES_LIST = "obey.machines.list";
export const MACHINES_STATUS = "obey.machines.status";

/**
 * A paired machine. The certificate fingerprint and credential ID in the document are not
 * typed fields; they stay only in `MachineList.raw`.
 */
export interface Machine {
  readonly machineId: string;
  readonly daemonId: string;
  readonly displayName: string;
  readonly transport: string;
  readonly address: string;
  /** RFC 3339 text as received; undefined when absent. */
  readonly pairedAt?: string;
  readonly expiresAt?: string;
}

export interface MachineList {
  readonly machines: readonly Machine[];
  readonly raw: string;
}

export interface MachineState {
  readonly machineId: string;
  readonly reachable: boolean;
  readonly error: string;
  /** RFC 3339 text as received; undefined when absent. */
  readonly observedAt?: string;
  readonly stale: boolean;
  /** The machine's own report as raw JSON text, uninterpreted; undefined when absent. */
  readonly report?: string;
}

export interface MachineStatusReport {
  readonly note: string;
  readonly machines: readonly MachineState[];
  readonly raw: string;
}

/** Decodes `obey.machines.list` version 1. */
export function decodeMachineList(text: string): MachineList {
  const r = readDocument(text, MACHINES_LIST);
  const machines = arr(r, "machines").map((item): Machine => {
    const m = element(item);
    return compact({
      machineId: str(m, "machine_id"),
      daemonId: str(m, "daemon_id"),
      displayName: str(m, "display_name"),
      transport: str(m, "transport"),
      address: str(m, "address"),
      pairedAt: time(m, "paired_at"),
      expiresAt: time(m, "expires_at"),
    }) as Machine;
  });
  return deepFreeze({ machines, raw: text });
}

/**
 * Decodes `obey.machines.status` version 1. When `machineId` is set, a state for another
 * machine is scope_mismatch.
 */
export function decodeMachineStatus(text: string, machineId: string): MachineStatusReport {
  const r = readDocument(text, MACHINES_STATUS);
  const machines = arr(r, "machines").map((item, index): MachineState => {
    const m = element(item);
    const report = rawAt(text, ["machines", index, "report"]);
    return compact({
      machineId: str(m, "machine_id"),
      reachable: bool(m, "reachable"),
      error: str(m, "error"),
      stale: bool(m, "stale"),
      observedAt: time(m, "observed_at"),
      report: report === undefined || report === "null" ? undefined : report,
    }) as MachineState;
  });
  if (machineId !== "" && machines.some((m) => m.machineId !== machineId)) {
    throw new ProtocolFailure("scope_mismatch", "machine status is for another machine");
  }
  return deepFreeze({ note: optStr(r, "note") ?? "", machines, raw: text });
}
