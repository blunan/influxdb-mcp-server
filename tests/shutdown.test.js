import { jest } from "@jest/globals";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SHUTDOWN_GRACE_MS } from "../src/config/http.js";
import { waitForEvent } from "./support/events.js";

jest.setTimeout(20000);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, "..", "src", "index.js");
const QUERY_DELAY_MS = 1000;

const listen = (server) =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });

const closeServer = (server) =>
  new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });

// Try to open a TCP connection; resolves to the error code, or "connected"
const connectResult = (port) =>
  new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve("timeout");
    });
    socket.once("connect", () => {
      socket.destroy();
      resolve("connected");
    });
    socket.once("error", (error) => resolve(error.code));
  });

describe("graceful shutdown in HTTP mode", () => {
  // "received" when the fake InfluxDB gets a query
  const influx = new EventEmitter();
  let influxServer;
  let influxPort;
  let delayMs;
  let answerTimer;
  let child;
  let port;
  let output;
  const childEvents = new EventEmitter();

  beforeEach(async () => {
    delayMs = QUERY_DELAY_MS;
    influxServer = http.createServer((req, res) => {
      req.resume();
      influx.emit("received");
      answerTimer = setTimeout(() => {
        res.writeHead(200, { "Content-Type": "text/csv" }).end(",result,table\r\n,_result,0\r\n");
      }, delayMs);
    });
    influxPort = await listen(influxServer);

    // Reserve a free port for the server under test
    const probe = http.createServer();
    port = await listen(probe);
    await closeServer(probe);

    output = "";
    child = spawn(process.execPath, [SERVER_PATH, "--http", String(port)], {
      env: {
        PATH: process.env.PATH,
        INFLUXDB_TOKEN: "test-token",
        INFLUXDB_URL: `http://127.0.0.1:${influxPort}`,
      },
    });
    const onData = (chunk) => {
      output += chunk;
      if (output.includes("listening on")) childEvents.emit("listening");
      if (output.includes("Shutdown grace period over")) childEvents.emit("grace-over");
      if (output.includes("shutting down")) childEvents.emit("shutting-down");
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    await waitForEvent(childEvents, "listening", "the server to start");
  });

  afterEach(async () => {
    // Only the process this test started
    if (child.exitCode === null && child.signalCode === null) {
      const exited = waitForEvent(child, "exit", "the server to exit");
      child.kill("SIGKILL");
      await exited;
    }
    clearTimeout(answerTimer);
    await closeServer(influxServer);
  });

  // POST a query-data call; resolves to { status, text } once the response has ended
  // The connection stays open after the response, as with a real keep-alive client
  const agent = new http.Agent({ keepAlive: true });
  afterEach(() => agent.destroy());

  const startQuery = () =>
    new Promise((resolve, reject) => {
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "query-data", arguments: { org: "o", query: 'from(bucket: "b")' } },
      });
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          agent,
          headers: {
            Host: `localhost:${port}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Content-Length": Buffer.byteLength(payload),
          },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (text += chunk));
          // A connection cut mid-response surfaces here, not on req
          res.on("error", reject);
          res.on("end", () => resolve({ status: res.statusCode, text, endedAt: Date.now() }));
        },
      );
      req.on("error", reject);
      req.end(payload);
    });

  test("lets a request in flight finish, refuses new connections and exits 0", async () => {
    const received = waitForEvent(influx, "received", "the query to reach InfluxDB");
    const response = startQuery();
    await received;

    const shuttingDown = waitForEvent(childEvents, "shutting-down", "the shutdown message");
    // 10 s: without the sweep the idle keep-alive connection would hold the server for ~6 s,
    // and this wait must not time out before the bound below can fail
    const exited = waitForEvent(child, "exit", "the server to exit after the request finished", 10_000);
    child.kill("SIGTERM");
    await shuttingDown;

    expect(await connectResult(port)).toBe("ECONNREFUSED");

    const { status, text, endedAt } = await response;
    expect(status).toBe(200);
    expect(text).toContain("_result");
    await exited;
    expect(child.exitCode).toBe(0);
    // Well under the server's 5 s keepAliveTimeout: the idle connection is closed by the shutdown sweep
    expect(Date.now() - endedAt).toBeLessThan(2000);
    expect(output.match(/Received SIGTERM/g)).toHaveLength(1);
  });

  test("a second signal exits immediately, without waiting for requests in flight", async () => {
    delayMs = 60_000;
    const received = waitForEvent(influx, "received", "the query to reach InfluxDB");
    const response = startQuery().then(
      () => "completed",
      (error) => error.message,
    );
    await received;

    const shuttingDown = waitForEvent(childEvents, "shutting-down", "the shutdown message");
    child.kill("SIGTERM");
    await shuttingDown;

    const exited = waitForEvent(child, "exit", "the second signal to stop the server");
    child.kill("SIGINT");
    await exited;
    expect(child.exitCode).toBe(0);
    // The client sees its connection dropped, not a response
    expect(await response).toMatch(/aborted|socket hang up|ECONNRESET/);
  });

  test("closes requests still in flight once the grace period is over, then exits 0", async () => {
    delayMs = 60_000;
    const received = waitForEvent(influx, "received", "the query to reach InfluxDB");
    const response = startQuery().then(
      () => "completed",
      (error) => error.message,
    );
    await received;

    const graceOver = waitForEvent(childEvents, "grace-over", "the grace period to end", 12_000);
    const exited = waitForEvent(child, "exit", "the server to exit after the grace period", 12_000);
    const signalledAt = Date.now();
    child.kill("SIGTERM");
    await graceOver;
    await exited;
    const elapsed = Date.now() - signalledAt;

    expect(output).toContain("Shutdown grace period over");
    expect(child.exitCode).toBe(0);
    expect(elapsed).toBeGreaterThanOrEqual(SHUTDOWN_GRACE_MS - 200);
    expect(elapsed).toBeLessThan(SHUTDOWN_GRACE_MS + 3000);
    // The client sees its connection cut, not a response
    expect(await response).toMatch(/aborted|socket hang up|ECONNRESET/);
  }, 30_000);
});
