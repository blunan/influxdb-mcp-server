import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { DEFAULT_MAX_CONCURRENT, HTTP_SERVER_OPTIONS } from "../config/http.js";
import { logMcpDebug, sanitizeForLog } from "../utils/loggerConfig.js";
import { traceTransport } from "../utils/traceTransport.js";

const jsonRpcError = (res, status, code, message, id = null) =>
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id });

const sha256 = (value) => createHash("sha256").update(value).digest();

// Require "Authorization: Bearer <token>". Both sides are hashed first so the
// comparison is constant-time regardless of the provided token's length.
function bearerAuth(expectedToken) {
  const expected = sha256(expectedToken);
  return (req, res, next) => {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization || "");
    if (!match || !timingSafeEqual(sha256(match[1]), expected)) {
      res.set("WWW-Authenticate", 'Bearer realm="mcp"');
      jsonRpcError(res, 401, -32001, "Unauthorized");
      return;
    }
    next();
  };
}

// Reject requests carrying an Origin that is not explicitly allowed. Browsers
// send Origin on cross-site requests; native MCP clients do not send it.
function originValidation(allowedOrigins) {
  const allowed = new Set(allowedOrigins);
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (origin === undefined || allowed.has(origin.toLowerCase().replace(/\/$/, ""))) {
      next();
      return;
    }
    jsonRpcError(res, 403, -32000, "Forbidden: Origin not allowed");
  };
}

// CORS for the origins in MCP_ALLOWED_ORIGINS, so browser-based MCP clients
// can connect. Runs after originValidation, so any Origin seen here is listed.
// The allowed methods include GET and DELETE because the SDK client sends
// GET /mcp right after initialize and expects the 405 answer; a preflight that
// refused GET would fail in the browser before that answer arrived. Neither
// "*" nor credentials are ever allowed.
const CORS_ALLOW_METHODS = "GET, POST, DELETE";
const CORS_ALLOW_HEADERS = "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID";
const CORS_EXPOSE_HEADERS = "WWW-Authenticate, Mcp-Session-Id";
const CORS_MAX_AGE_SECONDS = "600";

function corsHeaders(allowedOrigins) {
  const allowed = new Set(allowedOrigins);
  return (req, res, next) => {
    const origin = req.headers.origin?.toLowerCase().replace(/\/$/, "");
    if (origin !== undefined && allowed.has(origin)) {
      res.set({
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Expose-Headers": CORS_EXPOSE_HEADERS,
      });
    }
    next();
  };
}

// Answer a browser's preflight. Preflights carry no credentials, so this runs
// before bearer authentication; it reveals nothing beyond the CORS policy.
function corsPreflight(req, res, next) {
  if (req.headers.origin === undefined) {
    next();
    return;
  }
  res.set({
    "Access-Control-Allow-Methods": CORS_ALLOW_METHODS,
    "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
    "Access-Control-Max-Age": CORS_MAX_AGE_SECONDS,
  });
  res.status(204).end();
}

// Bound the number of requests in flight; each can hold a long InfluxDB query
function concurrencyLimit(maxConcurrent) {
  let inFlight = 0;
  return (req, res, next) => {
    if (inFlight >= maxConcurrent) {
      res.set("Retry-After", "1");
      jsonRpcError(res, 503, -32000, "Server busy, retry later");
      return;
    }
    inFlight++;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        inFlight--;
      }
    };
    res.on("finish", release);
    res.on("close", release);
    next();
  };
}

// The SDK runs every message of a batch up to its MAX_BATCH_SIZE (100) and rejects
// larger ones, so this logs every message that can run (the log is the audit record)
// while an oversized array cannot write a huge line. MAX_BATCH_SIZE is not part of the
// SDK's documented API, so it is copied rather than imported; a test pins the value.
const MAX_LOGGED_RPC_METHODS = 100;

// JSON-RPC methods in a request, with the tool name for tools/call. Arguments,
// resource URIs and other params are never logged. Past the cap the rest is only counted.
function describeRpc(body) {
  const messages = Array.isArray(body) ? body : body && typeof body === "object" ? [body] : [];
  const called = messages.filter((message) => message && typeof message.method === "string");
  const entries = called
    .slice(0, MAX_LOGGED_RPC_METHODS)
    .map((message) =>
      message.method === "tools/call" && typeof message.params?.name === "string"
        ? `tools/call:${sanitizeForLog(message.params.name)}`
        : sanitizeForLog(message.method),
    );
  if (called.length > MAX_LOGGED_RPC_METHODS) entries.push(`+${called.length - MAX_LOGGED_RPC_METHODS} more`);
  return entries;
}

// One audit line per request: status, duration, client address and the
// JSON-RPC methods / tool names called. No arguments, bodies or headers.
function accessLog(req, res, next) {
  const started = process.hrtime.bigint();
  res.on("finish", () => {
    const ms = Number((process.hrtime.bigint() - started) / 1000000n);
    const rpc = describeRpc(req.body);
    console.log(
      `HTTP ${sanitizeForLog(req.method)} ${sanitizeForLog(req.path)} ${res.statusCode} ${ms}ms ` +
        `client=${req.socket.remoteAddress}${rpc.length ? ` rpc=${rpc.join(",")}` : ""}`,
    );
  });
  next();
}

// nosniff and no-store on every response. The MCP SDK passes its own headers
// to writeHead (Cache-Control: no-cache for SSE), which would replace values
// set earlier, so keep no-store there too. no-transform stops proxies from
// buffering the event stream.
function securityHeaders(req, res, next) {
  res.set({ "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
  const writeHead = res.writeHead;
  res.writeHead = function (statusCode, ...rest) {
    const headers = rest.find((arg) => arg && typeof arg === "object" && !Array.isArray(arg));
    for (const key of Object.keys(headers || {})) {
      if (key.toLowerCase() === "cache-control") headers[key] = "no-store, no-transform";
    }
    return writeHead.call(this, statusCode, ...rest);
  };
  next();
}

const methodNotAllowed = (req, res) => {
  logMcpDebug(`Received ${req.method} /mcp request`);
  res.set("Allow", "POST");
  jsonRpcError(res, 405, -32000, "Method not allowed for stateless transport.");
};

// The HTTP server for the app, with the slow-request timeouts. Express's
// app.listen() would create one with Node's much longer defaults.
export const createHttpServer = (app, options = HTTP_SERVER_OPTIONS) => createServer(options, app);

// Build the Express app for the stateless Streamable HTTP transport. A fresh
// MCP server and transport are created per request so no state is shared
// between clients.
export function createHttpApp({
  createMcpServer,
  authToken,
  allowedHosts,
  allowedOrigins = [],
  bodyLimit,
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
}) {
  const app = express();
  app.disable("x-powered-by");

  const origins = allowedOrigins.map((origin) => origin.toLowerCase().replace(/\/$/, ""));

  app.use(accessLog);
  app.use(securityHeaders);
  // With origins configured, every answer depends on Origin: CORS headers,
  // none, or 403. Caches must not share one across origins.
  if (origins.length > 0) {
    app.use((req, res, next) => {
      res.vary("Origin");
      next();
    });
  }

  // Validate Host, Origin and credentials before reading the body so hostile
  // requests are cheap to reject
  if (allowedHosts) {
    app.use(hostHeaderValidation(allowedHosts));
  }
  app.use(originValidation(origins));
  if (origins.length > 0) {
    app.use(corsHeaders(origins));
    app.options("/mcp", corsPreflight);
  }
  if (authToken) {
    app.use(bearerAuth(authToken));
  }

  // Only POST /mcp does real work, so only it takes a concurrency slot and
  // reads a body; everything else is answered cheaply below
  app.post("/mcp", concurrencyLimit(maxConcurrent), express.json({ limit: bodyLimit }), async (req, res) => {
    logMcpDebug("HTTP POST /mcp received, creating new server and transport.");
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // Stateless
    });
    traceTransport(transport, "HTTP");

    res.on("close", () => {
      logMcpDebug("HTTP POST /mcp request closed, cleaning up server and transport.");
      // server.close() also closes the transport
      server.close().catch((error) => {
        console.error("Error closing MCP server:", error);
      });
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("Error handling MCP HTTP request:", error);
      if (!res.headersSent) {
        jsonRpcError(res, 500, -32603, "Internal server error", req.body?.id ?? null);
      }
    }
  });

  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  // Answer unknown paths and methods in JSON-RPC too, not with Express's HTML page
  app.use((req, res) => {
    jsonRpcError(res, 404, -32000, "Not found");
  });

  // Report body-parser failures as JSON-RPC errors instead of HTML pages
  app.use((error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error.type === "request.aborted") {
      // The client disconnected, or the server timed out a slow request, while
      // the body was still arriving; there is nobody left to answer
      return;
    }
    if (error.type === "entity.too.large") {
      jsonRpcError(res, 413, -32600, `Request body exceeds the ${bodyLimit} limit`);
    } else if (error.type === "entity.parse.failed") {
      jsonRpcError(res, 400, -32700, "Parse error");
    } else {
      // The message can quote client headers (e.g. an unsupported charset)
      console.error(
        `Unhandled HTTP error (${sanitizeForLog(error.type ?? error.name)}): ${sanitizeForLog(error.message, 500)}`,
      );
      logMcpDebug(`Unhandled HTTP error stack: ${sanitizeForLog(error.stack, 2000)}`);
      jsonRpcError(res, error.status || 500, -32603, "Internal server error");
    }
  });

  return app;
}
