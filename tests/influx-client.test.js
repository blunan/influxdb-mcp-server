import { jest } from "@jest/globals";
import http from "node:http";
import { takeConsoleCalls } from "./support/console.js";

jest.setTimeout(10000);

// influxRequest against a local HTTP server that misbehaves on purpose
const MAX_BYTES = 1024;

describe("influxRequest timeouts and limits", () => {
  let influxRequest;
  let influxJson;
  let server;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/headers-hang") return; // never respond
      if (req.url === "/body-hang") {
        res.writeHead(200, { "Content-Type": "text/csv" });
        res.write(",result\r\n"); // never finish the body
        return;
      }
      if (req.url === "/no-content") {
        res.writeHead(204).end();
        return;
      }
      if (req.url === "/json") {
        res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
        return;
      }
      if (req.url === "/exact-limit") {
        res.writeHead(200, { "Content-Type": "text/csv" }).end("x".repeat(MAX_BYTES));
        return;
      }
      if (req.url === "/oversize-declared") {
        res.writeHead(200, { "Content-Length": MAX_BYTES * 4 }).end("x".repeat(MAX_BYTES * 4));
        return;
      }
      if (req.url === "/oversize-endless") {
        // Chunked body that never ends: the size cap must stop reading
        res.writeHead(200, { "Content-Type": "text/csv" });
        const timer = setInterval(() => res.write("y".repeat(256)), 5);
        res.on("close", () => clearInterval(timer));
        return;
      }
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "http://attacker.example/steal" }).end();
        return;
      }
      if (req.url === "/long-error") {
        res.writeHead(500).end("e".repeat(10000));
        return;
      }
      if (req.url === "/reset" || req.url.startsWith("/reset?")) {
        req.socket.destroy();
        return;
      }
      res.writeHead(400).end("bad request");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    jest.unstable_mockModule("../src/config/env.js", () => ({
      INFLUXDB_URL: `http://127.0.0.1:${server.address().port}`,
      INFLUXDB_TOKEN: "test-token",
      DEFAULT_ORG: undefined,
      DEFAULT_BUCKET: undefined,
      MAX_RESPONSE_BYTES: MAX_BYTES,
      READ_ONLY: false,
      ENABLE_QUERY_RESOURCE: false,
      validateEnvironment: () => {},
    }));
    ({ influxRequest, influxJson } = await import("../src/utils/influxClient.js"));
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  test("times out when response headers never arrive", async () => {
    await expect(influxRequest("/headers-hang", {}, 200)).rejects.toThrow("timed out after 200ms");
    expect(takeConsoleCalls("error")).toEqual([
      expect.stringMatching(/^Error in influxRequest GET http:\/\/127\.0\.0\.1:\d+\/headers-hang: /),
    ]);
  });

  test("times out when the response body stalls", async () => {
    await expect(influxRequest("/body-hang", {}, 200)).rejects.toThrow("timed out after 200ms");
  });

  test("resolves 204 responses to an empty body", async () => {
    await expect(influxRequest("/no-content", { method: "POST" }, 200)).resolves.toBe("");
  });

  test("influxJson parses the response body", async () => {
    await expect(influxJson("/json", {}, 2000)).resolves.toEqual({ ok: true });
  });

  test("influxJson reports a body that is not JSON", async () => {
    await expect(influxJson("/exact-limit", {}, 2000)).rejects.toThrow(SyntaxError);
  });

  test("influxJson passes errors and timeouts through", async () => {
    await expect(influxJson("/bad", {}, 200)).rejects.toThrow("InfluxDB API Error (400): bad request");
    await expect(influxJson("/body-hang", {}, 200)).rejects.toThrow("timed out after 200ms");
  });

  test("includes the InfluxDB error body in failures", async () => {
    await expect(influxRequest("/bad", {}, 200)).rejects.toThrow("InfluxDB API Error (400): bad request");
  });

  test("reads bodies up to the size limit", async () => {
    await expect(influxRequest("/exact-limit", {}, 2000)).resolves.toHaveLength(MAX_BYTES);
  });

  test("rejects bodies whose Content-Length exceeds the limit", async () => {
    await expect(influxRequest("/oversize-declared", {}, 2000)).rejects.toThrow(`InfluxDB response exceeded ${MAX_BYTES} bytes`);
  });

  test("stops reading a streamed body once it exceeds the limit", async () => {
    const started = Date.now();
    await expect(influxJson("/oversize-endless", {}, 5000)).rejects.toThrow(`InfluxDB response exceeded ${MAX_BYTES} bytes`);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  test("refuses to follow redirects", async () => {
    await expect(influxRequest("/redirect", {}, 2000)).rejects.toThrow("redirect, which is not followed");
    expect(takeConsoleCalls("error")).toEqual([
      expect.stringMatching(/^Error in influxRequest GET http:\/\/127\.0\.0\.1:\d+\/redirect: /),
    ]);
  });

  test("truncates long error bodies", async () => {
    const error = await influxRequest("/long-error", {}, 2000).catch((e) => e);
    expect(error.message).toMatch(/^InfluxDB API Error \(500\): e+ \[truncated\]$/);
    expect(error.message.length).toBeLessThan(2200);
  });

  test("reports connection failures without the InfluxDB URL", async () => {
    const error = await influxRequest("/reset", {}, 2000).catch((e) => e);
    expect(error.message).toMatch(/^Could not reach InfluxDB/);
    expect(error.message).not.toContain("127.0.0.1");
    // The URL goes to the server's own log only
    expect(takeConsoleCalls("error")).toEqual([
      expect.stringMatching(/^Error in influxRequest GET http:\/\/127\.0\.0\.1:\d+\/reset: /),
    ]);
  });

  test("logs failures without the query string", async () => {
    await expect(influxRequest("/reset?org=secret-org", {}, 2000)).rejects.toThrow("Could not reach InfluxDB");
    expect(takeConsoleCalls("error")).toEqual([
      expect.stringMatching(/^Error in influxRequest GET http:\/\/127\.0\.0\.1:\d+\/reset: /),
    ]);
  });

  test("does not log requests unless debug logging is enabled", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    try {
      await influxRequest("/no-content", { method: "POST" }, 200);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  test.each(["@other.example/api/v2/orgs", "api/v2/orgs", ".other.example/", "", undefined])(
    "refuses endpoint %p, which does not start with a slash",
    async (endpoint) => {
      await expect(influxRequest(endpoint, {}, 200)).rejects.toThrow("endpoint must start with '/'");
    },
  );
});
