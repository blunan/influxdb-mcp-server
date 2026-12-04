#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { program } from "commander";

// Import config
import { validateEnvironment } from "./config/env.js";
import { resolveHttpConfig, SHUTDOWN_GRACE_MS } from "./config/http.js";

// Import utilities
import { configureLogger } from "./utils/loggerConfig.js";
import { traceTransport } from "./utils/traceTransport.js";

import { createMcpServer, version } from "./server.js";
import { createHttpApp, createHttpServer } from "./http/app.js";

configureLogger();

// Parse command-line arguments first, so --help and --version work without a token
program
  .version(version)
  .option("--http [port]", "Start server with Streamable HTTP transport on specified port (default: 3000)")
  .option("--host <host>", "Interface for the HTTP transport to listen on (default: 127.0.0.1, or MCP_HTTP_HOST)")
  .option("--stdio", "Force stdio transport (default behavior)")
  .parse(process.argv);

const options = program.opts();

validateEnvironment();

if (options.http !== undefined && options.stdio) {
  console.error("Cannot use --http and --stdio at the same time. Please choose one transport.");
  process.exit(1);
}

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
});

// Exit on termination signals (node does not do this by default when running
// as PID 1, e.g. in Docker). stdio exits at once. In HTTP mode requests in
// flight get SHUTDOWN_GRACE_MS to finish first (see shutdownHttp), and a
// second signal exits immediately.
let httpServer;
let shuttingDown = false;

function shutdownHttp(signal) {
  // close() stops accepting connections and calls back once every connection has ended
  httpServer.close(() => process.exit(0));
  // Logged after close(), so anyone who sees this line is already refused
  console.log(`Received ${signal}, shutting down; waiting up to ${SHUTDOWN_GRACE_MS / 1000}s for requests in flight`);
  // Keep-alive connections that go idle as their last response finishes would
  // otherwise hold close() open until the grace period ends
  const sweep = setInterval(() => httpServer.closeIdleConnections(), 100);
  sweep.unref();
  httpServer.closeIdleConnections();
  setTimeout(() => {
    console.log("Shutdown grace period over, closing remaining connections");
    httpServer.closeAllConnections();
    process.exit(0);
  }, SHUTDOWN_GRACE_MS).unref();
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (!httpServer || shuttingDown) {
      console.log(`Received ${signal}, shutting down`);
      process.exit(0);
    }
    shuttingDown = true;
    shutdownHttp(signal);
  });
}

if (options.http === undefined) {
  // Start the server with stdio transport
  console.log("Starting MCP server with stdio transport...");
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  traceTransport(transport, "STDIO");

  try {
    await server.connect(transport);
    console.log("MCP server connected to stdio transport");
  } catch (error) {
    console.error("Error starting MCP server with stdio:", error);
    process.exit(1);
  }
} else {
  // Start the server with Streamable HTTP transport
  let config;
  try {
    config = resolveHttpConfig(options);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }

  const { port, host, authToken, allowUnauthenticated, allowedHosts, allowedOrigins, maxConcurrent } = config;
  const app = createHttpApp({ createMcpServer, ...config });

  httpServer = createHttpServer(app).listen(port, host, () => {
    const displayHost = host.includes(":") ? `[${host}]` : host;
    console.log(`MCP Streamable HTTP Server listening on http://${displayHost}:${port}/mcp`);
    console.log(
      `Authentication: ${authToken ? "bearer token required" : "none"}; ` +
        `Host header validation: ${allowedHosts ? allowedHosts.join(", ") : "disabled"}`,
    );
    console.log(
      `Allowed browser origins: ${allowedOrigins.length ? allowedOrigins.join(", ") : "none"}; ` +
        `max concurrent requests: ${maxConcurrent}`,
    );
    if (allowedOrigins.length > 0 && !authToken) {
      console.warn(
        "MCP_ALLOWED_ORIGINS is set without MCP_AUTH_TOKEN: scripts running on those origins can use the InfluxDB " +
          "token through this server. Set MCP_AUTH_TOKEN to require a bearer token.",
      );
    }
    if (!authToken && allowUnauthenticated) {
      console.warn(
        `MCP_HTTP_ALLOW_UNAUTHENTICATED is set: anyone who can reach ${displayHost}:${port} can use the InfluxDB token.`,
      );
    }
  });

  httpServer.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`Error: Port ${port} is already in use. Please choose a different port or free up port ${port}.`);
    } else {
      console.error("Failed to start HTTP server:", err);
    }
    process.exit(1);
  });
}
