import { jest } from "@jest/globals";
import { takeConsoleCalls } from "./support/console.js";

jest.setTimeout(10000);

const STRONG_TOKEN = "0123456789abcdef0123456789abcdef";

// Unit tests for the parsing, escaping and configuration helpers, plus the
// query/measurements resources against a mocked InfluxDB client.
describe("Hardening: helpers and resource handlers", () => {
  let parseCsvRows;
  let parseFluxCsv;
  let extractFluxColumn;
  let fluxString;
  let decodeUriParam;
  let resolveHttpConfig;
  let executeQuery;
  let bucketMeasurements;
  let listOrganizations;
  let listBuckets;
  let writeData;
  let createBucket;
  let sanitizeForLog;
  let mockInfluxRequest;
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

    ({ parseCsvRows, parseFluxCsv, extractFluxColumn } = await import("../src/utils/csv.js"));
    ({ fluxString, decodeUriParam } = await import("../src/utils/flux.js"));
    ({ resolveHttpConfig } = await import("../src/config/http.js"));
    ({ executeQuery } = await import("../src/handlers/queryHandler.js"));
    ({ bucketMeasurements } = await import("../src/handlers/measurementsHandler.js"));
    ({ listOrganizations } = await import("../src/handlers/organizationsHandler.js"));
    ({ listBuckets } = await import("../src/handlers/bucketsHandler.js"));
    ({ writeData } = await import("../src/handlers/writeDataTool.js"));
    ({ createBucket } = await import("../src/handlers/createBucketTool.js"));
    ({ sanitizeForLog } = await import("../src/utils/loggerConfig.js"));
    ({ influxRequest: mockInfluxRequest, influxJson: mockInfluxJson } = await import("../src/utils/influxClient.js"));
  });

  beforeEach(() => {
    mockInfluxRequest.mockReset();
    mockInfluxJson.mockReset();
  });

  describe("log sanitizing", () => {
    // What an InfluxDB error body could carry: a forged log line and a terminal escape
    const hostile = "boom\nforged [ERROR] line\r\x1b[31m\u2028end";
    const upstreamError = () => new Error(`InfluxDB API Error (500): ${hostile}`);

    test("sanitizeForLog keeps printable ASCII on one line and bounds the length", () => {
      expect(sanitizeForLog(hostile)).toBe("boom?forged [ERROR] line??[31m?end");
      expect(sanitizeForLog(hostile)).not.toMatch(/[^\x20-\x7e]/);
      expect(sanitizeForLog("x".repeat(100))).toHaveLength(64);
      expect(sanitizeForLog("x".repeat(100), 10)).toBe("x".repeat(10));
      expect(sanitizeForLog(undefined)).toBe("undefined");
    });

    // Each handler called with the MCP request's extra argument
    const handlers = [
      ["query resource", (extra) =>
        executeQuery(new URL("influxdb://query/o/q"), { orgName: "o", fluxQuery: "q" }, extra)],
      ["measurements resource", (extra) =>
        bucketMeasurements(new URL("influxdb://bucket/b/measurements"), { bucketName: "b" }, extra)],
      ["orgs resource", (extra) => listOrganizations(new URL("influxdb://orgs"), extra)],
      ["buckets resource", (extra) => listBuckets(new URL("influxdb://buckets"), extra)],
      ["write-data tool", (extra) => writeData({ org: "o", bucket: "b", data: "m v=1" }, extra)],
      ["create-bucket tool", (extra) => createBucket({ name: "b", orgID: "0123456789abcdef" }, extra)],
    ];

    const failUpstream = (error) => {
      mockInfluxRequest.mockRejectedValue(error);
      mockInfluxJson.mockRejectedValue(error);
    };

    test.each(handlers)("the %s logs an upstream error as one sanitized line", async (_name, run) => {
      failUpstream(upstreamError());
      await run();
      const lines = takeConsoleCalls("error");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("InfluxDB API Error (500): boom?forged [ERROR] line??[31m?end");
      expect(lines[0]).not.toMatch(/[^\x20-\x7e]/);
    });

    test.each(handlers)("the %s does not log an error when the request was cancelled", async (_name, run) => {
      const controller = new AbortController();
      controller.abort();
      failUpstream(new Error("InfluxDB request cancelled"));

      const result = await run({ signal: controller.signal });

      expect(takeConsoleCalls("error")).toEqual([]);
      expect(JSON.stringify(result)).toContain("InfluxDB request cancelled");
    });

    test("handlers do not log org, bucket or query names unless debug logging is enabled", async () => {
      const log = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        mockInfluxRequest.mockResolvedValue("");
        mockInfluxJson.mockResolvedValue({});
        await executeQuery(new URL("influxdb://query/secret-org/q"), { orgName: "secret-org", fluxQuery: "q" });
        await bucketMeasurements(new URL("influxdb://bucket/secret-bucket/measurements"), {
          bucketName: "secret-bucket",
        });
        await writeData({ org: "secret-org", bucket: "secret-bucket", data: "m v=1" });
        await createBucket({ name: "secret-bucket", orgID: "0123456789abcdef" });
        expect(log).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });
  });

  describe("parseCsvRows", () => {
    test("handles CRLF line endings without leaving carriage returns", () => {
      expect(parseCsvRows("a,b\r\n1,2\r\n")).toEqual([["a", "b"], ["1", "2"]]);
    });

    test("handles quoted fields with commas, quotes and newlines", () => {
      expect(parseCsvRows('a,b\n"x,y","say ""hi""\nthere"\n')).toEqual([
        ["a", "b"],
        ["x,y", 'say "hi"\nthere'],
      ]);
    });

    test("keeps a final row without a trailing newline", () => {
      expect(parseCsvRows("a\n1")).toEqual([["a"], ["1"]]);
    });

    test("keeps empty fields, a trailing comma and text after a closing quote", () => {
      expect(parseCsvRows("a,,b,\n")).toEqual([["a", "", "b", ""]]);
      expect(parseCsvRows("a,")).toEqual([["a", ""]]);
      expect(parseCsvRows('"ab"cd,"e""f"g\n')).toEqual([["abcd", 'e"fg']]);
    });

    test("treats an unterminated quote as running to the end of the text", () => {
      expect(parseCsvRows('a,"b,c\nd')).toEqual([["a", "b,c\nd"]]);
    });
  });

  describe("parseFluxCsv", () => {
    test("skips annotations and splits blank-line separated tables", () => {
      const text =
        "#datatype,string,long,double\r\n" +
        ",result,table,_value\r\n" +
        ",_result,0,1.5\r\n" +
        "\r\n" +
        "#datatype,string,long,string\r\n" +
        ",result,table,host\r\n" +
        ",_result,1,server01\r\n";

      const tables = parseFluxCsv(text);
      expect(tables).toHaveLength(2);
      expect(tables[0].headers).toEqual(["", "result", "table", "_value"]);
      expect(tables[0].records).toEqual([{ "": "", result: "_result", table: "0", _value: "1.5" }]);
      expect(tables[1].records[0].host).toBe("server01");
    });

    test("only an unquoted leading # starts an annotation row", () => {
      const text =
        "#datatype,string,string\n" +
        ",result,note\n" +
        '"#not-an-annotation",_result,quoted\n' +
        "#group,false,false\n" +
        ",result,note\n" +
        "#x,_result,skipped\n";

      const tables = parseFluxCsv(text);
      expect(tables).toHaveLength(2);
      expect(tables[0].records).toEqual([{ "": "#not-an-annotation", result: "_result", note: "quoted" }]);
      expect(tables[1].records).toEqual([]);
    });

    test("ragged rows: missing fields are undefined and extra fields are dropped", () => {
      const [table] = parseFluxCsv("a,b,c\n1,2\n1,2,3,4\n");

      expect(table.records).toHaveLength(2);
      expect(table.records[0]).toEqual({ a: "1", b: "2", c: undefined });
      expect(Object.keys(table.records[0])).toEqual(["a", "b", "c"]);
      expect(table.records[1]).toEqual({ a: "1", b: "2", c: "3" });
    });

    test("returns no tables for an empty response", () => {
      expect(parseFluxCsv("")).toEqual([]);
      expect(parseFluxCsv("\r\n")).toEqual([]);
    });
  });

  describe("extractFluxColumn", () => {
    test("collects the trimmed, non-empty values of a column from every table", () => {
      const text =
        "#datatype,string,long,string\r\n" +
        ",result,table, _value \r\n" +
        ",,0, cpu \r\n" +
        ",,0,\r\n" +
        "\r\n" +
        ",result,table,_value\r\n" +
        ",,1,mem\r\n" +
        "\r\n" +
        ",result,table,other\r\n" +
        ",,2,ignored\r\n";

      expect(extractFluxColumn(text, "_value")).toEqual(["cpu", "mem"]);
    });

    test("a repeated header picks the last column, as parseFluxCsv records do", () => {
      const text = ",_value,x,_value\n,first,x1,last\n,a,x2,b\n";

      expect(extractFluxColumn(text, "_value")).toEqual(["last", "b"]);
      expect(extractFluxColumn(text, "_value")).toEqual(
        parseFluxCsv(text).flatMap((table) => table.records.map((record) => record._value)),
      );
    });

    test("tolerates ragged rows and quoted values", () => {
      expect(extractFluxColumn(',result,_value\n,x\n,y,"a,b"\n', "_value")).toEqual(["a,b"]);
    });

    test("returns nothing without the column or for an empty response", () => {
      expect(extractFluxColumn(",result,table\n,,0\n", "_value")).toEqual([]);
      expect(extractFluxColumn("", "_value")).toEqual([]);
    });
  });

  describe("fluxString", () => {
    test("quotes plain values", () => {
      expect(fluxString("my-bucket")).toBe('"my-bucket"');
    });

    test("escapes quotes, backslashes and interpolation", () => {
      expect(fluxString('a"b\\c${d}')).toBe('"a\\"b\\\\c\\${d}"');
    });

    test("escapes backslashes before interpolation markers", () => {
      expect(fluxString("\\${x}")).toBe('"\\\\\\${x}"');
      expect(fluxString("cost $5")).toBe('"cost $5"');
    });
  });

  describe("decodeUriParam", () => {
    test("decodes percent-encoding", () => {
      expect(decodeUriParam("x", "my%20org")).toBe("my org");
    });

    test("rejects malformed encoding with a clear error", () => {
      expect(() => decodeUriParam("fluxQuery", "100%")).toThrow("Invalid percent-encoding in fluxQuery");
    });
  });

  describe("resolveHttpConfig", () => {
    test("defaults to loopback with DNS rebinding protection", () => {
      const config = resolveHttpConfig({ http: true }, {});
      expect(config).toMatchObject({
        port: 3000,
        host: "127.0.0.1",
        authToken: undefined,
        allowedHosts: ["localhost", "127.0.0.1", "[::1]"],
        allowedOrigins: [],
        bodyLimit: "4mb",
        maxConcurrent: 32,
      });
    });

    test("parses an explicit port", () => {
      expect(resolveHttpConfig({ http: "8080" }, {}).port).toBe(8080);
    });

    test.each(["abc", "0", "65536", "80.5", "-1"])("rejects invalid port %s", (port) => {
      expect(() => resolveHttpConfig({ http: port }, {})).toThrow("Invalid HTTP port");
    });

    test("refuses non-loopback hosts without authentication", () => {
      expect(() => resolveHttpConfig({ http: true, host: "0.0.0.0" }, {})).toThrow(
        /Refusing to listen on non-loopback host/,
      );
    });

    test("allows non-loopback hosts with MCP_AUTH_TOKEN", () => {
      const config = resolveHttpConfig({ http: true }, { MCP_HTTP_HOST: "0.0.0.0", MCP_AUTH_TOKEN: STRONG_TOKEN });
      expect(config.host).toBe("0.0.0.0");
      expect(config.authToken).toBe(STRONG_TOKEN);
      expect(config.allowedHosts).toBeNull();
    });

    test("rejects auth tokens shorter than 32 characters", () => {
      expect(() => resolveHttpConfig({ http: true }, { MCP_AUTH_TOKEN: "secret" })).toThrow("at least 32 characters");
      expect(() => resolveHttpConfig({ http: true }, { MCP_AUTH_TOKEN: "x".repeat(31) })).toThrow(
        "at least 32 characters",
      );
      expect(resolveHttpConfig({ http: true }, { MCP_AUTH_TOKEN: "x".repeat(32) }).authToken).toHaveLength(32);
    });

    test("refuses unauthenticated non-loopback hosts without MCP_ALLOWED_HOSTS", () => {
      expect(() =>
        resolveHttpConfig({ http: true, host: "0.0.0.0" }, { MCP_HTTP_ALLOW_UNAUTHENTICATED: "true" }),
      ).toThrow(/without authentication or MCP_ALLOWED_HOSTS/);
      expect(() =>
        resolveHttpConfig(
          { http: true, host: "0.0.0.0" },
          { MCP_HTTP_ALLOW_UNAUTHENTICATED: "true", MCP_ALLOWED_HOSTS: " , " },
        ),
      ).toThrow(/without authentication or MCP_ALLOWED_HOSTS/);
    });

    test("allows explicitly unauthenticated non-loopback hosts with MCP_ALLOWED_HOSTS", () => {
      const config = resolveHttpConfig(
        { http: true, host: "0.0.0.0" },
        { MCP_HTTP_ALLOW_UNAUTHENTICATED: "true", MCP_ALLOWED_HOSTS: "mcp.internal" },
      );
      expect(config.allowUnauthenticated).toBe(true);
      expect(config.allowedHosts).toEqual(["mcp.internal"]);
    });

    test("normalizes MCP_ALLOWED_ORIGINS and rejects non-origin entries", () => {
      expect(
        resolveHttpConfig({ http: true }, { MCP_ALLOWED_ORIGINS: " HTTPS://App.Example.com/ , http://localhost:6274" })
          .allowedOrigins,
      ).toEqual(["https://app.example.com", "http://localhost:6274"]);
      for (const bad of ["https://app.example.com/path", "app.example.com", "null", "*"]) {
        expect(() => resolveHttpConfig({ http: true }, { MCP_ALLOWED_ORIGINS: bad })).toThrow(
          "Invalid MCP_ALLOWED_ORIGINS entry",
        );
      }
    });

    test("parses MCP_HTTP_MAX_CONCURRENT", () => {
      expect(resolveHttpConfig({ http: true }, { MCP_HTTP_MAX_CONCURRENT: "4" }).maxConcurrent).toBe(4);
      for (const bad of ["0", "-1", "many", "2.5"]) {
        expect(() => resolveHttpConfig({ http: true }, { MCP_HTTP_MAX_CONCURRENT: bad })).toThrow(
          "Invalid MCP_HTTP_MAX_CONCURRENT",
        );
      }
    });

    test("normalizes MCP_ALLOWED_HOSTS and IPv6 bind hosts", () => {
      const config = resolveHttpConfig(
        { http: true, host: "[::1]" },
        { MCP_ALLOWED_HOSTS: " MCP.example.com , ::1 " },
      );
      expect(config.host).toBe("::1");
      expect(config.allowedHosts).toEqual(["mcp.example.com", "[::1]"]);
    });

    test("strips ports from MCP_ALLOWED_HOSTS entries", () => {
      const config = resolveHttpConfig({ http: true }, { MCP_ALLOWED_HOSTS: "mcp.example.com:3000,[::1]:3000" });
      expect(config.allowedHosts).toEqual(["mcp.example.com", "[::1]"]);
    });

    test("treats 127.x.x.x as loopback", () => {
      expect(resolveHttpConfig({ http: true, host: "127.0.0.2" }, {}).allowedHosts).toEqual(
        ["localhost", "127.0.0.1", "[::1]", "127.0.0.2"],
      );
      expect(resolveHttpConfig({ http: true, host: "::1" }, {}).allowedHosts).toEqual(
        ["localhost", "127.0.0.1", "[::1]"],
      );
    });

    test("rejects auth tokens containing whitespace", () => {
      expect(() => resolveHttpConfig({ http: true }, { MCP_AUTH_TOKEN: "two words" })).toThrow("whitespace");
    });

    test("rejects body limits body-parser would silently ignore", () => {
      expect(() => resolveHttpConfig({ http: true }, { MCP_HTTP_BODY_LIMIT: "lots" })).toThrow(
        "Invalid MCP_HTTP_BODY_LIMIT",
      );
      expect(resolveHttpConfig({ http: true }, { MCP_HTTP_BODY_LIMIT: "10MB" }).bodyLimit).toBe("10mb");
    });
  });

  describe("query resource", () => {
    test("parses CRLF, annotated, multi-table CSV into clean records", async () => {
      mockInfluxRequest.mockResolvedValueOnce(
        "#datatype,string,long,string,double\r\n" +
          ",result,table,host,_value\r\n" +
          ',_result,0,"server,01",1.5\r\n' +
          "\r\n" +
          "#datatype,string,long,string\r\n" +
          ",result,table,region\r\n" +
          ",_result,1,eu\r\n",
      );

      const query = 'from(bucket: "b") |> range(start: -1h)';
      const uri = new URL(`influxdb://query/test-org/${encodeURIComponent(query)}`);
      const result = await executeQuery(uri, { orgName: "test-org", fluxQuery: encodeURIComponent(query) });
      const body = JSON.parse(result.contents[0].text);

      expect(body.error).toBeUndefined();
      expect(body.query).toBe(query);
      expect(body.headers).toEqual(["", "result", "table", "host", "_value", "region"]);
      expect(body.data).toEqual([
        { "": "", result: "_result", table: "0", host: "server,01", _value: "1.5" },
        { "": "", result: "_result", table: "1", region: "eu" },
      ]);
    });

    test("decodes the org name instead of double-encoding it", async () => {
      mockInfluxRequest.mockResolvedValueOnce("");

      const result = await executeQuery(new URL("influxdb://query/my%20org/q"), {
        orgName: "my%20org",
        fluxQuery: "buckets()",
      });

      expect(mockInfluxRequest.mock.calls[0][0]).toBe("/api/v2/query?org=my%20org");
      expect(JSON.parse(result.contents[0].text)).toEqual({ query: "buckets()", organization: "my org", data: [] });
    });

    test("passes the request's abort signal to InfluxDB", async () => {
      mockInfluxRequest.mockResolvedValueOnce("");
      const { signal } = new AbortController();

      await executeQuery(new URL("influxdb://query/o/q"), { orgName: "o", fluxQuery: "buckets()" }, { signal });

      expect(mockInfluxRequest.mock.calls[0][1].signal).toBe(signal);
    });

    test("reports malformed query encoding as an error", async () => {
      const result = await executeQuery(new URL("influxdb://query/o/q"), { orgName: "o", fluxQuery: "50%" });
      expect(JSON.parse(result.contents[0].text).error).toContain("Invalid percent-encoding in fluxQuery");
      expect(mockInfluxRequest).not.toHaveBeenCalled();
      expect(takeConsoleCalls("error")).toEqual(["Error in query resource: Invalid percent-encoding in fluxQuery"]);
    });
  });

  describe("measurements resource", () => {
    test("escapes the bucket name inside the Flux query", async () => {
      mockInfluxRequest.mockResolvedValueOnce(",result,table,_value\r\n,,0,cpu\r\n");

      const bucketName = encodeURIComponent('evil") |> drop() //${x}');
      const result = await bucketMeasurements(new URL(`influxdb://bucket/${bucketName}/measurements`), {
        bucketName,
      });

      const { query } = JSON.parse(mockInfluxRequest.mock.calls[0][1].body);
      expect(query).toContain('schema.measurements(bucket: "evil\\") |> drop() //\\${x}")');
      expect(JSON.parse(result.contents[0].text)).toEqual({
        bucket: 'evil") |> drop() //${x}',
        measurements: ["cpu"],
      });
    });

    test("passes the request's abort signal to InfluxDB", async () => {
      mockInfluxRequest.mockResolvedValueOnce("");
      const { signal } = new AbortController();

      await bucketMeasurements(new URL("influxdb://bucket/b/measurements"), { bucketName: "b" }, { signal });

      expect(mockInfluxRequest.mock.calls[0][1].signal).toBe(signal);
    });

    test("collects measurements across multiple tables", async () => {
      mockInfluxRequest.mockResolvedValueOnce(
        ",result,table,_value\r\n,,0,cpu\r\n\r\n,result,table,_value\r\n,,1,mem\r\n",
      );

      const result = await bucketMeasurements(new URL("influxdb://bucket/b/measurements"), { bucketName: "b" });
      expect(JSON.parse(result.contents[0].text).measurements).toEqual(["cpu", "mem"]);
    });
  });
});
