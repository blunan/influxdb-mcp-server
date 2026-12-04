import { jest } from "@jest/globals";
import { EventEmitter } from "node:events";
import http from "node:http";
import { takeConsoleCalls } from "./support/console.js";
import { waitForEvent } from "./support/events.js";

jest.setTimeout(10000);

// influxRequest against a local HTTP server that misbehaves on purpose
const MAX_BYTES = 1024;

describe("influxRequest timeouts and limits", () => {
  let influxRequest;
  let influxJson;
  let server;
  // "received <path>" when a /cancel/ request arrives and "closed <path>" when
  // its connection goes away before a response was completed
  const upstream = new EventEmitter();

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url.startsWith("/cancel/")) {
        res.on("close", () => {
          if (!res.writableFinished) upstream.emit(`closed ${req.url}`);
        });
        if (req.url === "/cancel/body") {
          res.writeHead(200, { "Content-Type": "text/csv" });
          res.write(",result\r\n", () => upstream.emit(`received ${req.url}`)); // never finish the body
        } else {
          upstream.emit(`received ${req.url}`); // never respond
        }
        return;
      }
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
      if (req.url === "/split-utf8") {
        // "é" (0xC3 0xA9) cut between two chunks
        res.writeHead(200, { "Content-Type": "text/csv" });
        res.write(Buffer.from([0x61, 0xc3]), () => res.end(Buffer.from([0xa9, 0x62])));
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
    await expect(influxRequest("/headers-hang", {}, 200)).rejects.toMatchObject({
      name: "TimeoutError",
      message: "InfluxDB API request timed out after 200ms",
    });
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

  test("influxJson passes InfluxDB errors through", async () => {
    await expect(influxJson("/bad", {}, 200)).rejects.toThrow("InfluxDB API Error (400): bad request");
  });

  test("influxJson passes timeouts through", async () => {
    await expect(influxJson("/body-hang", {}, 200)).rejects.toThrow("timed out after 200ms");
  });

  test("includes the InfluxDB error body in failures", async () => {
    await expect(influxRequest("/bad", {}, 200)).rejects.toThrow("InfluxDB API Error (400): bad request");
  });

  test("reads bodies up to the size limit", async () => {
    await expect(influxRequest("/exact-limit", {}, 2000)).resolves.toHaveLength(MAX_BYTES);
  });

  test("decodes a multi-byte character split across chunks", async () => {
    await expect(influxRequest("/split-utf8", {}, 2000)).resolves.toBe("a\u00e9b");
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

  describe("caller cancellation", () => {
    // Abort the request once the upstream has it, and check that the upstream
    // sees the connection close
    async function abortInFlight(path) {
      const controller = new AbortController();
      const received = waitForEvent(upstream, `received ${path}`, `${path} to reach the upstream`);
      const closed = waitForEvent(upstream, `closed ${path}`, `the upstream request ${path} to close`);
      const result = influxRequest(path, { signal: controller.signal }, 30000).catch((error) => error);
      await received;
      controller.abort();
      await closed;
      return result;
    }

    test("abandons the upstream request while waiting for response headers", async () => {
      const error = await abortInFlight("/cancel/headers");
      expect(error).toEqual(new Error("InfluxDB request cancelled"));
    });

    test("abandons the upstream request while the response body is pending", async () => {
      const error = await abortInFlight("/cancel/body");
      expect(error).toEqual(new Error("InfluxDB request cancelled"));
    });

    test("does not log a cancellation as an error", async () => {
      await abortInFlight("/cancel/headers");
      expect(takeConsoleCalls("error")).toEqual([]);
    });

    test("rejects without a request when the signal is already aborted", async () => {
      let reached = false;
      const onReached = () => (reached = true);
      upstream.on("received /cancel/never", onReached);
      try {
        const controller = new AbortController();
        controller.abort();
        await expect(influxRequest("/cancel/never", { signal: controller.signal }, 2000)).rejects.toThrow(
          "InfluxDB request cancelled",
        );
        // A request sent by the call above would almost certainly reach the
        // upstream before this probe does. Code that sent it and ignored the
        // signal would also time out above instead of rejecting as cancelled
        const probeArrived = waitForEvent(upstream, "received /cancel/probe", "the probe to reach the upstream");
        const probeController = new AbortController();
        const probe = influxRequest("/cancel/probe", { signal: probeController.signal }, 30000).catch((error) => error);
        await probeArrived;
        probeController.abort();
        await probe;
      } finally {
        upstream.off("received /cancel/never", onReached);
      }
      expect(reached).toBe(false);
    });

    test("still reports a timeout when the caller's signal is not aborted", async () => {
      const { signal } = new AbortController();
      await expect(influxRequest("/headers-hang", { signal }, 200)).rejects.toThrow("timed out after 200ms");
      expect(takeConsoleCalls("error")).toHaveLength(1);
    });

    test("keeps working with a signal that never fires", async () => {
      const { signal } = new AbortController();
      await expect(influxRequest("/json", { signal }, 2000)).resolves.toBe('{"ok":true}');
    });
  });

  // fetch is stubbed so these hold even when it ignores the abort, as a slow
  // runner once seemed to make it do. A regression fails within the short
  // per-test timeout instead of hanging
  describe("when fetch ignores the abort", () => {
    const BOUND_MS = 3000;
    const stalledBody = () => {
      const stream = new EventEmitter();
      stream.body = new ReadableStream({
        start: (controller) => controller.enqueue(new TextEncoder().encode(",result\r\n")),
        // Called once the first chunk has been read; never produces another
        pull: () => {
          stream.emit("first chunk read");
          return new Promise(() => {});
        },
      });
      return stream;
    };

    afterEach(() => jest.restoreAllMocks());

    test("times out when fetch never settles", async () => {
      const stub = jest.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}));
      await expect(influxRequest("/x", {}, 200)).rejects.toThrow("timed out after 200ms");
      expect(stub).toHaveBeenCalledTimes(1);
      expect(takeConsoleCalls("error")).toEqual([
        expect.stringMatching(/^Error in influxRequest GET http:\/\/127\.0\.0\.1:\d+\/x: /),
      ]);
    }, BOUND_MS);

    test("times out when the body stream never ends", async () => {
      const stub = jest.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(stalledBody().body));
      await expect(influxRequest("/x", {}, 200)).rejects.toThrow("timed out after 200ms");
      expect(stub).toHaveBeenCalledTimes(1);
      expect(takeConsoleCalls("error")).toEqual([]);
    }, BOUND_MS);

    test("is cancelled when the body stream never ends", async () => {
      const source = stalledBody();
      const stub = jest.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(source.body));
      const controller = new AbortController();
      const firstChunkRead = waitForEvent(source, "first chunk read", "the first chunk to be read", 2000);
      const result = influxRequest("/x", { signal: controller.signal }, 30000).catch((error) => error);
      await firstChunkRead;
      controller.abort();
      expect(await result).toEqual(new Error("InfluxDB request cancelled"));
      expect(stub).toHaveBeenCalledTimes(1);
      expect(takeConsoleCalls("error")).toEqual([]);
    }, BOUND_MS);
  });

  test.each(["@other.example/api/v2/orgs", "api/v2/orgs", ".other.example/", "", undefined])(
    "refuses endpoint %p, which does not start with a slash",
    async (endpoint) => {
      await expect(influxRequest(endpoint, {}, 200)).rejects.toThrow("endpoint must start with '/'");
    },
  );
});
