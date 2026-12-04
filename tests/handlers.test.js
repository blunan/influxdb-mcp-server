import { jest } from "@jest/globals";
import { takeConsoleCalls } from "./support/console.js";

jest.setTimeout(10000);

const ORG_ID = "0123456789abcdef";
const UPSTREAM_ERROR = "InfluxDB API Error (500): boom";

// Load every handler against a mocked InfluxDB client and a mocked env.js.
// env.js is read when a handler module is imported, so each set of defaults
// needs a fresh module registry. The client mocks are returned, so a test can
// script and inspect the requests a handler makes.
async function loadHandlers(env = {}) {
  jest.resetModules();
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
    DEFAULT_ORG: undefined,
    DEFAULT_BUCKET: undefined,
    MAX_RESPONSE_BYTES: 10 * 1024 * 1024,
    READ_ONLY: false,
    ENABLE_QUERY_RESOURCE: false,
    validateEnvironment: () => {},
    ...env,
  }));

  const { influxRequest, influxJson } = await import("../src/utils/influxClient.js");
  return {
    influxRequest,
    influxJson,
    ...(await import("../src/handlers/organizationsHandler.js")),
    ...(await import("../src/handlers/bucketsHandler.js")),
    ...(await import("../src/handlers/measurementsHandler.js")),
    ...(await import("../src/handlers/queryHandler.js")),
    ...(await import("../src/handlers/writeDataTool.js")),
    ...(await import("../src/handlers/queryDataTool.js")),
    ...(await import("../src/handlers/createBucketTool.js")),
    ...(await import("../src/handlers/createOrgTool.js")),
  };
}

const resourceBody = (result) => JSON.parse(result.contents[0].text);
const toolReply = (result) => ({ text: result.content[0].text, isError: result.isError });

describe("Handlers with no default org or bucket", () => {
  let h;

  beforeEach(async () => {
    h = await loadHandlers();
  });

  describe("orgs resource", () => {
    test("returns the organizations under the request URI", async () => {
      h.influxJson.mockResolvedValueOnce({ orgs: [{ id: ORG_ID, name: "acme" }] });

      const result = await h.listOrganizations(new URL("influxdb://orgs"), {});

      expect(result.contents).toHaveLength(1);
      expect(result.contents[0].uri).toBe("influxdb://orgs");
      expect(resourceBody(result)).toEqual({ orgs: [{ id: ORG_ID, name: "acme" }] });
    });

    test("an upstream error becomes an error key and one logged line", async () => {
      h.influxJson.mockRejectedValueOnce(new Error(UPSTREAM_ERROR));

      const result = await h.listOrganizations(new URL("influxdb://orgs"), {});

      expect(resourceBody(result)).toEqual({ error: `Error retrieving organizations: ${UPSTREAM_ERROR}` });
      expect(result.contents[0].uri).toBe("influxdb://orgs");
      expect(takeConsoleCalls("error")).toEqual([`Error in list organizations resource: ${UPSTREAM_ERROR}`]);
    });
  });

  describe("buckets resource", () => {
    test("returns the buckets under the request URI", async () => {
      h.influxJson.mockResolvedValueOnce({ buckets: [{ id: ORG_ID, name: "metrics" }] });

      const result = await h.listBuckets(new URL("influxdb://buckets"), {});

      expect(result.contents[0].uri).toBe("influxdb://buckets");
      expect(resourceBody(result)).toEqual({ buckets: [{ id: ORG_ID, name: "metrics" }] });
    });

    test("an upstream error becomes an error key and one logged line", async () => {
      h.influxJson.mockRejectedValueOnce(new Error(UPSTREAM_ERROR));

      const result = await h.listBuckets(new URL("influxdb://buckets"), {});

      expect(resourceBody(result)).toEqual({ error: `Error retrieving buckets: ${UPSTREAM_ERROR}` });
      expect(takeConsoleCalls("error")).toEqual([`Error in list buckets resource: ${UPSTREAM_ERROR}`]);
    });
  });

  describe("measurements resource", () => {
    const uri = new URL("influxdb://bucket/b/measurements");

    test("without INFLUXDB_ORG it reports the setting and makes no request", async () => {
      const result = await h.bucketMeasurements(uri, { bucketName: "b" }, {});

      expect(resourceBody(result)).toEqual({ error: "INFLUXDB_ORG environment variable is not set" });
      expect(takeConsoleCalls("error")).toEqual(["Error: INFLUXDB_ORG environment variable is not set"]);
      expect(h.influxRequest).not.toHaveBeenCalled();
    });
  });

  describe("query resource", () => {
    test("an upstream error becomes an error key and one logged line", async () => {
      h.influxRequest.mockRejectedValueOnce(new Error(UPSTREAM_ERROR));

      const result = await h.executeQuery(new URL("influxdb://query/o/q"), { orgName: "o", fluxQuery: "q" }, {});

      expect(resourceBody(result)).toEqual({ error: `Error executing query: ${UPSTREAM_ERROR}` });
      expect(takeConsoleCalls("error")).toEqual([`Error in query resource: ${UPSTREAM_ERROR}`]);
    });

    test("sends the decoded org and query to InfluxDB with the query timeout", async () => {
      h.influxRequest.mockResolvedValueOnce("");
      const flux = 'from(bucket: "b") |> range(start: -1h)';

      await h.executeQuery(
        new URL("influxdb://query/o/q"),
        { orgName: "my%20org", fluxQuery: encodeURIComponent(flux) },
        {},
      );

      const [endpoint, options, timeoutMs] = h.influxRequest.mock.calls[0];
      expect(endpoint).toBe("/api/v2/query?org=my%20org");
      expect(options.method).toBe("POST");
      expect(JSON.parse(options.body)).toEqual({ query: flux, type: "flux" });
      expect(timeoutMs).toBe(60000);
    });
  });

  describe("write-data tool", () => {
    test("without an org it asks for one and makes no request", async () => {
      const result = await h.writeData({ bucket: "b", data: "m v=1" }, {});

      expect(toolReply(result)).toEqual({
        text: "Error: org is required. Provide it as a parameter or set INFLUXDB_ORG environment variable.",
        isError: true,
      });
      expect(h.influxRequest).not.toHaveBeenCalled();
    });

    test("without a bucket it asks for one and makes no request", async () => {
      const result = await h.writeData({ org: "o", data: "m v=1" }, {});

      expect(toolReply(result)).toEqual({
        text: "Error: bucket is required. Provide it as a parameter or set INFLUXDB_BUCKET environment variable.",
        isError: true,
      });
      expect(h.influxRequest).not.toHaveBeenCalled();
    });

    test("an empty org or bucket counts as missing", async () => {
      expect((await h.writeData({ org: "", bucket: "b", data: "m v=1" }, {})).isError).toBe(true);
      expect((await h.writeData({ org: "o", bucket: "", data: "m v=1" }, {})).isError).toBe(true);
      expect(h.influxRequest).not.toHaveBeenCalled();
    });

    test("writes the data with the given org, bucket and precision", async () => {
      h.influxRequest.mockResolvedValueOnce("");

      const result = await h.writeData({ org: "my org", bucket: "b/1", data: "m v=1 1700000000000", precision: "ms" }, {});

      expect(toolReply(result)).toEqual({ text: "Data written successfully", isError: undefined });
      const [endpoint, options, timeoutMs] = h.influxRequest.mock.calls[0];
      expect(endpoint).toBe("/api/v2/write?org=my+org&bucket=b%2F1&precision=ms");
      expect(options.method).toBe("POST");
      expect(options.headers).toEqual({ "Content-Type": "text/plain; charset=utf-8" });
      expect(options.body).toBe("m v=1 1700000000000");
      expect(timeoutMs).toBe(30000);
    });

    test("leaves the precision to InfluxDB when none is given", async () => {
      h.influxRequest.mockResolvedValueOnce("");

      await h.writeData({ org: "o", bucket: "b", data: "m v=1" }, {});

      expect(h.influxRequest.mock.calls[0][0]).toBe("/api/v2/write?org=o&bucket=b");
    });

    test("an upstream error is an isError result and one logged line", async () => {
      h.influxRequest.mockRejectedValueOnce(new Error(UPSTREAM_ERROR));

      const result = await h.writeData({ org: "o", bucket: "b", data: "m v=1" }, {});

      expect(toolReply(result)).toEqual({ text: `Error writing data: ${UPSTREAM_ERROR}`, isError: true });
      expect(takeConsoleCalls("error")).toEqual([`Write-data tool error: ${UPSTREAM_ERROR}`]);
    });

    test("forwards the request's signal to InfluxDB", async () => {
      h.influxRequest.mockResolvedValueOnce("");
      const { signal } = new AbortController();

      await h.writeData({ org: "o", bucket: "b", data: "m v=1" }, { signal });

      expect(h.influxRequest.mock.calls[0][1].signal).toBe(signal);
    });
  });

  describe("query-data tool", () => {
    test("without an org it asks for one and makes no request", async () => {
      const result = await h.queryData({ query: "buckets()" }, {});

      expect(toolReply(result)).toEqual({
        text: "Error: org is required. Provide it as a parameter or set INFLUXDB_ORG environment variable.",
        isError: true,
      });
      expect(h.influxRequest).not.toHaveBeenCalled();
    });

    test("returns the CSV from InfluxDB unchanged", async () => {
      const csv = ",result,table,_value\r\n,_result,0,1.5\r\n\r\n";
      h.influxRequest.mockResolvedValueOnce(csv);

      const result = await h.queryData({ org: "my org", query: 'from(bucket: "b")' }, {});

      expect(toolReply(result)).toEqual({ text: csv, isError: undefined });
      const [endpoint, options, timeoutMs] = h.influxRequest.mock.calls[0];
      expect(endpoint).toBe("/api/v2/query?org=my%20org");
      expect(options.method).toBe("POST");
      expect(JSON.parse(options.body)).toEqual({ query: 'from(bucket: "b")', type: "flux" });
      expect(timeoutMs).toBe(60000);
    });

    test("an upstream error is an isError result", async () => {
      h.influxRequest.mockRejectedValueOnce(new Error(UPSTREAM_ERROR));

      const result = await h.queryData({ org: "o", query: "q" }, {});

      expect(toolReply(result)).toEqual({ text: `Error executing query: ${UPSTREAM_ERROR}`, isError: true });
    });

    test("forwards the request's signal to InfluxDB", async () => {
      h.influxRequest.mockResolvedValueOnce("");
      const { signal } = new AbortController();

      await h.queryData({ org: "o", query: "q" }, { signal });

      expect(h.influxRequest.mock.calls[0][1].signal).toBe(signal);
    });

    test("an aborted request is reported to the client", async () => {
      // hardening.test.js covers the other handlers; this one and create-org were missing
      const controller = new AbortController();
      controller.abort();
      h.influxRequest.mockRejectedValueOnce(new Error("InfluxDB request cancelled"));

      const result = await h.queryData({ org: "o", query: "q" }, { signal: controller.signal });

      expect(toolReply(result)).toEqual({ text: "Error executing query: InfluxDB request cancelled", isError: true });
      expect(takeConsoleCalls("error")).toEqual([]);
    });
  });

  describe("create-bucket tool", () => {
    test("creates the bucket with a retention rule and reports its ID", async () => {
      h.influxJson.mockResolvedValueOnce({ id: "fedcba9876543210", name: "metrics", orgID: ORG_ID });

      const result = await h.createBucket({ name: "metrics", orgID: ORG_ID, retentionPeriodSeconds: 3600 }, {});

      expect(toolReply(result)).toEqual({
        text: `Bucket created successfully:\nID: fedcba9876543210\nName: metrics\nOrganization ID: ${ORG_ID}`,
        isError: undefined,
      });
      const [endpoint, options] = h.influxJson.mock.calls[0];
      expect(endpoint).toBe("/api/v2/buckets");
      expect(options.method).toBe("POST");
      expect(JSON.parse(options.body)).toEqual({
        name: "metrics",
        orgID: ORG_ID,
        retentionRules: [{ type: "expire", everySeconds: 3600 }],
      });
    });

    test.each([["omitted", undefined], ["zero", 0]])(
      "a retention period that is %s means infinite retention",
      async (_label, retentionPeriodSeconds) => {
        h.influxJson.mockResolvedValueOnce({ id: "fedcba9876543210", name: "metrics", orgID: ORG_ID });

        await h.createBucket({ name: "metrics", orgID: ORG_ID, retentionPeriodSeconds }, {});

        expect(JSON.parse(h.influxJson.mock.calls[0][1].body)).toEqual({ name: "metrics", orgID: ORG_ID });
      },
    );

    test("an upstream error is an isError result and one logged line", async () => {
      h.influxJson.mockRejectedValueOnce(new Error(UPSTREAM_ERROR));

      const result = await h.createBucket({ name: "metrics", orgID: ORG_ID }, {});

      expect(toolReply(result)).toEqual({ text: `Error creating bucket: ${UPSTREAM_ERROR}`, isError: true });
      expect(takeConsoleCalls("error")).toEqual([`Create-bucket tool error: ${UPSTREAM_ERROR}`]);
    });

    test("forwards the request's signal to InfluxDB", async () => {
      h.influxJson.mockResolvedValueOnce({ id: "fedcba9876543210", name: "metrics", orgID: ORG_ID });
      const { signal } = new AbortController();

      await h.createBucket({ name: "metrics", orgID: ORG_ID }, { signal });

      expect(h.influxJson.mock.calls[0][1].signal).toBe(signal);
    });
  });

  describe("create-org tool", () => {
    test("creates the organization and reports its ID and description", async () => {
      h.influxJson.mockResolvedValueOnce({ id: ORG_ID, name: "acme", description: "Acme Inc" });

      const result = await h.createOrg({ name: "acme", description: "Acme Inc" }, {});

      expect(toolReply(result)).toEqual({
        text: `Organization created successfully:\nID: ${ORG_ID}\nName: acme\nDescription: Acme Inc`,
        isError: undefined,
      });
      const [endpoint, options] = h.influxJson.mock.calls[0];
      expect(endpoint).toBe("/api/v2/orgs");
      expect(options.method).toBe("POST");
      expect(JSON.parse(options.body)).toEqual({ name: "acme", description: "Acme Inc" });
    });

    test("reports N/A when the organization has no description", async () => {
      h.influxJson.mockResolvedValueOnce({ id: ORG_ID, name: "acme" });

      const result = await h.createOrg({ name: "acme" }, {});

      expect(toolReply(result).text).toBe(
        `Organization created successfully:\nID: ${ORG_ID}\nName: acme\nDescription: N/A`,
      );
      expect(JSON.parse(h.influxJson.mock.calls[0][1].body)).toEqual({ name: "acme" });
    });

    test("an upstream error is an isError result", async () => {
      h.influxJson.mockRejectedValueOnce(new Error(UPSTREAM_ERROR));

      const result = await h.createOrg({ name: "acme" }, {});

      expect(toolReply(result)).toEqual({ text: `Error creating organization: ${UPSTREAM_ERROR}`, isError: true });
    });

    test("forwards the request's signal to InfluxDB", async () => {
      h.influxJson.mockResolvedValueOnce({ id: ORG_ID, name: "acme" });
      const { signal } = new AbortController();

      await h.createOrg({ name: "acme" }, { signal });

      expect(h.influxJson.mock.calls[0][1].signal).toBe(signal);
    });

    test("an aborted request is reported to the client", async () => {
      const controller = new AbortController();
      controller.abort();
      h.influxJson.mockRejectedValueOnce(new Error("InfluxDB request cancelled"));

      const result = await h.createOrg({ name: "acme" }, { signal: controller.signal });

      expect(toolReply(result)).toEqual({
        text: "Error creating organization: InfluxDB request cancelled",
        isError: true,
      });
      expect(takeConsoleCalls("error")).toEqual([]);
    });
  });
});

describe("Handlers with a default org and bucket", () => {
  let h;

  beforeEach(async () => {
    h = await loadHandlers({ DEFAULT_ORG: "default org", DEFAULT_BUCKET: "default-bucket" });
  });

  test("write-data falls back to both defaults", async () => {
    h.influxRequest.mockResolvedValueOnce("");

    await h.writeData({ data: "m v=1" }, {});

    expect(h.influxRequest.mock.calls[0][0]).toBe("/api/v2/write?org=default+org&bucket=default-bucket");
  });

  test("write-data prefers the arguments over the defaults", async () => {
    h.influxRequest.mockResolvedValueOnce("");

    await h.writeData({ org: "other", bucket: "other-bucket", data: "m v=1" }, {});

    expect(h.influxRequest.mock.calls[0][0]).toBe("/api/v2/write?org=other&bucket=other-bucket");
  });

  test("query-data falls back to the default org", async () => {
    h.influxRequest.mockResolvedValueOnce("");

    await h.queryData({ query: "q" }, {});

    expect(h.influxRequest.mock.calls[0][0]).toBe("/api/v2/query?org=default%20org");
  });

  test("query-data prefers the org argument over the default", async () => {
    h.influxRequest.mockResolvedValueOnce("");

    await h.queryData({ org: "other", query: "q" }, {});

    expect(h.influxRequest.mock.calls[0][0]).toBe("/api/v2/query?org=other");
  });

  test("the measurements resource queries the default org for the bucket's measurements", async () => {
    h.influxRequest.mockResolvedValueOnce(",result,table,_value\r\n,,0,cpu\r\n,,0,mem\r\n");

    const result = await h.bucketMeasurements(
      new URL("influxdb://bucket/my%20bucket/measurements"),
      { bucketName: "my%20bucket" },
      {},
    );

    expect(resourceBody(result)).toEqual({ bucket: "my bucket", measurements: ["cpu", "mem"] });
    expect(result.contents[0].uri).toBe("influxdb://bucket/my%20bucket/measurements");
    const [endpoint, options, timeoutMs] = h.influxRequest.mock.calls[0];
    expect(endpoint).toBe("/api/v2/query?org=default%20org");
    expect(options.method).toBe("POST");
    expect(JSON.parse(options.body)).toEqual({
      query: 'import "influxdata/influxdb/schema"\n\nschema.measurements(bucket: "my bucket")',
      type: "flux",
    });
    expect(timeoutMs).toBe(60000);
  });

  test("the measurements resource reports a malformed bucket name as an error", async () => {
    const result = await h.bucketMeasurements(new URL("influxdb://bucket/50%/measurements"), { bucketName: "50%" }, {});

    expect(resourceBody(result)).toEqual({
      error: expect.stringContaining("Invalid percent-encoding in bucketName"),
    });
    expect(takeConsoleCalls("error")).toEqual([
      "Error in bucket measurements resource: Invalid percent-encoding in bucketName",
    ]);
    expect(h.influxRequest).not.toHaveBeenCalled();
  });

  test("the measurements resource reports an upstream error", async () => {
    h.influxRequest.mockRejectedValueOnce(new Error(UPSTREAM_ERROR));

    const result = await h.bucketMeasurements(new URL("influxdb://bucket/b/measurements"), { bucketName: "b" }, {});

    expect(resourceBody(result)).toEqual({ error: `Error retrieving measurements: ${UPSTREAM_ERROR}` });
    expect(takeConsoleCalls("error")).toEqual([`Error in bucket measurements resource: ${UPSTREAM_ERROR}`]);
  });
});
