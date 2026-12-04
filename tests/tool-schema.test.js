import { createServer } from "node:net";
import { jest } from "@jest/globals";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { REQUEST_OPTIONS, resourceJson, withMcpClient } from "./support/mcp.js";

jest.setTimeout(15000);

// Spawn the server over stdio with the given env and run fn against a client.
// No InfluxDB instance is needed: listing tools and resources never hits the API.
const withClient = (extraEnv, fn) => withMcpClient({ INFLUXDB_TOKEN: "test-token", ...extraEnv }, fn);

// Return the server's tools keyed by name
async function listToolsWithEnv(extraEnv) {
  return withClient(extraEnv, async (client) => {
    const { tools } = await client.listTools();
    return Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  });
}

async function listTemplatesWithEnv(extraEnv) {
  return withClient(extraEnv, async (client) => {
    const { resourceTemplates } = await client.listResourceTemplates();
    return resourceTemplates.map((template) => template.uriTemplate);
  });
}

describe("Tool schema optionality for org/bucket defaults", () => {
  test("org and bucket are required when no env defaults are set", async () => {
    const tools = await listToolsWithEnv({});

    expect(tools["write-data"].inputSchema.required).toEqual(
      expect.arrayContaining(["org", "bucket", "data"]),
    );
    expect(tools["query-data"].inputSchema.required).toEqual(
      expect.arrayContaining(["org", "query"]),
    );
  });

  test("org and bucket are optional when env defaults are set", async () => {
    const tools = await listToolsWithEnv({
      INFLUXDB_ORG: "default-org",
      INFLUXDB_BUCKET: "default-bucket",
    });

    const writeRequired = tools["write-data"].inputSchema.required;
    expect(writeRequired).toContain("data");
    expect(writeRequired).not.toContain("org");
    expect(writeRequired).not.toContain("bucket");
    expect(tools["write-data"].description).toContain('"default-org"');
    expect(tools["write-data"].description).toContain('"default-bucket"');

    const queryRequired = tools["query-data"].inputSchema.required;
    expect(queryRequired).toContain("query");
    expect(queryRequired).not.toContain("org");
  });

  test("org and bucket optionality is independent", async () => {
    const tools = await listToolsWithEnv({ INFLUXDB_ORG: "default-org" });

    const writeRequired = tools["write-data"].inputSchema.required;
    expect(writeRequired).not.toContain("org");
    expect(writeRequired).toContain("bucket");
  });
});

describe("Capability controls", () => {
  test("all tools carry conservative annotations", async () => {
    const tools = await listToolsWithEnv({});

    expect(Object.keys(tools).sort()).toEqual(["create-bucket", "create-org", "query-data", "write-data"]);
    expect(tools["query-data"].annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(tools["write-data"].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    for (const name of ["create-bucket", "create-org"]) {
      expect(tools[name].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
  });

  test("INFLUXDB_READ_ONLY=true registers only query-data", async () => {
    const tools = await listToolsWithEnv({ INFLUXDB_READ_ONLY: "true" });

    expect(Object.keys(tools)).toEqual(["query-data"]);
    expect(tools["query-data"].description).toContain("read-only mode");
  });

  test("the query resource is not registered by default", async () => {
    const templates = await listTemplatesWithEnv({});

    expect(templates).toEqual(["influxdb://bucket/{bucketName}/measurements"]);
  });

  test("INFLUXDB_ENABLE_QUERY_RESOURCE=true registers the query resource", async () => {
    const templates = await listTemplatesWithEnv({ INFLUXDB_ENABLE_QUERY_RESOURCE: "true" });

    expect(templates).toContain("influxdb://query/{orgName}/{fluxQuery}");
  });
});

// Calling or reading a capability that is switched off must be refused by the
// server itself. InfluxDB is pointed at a loopback port nothing listens on, so
// a regression that registers the tool or resource fails with an InfluxDB
// connection error instead of the "not found" asserted here, and a control
// proves that error looks different.
describe("Disabled capabilities are refused at runtime", () => {
  let unreachableUrl;

  beforeAll(async () => {
    // A free port, released again; nothing listens on it afterwards
    const probe = createServer();
    await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    unreachableUrl = `http://127.0.0.1:${port}`;
  });

  const serverEnv = (extra) => ({ INFLUXDB_URL: unreachableUrl, INFLUXDB_ORG: "test-org", ...extra });

  // The SDK answers a call to an unregistered tool with an isError result, not a JSON-RPC error
  test.each([
    ["write-data", { org: "test-org", bucket: "b", data: "m v=1" }],
    ["create-bucket", { name: "b", orgID: "0123456789abcdef" }],
    ["create-org", { name: "acme" }],
  ])("INFLUXDB_READ_ONLY=true refuses a call to %s", async (name, args) => {
    const result = await withClient(serverEnv({ INFLUXDB_READ_ONLY: "true" }), (client) =>
      client.callTool({ name, arguments: args }, undefined, REQUEST_OPTIONS),
    );

    // The SDK words the message; pin the code, the tool name and "not found" at the end
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(result).toEqual({
      content: [
        { type: "text", text: expect.stringMatching(new RegExp(`${ErrorCode.InvalidParams}: Tool ${escapedName} not found$`)) },
      ],
      isError: true,
    });
  });

  test("control: read-only mode still runs query-data, which then fails on the unreachable InfluxDB", async () => {
    const result = await withClient(serverEnv({ INFLUXDB_READ_ONLY: "true" }), (client) =>
      client.callTool({ name: "query-data", arguments: { query: "buckets()" } }, undefined, REQUEST_OPTIONS),
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^Error executing query: /);
    expect(result.content[0].text).not.toContain("not found");
  });

  // Unlike a tool, an unregistered resource is a JSON-RPC error, which the client throws
  test("the query resource is refused by default", async () => {
    const uri = "influxdb://query/test-org/buckets()";

    await withClient(serverEnv({}), async (client) => {
      await expect(client.readResource({ uri }, REQUEST_OPTIONS)).rejects.toMatchObject({
        code: ErrorCode.InvalidParams,
        message: expect.stringContaining(`Resource ${uri} not found`),
      });
    });
  });

  test("control: with the query resource enabled the read reaches InfluxDB and reports its failure", async () => {
    const uri = "influxdb://query/test-org/buckets()";

    const result = await withClient(serverEnv({ INFLUXDB_ENABLE_QUERY_RESOURCE: "true" }), (client) =>
      client.readResource({ uri }, REQUEST_OPTIONS),
    );

    expect(() => resourceJson(result)).toThrow(/^Resource returned an error: Error executing query: /);
  });
});
