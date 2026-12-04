import { jest } from "@jest/globals";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseInfluxUrl } from "../src/config/env.js";
import { HTTP_SERVER_OPTIONS, resolveHttpConfig } from "../src/config/http.js";
import { MAX_SECRET_FILE_BYTES, readSecret } from "../src/config/secrets.js";

jest.setTimeout(20000);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, "..", "src", "index.js");
const SECRETS_PATH = path.join(__dirname, "..", "src", "config", "secrets.js");
const packageJson = JSON.parse(readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
const STRONG_TOKEN = "0123456789abcdef0123456789abcdef";

// Run the server with a minimal env and collect stdout and stderr until it exits or prints `until`.
// A server that neither exits nor prints `until` within timeoutMs is killed
// (so no process is left behind) and the test fails with the stderr so far.
function runServer(args, env, until, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_PATH, ...args], {
      env: { PATH: process.env.PATH, ...env },
    });
    let stderr = "";
    let stdout = "";
    let timedOut = false;
    let stopped = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (until && !stopped && stderr.includes(until)) {
        stopped = true;
        child.kill("SIGTERM");
      }
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`The server did not exit within ${timeoutMs}ms and was killed. stderr:\n${stderr}`));
      } else {
        resolve({ code, stderr, stdout });
      }
    });
  });
}

const randomPort = () => 39000 + Math.floor(Math.random() * 1000);

// Start the HTTP server, stop it with SIGTERM once it listens, and require a
// clean exit. Warnings must leave the server running: without these checks a
// server that crashed right after printing a warning would pass. Returns stderr.
async function runUntilListening(env) {
  const { code, stderr } = await runServer(["--http", String(randomPort())], env, "listening on");
  expect(stderr).toContain("listening on");
  expect(code).toBe(0);
  return stderr;
}

describe("parseInfluxUrl", () => {
  test("normalizes the default and trailing slashes", () => {
    expect(parseInfluxUrl("http://localhost:8086")).toBe("http://localhost:8086");
    expect(parseInfluxUrl("https://influx.example.com/")).toBe("https://influx.example.com");
  });

  test("keeps a path prefix", () => {
    expect(parseInfluxUrl("https://proxy.example.com/influx/")).toBe("https://proxy.example.com/influx");
  });

  test.each([
    ["not a url", "not a valid URL"],
    ["ftp://influx.example.com", "http:// or https://"],
    ["file:///etc/passwd", "http:// or https://"],
    ["http://localhost:8086?org=x", "query string or fragment"],
    ["http://localhost:8086/#frag", "query string or fragment"],
    ["http://localhost:8086/?", "query string or fragment"],
  ])("rejects %s", (value, message) => {
    expect(() => parseInfluxUrl(value)).toThrow(message);
  });

  test("rejects credentials without echoing them", () => {
    let error;
    try {
      parseInfluxUrl("https://admin:hunter2@influx.example.com");
    } catch (e) {
      error = e;
    }
    expect(error.message).toContain("must not contain credentials");
    expect(error.message).not.toContain("hunter2");
  });
});

describe("HTTP server timeouts", () => {
  // Node enforces both timeouts only every connectionsCheckingInterval (30 s by default)
  test("bound how long a client may take to send a request", () => {
    expect(HTTP_SERVER_OPTIONS).toEqual({
      headersTimeout: 10000,
      requestTimeout: 30000,
      connectionsCheckingInterval: 2000,
    });
  });
});

describe("MCP_HTTP_BODY_LIMIT", () => {
  test.each(["0", "0b", "0kb", "0mb", "00mb", " 0MB "])("rejects the zero limit %p", (limit) => {
    expect(() => resolveHttpConfig({ http: true }, { MCP_HTTP_BODY_LIMIT: limit })).toThrow(
      "Invalid MCP_HTTP_BODY_LIMIT",
    );
  });

  test.each([["1b", "1b"], ["10", "10"], ["512KB", "512kb"], ["10mb", "10mb"]])("accepts %p", (limit, expected) => {
    expect(resolveHttpConfig({ http: true }, { MCP_HTTP_BODY_LIMIT: limit }).bodyLimit).toBe(expected);
  });
});

describe("MCP_ALLOWED_HOSTS", () => {
  const hosts = (value, host = "127.0.0.1") =>
    resolveHttpConfig({ http: true, host }, { MCP_AUTH_TOKEN: STRONG_TOKEN, MCP_ALLOWED_HOSTS: value }).allowedHosts;

  test.each([
    ["[2001:0db8::1]", ["[2001:db8::1]"]],
    ["2001:0DB8:0000:0000:0000:0000:0000:0001", ["[2001:db8::1]"]],
    ["[2001:0db8::1]:3000", ["[2001:db8::1]"]],
    ["MCP.Example.COM", ["mcp.example.com"]],
    ["mcp.example.com:3000", ["mcp.example.com"]],
    ["mcp.example.com.", ["mcp.example.com."]],
    ["127.0.0.1:8080, LocalHost", ["127.0.0.1", "localhost"]],
    ["bücher.example", ["xn--bcher-kva.example"]],
  ])("canonicalizes %p", (value, expected) => {
    expect(hosts(value)).toEqual(expected);
  });

  test.each([
    "https://mcp.example.com",
    "http://mcp.example.com:3000",
    "mcp.example.com/mcp",
    "mcp.example.com/",
    "mcp.example.com?x=1",
    "mcp.example.com?",
    "mcp.example.com#frag",
    "mcp.example.com\\evil",
    "mcp.example.com:abc",
    "mcp.example.com:99999",
    "http:mcp.example.com",
    "[2001:db8::1",
    "mcp example.com",
  ])("rejects %p and names it", (entry) => {
    expect(() => hosts(`good.example,${entry}`)).toThrow(`Invalid MCP_ALLOWED_HOSTS entry "${entry}"`);
  });

  test.each(["user@mcp.example.com", "user:hunter2@mcp.example.com"])("rejects credentials in %p without echoing them", (entry) => {
    let error;
    try {
      hosts(entry);
    } catch (e) {
      error = e;
    }
    expect(error.message).toContain("Invalid MCP_ALLOWED_HOSTS entry (contains credentials)");
    expect(error.message).not.toContain("hunter2");
    expect(error.message).not.toContain("user");
  });

  test("ignores empty entries", () => {
    expect(hosts(" , good.example ,, ")).toEqual(["good.example"]);
  });

  test("canonicalizes the default loopback allowlist the same way", () => {
    const allowed = (host) => resolveHttpConfig({ http: true, host }, {}).allowedHosts;
    expect(allowed("127.0.0.2")).toEqual(["localhost", "127.0.0.1", "[::1]", "127.0.0.2"]);
    expect(allowed("::1")).toEqual(["localhost", "127.0.0.1", "[::1]"]);
    expect(allowed("[::1]")).toEqual(["localhost", "127.0.0.1", "[::1]"]);
    expect(allowed("LOCALHOST")).toEqual(["localhost", "127.0.0.1", "[::1]"]);
  });

  test("refuses to start with an invalid entry", async () => {
    // "listening on" stops the server if it wrongly starts, so the test fails instead of hanging
    const { code, stderr } = await runServer(
      ["--http", String(randomPort())],
      { INFLUXDB_TOKEN: "t", MCP_ALLOWED_HOSTS: "https://mcp.example.com" },
      "listening on",
    );
    expect(code).toBe(1);
    expect(stderr).toContain('Invalid MCP_ALLOWED_HOSTS entry "https://mcp.example.com"');
  });
});

describe("readSecret", () => {
  let dir;

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "mcp-secret-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("reads the plain variable", () => {
    expect(readSecret({ TOKEN: "abc" }, "TOKEN")).toBe("abc");
    expect(readSecret({}, "TOKEN")).toBeUndefined();
  });

  test("reads and trims the _FILE variant", () => {
    const file = path.join(dir, "token");
    writeFileSync(file, "from-file\n");
    expect(readSecret({ TOKEN_FILE: file }, "TOKEN")).toBe("from-file");
  });

  test("refuses both forms at once", () => {
    expect(() => readSecret({ TOKEN: "a", TOKEN_FILE: "/x" }, "TOKEN")).toThrow("Set only one of TOKEN and TOKEN_FILE");
  });

  test("treats an empty variable as unset", () => {
    expect(readSecret({ TOKEN: "", TOKEN_FILE: "" }, "TOKEN")).toBeUndefined();
  });

  test("throws for a variable that is only whitespace, without echoing it", () => {
    let error;
    try {
      readSecret({ TOKEN: "  \t " }, "TOKEN");
    } catch (e) {
      error = e;
    }
    expect(error.message).toBe("TOKEN contains only whitespace. Set a value, or unset it.");
  });

  test("throws for an empty file", () => {
    const file = path.join(dir, "empty");
    writeFileSync(file, "");
    expect(() => readSecret({ TOKEN_FILE: file }, "TOKEN")).toThrow("TOKEN_FILE is empty.");
  });

  test("throws for a file that is only whitespace", () => {
    const file = path.join(dir, "blank");
    writeFileSync(file, " \n\t\n");
    expect(() => readSecret({ TOKEN_FILE: file }, "TOKEN")).toThrow("TOKEN_FILE is empty.");
  });

  test("refuses a directory", () => {
    expect(() => readSecret({ TOKEN_FILE: dir }, "TOKEN")).toThrow("TOKEN_FILE must be a regular file.");
  });

  test("refuses a device file", () => {
    expect(() => readSecret({ TOKEN_FILE: "/dev/null" }, "TOKEN")).toThrow("TOKEN_FILE must be a regular file.");
  });

  test("refuses a FIFO without blocking", () => {
    const fifo = path.join(dir, "fifo");
    execFileSync("mkfifo", [fifo]);
    // A child process with a 5 s timeout bounds the wait: a regression that
    // blocks in open() would otherwise freeze this process and hang CI
    const script = `
      import { readSecret } from ${JSON.stringify(pathToFileURL(SECRETS_PATH).href)};
      try {
        readSecret({ TOKEN_FILE: ${JSON.stringify(fifo)} }, "TOKEN");
      } catch (error) {
        process.stdout.write(error.message);
      }
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      timeout: 5000,
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    });
    expect(result.signal).toBeNull();
    expect(result.stdout).toBe("TOKEN_FILE must be a regular file.");
  });

  test("refuses a file over the size limit, but reads one at the limit", () => {
    const big = path.join(dir, "big");
    writeFileSync(big, "x".repeat(MAX_SECRET_FILE_BYTES + 1));
    expect(() => readSecret({ TOKEN_FILE: big }, "TOKEN")).toThrow("TOKEN_FILE is larger than 64 KiB.");

    const exact = path.join(dir, "exact");
    writeFileSync(exact, "x".repeat(MAX_SECRET_FILE_BYTES));
    expect(readSecret({ TOKEN_FILE: exact }, "TOKEN")).toHaveLength(MAX_SECRET_FILE_BYTES);
  });

  test("follows symlinks, as Kubernetes secret mounts need", () => {
    mkdirSync(path.join(dir, "..2026"));
    writeFileSync(path.join(dir, "..2026", "token"), "from-mount\n");
    symlinkSync(path.join(dir, "..2026"), path.join(dir, "..data"));
    symlinkSync(path.join(dir, "..data", "token"), path.join(dir, "mounted-token"));
    expect(readSecret({ TOKEN_FILE: path.join(dir, "mounted-token") }, "TOKEN")).toBe("from-mount");
  });

  test("never includes the secret in an error", () => {
    const file = path.join(dir, "big-secret");
    writeFileSync(file, "hunter2".repeat(MAX_SECRET_FILE_BYTES));
    expect(() => readSecret({ TOKEN_FILE: file }, "TOKEN")).toThrow(/^(?!.*hunter2)/s);
  });

  test("reports an unreadable file without its contents", () => {
    expect(() => readSecret({ TOKEN_FILE: path.join(dir, "missing") }, "TOKEN")).toThrow(
      "Could not read TOKEN_FILE (ENOENT)",
    );
  });
});

describe("CLI configuration checks", () => {
  let dir;

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "mcp-cli-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("prints help without a token", async () => {
    const { code, stdout } = await runServer(["--help"], {});
    expect(code).toBe(0);
    expect(stdout).toContain("Usage");
    expect(stdout).toContain("--http");
  });

  test("prints the version without a token", async () => {
    const { code, stdout } = await runServer(["--version"], {});
    expect(code).toBe(0);
    expect(stdout).toBe(`${packageJson.version}\n`);
  });

  test("requires a token", async () => {
    const { code, stderr } = await runServer(["--http"], {});
    expect(code).toBe(1);
    expect(stderr).toContain("INFLUXDB_TOKEN environment variable is required");
  });

  test("starts with INFLUXDB_TOKEN_FILE and MCP_AUTH_TOKEN_FILE", async () => {
    const influxTokenFile = path.join(dir, "influx-token");
    const authTokenFile = path.join(dir, "auth-token");
    writeFileSync(influxTokenFile, "influx-token\n");
    writeFileSync(authTokenFile, `${STRONG_TOKEN}\n`);

    const stderr = await runUntilListening({
      INFLUXDB_TOKEN_FILE: influxTokenFile,
      MCP_AUTH_TOKEN_FILE: authTokenFile,
    });
    expect(stderr).toContain("Authentication: bearer token required");
  });

  test.each([
    ["an empty file", "", "INFLUXDB_TOKEN_FILE is empty."],
    ["a blank file", "  \n", "INFLUXDB_TOKEN_FILE is empty."],
  ])("refuses INFLUXDB_TOKEN_FILE pointing to %s", async (_name, contents, message) => {
    const file = path.join(dir, "blank-influx-token");
    writeFileSync(file, contents);
    const { code, stderr } = await runServer(["--http"], { INFLUXDB_TOKEN_FILE: file });
    expect(code).toBe(1);
    expect(stderr).toContain(message);
    expect(stderr).not.toContain("is required");
  });

  test("refuses a blank INFLUXDB_TOKEN", async () => {
    const { code, stderr } = await runServer(["--http"], { INFLUXDB_TOKEN: "   " });
    expect(code).toBe(1);
    expect(stderr).toContain("INFLUXDB_TOKEN contains only whitespace");
    expect(stderr).not.toContain("is required");
  });

  test("refuses a blank MCP_AUTH_TOKEN instead of running unauthenticated", async () => {
    // "listening on" stops the server if it wrongly starts, so the test fails instead of hanging
    const { code, stderr } = await runServer(
      ["--http", String(randomPort())],
      { INFLUXDB_TOKEN: "t", MCP_AUTH_TOKEN: "   " },
      "listening on",
    );
    expect(code).toBe(1);
    expect(stderr).toContain("MCP_AUTH_TOKEN contains only whitespace");
  });

  test("refuses an empty MCP_AUTH_TOKEN_FILE instead of running unauthenticated", async () => {
    const file = path.join(dir, "empty-auth-token");
    writeFileSync(file, "\n");
    const { code, stderr } = await runServer(
      ["--http", String(randomPort())],
      { INFLUXDB_TOKEN: "t", MCP_AUTH_TOKEN_FILE: file },
      "listening on",
    );
    expect(code).toBe(1);
    expect(stderr).toContain("MCP_AUTH_TOKEN_FILE is empty.");
  });

  test("refuses INFLUXDB_TOKEN together with INFLUXDB_TOKEN_FILE", async () => {
    const { code, stderr } = await runServer(["--http"], {
      INFLUXDB_TOKEN: "t",
      INFLUXDB_TOKEN_FILE: path.join(dir, "influx-token"),
    });
    expect(code).toBe(1);
    expect(stderr).toContain("Set only one of INFLUXDB_TOKEN and INFLUXDB_TOKEN_FILE");
    expect(stderr).not.toContain("is required");
  });

  test("refuses an INFLUXDB_URL with credentials without logging them", async () => {
    const { code, stderr } = await runServer(["--http"], {
      INFLUXDB_TOKEN: "t",
      INFLUXDB_URL: "https://admin:hunter2@influx.example.com",
    });
    expect(code).toBe(1);
    expect(stderr).toContain("INFLUXDB_URL must not contain credentials");
    expect(stderr).not.toContain("hunter2");
  });

  test("refuses an invalid INFLUXDB_MAX_RESPONSE_BYTES", async () => {
    const { code, stderr } = await runServer(["--http"], {
      INFLUXDB_TOKEN: "t",
      INFLUXDB_MAX_RESPONSE_BYTES: "10mb",
    });
    expect(code).toBe(1);
    expect(stderr).toContain("INFLUXDB_MAX_RESPONSE_BYTES must be a positive integer");
  });

  test("warns when the token would travel over plain http to a remote host", async () => {
    const stderr = await runUntilListening({ INFLUXDB_TOKEN: "t", INFLUXDB_URL: "http://influx.example.com:8086" });
    expect(stderr).toContain("the InfluxDB token is sent unencrypted");
  });

  test("warns when browser origins are allowed without MCP_AUTH_TOKEN", async () => {
    const stderr = await runUntilListening({ INFLUXDB_TOKEN: "t", MCP_ALLOWED_ORIGINS: "https://app.example.com" });
    expect(stderr).toContain("[WARN] MCP_ALLOWED_ORIGINS is set without MCP_AUTH_TOKEN");
  });

  test("does not warn about browser origins when MCP_AUTH_TOKEN is set", async () => {
    const stderr = await runUntilListening({
      INFLUXDB_TOKEN: "t",
      MCP_AUTH_TOKEN: STRONG_TOKEN,
      MCP_ALLOWED_ORIGINS: "https://app.example.com",
    });
    expect(stderr).toContain("Allowed browser origins: https://app.example.com");
    expect(stderr).not.toContain("MCP_ALLOWED_ORIGINS is set without");
  });

  test("warns when read-only mode is combined with the query resource", async () => {
    const stderr = await runUntilListening({
      INFLUXDB_TOKEN: "t",
      INFLUXDB_READ_ONLY: "true",
      INFLUXDB_ENABLE_QUERY_RESOURCE: "true",
    });
    expect(stderr).toContain("[WARN] INFLUXDB_READ_ONLY is set together with INFLUXDB_ENABLE_QUERY_RESOURCE");
  });

  test("does not warn about the query resource in read-only mode alone", async () => {
    const stderr = await runUntilListening({ INFLUXDB_TOKEN: "t", INFLUXDB_READ_ONLY: "true" });
    expect(stderr).not.toContain("INFLUXDB_ENABLE_QUERY_RESOURCE");
  });
});
