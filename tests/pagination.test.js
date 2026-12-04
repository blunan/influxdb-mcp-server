import { jest } from "@jest/globals";
import { takeConsoleCalls } from "./support/console.js";

jest.setTimeout(10000);

const makeItems = (count, start = 0) => Array.from({ length: count }, (_, i) => ({ id: `id${start + i}` }));

describe("Paginated orgs and buckets resources", () => {
  let listOrganizations;
  let listBuckets;
  let listAllPages;
  let mockInfluxJson;

  beforeAll(async () => {
    jest.unstable_mockModule("../src/utils/influxClient.js", () => ({
      influxRequest: jest.fn(),
      influxJson: jest.fn(),
      DEFAULT_TIMEOUT_MS: 10000,
      WRITE_TIMEOUT_MS: 30000,
      QUERY_TIMEOUT_MS: 60000,
    }));
    jest.unstable_mockModule("../src/config/env.js", () => ({
      INFLUXDB_URL: "http://localhost:8086",
      INFLUXDB_TOKEN: "test-token",
      DEFAULT_ORG: "test-org",
      DEFAULT_BUCKET: undefined,
      MAX_RESPONSE_BYTES: 1024 * 1024,
      READ_ONLY: false,
      ENABLE_QUERY_RESOURCE: false,
      validateEnvironment: () => {},
    }));

    ({ listOrganizations } = await import("../src/handlers/organizationsHandler.js"));
    ({ listBuckets } = await import("../src/handlers/bucketsHandler.js"));
    ({ listAllPages } = await import("../src/utils/paginate.js"));
    ({ influxJson: mockInfluxJson } = await import("../src/utils/influxClient.js"));
  });

  beforeEach(() => {
    mockInfluxJson.mockReset();
  });

  const cases = [
    ["organizations", "orgs", () => listOrganizations, "influxdb://orgs"],
    ["buckets", "buckets", () => listBuckets, "influxdb://buckets"],
  ];

  describe.each(cases)("%s", (_label, key, handler, uri) => {
    test("collects pages of 100, 100 and 37 items with increasing offsets", async () => {
      mockInfluxJson
        .mockResolvedValueOnce({ [key]: makeItems(100, 0) })
        .mockResolvedValueOnce({ [key]: makeItems(100, 100) })
        .mockResolvedValueOnce({ [key]: makeItems(37, 200) });

      const result = await handler()(new URL(uri), {});
      const body = JSON.parse(result.contents[0].text);

      expect(body[key]).toHaveLength(237);
      expect(body[key].map((item) => item.id)).toEqual(makeItems(237).map((item) => item.id));
      expect(body).not.toHaveProperty("truncated");
      expect(mockInfluxJson.mock.calls.map(([endpoint]) => endpoint)).toEqual([
        `/api/v2/${key}?limit=100&offset=0`,
        `/api/v2/${key}?limit=100&offset=100`,
        `/api/v2/${key}?limit=100&offset=200`,
      ]);
    });

    test("forwards the signal and the remaining budget of the listing on every page", async () => {
      const signal = new AbortController().signal;
      mockInfluxJson
        .mockResolvedValueOnce({ [key]: makeItems(100) })
        .mockResolvedValueOnce({ [key]: makeItems(1) });

      await handler()(new URL(uri), { signal });

      expect(mockInfluxJson).toHaveBeenCalledTimes(2);
      // The handler passes the 10 s default as the whole budget
      expect(mockInfluxJson.mock.calls[0][2]).toBeGreaterThan(9000);
      for (const [, options, timeoutMs] of mockInfluxJson.mock.calls) {
        expect(options.signal).toBe(signal);
        expect(timeoutMs).toBeGreaterThan(0);
        expect(timeoutMs).toBeLessThanOrEqual(10000);
      }
    });

    test("stops at the page cap and reports truncated: true", async () => {
      mockInfluxJson.mockResolvedValue({ [key]: makeItems(100) });

      const result = await handler()(new URL(uri), {});
      const body = JSON.parse(result.contents[0].text);

      // 100 full pages plus the probe, which here also finds an item
      expect(mockInfluxJson).toHaveBeenCalledTimes(101);
      expect(mockInfluxJson).toHaveBeenLastCalledWith(`/api/v2/${key}?limit=1&offset=10000`, expect.anything(), expect.any(Number));
      expect(body[key]).toHaveLength(10000);
      expect(body.truncated).toBe(true);
    });

    test("a listing of exactly 10,000 items is not truncated", async () => {
      mockInfluxJson.mockImplementation(async (endpoint) => {
        const offset = Number(new URL(endpoint, "http://x").searchParams.get("offset"));
        return { [key]: offset < 10000 ? makeItems(100, offset) : [] };
      });

      const body = JSON.parse((await handler()(new URL(uri), { signal: undefined })).contents[0].text);

      expect(body[key]).toHaveLength(10000);
      expect(body).not.toHaveProperty("truncated");
      expect(mockInfluxJson).toHaveBeenCalledTimes(101);
      expect(mockInfluxJson).toHaveBeenLastCalledWith(`/api/v2/${key}?limit=1&offset=10000`, expect.anything(), expect.any(Number));
    });

    test("a listing of 10,001 items is truncated, and the probe gets the signal", async () => {
      const signal = new AbortController().signal;
      mockInfluxJson.mockImplementation(async (endpoint) => {
        const offset = Number(new URL(endpoint, "http://x").searchParams.get("offset"));
        return { [key]: offset < 10000 ? makeItems(100, offset) : makeItems(1, 10000) };
      });

      const body = JSON.parse((await handler()(new URL(uri), { signal })).contents[0].text);

      expect(body[key]).toHaveLength(10000);
      expect(body.truncated).toBe(true);
      expect(mockInfluxJson.mock.lastCall[1].signal).toBe(signal);
    });

    test("a page larger than the limit ends the listing after one request", async () => {
      mockInfluxJson.mockResolvedValue({ [key]: makeItems(250) });

      const body = JSON.parse((await handler()(new URL(uri), {})).contents[0].text);

      expect(mockInfluxJson).toHaveBeenCalledTimes(1);
      expect(body[key]).toHaveLength(250);
      expect(body).not.toHaveProperty("truncated");
    });

    test("returns the error and no partial list when a later page fails", async () => {
      mockInfluxJson
        .mockResolvedValueOnce({ [key]: makeItems(100) })
        .mockRejectedValueOnce(new Error("InfluxDB API Error (500): boom"));

      const body = JSON.parse((await handler()(new URL(uri), {})).contents[0].text);

      expect(body).toEqual({ error: expect.stringContaining("InfluxDB API Error (500): boom") });
      expect(body).not.toHaveProperty(key);
      expect(takeConsoleCalls("error")).toEqual([expect.stringContaining("boom")]);
    });

    test("returns an empty list when there are none", async () => {
      mockInfluxJson.mockResolvedValueOnce({});

      const result = await handler()(new URL(uri), {});

      expect(JSON.parse(result.contents[0].text)).toEqual({ [key]: [] });
    });
  });

  describe("bounds on a whole listing", () => {
    const bigItems = (count) => Array.from({ length: count }, (_, i) => ({ id: `id${i}`, pad: "x".repeat(5000) }));

    test("fails once the pages kept pass INFLUXDB_MAX_RESPONSE_BYTES", async () => {
      // About 500 kB a page against the 1 MiB mock cap: the third page tips it over
      mockInfluxJson.mockResolvedValue({ buckets: bigItems(100) });

      await expect(listAllPages("/api/v2/buckets", "buckets", { timeoutMs: 10000 })).rejects.toThrow(
        "InfluxDB listing exceeded 1048576 bytes",
      );
      expect(mockInfluxJson).toHaveBeenCalledTimes(3);
    });

    test("passes when the pages stay under the cap", async () => {
      mockInfluxJson
        .mockResolvedValueOnce({ buckets: bigItems(100) })
        .mockResolvedValueOnce({ buckets: bigItems(10) });

      const { items, truncated } = await listAllPages("/api/v2/buckets", "buckets", { timeoutMs: 10000 });

      expect(items).toHaveLength(110);
      expect(truncated).toBe(false);
    });

    test("one deadline covers the whole listing, and each request gets what is left", async () => {
      mockInfluxJson.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return { buckets: makeItems(100) };
      });

      await expect(listAllPages("/api/v2/buckets", "buckets", { timeoutMs: 150 })).rejects.toThrow(
        "InfluxDB listing timed out after 150ms",
      );

      const timeouts = mockInfluxJson.mock.calls.map(([, , timeoutMs]) => timeoutMs);
      expect(timeouts[0]).toBeLessThanOrEqual(150);
      for (let i = 1; i < timeouts.length; i++) expect(timeouts[i]).toBeLessThan(timeouts[i - 1]);
      expect(Math.min(...timeouts)).toBeGreaterThan(0);
      // No request is sent once the budget is spent
      const sent = mockInfluxJson.mock.calls.length;
      expect(sent).toBeLessThanOrEqual(3);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(mockInfluxJson).toHaveBeenCalledTimes(sent);
    });

    test("counts UTF-8 bytes, not characters, against the cap", async () => {
      // 400,000 characters of 3 bytes each: about 400 kB as UTF-16 length, 1.2 MB as UTF-8
      mockInfluxJson.mockResolvedValue({ buckets: [{ id: "a", pad: "\u20ac".repeat(400000) }] });

      await expect(listAllPages("/api/v2/buckets", "buckets", { timeoutMs: 10000 })).rejects.toThrow(
        "InfluxDB listing exceeded",
      );
    });

    test("reports the listing budget when it runs out during a request", async () => {
      mockInfluxJson.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        throw Object.assign(new Error("InfluxDB API request timed out after 100ms"), { name: "TimeoutError" });
      });

      await expect(listAllPages("/api/v2/buckets", "buckets", { timeoutMs: 100 })).rejects.toMatchObject({
        message: "InfluxDB listing timed out after 100ms",
        cause: expect.objectContaining({ name: "TimeoutError" }),
      });
    });

    test("does not relabel another error that lands past the deadline", async () => {
      mockInfluxJson.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        throw new Error("InfluxDB API error (500): boom");
      });

      await expect(listAllPages("/api/v2/buckets", "buckets", { timeoutMs: 100 })).rejects.toThrow(
        /^InfluxDB API error \(500\): boom$/,
      );
    });

    test("passes an error before the deadline through unchanged", async () => {
      mockInfluxJson.mockRejectedValue(new Error("InfluxDB API error (500)"));

      await expect(listAllPages("/api/v2/buckets", "buckets", { timeoutMs: 10000 })).rejects.toThrow(
        "InfluxDB API error (500)",
      );
    });

    test("keeps the original error when the caller cancelled past the deadline", async () => {
      const controller = new AbortController();
      mockInfluxJson.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        controller.abort();
        throw new Error("InfluxDB request cancelled");
      });

      await expect(
        listAllPages("/api/v2/buckets", "buckets", { signal: controller.signal, timeoutMs: 100 }),
      ).rejects.toThrow("InfluxDB request cancelled");
    });

    test("a huge page that ignores the limit is returned whole after one request", async () => {
      // 200,000 arguments would overflow items.push(...batch)
      const batch = new Array(200000).fill(0);
      mockInfluxJson.mockResolvedValue({ buckets: batch });

      const { items } = await listAllPages("/api/v2/buckets", "buckets", { timeoutMs: 10000 });

      expect(items).toHaveLength(200000);
      expect(mockInfluxJson).toHaveBeenCalledTimes(1);
    });
  });
});
