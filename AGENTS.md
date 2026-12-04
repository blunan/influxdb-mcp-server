# Repository Guidelines

## Project Structure & Module Organization

- `src/` contains the MCP server logic, including transports, handlers, prompts, and utilities.
  - `src/index.js` is the CLI entry point.
  - `src/server.js` creates the MCP server and registers resources, tools, and prompts.
  - `src/http/app.js` implements the Express app for the Streamable HTTP transport, including Host and Origin validation, CORS for `MCP_ALLOWED_ORIGINS`, authentication, request-size and concurrency limits, and the access log. It also exports `createHttpServer`, which applies the slow-request timeouts from `HTTP_SERVER_OPTIONS`.
  - `src/handlers/` contains resource and tool implementations.
  - `src/prompts/` stores reusable prompt templates.
  - `src/config/` contains environment, HTTP transport and secret-file configuration (`env.js`, `http.js` and `secrets.js`).
  - `src/utils/` contains shared utilities, including the InfluxDB client, `csv.js` (Flux CSV parser and `extractFluxColumn`), `paginate.js` (`listAllPages`, limit/offset paging), Flux escaping, and logging.
- `tests/` contains Docker-free unit, configuration, handler and HTTP transport tests, plus `integration.test.js`, which needs an InfluxDB instance. `tests/support/` holds shared test code: InfluxDB setup and cleanup (`influx.js`), the stdio MCP client helper (`mcp.js`) and the console guard (`console-guard.js`, `console.js`).
- Keep assets and sample configurations near their consumers. Check README references to `claude_desktop_config.json` when wiring integrations.

## Build, Test, and Development Commands

- `npm install` — install dependencies. Node.js 22 or later is required (Node 20 is end-of-life).
- `npm start` — launch the server using the default stdio transport.
- `npm start -- --http [port]` — launch the Streamable HTTP transport.
- `npm start -- --stdio` — explicitly select the stdio transport.
- `INFLUXDB_TOKEN=your_token node src/index.js` — start the server directly with an InfluxDB token.
- `npm test` — run the suites that need neither Docker nor InfluxDB.
- `npm test -- -t "test name"` — run a single test by name (for example, `npm test -- -t "refuses to follow redirects"`).
- `npm test -- tests/<suite>.test.js` — run one suite.
- `scripts/test-influx.sh` — start a throwaway InfluxDB with Docker Compose (loopback only, random credentials), run the integration suite, and remove it.
- `npm run test:integration` — run `tests/integration.test.js` against the instance in `INFLUXDB_TEST_URL`, `INFLUXDB_TEST_ADMIN_TOKEN` and `INFLUXDB_TEST_ORG`; it is skipped when these are unset, and fails instead with `REQUIRE_INFLUX_TESTS=1`.
- Set `DEBUG=mcp:*` to enable detailed MCP protocol logging when debugging. This logs full messages, including query text and written data; do not enable it by default.

## Coding Style & Naming Conventions

- Use JavaScript with ECMAScript modules and top-level `import`/`export`. Source files use the `.js` extension.
- Use two-space indentation and trailing commas in multi-line literals.
- Use descriptive, responsibility-based file and export names (for example, `writeDataTool.js` and `queryHandler.js`).
- Use `camelCase` for variables and functions, `PascalCase` for classes, and lowercase kebab-case for CLI flags.
- Use Zod for runtime type validation.
- Prefer `async`/`await` over raw promise chains.
- Handle errors with `try`/`catch` blocks and structured error messages.
- Prefer named ES module imports.
- Reuse shared utilities such as `configureLogger` and `validateEnvironment` rather than duplicating setup logic.
- When adding CLI options, extend the Commander configuration near the top of `src/index.js`. HTTP transport settings belong in `src/config/http.js`.
- Interpolate user-supplied values into Flux only through `fluxString()` (`src/utils/flux.js`).
- Route InfluxDB calls through `influxRequest()` so request timeouts, response size limits and redirect refusal are applied. It resolves to the response body as text (`""` for 204 or no body); use `influxJson()` to parse JSON. Both honour `options.signal`.
- Handlers take the SDK `extra` argument and pass `extra?.signal` to `influxRequest`/`influxJson`, so a client disconnect or `notifications/cancelled` aborts the InfluxDB request. Do not log a cancelled request as an error.
- Pass any log line built from client or upstream text through `sanitizeForLog(value, maxLength = 64)` from `src/utils/loggerConfig.js`. Log lines that name orgs, buckets or queries use `logMcpDebug`.
- List orgs and buckets through `listAllPages()` (`src/utils/paginate.js`), not a single request: InfluxDB returns 20 items by default.
- Register tools with `registerTool` and conservative annotations; keep write and admin tools out of read-only mode.

## Testing Guidelines

- Jest is used for testing and is configured through `jest.config.js`; the npm scripts in `package.json` set its options. It runs native ESM with no transform; there is no TypeScript toolchain.
- Jest requires `NODE_OPTIONS=--experimental-vm-modules`.
- The integration suite uses a 60-second Jest timeout.
- Put handler checks against a mocked InfluxDB client in `tests/handlers.test.js`, which runs with `npm test`. Put end-to-end scenarios in `tests/integration.test.js`, which exercises the server only through MCP and uses the InfluxDB API for setup, cleanup and checking side effects.
- Name test files after the feature under test (for example, `handlers.test.js`).
- Keep test setup and teardown symmetrical. Name everything a test creates with `uniqueName()` from `tests/support/influx.js`, and delete only those resources.
- Tests must never use the Docker API, and must never stop, kill or remove containers, processes or data they did not create. Integration tests get InfluxDB from `INFLUXDB_TEST_*`; a loopback URL is enforced.
- A test must fail whenever the behavior it names is broken: no fallbacks to the InfluxDB API, no retries, and no conditional assertions.
- Run the server in tests with `withMcpClient()` from `tests/support/mcp.js`. It passes only `PATH` and the given variables, and stops the server afterwards.
- Check tool results with `toolText()`, which fails on `isError`, and resource reads with `resourceJson()`, which fails on an `error` key. Verify side effects through the InfluxDB API, by the ID a tool reports.
- Tests fail if they log to `console.error` or `console.warn`. Take expected messages with `takeConsoleCalls()` from `tests/support/console.js` and assert on them.
- Tests mock `src/config/env.js` and `src/utils/influxClient.js` using explicit export lists (the latter must include `influxJson`). Update these mocks when adding exports imported by handlers.
- Wait for asynchronous events with `waitForEvent()` from `tests/support/events.js`; it is bounded and fails with a message instead of hanging.
- Add lightweight mocks when new code cannot be exercised end-to-end.
- Before opening a PR, run `npm test` and `scripts/test-influx.sh` (or rely on CI for the integration suite) and verify that all tests pass.

## Environment Variables

- **Required:**
  - `INFLUXDB_TOKEN` — InfluxDB authentication token (or `INFLUXDB_TOKEN_FILE`, a path to a file containing it).
- **Optional:**
  - `INFLUXDB_URL` — `http(s)` InfluxDB URL without credentials, query or fragment; defaults to `http://localhost:8086`.
  - `INFLUXDB_ORG` — organization name used for queries.
  - `INFLUXDB_BUCKET` — default bucket used for write operations.
  - `INFLUXDB_READ_ONLY=true` — register only `query-data`.
  - `INFLUXDB_ENABLE_QUERY_RESOURCE=true` — register the `influxdb://query/...` resource (off by default).
  - `INFLUXDB_MAX_RESPONSE_BYTES` — largest InfluxDB response buffered; defaults to 10 MiB.
  - `DEBUG=mcp:*` — enables detailed MCP protocol logging, including full messages and data.
  - Boolean settings accept only `true` or `false`.
- **HTTP transport (`--http` only):**
  - `MCP_HTTP_HOST` — bind interface; defaults to `127.0.0.1`. Equivalent to `--host`.
  - `MCP_AUTH_TOKEN` — requires an `Authorization: Bearer` token of at least 32 characters (or `MCP_AUTH_TOKEN_FILE`). Mandatory for non-loopback interfaces unless unauthenticated access is explicitly enabled.
  - `MCP_ALLOWED_HOSTS` — comma-separated Host header allowlist, canonicalized at startup; entries with a scheme, credentials, path, query or fragment are rejected. Required for unauthenticated non-loopback servers.
  - `MCP_ALLOWED_ORIGINS` — comma-separated browser origins allowed; requests with any other `Origin` header are rejected. Listed origins get CORS headers (never `*` or credentials), and startup warns when no `MCP_AUTH_TOKEN` is set.
  - `MCP_HTTP_ALLOW_UNAUTHENTICATED=true` — explicitly opts out of the authentication requirement on non-loopback interfaces.
  - `MCP_HTTP_MAX_CONCURRENT` — maximum concurrent requests; defaults to 32.
  - `MCP_HTTP_BODY_LIMIT` — maximum HTTP request body size; defaults to `4mb`; zero is rejected.

## Security & Configuration Guidelines

- Never hard-code secrets. Read `INFLUXDB_TOKEN` and related organization and bucket settings from environment variables.
- Use local `.env` files when appropriate, but never commit them.
- Preserve the HTTP transport's secure defaults:
  - Bind to `127.0.0.1` by default.
  - Validate the Host and Origin headers.
  - Refuse non-loopback interfaces unless `MCP_AUTH_TOKEN` is configured, or `MCP_HTTP_ALLOW_UNAUTHENTICATED=true` is explicitly set together with `MCP_ALLOWED_HOSTS`.
  - Never log tool arguments, request bodies or headers in the access log.
- Anyone who can reach the HTTP endpoint can act with the server's InfluxDB token. Treat changes to HTTP exposure and authentication as security-sensitive.
- Never enable `DEBUG=mcp:*` by default because it logs full MCP messages, including query text and written data.

## Commit & Pull Request Guidelines

- Follow the existing concise, imperative commit-message style (for example, `Add Streamable HTTP transport option using Express`).
- Group related changes together. Avoid mixing refactors with functional changes unless necessary.
- PR descriptions should:
  - Explain the motivation for the change.
  - Summarize the key modifications.
  - Include testing evidence, such as `npm test` results and manual HTTP checks.
  - Include reproduction steps or screenshots when changes affect transport modes or configuration.

## Troubleshooting

- The integration suite needs `INFLUXDB_TEST_*` set; `scripts/test-influx.sh` sets them.
- Port conflicts may occur if another service is using port `8086`; use `INFLUXDB_TEST_PORT=<port> scripts/test-influx.sh`.
- Direct API testing can help bypass MCP client connection issues during debugging.
- After an interrupted `scripts/test-influx.sh` run, remove only its project with `docker compose -p influxdb-mcp-test down --volumes`.
- Consult `TESTS.md` for detailed testing and troubleshooting guidance.

## Guardrails

- Never commit secrets, credentials, tokens, or private keys.
- Validate untrusted input at appropriate boundaries.
- Use parameterized queries and safe APIs for external input.
- Avoid logging sensitive information.
- Follow least-privilege principles.
- Do not disable security controls to bypass errors.
- Test code and npm dependencies must not use the Docker API, and tests must never kill or remove resources they did not create.
- Pin CI actions to commit SHAs and container images to digests; do not add scheduled workflows.
- Dependabot (`.github/dependabot.yml`, weekly, 7-day cooldown) maintains the pins for npm, GitHub Actions (SHA pins with version comments), the Dockerfile base image and `docker-compose.test.yml`. Two pins are bumped by hand, keeping a 7-day cooldown: the `influxdb` service image digest in `.github/workflows/integration-tests.yml` (together with `docker-compose.test.yml`) and the Trivy `version` input in `.github/workflows/container.yml`. Its pin lives only in that file.
- `.dockerignore` is an allowlist (`package.json`, `package-lock.json`, `src/`); allow-list any new file the image needs.
- Every CI job has `timeout-minutes`. Pull requests cancel superseded runs; every push to main runs.
