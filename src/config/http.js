import { readSecret } from "./secrets.js";

// Configuration for the Streamable HTTP transport, resolved from CLI options
// and environment variables. Throws an Error with a user-facing message when
// the configuration is invalid or unsafe.

export const DEFAULT_HTTP_PORT = 3000;
export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_BODY_LIMIT = "4mb";
export const DEFAULT_MAX_CONCURRENT = 32;
export const MIN_AUTH_TOKEN_LENGTH = 32;
// On SIGINT/SIGTERM, how long requests in flight may keep running before
// their connections are closed. Kept below Docker's default 10 s stop timeout,
// so the forced close runs before SIGKILL arrives.
export const SHUTDOWN_GRACE_MS = 8_000;

// Bounds on how long a client may take to send its request, so slow or
// stalled connections cannot hold concurrency slots. requestTimeout covers
// receiving the request only; a query that runs after the body has arrived is
// not cut short. Node enforces both timeouts only every
// connectionsCheckingInterval (30 s by default), so that is shortened too.
export const HTTP_SERVER_OPTIONS = {
  headersTimeout: 10_000,
  requestTimeout: 30_000,
  connectionsCheckingInterval: 2_000,
};

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]"];

export const isLoopbackHost = (host) =>
  LOOPBACK_HOSTS.includes(host.toLowerCase()) || /^127(\.\d{1,3}){3}$/.test(host);

function parsePort(value) {
  if (value === undefined || value === true) return DEFAULT_HTTP_PORT;
  const port = /^\d+$/.test(String(value)) ? Number(value) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid HTTP port "${value}". Expected an integer between 1 and 65535.`);
  }
  return port;
}

function parseBodyLimit(value) {
  const limit = (value || DEFAULT_BODY_LIMIT).trim().toLowerCase();
  // body-parser silently disables size enforcement for unparseable limits, so
  // only accept values it is guaranteed to understand
  // A zero limit would reject every request body
  if (!/^\d+(b|kb|mb)?$/.test(limit) || /^0+(b|kb|mb)?$/.test(limit)) {
    throw new Error(`Invalid MCP_HTTP_BODY_LIMIT "${value}". Use a size above zero such as "512kb" or "4mb".`);
  }
  return limit;
}

// Host header validation compares URL.hostname (lowercase, no port, IPv6 in
// brackets and compressed), so entries are put into that form with the same
// parser. Returns null if the value is not a plain host with an optional port.
function toHostname(host) {
  // Unbracketed IPv6 such as "::1" is accepted for convenience
  const authority = !host.startsWith("[") && host.split(":").length > 2 ? `[${host}]` : host;
  // Characters that start a scheme, credentials, path, query or fragment
  if (/[/?#@\\\s]/.test(authority)) return null;
  try {
    return new URL(`http://${authority}`).hostname || null;
  } catch {
    return null;
  }
}

function parseAllowedHost(entry) {
  const hostname = toHostname(entry);
  if (hostname === null) {
    // Credentials are not echoed back
    const shown = entry.includes("@") ? "(contains credentials)" : `"${entry}"`;
    throw new Error(
      `Invalid MCP_ALLOWED_HOSTS entry ${shown}. Use a hostname with an optional port, e.g. "mcp.example.com" ` +
        'or "[::1]:3000", without a scheme, credentials, path, query or fragment.',
    );
  }
  return hostname;
}

function parseMaxConcurrent(value) {
  if (value === undefined || value.trim() === "") return DEFAULT_MAX_CONCURRENT;
  const max = /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isSafeInteger(max) || max < 1) {
    throw new Error(`Invalid MCP_HTTP_MAX_CONCURRENT "${value}". Expected a positive integer.`);
  }
  return max;
}

// Browsers send Origin on cross-site requests; native MCP clients do not.
// Entries are exact origins such as "https://app.example.com".
function parseOrigins(value) {
  return (value || "")
    .split(",")
    .map((item) => item.trim().toLowerCase().replace(/\/$/, ""))
    .filter(Boolean)
    .map((item) => {
      let origin;
      try {
        origin = new URL(item).origin;
      } catch {
        origin = null;
      }
      if (origin !== item) {
        throw new Error(
          `Invalid MCP_ALLOWED_ORIGINS entry "${item}". Use scheme://host[:port], e.g. "https://app.example.com".`,
        );
      }
      return origin;
    });
}

const parseHosts = (value) =>
  (value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map(parseAllowedHost);

export function resolveHttpConfig(options = {}, env = process.env) {
  const port = parsePort(options.http);
  // listen() expects IPv6 addresses without brackets
  const host = (options.host || env.MCP_HTTP_HOST || DEFAULT_HTTP_HOST).trim().replace(/^\[(.*)\]$/, "$1");
  const authToken = readSecret(env, "MCP_AUTH_TOKEN")?.trim() || undefined;
  if (authToken && /\s/.test(authToken)) {
    throw new Error("MCP_AUTH_TOKEN must not contain whitespace.");
  }
  if (authToken && authToken.length < MIN_AUTH_TOKEN_LENGTH) {
    throw new Error(
      `MCP_AUTH_TOKEN must be at least ${MIN_AUTH_TOKEN_LENGTH} characters. Generate one with: openssl rand -hex 32`,
    );
  }
  const allowUnauthenticated = env.MCP_HTTP_ALLOW_UNAUTHENTICATED === "true";
  const bodyLimit = parseBodyLimit(env.MCP_HTTP_BODY_LIMIT);
  const allowedOrigins = parseOrigins(env.MCP_ALLOWED_ORIGINS);
  const maxConcurrent = parseMaxConcurrent(env.MCP_HTTP_MAX_CONCURRENT);
  const loopback = isLoopbackHost(host);

  if (!loopback && !authToken && !allowUnauthenticated) {
    throw new Error(
      `Refusing to listen on non-loopback host "${host}" without authentication. ` +
        "Set MCP_AUTH_TOKEN to require a bearer token, or set " +
        "MCP_HTTP_ALLOW_UNAUTHENTICATED=true if access is controlled elsewhere (e.g. a reverse proxy).",
    );
  }

  // Without authentication, Host validation is the only defence against DNS
  // rebinding, so an unauthenticated non-loopback server must name its hosts
  const configuredHosts = parseHosts(env.MCP_ALLOWED_HOSTS);
  if (!loopback && !authToken && configuredHosts.length === 0) {
    throw new Error(
      `Refusing to listen on non-loopback host "${host}" without authentication or MCP_ALLOWED_HOSTS. ` +
        "Set MCP_ALLOWED_HOSTS to the hostnames clients (or your reverse proxy) use to reach the server.",
    );
  }

  // Host header validation blocks DNS rebinding. Loopback servers get it by
  // default; servers on other interfaces rely on MCP_ALLOWED_HOSTS and/or auth.
  let allowedHosts = configuredHosts;
  if (allowedHosts.length === 0) {
    // Include the bind address itself so e.g. --host 127.0.0.2 accepts its own Host
    allowedHosts = loopback
      ? [...new Set(["localhost", "127.0.0.1", "[::1]", toHostname(host) ?? host.toLowerCase()])]
      : null;
  }

  return { port, host, authToken, allowUnauthenticated, allowedHosts, allowedOrigins, bodyLimit, maxConcurrent };
}
