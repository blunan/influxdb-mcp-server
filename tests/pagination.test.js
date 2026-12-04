import { jest } from "@jest/globals";
import { takeConsoleCalls } from "./support/console.js";

jest.setTimeout(10000);

const makeItems = (count, start = 0) => Array.from({ length: count }, (_, i) => ({ id: `id${start + i}` }));

describe("Paginated orgs and buckets resources", () => {
  let listOrganizations;
  let listBuckets;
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
      MAX_RESPONSE_BYTES: 10 * 1024 * 1024,
      READ_ONLY: false,
      ENABLE_QUERY_RESOURCE: false,
      validateEnvironment: () => {},
    }));

    ({ listOrganizations } = await import("../src/handlers/organizationsHandler.js"));
    ({ listBuckets } = await import("../src/handlers/bucketsHandler.js"));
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

    test("forwards the signal and a timeout on every page", async () => {
      const signal = new AbortController().signal;
      mockInfluxJson
        .mockResolvedValueOnce({ [key]: makeItems(100) })
        .mockResolvedValueOnce({ [key]: makeItems(1) });

      await handler()(new URL(uri), { signal });

      expect(mockInfluxJson).toHaveBeenCalledTimes(2);
      for (const [, options, timeoutMs] of mockInfluxJson.mock.calls) {
        expect(options.signal).toBe(signal);
        expect(timeoutMs).toBe(5000);
      }
    });

    test("stops at the page cap and reports truncated: true", async () => {
      mockInfluxJson.mockResolvedValue({ [key]: makeItems(100) });

      const result = await handler()(new URL(uri), {});
      const body = JSON.parse(result.contents[0].text);

      // 100 full pages plus the probe, which here also finds an item
      expect(mockInfluxJson).toHaveBeenCalledTimes(101);
      expect(mockInfluxJson).toHaveBeenLastCalledWith(`/api/v2/${key}?limit=1&offset=10000`, expect.anything(), 5000);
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
      expect(mockInfluxJson).toHaveBeenLastCalledWith(`/api/v2/${key}?limit=1&offset=10000`, expect.anything(), 5000);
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
});
