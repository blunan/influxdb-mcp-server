import { jest } from "@jest/globals";
import http from "node:http";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import net from "node:net";
import { takeConsoleCalls } from "./support/console.js";
import { waitForEvent } from "./support/events.js";

jest.setTimeout(20000);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, "..", "src", "index.js");
const { version } = createRequire(import.meta.url)("../package.json");

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "http-transport-test", version: "1.0.0" },
  },
};

// Raw HTTP request so tests can control the Host header (fetch does not allow it)
function request(port, { method = "POST", path = "/mcp", body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          Host: `localhost:${port}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(payload === undefined ? {} : { "Content-Length": Buffer.byteLength(payload) }),
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

// Responses may be plain JSON or a single SSE "message" event
function parseRpc(text) {
  const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice("data: ".length) : text);
}

describe("HTTP transport hardening", () => {
  let createHttpApp;
  let createHttpServer;
  let createMcpServer;
  let resolveHttpConfig;
  let HTTP_SERVER_OPTIONS;
  const servers = [];
  // A fake InfluxDB that holds every query open. It emits "received" for each
  // query and "closed" when the server drops the connection before answering.
  const influx = new EventEmitter();
  let influxServer;

  async function listen(config) {
    const app = createHttpApp({ createMcpServer, bodyLimit: "4mb", allowedHosts: null, ...config });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    servers.push(server);
    return server.address().port;
  }

  beforeAll(async () => {
    influxServer = http.createServer((req, res) => {
      res.on("close", () => {
        if (!res.writableFinished) influx.emit("closed");
      });
      influx.emit("received");
    });
    await new Promise((resolve) => influxServer.listen(0, "127.0.0.1", resolve));
    jest.unstable_mockModule("../src/config/env.js", () => ({
      INFLUXDB_URL: `http://127.0.0.1:${influxServer.address().port}`,
      INFLUXDB_TOKEN: "test-token",
      DEFAULT_ORG: undefined,
      DEFAULT_BUCKET: undefined,
      MAX_RESPONSE_BYTES: 10 * 1024 * 1024,
      READ_ONLY: false,
      ENABLE_QUERY_RESOURCE: false,
      validateEnvironment: () => {},
    }));

    ({ createHttpApp, createHttpServer } = await import("../src/http/app.js"));
    ({ createMcpServer } = await import("../src/server.js"));
    ({ resolveHttpConfig, HTTP_SERVER_OPTIONS } = await import("../src/config/http.js"));
  });

  afterAll(async () => {
    await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
    influxServer.closeAllConnections();
    await new Promise((resolve) => influxServer.close(resolve));
  });

  describe("DNS rebinding protection", () => {
    let port;

    beforeAll(async () => {
      port = await listen({ allowedHosts: ["localhost", "127.0.0.1", "[::1]"] });
    });

    test("serves requests with an allowed Host header", async () => {
      const res = await request(port, { body: INITIALIZE });
      expect(res.status).toBe(200);
      const rpc = parseRpc(res.text);
      expect(rpc.result.serverInfo).toEqual({ name: "InfluxDB", version });
    });

    test("rejects a rebound Host header", async () => {
      const res = await request(port, { body: INITIALIZE, headers: { Host: `attacker.example:${port}` } });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.text).error.message).toContain("Invalid Host");
    });

    test("checks the Host header before parsing the body", async () => {
      const res = await request(port, { body: "{not json", headers: { Host: `attacker.example:${port}` } });
      expect(res.status).toBe(403);
    });

    test("accepts the configured loopback address as Host by default", async () => {
      // Listen on 127.0.0.1 (other 127/8 addresses may not be configured on the
      // test machine) but resolve the allowlist as if --host 127.0.0.2 was given
      const { allowedHosts } = resolveHttpConfig({ http: true, host: "127.0.0.2" }, {});
      const altPort = await listen({ allowedHosts });
      const res = await request(altPort, { body: INITIALIZE, headers: { Host: `127.0.0.2:${altPort}` } });
      expect(res.status).toBe(200);
    });

    test("accepts a Host header for a non-canonical IPv6 entry", async () => {
      const { allowedHosts } = resolveHttpConfig(
        { http: true },
        { MCP_ALLOWED_HOSTS: "[2001:0db8::1]:3000, MCP.example.com" },
      );
      const hostsPort = await listen({ allowedHosts });
      for (const host of ["[2001:db8::1]", "MCP.example.com"]) {
        const res = await request(hostsPort, { body: INITIALIZE, headers: { Host: `${host}:${hostsPort}` } });
        expect(res.status).toBe(200);
      }
      const rejected = await request(hostsPort, { body: INITIALIZE, headers: { Host: `[2001:db8::2]:${hostsPort}` } });
      expect(rejected.status).toBe(403);
    });

    test("accepts the IPv6 loopback Host", async () => {
      const res = await request(port, { body: INITIALIZE, headers: { Host: `[::1]:${port}` } });
      expect(res.status).toBe(200);
    });
  });

  describe("bearer authentication", () => {
    let port;

    beforeAll(async () => {
      port = await listen({ authToken: "s3cret-token" });
    });

    test("rejects requests without a token", async () => {
      const res = await request(port, { body: INITIALIZE });
      expect(res.status).toBe(401);
      expect(res.headers["www-authenticate"]).toContain("Bearer");
    });

    test("checks the token before parsing the body", async () => {
      const res = await request(port, { body: "{not json" });
      expect(res.status).toBe(401);
    });

    test("rejects non-Bearer schemes", async () => {
      const res = await request(port, { body: INITIALIZE, headers: { Authorization: "Basic s3cret-token" } });
      expect(res.status).toBe(401);
    });

    test("requires the token for GET as well", async () => {
      const res = await request(port, { method: "GET" });
      expect(res.status).toBe(401);
    });

    test("rejects requests with the wrong token", async () => {
      const res = await request(port, { body: INITIALIZE, headers: { Authorization: "Bearer wrong" } });
      expect(res.status).toBe(401);
    });

    test("accepts requests with the correct token", async () => {
      const res = await request(port, { body: INITIALIZE, headers: { Authorization: "Bearer s3cret-token" } });
      expect(res.status).toBe(200);
      expect(parseRpc(res.text).result.serverInfo.name).toBe("InfluxDB");
    });
  });

  describe("Origin validation", () => {
    let port;
    let authedPort;

    beforeAll(async () => {
      port = await listen({ allowedOrigins: ["https://app.example.com"] });
      authedPort = await listen({ allowedOrigins: [], authToken: "s3cret-token" });
    });

    test("serves native clients that send no Origin", async () => {
      const res = await request(port, { body: INITIALIZE });
      expect(res.status).toBe(200);
    });

    test("rejects a foreign Origin", async () => {
      const res = await request(port, { body: INITIALIZE, headers: { Origin: "https://evil.example" } });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.text).error.message).toContain("Origin not allowed");
    });

    test("rejects the opaque null Origin", async () => {
      const res = await request(port, { body: INITIALIZE, headers: { Origin: "null" } });
      expect(res.status).toBe(403);
    });

    test("accepts an allowed Origin case-insensitively", async () => {
      const res = await request(port, { body: INITIALIZE, headers: { Origin: "https://APP.example.com" } });
      expect(res.status).toBe(200);
    });

    test("checks Origin before authentication and body parsing", async () => {
      const res = await request(authedPort, { body: "{not json", headers: { Origin: "https://evil.example" } });
      expect(res.status).toBe(403);
    });
  });

  describe("CORS", () => {
    const ORIGIN = "https://app.example.com";
    const TOKEN = "s3cret-token";
    let port;

    beforeAll(async () => {
      port = await listen({
        allowedOrigins: [ORIGIN],
        authToken: TOKEN,
        allowedHosts: ["localhost", "127.0.0.1", "[::1]"],
      });
    });

    const preflight = (requestMethod, headers = {}) =>
      request(port, {
        method: "OPTIONS",
        headers: {
          Origin: ORIGIN,
          "Access-Control-Request-Method": requestMethod,
          "Access-Control-Request-Headers": "authorization, mcp-protocol-version",
          ...headers,
        },
      });

    const expectCorsHeaders = (res) => {
      expect(res.headers["access-control-allow-origin"]).toBe(ORIGIN);
      expect(res.headers.vary).toMatch(/(^|,\s*)Origin(,|$)/);
      expect(res.headers["access-control-expose-headers"]).toBe("WWW-Authenticate, Mcp-Session-Id");
      expect(res.headers).not.toHaveProperty("access-control-allow-credentials");
    };

    test("answers a preflight from a listed origin before authentication", async () => {
      const res = await preflight("POST");
      expect(res.status).toBe(204);
      expect(res.text).toBe("");
      expectCorsHeaders(res);
      expect(res.headers["access-control-allow-methods"]).toBe("GET, POST, DELETE");
      expect(res.headers["access-control-allow-headers"]).toBe(
        "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
      );
      expect(res.headers["access-control-max-age"]).toBe("600");
    });

    test("never answers with a wildcard origin", async () => {
      for (const res of [await preflight("POST"), await request(port, { method: "GET", headers: { Origin: ORIGIN } })]) {
        expect(res.headers["access-control-allow-origin"]).not.toBe("*");
      }
    });

    test("matches the Origin case-insensitively and answers with the configured spelling", async () => {
      const res = await preflight("POST", { Origin: "https://APP.example.com" });
      expect(res.status).toBe(204);
      expect(res.headers["access-control-allow-origin"]).toBe(ORIGIN);
    });

    test("rejects a preflight from an unlisted origin", async () => {
      const res = await preflight("POST", { Origin: "https://evil.example" });
      expect(res.status).toBe(403);
      expect(res.headers).not.toHaveProperty("access-control-allow-origin");
      expect(res.headers).not.toHaveProperty("access-control-allow-methods");
    });

    test("rejects a preflight with an unlisted Host", async () => {
      const res = await preflight("POST", { Host: `attacker.example:${port}` });
      expect(res.status).toBe(403);
      expect(res.headers).not.toHaveProperty("access-control-allow-origin");
    });

    test("lets the SDK client's GET through the preflight and answers it with 405", async () => {
      const pre = await preflight("GET");
      expect(pre.status).toBe(204);
      expect(pre.headers["access-control-allow-methods"]).toContain("GET");

      const res = await request(port, {
        method: "GET",
        headers: { Origin: ORIGIN, Authorization: `Bearer ${TOKEN}` },
      });
      expect(res.status).toBe(405);
      expectCorsHeaders(res);
    });

    test("allows DELETE in the preflight", async () => {
      const res = await preflight("DELETE");
      expect(res.status).toBe(204);
      expect(res.headers["access-control-allow-methods"]).toContain("DELETE");
    });

    test("adds CORS headers to a POST from a listed origin", async () => {
      const res = await request(port, {
        body: INITIALIZE,
        headers: { Origin: ORIGIN, Authorization: `Bearer ${TOKEN}` },
      });
      expect(res.status).toBe(200);
      expectCorsHeaders(res);
    });

    test("adds CORS headers to a 401 so the browser can read it", async () => {
      const res = await request(port, { body: INITIALIZE, headers: { Origin: ORIGIN } });
      expect(res.status).toBe(401);
      expect(res.headers["www-authenticate"]).toContain("Bearer");
      expectCorsHeaders(res);
    });

    test("adds CORS headers to errors from the body parser", async () => {
      const res = await request(port, {
        body: "{not json",
        headers: { Origin: ORIGIN, Authorization: `Bearer ${TOKEN}` },
      });
      expect(res.status).toBe(400);
      expectCorsHeaders(res);
    });

    test("sends no CORS headers without an Origin", async () => {
      for (const res of [
        await request(port, { body: INITIALIZE, headers: { Authorization: `Bearer ${TOKEN}` } }),
        await request(port, { body: INITIALIZE }),
        await request(port, { method: "GET" }),
      ]) {
        expect(Object.keys(res.headers).filter((name) => name.startsWith("access-control-"))).toEqual([]);
      }
    });

    test("varies on Origin for every response when origins are configured", async () => {
      const vary = (res) => res.headers.vary;
      const withoutOrigin = await request(port, { method: "GET" });
      const allowed = await request(port, { method: "GET", headers: { Origin: ORIGIN } });
      const unlisted = await request(port, { method: "GET", headers: { Origin: "https://evil.example.com" } });
      expect(unlisted.status).toBe(403);
      for (const res of [withoutOrigin, allowed, unlisted]) {
        expect(vary(res)).toMatch(/(^|,\s*)Origin(,|$)/);
      }
    });

    test("adds no Vary: Origin when no origins are configured", async () => {
      const plainPort = await listen({ allowedOrigins: [] });
      const res = await request(plainPort, { method: "GET" });
      expect(res.headers.vary ?? "").not.toMatch(/Origin/);
    });

    test("matches origins passed to createHttpApp in any case or with a trailing slash", async () => {
      const mixedPort = await listen({ allowedOrigins: ["https://App.Example.com/"] });
      const res = await request(mixedPort, { method: "GET", headers: { Origin: ORIGIN } });
      expect(res.status).not.toBe(403);
      expect(res.headers["access-control-allow-origin"]).toBe(ORIGIN);
    });

    test("requires authentication for an OPTIONS request that is no preflight", async () => {
      const res = await request(port, { method: "OPTIONS" });
      expect(res.status).toBe(401);
    });

    test("answers preflights for /mcp only", async () => {
      const res = await request(port, {
        method: "OPTIONS",
        path: "/elsewhere",
        headers: { Origin: ORIGIN, Authorization: `Bearer ${TOKEN}` },
      });
      expect(res.status).toBe(404);
    });
  });

  describe("concurrency limit", () => {
    let port;
    let held;

    // A server with maxConcurrent 1 whose only slot is held by a request that never finishes
    beforeAll(async () => {
      let entered;
      const handlerEntered = new Promise((resolve) => (entered = resolve));
      // A server whose connect() never settles holds its request slot open
      const stalledServer = () => ({
        connect: () => {
          entered();
          return new Promise(() => {});
        },
        close: async () => {},
      });
      const app = createHttpApp({
        createMcpServer: stalledServer,
        bodyLimit: "4mb",
        allowedHosts: null,
        maxConcurrent: 1,
      });
      const server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
      });
      servers.push(server);
      port = server.address().port;

      const payload = JSON.stringify(INITIALIZE);
      held = http.request({
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: `localhost:${port}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Content-Length": Buffer.byteLength(payload),
        },
      });
      held.on("error", () => {});
      held.end(payload);
      await handlerEntered;
    });

    afterAll(() => {
      held.destroy();
    });

    test("answers 503 with Retry-After once the limit is reached", async () => {
      const res = await request(port, { body: INITIALIZE });
      expect(res.status).toBe(503);
      expect(res.headers["retry-after"]).toBe("1");
    });

    test("answers unknown paths with a JSON-RPC 404 without taking a slot", async () => {
      for (const method of ["GET", "POST"]) {
        // The malformed body shows that it is not parsed either
        const res = await request(port, { method, path: "/elsewhere", body: method === "POST" ? "{not json" : undefined });
        expect(res.status).toBe(404);
        expect(res.headers["content-type"]).toMatch(/^application\/json/);
        expect(JSON.parse(res.text)).toEqual({ jsonrpc: "2.0", error: { code: -32000, message: "Not found" }, id: null });
      }
    });

    test("answers other methods on /mcp with a JSON-RPC 404 without taking a slot", async () => {
      const res = await request(port, { method: "PUT", body: INITIALIZE });
      expect(res.status).toBe(404);
      expect(JSON.parse(res.text).error.message).toBe("Not found");
    });

    test.each(["GET", "DELETE"])("answers %s /mcp with 405 without taking a slot", async (method) => {
      const res = await request(port, { method });
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe("POST");
    });
  });

  describe("client disconnect", () => {
    // The wait for the upstream to see the connection close is the regression
    // check (without forwarding the abort signal the query runs on until its
    // timeout). The slot assertion alone would also pass without it, because
    // the slot is released when the client's connection closes.
    test("closes the InfluxDB query when the client disconnects, and the next request is served", async () => {
      const port = await listen({ maxConcurrent: 1 });
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "query-data", arguments: { org: "o", query: 'from(bucket: "b")' } },
      });

      const received = waitForEvent(influx, "received", "the query to reach InfluxDB");
      const closed = waitForEvent(influx, "closed", "the InfluxDB query to be abandoned");
      const held = http.request({
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: `localhost:${port}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Content-Length": Buffer.byteLength(payload),
        },
      });
      held.on("error", () => {});
      held.end(payload);
      await received;

      held.destroy();
      await closed;

      const res = await request(port, { body: { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} } });
      expect(res.status).toBe(200);
      expect(parseRpc(res.text).result.tools.map((tool) => tool.name)).toContain("query-data");
    });
  });

  describe("slow requests", () => {
    let port;

    beforeAll(async () => {
      const app = createHttpApp({ createMcpServer, bodyLimit: "4mb", allowedHosts: null });
      // The production timeouts, shortened so the test finishes quickly. Node
      // checks them every connectionsCheckingInterval, so that is short too.
      const slowRequestOptions = {
        ...HTTP_SERVER_OPTIONS,
        headersTimeout: 300,
        requestTimeout: 600,
        connectionsCheckingInterval: 50,
      };
      const server = await new Promise((resolve) => {
        const s = createHttpServer(app, slowRequestOptions).listen(0, "127.0.0.1", () => resolve(s));
      });
      servers.push(server);
      port = server.address().port;
    });

    test("createHttpServer applies the production timeouts by default", () => {
      const server = createHttpServer(createHttpApp({ createMcpServer, bodyLimit: "4mb", allowedHosts: null }));
      try {
        expect(server.headersTimeout).toBe(10000);
        expect(server.requestTimeout).toBe(30000);
        expect(server.connectionsCheckingInterval).toBe(2000);
      } finally {
        server.close();
      }
    });

    // Send `partial`, then nothing more; resolve with what the server answers before it closes
    function stallAfter(partial) {
      return new Promise((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => socket.write(partial));
        let received = "";
        const guard = setTimeout(() => {
          socket.destroy();
          reject(new Error("The server neither answered nor closed the stalled connection within 5s"));
        }, 5000);
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => (received += chunk));
        socket.on("error", () => {});
        socket.on("close", () => {
          clearTimeout(guard);
          resolve(received);
        });
      });
    }

    test("answers 408 when the request body is dripped too slowly", async () => {
      const answer = await stallAfter(
        `POST /mcp HTTP/1.1\r\nHost: localhost:${port}\r\nContent-Type: application/json\r\n` +
          "Content-Length: 1000\r\n\r\n{",
      );
      expect(answer).toMatch(/^HTTP\/1\.1 408 /);
    });

    test("answers 408 when the request headers never complete", async () => {
      const answer = await stallAfter(`POST /mcp HTTP/1.1\r\nHost: localhost:${port}\r\n`);
      expect(answer).toMatch(/^HTTP\/1\.1 408 /);
    });
  });

  describe("response headers and access log", () => {
    let port;

    beforeAll(async () => {
      port = await listen({});
    });

    test("sets nosniff and no-store", async () => {
      const res = await request(port, { method: "GET" });
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["cache-control"]).toBe("no-store");
    });

    test("keeps no-store on MCP responses the SDK writes itself", async () => {
      const res = await request(port, { body: INITIALIZE });
      expect(res.status).toBe(200);
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["cache-control"]).toMatch(/(^|,\s*)no-store(,|$)/);
      expect(parseRpc(res.text).result.serverInfo.name).toBe("InfluxDB");
    });

    // POST a batch and return the rpc= part of its access log line and the response
    const loggedRpc = async (body) => {
      const lines = [];
      const spy = jest.spyOn(console, "log").mockImplementation((...args) => lines.push(args.join(" ")));
      let res;
      try {
        res = await request(port, { body });
        await new Promise((resolve) => setTimeout(resolve, 50));
      } finally {
        spy.mockRestore();
      }
      const access = lines.filter((line) => line.startsWith("HTTP POST /mcp"));
      expect(access).toHaveLength(1);
      return { rpc: access[0].match(/ rpc=(.+)$/)[1], res };
    };
    const pings = (count) => Array.from({ length: count }, (_, i) => ({ jsonrpc: "2.0", id: i, method: `m${i}` }));
    const names = (count) => Array.from({ length: count }, (_, i) => `m${i}`);

    test("logs every method of a batch of 100, the most the SDK runs", async () => {
      const { rpc } = await loggedRpc(pings(100));
      expect(rpc).toBe(names(100).join(","));
    });

    test("pins the logged batch size to the SDK limit", async () => {
      const { res } = await loggedRpc(pings(101));
      expect(res.status).toBe(400);
      expect(res.text).toContain("must not exceed 100");
    });

    test("logs 100 methods of a larger batch and counts the rest", async () => {
      const { rpc, res } = await loggedRpc(pings(150));
      expect(res.status).toBe(400);
      expect(rpc).toBe([...names(100), "+50 more"].join(","));
    });

    test("logs a tool call that follows 16 other messages", async () => {
      const call = { jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "no-such-tool", arguments: {} } };
      const { rpc } = await loggedRpc([...pings(16), call]);
      expect(rpc.split(",")).toHaveLength(17);
      expect(rpc.endsWith(",tools/call:no-such-tool")).toBe(true);
    });

    test("logs the tool name but never its arguments", async () => {
      const lines = [];
      const spy = jest.spyOn(console, "log").mockImplementation((...args) => lines.push(args.join(" ")));
      try {
        await request(port, {
          body: {
            jsonrpc: "2.0",
            id: 7,
            method: "tools/call",
            params: { name: "no-such-tool\nforged line", arguments: { query: "SECRET-MARKER" } },
          },
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
      } finally {
        spy.mockRestore();
      }
      const access = lines.filter((line) => line.startsWith("HTTP POST /mcp"));
      expect(access).toHaveLength(1);
      expect(access[0]).toMatch(/ 200 \d+ms client=\S+ rpc=tools\/call:no-such-tool\?forged line$/);
      expect(lines.join("\n")).not.toContain("SECRET-MARKER");
    });
  });

  describe("request handling", () => {
    let port;

    beforeAll(async () => {
      port = await listen({ bodyLimit: "1kb" });
    });

    test("returns a JSON-RPC error for oversized bodies", async () => {
      const res = await request(port, { body: { ...INITIALIZE, padding: "x".repeat(2048) } });
      expect(res.status).toBe(413);
      expect(JSON.parse(res.text).error.code).toBe(-32600);
    });

    test("logs errors that quote client headers as one sanitized line", async () => {
      const res = await request(port, {
        body: INITIALIZE,
        headers: { "Content-Type": "application/json; charset=bogus\tfake [ERROR] line" },
      });
      expect(res.status).toBe(415);
      const lines = takeConsoleCalls("error");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^Unhandled HTTP error \(charset\.unsupported\): unsupported charset "BOGUS\?FAKE \[ERROR\] LINE"$/);
    });

    test("returns a JSON-RPC parse error for malformed JSON", async () => {
      const res = await request(port, { body: "{not json" });
      expect(res.status).toBe(400);
      expect(JSON.parse(res.text).error.code).toBe(-32700);
    });

    test.each(["GET", "DELETE"])("answers %s with 405 and an Allow header", async (method) => {
      const res = await request(port, { method });
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe("POST");
    });

    test("isolates concurrent stateless requests", async () => {
      const responses = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          request(port, { body: { jsonrpc: "2.0", id: i + 100, method: "tools/list", params: {} } }),
        ),
      );

      responses.forEach((res, i) => {
        expect(res.status).toBe(200);
        const rpc = parseRpc(res.text);
        expect(rpc.id).toBe(i + 100);
        expect(rpc.result.tools.map((t) => t.name).sort()).toEqual(
          ["create-bucket", "create-org", "query-data", "write-data"],
        );
      });
    });

    test("rejects a malformed orgID before calling InfluxDB", async () => {
      const res = await request(port, {
        body: {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "create-bucket", arguments: { name: "b", orgID: "../../api/v2/orgs" } },
        },
      });
      const rpc = parseRpc(res.text);
      const message = rpc.error?.message ?? rpc.result.content[0].text;
      expect(rpc.error || rpc.result.isError).toBeTruthy();
      expect(message).toContain("16-character hexadecimal");
    });

    test("advertises create-bucket retention as a non-negative integer", async () => {
      const res = await request(port, { body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
      const tool = parseRpc(res.text).result.tools.find((t) => t.name === "create-bucket");
      expect(tool.inputSchema.properties.retentionPeriodSeconds).toMatchObject({ type: "integer", minimum: 0 });
    });
  });

  describe("CLI startup", () => {
    // Run the server and collect its stderr until it exits or prints `until`
    function runServer(args, env = {}, until) {
      return new Promise((resolve) => {
        const child = spawn(process.execPath, [SERVER_PATH, ...args], {
          env: { PATH: process.env.PATH, INFLUXDB_TOKEN: "test-token", ...env },
        });
        let stderr = "";
        // stderr still contains `until` after the shutdown log, so signal once: a second SIGTERM forces an immediate exit
        let stopped = false;
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
          if (until && !stopped && stderr.includes(until)) {
            stopped = true;
            child.kill("SIGTERM");
          }
        });
        // close, not exit: stderr is fully read by then
        child.on("close", (code) => resolve({ code, stderr }));
      });
    }

    test("rejects an invalid port", async () => {
      const { code, stderr } = await runServer(["--http", "abc"]);
      expect(code).toBe(1);
      expect(stderr).toContain('Invalid HTTP port "abc"');
    });

    test("refuses a malformed boolean flag instead of ignoring it", async () => {
      const { code, stderr } = await runServer(["--http"], { INFLUXDB_READ_ONLY: "1" });
      expect(code).toBe(1);
      expect(stderr).toContain('INFLUXDB_READ_ONLY must be "true" or "false"');
    });

    test("refuses to listen on all interfaces without authentication", async () => {
      const { code, stderr } = await runServer(["--http", "--host", "0.0.0.0"]);
      expect(code).toBe(1);
      expect(stderr).toContain("Refusing to listen on non-loopback host");
    });

    test("the CLI answers 408 to a request whose headers never complete", async () => {
      const port = 39000 + Math.floor(Math.random() * 1000);
      const child = spawn(process.execPath, [SERVER_PATH, "--http", String(port)], {
        env: { PATH: process.env.PATH, INFLUXDB_TOKEN: "test-token" },
      });
      const exited = new Promise((resolve) => child.on("exit", resolve));
      try {
        await new Promise((resolve, reject) => {
          const guard = setTimeout(() => reject(new Error("The CLI did not start within 5s")), 5000);
          let stderr = "";
          child.stderr.on("data", (chunk) => {
            stderr += chunk;
            if (stderr.includes("listening on")) {
              clearTimeout(guard);
              resolve();
            }
          });
          exited.then(() => reject(new Error("The CLI exited before it was listening")));
        });
        // The production headersTimeout is 10 s, enforced within the 2 s check interval
        const answer = await new Promise((resolve, reject) => {
          const socket = net.connect(port, "127.0.0.1", () => socket.write(`POST /mcp HTTP/1.1\r\nHost: localhost:${port}\r\n`));
          let received = "";
          const guard = setTimeout(() => {
            socket.destroy();
            reject(new Error("The CLI neither answered nor closed a stalled connection within 15s"));
          }, 15000);
          socket.setEncoding("utf8");
          socket.on("data", (chunk) => (received += chunk));
          socket.on("error", () => {});
          socket.on("close", () => {
            clearTimeout(guard);
            resolve(received);
          });
        });
        expect(answer).toMatch(/^HTTP\/1\.1 408 /);
      } finally {
        child.kill("SIGTERM");
        await exited;
      }
      // Startup (5 s) plus the stalled connection (15 s) can reach the file's 20 s default
    }, 30000);

    test("listens on loopback by default and exits cleanly on SIGTERM", async () => {
      const port = 39000 + Math.floor(Math.random() * 1000);
      const { code, stderr } = await runServer(["--http", String(port)], {}, "listening on");
      expect(stderr).toContain(`listening on http://127.0.0.1:${port}/mcp`);
      expect(stderr).toContain("Host header validation: localhost, 127.0.0.1, [::1]");
      expect(code).toBe(0);
    });
  });
});
