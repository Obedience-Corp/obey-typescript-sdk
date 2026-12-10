import { accessSync, constants, type Stats, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";

/** Why an executable could not be used; the client maps it to binary_not_found. */
export class ExecutableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ExecutableError";
  }
}

const windows = process.platform === "win32";

function usable(path: string): Stats | undefined {
  let info: Stats;
  try {
    info = statSync(path);
  } catch {
    return undefined;
  }
  if (!info.isFile()) {
    return undefined;
  }
  if (!windows) {
    try {
      accessSync(path, constants.X_OK);
    } catch {
      return undefined;
    }
  }
  return info;
}

function candidates(name: string): string[] {
  if (!windows) {
    return [name];
  }
  const extensions = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const lower = name.toLowerCase();
  if (extensions.some((ext) => lower.endsWith(ext.toLowerCase()))) {
    return [name];
  }
  return extensions.map((ext) => name + ext);
}

/**
 * Resolves `binary` to an absolute path of an executable regular file, synchronously, as Go
 * exec.LookPath plus filepath.Abs does: a name with a path separator is checked directly,
 * a bare name is searched on PATH.
 */
export function resolveExecutable(binary: string): string {
  if (typeof binary !== "string" || binary === "" || binary.includes("\0")) {
    throw new ExecutableError("executable name must be a non-empty string");
  }
  const hasSeparator = binary.includes("/") || (windows && binary.includes(sep));
  if (hasSeparator || isAbsolute(binary)) {
    for (const candidate of candidates(resolve(binary))) {
      if (usable(candidate) !== undefined) {
        return candidate;
      }
    }
    throw new ExecutableError(`${binary} is not an executable file`);
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    for (const candidate of candidates(join(dir === "" ? "." : dir, binary))) {
      if (usable(candidate) !== undefined) {
        return resolve(candidate);
      }
    }
  }
  throw new ExecutableError(`${binary} was not found on PATH`);
}

/**
 * The executable's identity for the capability cache: same file, size and modification
 * time, as Go Client.identity compares. Throws ExecutableError when it is gone.
 */
export function executableIdentity(path: string): string {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
  } catch (cause) {
    throw new ExecutableError(`${path} is no longer available`, cause);
  }
}
