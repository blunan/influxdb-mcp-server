import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

// Real secrets are far smaller; the cap stops a wrong path (a log, a disk
// image) from being read into memory
export const MAX_SECRET_FILE_BYTES = 64 * 1024;

const tooLarge = (name) => `${name}_FILE is larger than ${MAX_SECRET_FILE_BYTES / 1024} KiB.`;

// Read a secret from env[name], or from the file named by env[`${name}_FILE`]
// (Docker and Kubernetes secrets), so it need not appear in the process
// environment, shell history or `docker inspect`. File contents are trimmed.
// An empty variable counts as unset (Compose passes `${VAR:-}` that way), but a
// value or file that is blank is a mistake that would otherwise silently turn
// the setting off, so it throws, as do both forms at once, an unreadable file
// and a file that is not a regular file of at most MAX_SECRET_FILE_BYTES.
// Messages never include the secret.
export function readSecret(env, name) {
  const value = env[name] || undefined;
  const file = env[`${name}_FILE`] || undefined;
  if (value && file) {
    throw new Error(`Set only one of ${name} and ${name}_FILE.`);
  }
  if (!file) {
    if (value !== undefined && value.trim() === "") {
      throw new Error(`${name} contains only whitespace. Set a value, or unset it.`);
    }
    return value;
  }

  let contents;
  let fd;
  try {
    // One descriptor serves the checks and the read, so the file cannot be
    // swapped between them. O_NONBLOCK makes opening a FIFO without a writer
    // return at once instead of blocking startup; it has no effect on regular
    // files. O_NOCTTY stops a tty from becoming our controlling terminal.
    // open() follows symlinks, as Kubernetes secret mounts need.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0));
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new Error(`${name}_FILE must be a regular file.`);
    }
    if (stats.size > MAX_SECRET_FILE_BYTES) {
      throw new Error(tooLarge(name));
    }
    // One byte beyond the cap detects a file that grew after fstat
    const buffer = Buffer.alloc(MAX_SECRET_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > MAX_SECRET_FILE_BYTES) {
      throw new Error(tooLarge(name));
    }
    contents = buffer.toString("utf8", 0, length);
  } catch (error) {
    if (!error.code) throw error;
    throw new Error(`Could not read ${name}_FILE (${error.code}).`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const secret = contents.trim();
  if (secret === "") {
    throw new Error(`${name}_FILE is empty.`);
  }
  return secret;
}
