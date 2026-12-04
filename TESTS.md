# InfluxDB MCP Server Tests

The test suites check the server's handlers, its Streamable HTTP transport and its behaviour against a real InfluxDB 2.x instance.

## Prerequisites

- Node.js 22 or later
- npm
- For the integration suite only: an InfluxDB 2.x instance on a loopback address, or Docker Compose to start one with `scripts/test-influx.sh`

## Setup

```
npm install
```

## Running Tests

```bash
# Suites that need neither Docker nor InfluxDB (the default)
npm test

# Integration suite against a throwaway InfluxDB started with Docker Compose
scripts/test-influx.sh

# Integration suite against an instance you started yourself
INFLUXDB_TEST_URL=http://127.0.0.1:8086 \
INFLUXDB_TEST_ADMIN_TOKEN=... \
INFLUXDB_TEST_ORG=... \
  npm run test:integration

# Everything (the integration suite is skipped unless INFLUXDB_TEST_* is set)
npm run test:all
```

## Suites

These run with `npm test` and need neither Docker nor InfluxDB:

- `tests/hardening.test.js` covers the Flux CSV parser (including a quoted leading `#` as data and `extractFluxColumn`), Flux string escaping, URI parameter decoding, HTTP configuration validation (token length, Origin and Host rules, concurrency), and the query/measurements resources against a mocked InfluxDB client
- `tests/config.test.js` covers `INFLUXDB_URL` validation, blank and `*_FILE` secrets, `MCP_HTTP_BODY_LIMIT` and `MCP_ALLOWED_HOSTS` validation, and CLI startup checks
- `tests/influx-client.test.js` checks InfluxDB request timeouts, cancellation, response size limits, redirect refusal and error reporting against a local misbehaving HTTP server
- `tests/http-transport.test.js` runs the Streamable HTTP app in-process and checks Host and Origin validation, CORS and preflight, bearer authentication, slow-request timeouts, client disconnects, routing (405 and 404), body and concurrency limits, response headers, the access log, JSON-RPC error responses, concurrent stateless requests, and CLI startup/refusal behaviour
- `tests/pagination.test.js` covers orgs and buckets paging, the 100-page cap and its probe, an oversized page, a failing second page and signal forwarding
- `tests/shutdown.test.js` covers graceful HTTP shutdown: the in-flight request finishing, the keep-alive sweep, a second signal and grace expiry (this test takes about 8 s)
- `tests/handlers.test.js` covers every resource and tool handler against a mocked InfluxDB client: the exact request sent, the reply shape, error branches and their logged line, validation (a missing org or bucket makes no request), the `INFLUXDB_ORG` and `INFLUXDB_BUCKET` defaults and retention, and signal forwarding for write-data, query-data, create-bucket and create-org
- `tests/tool-schema.test.js` checks advertised tool schemas and annotations, read-only mode and the opt-in query resource. In read-only mode it calls the write tools, and with default settings it reads the query resource, and asserts both are refused with -32602 (`Tool ... not found` as an `isError` result, `Resource ... not found` as a thrown error)
- `tests/prompts.test.js` fetches both prompts through the server and checks their content
- `tests/csv-parsing.test.js` covers Flux CSV edge cases in the measurements resource
- `tests/version.test.js` checks that the copies of the version (`package-lock.json`, the README's version pin and SECURITY.md's supported release line) match `package.json`, so a release updates all of them

This runs with `npm run test:integration` and needs InfluxDB:

- `tests/integration.test.js` runs the MCP server over stdio, through the SDK client and with raw JSON-RPC, and checks every tool and resource (including a buckets listing of more than 20 buckets and create-org). It uses the InfluxDB API only for setup, cleanup and checking side effects

## Test Environment

The integration suite reads the instance from:

- `INFLUXDB_TEST_URL`: loopback URL such as `http://127.0.0.1:8086`. Remote URLs are refused, because the suite writes data and creates and deletes buckets and orgs with an admin token
- `INFLUXDB_TEST_ADMIN_TOKEN`: operator token for that instance
- `INFLUXDB_TEST_ORG`: organization created at setup

Without these variables the suite is skipped. Set `REQUIRE_INFLUX_TESTS=1` (as CI does) to make that a failure instead.

`scripts/test-influx.sh` starts `docker-compose.test.yml` as the `influxdb-mcp-test` Compose project: a digest-pinned `influxdb:2.7`, published on `127.0.0.1` only, with random credentials and data on tmpfs. It removes that project when the run ends. In CI the same image runs as a GitHub Actions service container. Dependabot does not update that digest: bump it by hand together with `docker-compose.test.yml`.

## CI and audit

- `npm audit signatures` and `npm audit --audit-level=moderate` run in CI and cover dev dependencies too.
- The Container workflow (`container.yml`) builds the image and scans it with Trivy (CRITICAL,HIGH, `ignore-unfixed`); findings fail the job. Findings without a Debian fix are not reported. The Trivy `version` input in `container.yml` is bumped by hand.
- Every job has `timeout-minutes`. Pull requests cancel superseded runs; every push to main runs.
- Jest runs native ESM with no transform (`NODE_OPTIONS=--experimental-vm-modules`); there is no TypeScript toolchain.

## Cleanup

The tests never use the Docker API and never stop, kill or remove anything they did not create:

- Each run creates its own bucket, and every bucket or org it creates carries a per-run ID in its name. `afterAll` deletes only those, and fails the suite if any deletion fails
- MCP server processes started by a test are stopped by that test

## Running Individual Tests

```bash
# Run a single test by name
npm test -- -t "refuses to follow redirects"

# Run one suite
npm test -- tests/http-transport.test.js

# Run a single integration test against a throwaway InfluxDB
scripts/test-influx.sh -t "should list buckets - MCP client"
```

Every test can run on its own: the integration suite writes its sample data in `beforeAll`.

## Testing Approaches

1. **Integration tests** (`tests/integration.test.js`):
   - Run the MCP server over stdio against a real InfluxDB, through the SDK client, and once with raw newline-delimited JSON-RPC, which also checks that stdout carries nothing but JSON-RPC
   - Verify each tool's effect through the InfluxDB API, by the ID the tool reports where it reports one
   - Reach the server only through MCP; the InfluxDB API serves setup, cleanup and side-effect checks

2. **Handler tests** (`tests/handlers.test.js`):
   - Call each handler function directly, without the MCP protocol, with `src/config/env.js` and `src/utils/influxClient.js` mocked, and assert on the requests sent and the replies returned
   - Need neither Docker nor InfluxDB

3. **Tool schema and prompt tests** (`tests/tool-schema.test.js`, `tests/prompts.test.js`):
   - Spawn the server over stdio and inspect the advertised tools, resources and prompts
   - Need neither Docker nor InfluxDB

## Writing Tests

A test must fail whenever the behaviour it names is broken:

- No fallbacks, retries or conditional assertions. An MCP test never falls back to the InfluxDB API, and never skips an assertion because a result has an unexpected shape.
- Tool results carry `isError`, not `error`. Read them with `toolText()` from `tests/support/mcp.js`, which fails on `isError`, and assert the exact reply. Read resources with `resourceJson()`, which fails when the resource reports an `error`.
- Check side effects through the InfluxDB API by ID or name filter, not by scanning the first page of a list.
- Start servers with `withMcpClient()`. It passes only `PATH` and the variables the test gives, so shell settings such as `DEBUG` or `INFLUXDB_READ_ONLY` cannot change the result. It prints the server's stderr only when the test fails, and always stops the server.
- Wait for events with `waitForEvent()` from `tests/support/events.js`, which fails with a message after a bounded time. Start waiting before triggering the event.
- `tests/support/console-guard.js` fails any test that logs to `console.error` or `console.warn`. A test that expects such a message takes it with `takeConsoleCalls()` from `tests/support/console.js` and asserts on it.

## Troubleshooting Guide

### Current Status

- All tests are now passing
- Previous issues with list operations timing out have been resolved
- The integration tests validate the MCP server only through MCP

### Lessons Learned from Testing Issues

During development, we encountered several challenges with testing the MCP server:

#### 1. MCP Protocol Compatibility Issues

- **Problem**: The MCP client and server had compatibility issues with method names and protocol implementation.
- **Solution**: Created handler tests that bypass the MCP protocol (now `tests/handlers.test.js`, against a mocked InfluxDB client) to validate core functionality independently of protocol issues.

#### 2. Authentication Token Mismatch

- **Problem**: The MCP server was using the regular token (INFLUXDB_TOKEN) instead of the admin token (INFLUXDB_ADMIN_TOKEN) when making API calls, resulting in 401 unauthorized errors.
- **Solution**: Updated the tests to use the admin token for all operations, ensuring proper authorization.

#### 3. Multiple Server Process Conflicts

- **Problem**: The test suite was creating two instances of the server process - one explicitly and another through the StdioClientTransport, causing conflicts and connection issues.
- **Solution**: Restructured the tests to manage a single server process instance.

#### 4. Environment Variable Persistence

- **Problem**: Environment variables set during runtime were not affecting already-imported modules that had cached the values.
- **Solution**: Implemented Jest module mocking to override environment configuration during testing.

#### 5. Inadequate Request Timeout Handling

- **Problem**: The promise race used for timeouts wasn't properly canceling fetch operations when timeouts occurred, leading to dangling network requests.
- **Solution**: Implemented AbortController for proper request cancellation in the influxRequest function.

### Common Issues and Solutions

#### 1. Port conflicts

- **Problem**: `scripts/test-influx.sh` cannot publish InfluxDB because port 8086 is already in use.
- **Solution**: Run it with another port, e.g. `INFLUXDB_TEST_PORT=18086 scripts/test-influx.sh`. If an earlier run was interrupted, remove only its project with `docker compose -p influxdb-mcp-test down --volumes`.

#### 2. MCP client connection issues

- **Problem**: An MCP test fails to connect to the server, or a request fails.
- **Solution**:
  - Read the server stderr printed above the failure; it usually names the cause, such as a refused configuration or an InfluxDB error
  - Check that the token is correct and has sufficient permissions
  - Reproduce by running `node src/index.js` with the same variables
  - Do not add retries or fall back to the InfluxDB API: the test must fail when the server does

#### 3. Test hanging

- **Problem**: A test makes no progress.
- **Solution**:
  - MCP requests in tests time out after 15 seconds (`REQUEST_OPTIONS` in `tests/support/mcp.js`) and InfluxDB API calls after 10 seconds, each with an error naming the request
  - Run tests in series with `--runInBand` (the npm scripts already do) to avoid race conditions

#### 4. Leftover test resources

- **Problem**: An interrupted run leaves `test-...-<run id>` buckets or orgs behind on a long-lived instance.
- **Solution**: Delete them by name in the InfluxDB UI or API. The tests only ever delete resources carrying their own run ID, so they will not remove these automatically.

### Advanced Debugging

When tests are failing:

1. Run the server by hand with `DEBUG=mcp:*` to see full MCP messages. Never enable it in tests or by default: it logs query text and written data
2. Check the test instance: `docker compose -p influxdb-mcp-test ps`
3. View its logs: `docker compose -p influxdb-mcp-test logs influxdb`
4. Run tests with increased verbosity: `npm test -- --verbose`
5. Check if ports are in use: `lsof -i :<port>`
6. Inspect network traffic for API authorization issues: look for 401/403 errors
7. Compare direct API responses with MCP server responses to identify formatting discrepancies
