import { readFileSync, statSync } from "node:fs";

// Real secrets are far smaller; the cap stops a wrong path (a log, a disk
// image) from being read into memory
export const MAX_SECRET_FILE_BYTES = 64 * 1024;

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
  try {
    // stat follows symlinks, as in Kubernetes secret mounts, and runs before
    // any open() so a FIFO cannot block startup
    const stats = statSync(file);
    if (!stats.isFile()) {
      throw new Error(`${name}_FILE must be a regular file.`);
    }
    if (stats.size > MAX_SECRET_FILE_BYTES) {
      throw new Error(`${name}_FILE is larger than ${MAX_SECRET_FILE_BYTES / 1024} KiB.`);
    }
    contents = readFileSync(file, "utf8");
  } catch (error) {
    if (!error.code) throw error;
    throw new Error(`Could not read ${name}_FILE (${error.code}).`);
  }
  const secret = contents.trim();
  if (secret === "") {
    throw new Error(`${name}_FILE is empty.`);
  }
  return secret;
}
