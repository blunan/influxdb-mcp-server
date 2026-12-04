import { INFLUXDB_TOKEN, INFLUXDB_URL, MAX_RESPONSE_BYTES } from "../config/env.js";
import { logMcpDebug, sanitizeForLog } from "./loggerConfig.js";

export const DEFAULT_TIMEOUT_MS = 10000;
export const WRITE_TIMEOUT_MS = 30000;
export const QUERY_TIMEOUT_MS = 60000;
// InfluxDB error bodies are short; cap what is echoed back to clients
export const MAX_ERROR_BODY_BYTES = 2048;

class ResponseTooLargeError extends Error {
  constructor(maxBytes) {
    super(`InfluxDB response exceeded ${maxBytes} bytes`);
    this.name = "ResponseTooLargeError";
  }
}

// Lets callers tell a timeout from other failures without matching on the message
class TimeoutError extends Error {
  constructor(timeoutMs) {
    super(`InfluxDB API request timed out after ${timeoutMs}ms`);
    this.name = "TimeoutError";
  }
}

// Read a response body as UTF-8 text without buffering more than maxBytes.
// Oversized bodies throw, or with truncate are cut off and marked.
async function readLimitedText(response, maxBytes, { truncate = false } = {}) {
  const declared = Number(response.headers.get("content-length"));
  if (!truncate && Number.isFinite(declared) && declared > maxBytes) {
    throw new ResponseTooLargeError(maxBytes);
  }
  if (!response.body) return "";

  // Collect the chunks and decode once: no per-chunk strings, and a multi-byte
  // character split across chunks needs no streaming decoder state
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    if (total + chunk.length > maxBytes) {
      if (!truncate) throw new ResponseTooLargeError(maxBytes);
      chunks.push(chunk.subarray(0, maxBytes - total));
      return `${new TextDecoder().decode(Buffer.concat(chunks))} [truncated]`;
    }
    total += chunk.length;
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks, total));
}

// Describe a failure to reach InfluxDB without exposing its URL to clients
function describeFetchError(error) {
  if (error.type === "no-redirect" || /redirect/i.test(error.cause?.message || "")) {
    return new Error("InfluxDB answered with a redirect, which is not followed; check INFLUXDB_URL");
  }
  const code = error.code || error.cause?.code;
  return new Error(`Could not reach InfluxDB${code ? ` (${code})` : ""}`);
}

// Helper for InfluxDB API requests, using the built-in fetch. Resolves to the
// response body as text ("" when there is none, as for a 204). The timeout
// covers the whole exchange, including reading the body, not just the arrival
// of response headers. Response bodies are capped at MAX_RESPONSE_BYTES.
// Aborting options.signal (the MCP request's signal, which fires when the
// client disconnects or cancels) abandons the request at InfluxDB too.
export async function influxRequest(endpoint, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (typeof endpoint !== "string" || !endpoint.startsWith("/")) {
    throw new Error("InfluxDB API endpoint must start with '/'");
  }
  const url = `${INFLUXDB_URL}${endpoint}`;
  const method = options.method || "GET";
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  // Combine instead of replacing, so the caller's signal is never lost
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;

  const timeoutError = () => new TimeoutError(timeoutMs);
  const cancelled = () => !timedOut && options.signal?.aborted === true;
  // The error for an abort we caused or were asked for; undefined for other failures
  const abortError = () => {
    if (timedOut) return timeoutError();
    if (cancelled()) return new Error("InfluxDB request cancelled");
    return undefined;
  };

  // fetch may not error a pending request or a body stream when it is aborted,
  // so settle on the signal ourselves: the timeout must bound the request
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {}); // the race only observes it while a request is pending
  const untilAborted = (promise) => Promise.race([promise, aborted]);

  // Failures while reading the body abort the request, which drops the
  // connection when the body is abandoned (e.g. because it is too large)
  const readBody = async (read) => {
    try {
      return await untilAborted(read());
    } catch (error) {
      controller.abort();
      throw abortError() ?? error;
    }
  };

  logMcpDebug(`Making ${method} request to: ${sanitizeForLog(url, 300)}`);

  try {
    let response;
    try {
      response = await untilAborted(
        fetch(url, {
          ...options,
          headers: {
            Authorization: `Token ${INFLUXDB_TOKEN}`,
            "Content-Type": "application/json",
            ...options.headers,
          },
          // Never forward the token to wherever a redirect points
          redirect: "error",
          signal,
        }),
      );
    } catch (error) {
      // A client that went away is not an error worth logging
      if (!cancelled()) {
        console.error(`Error in influxRequest ${method} ${sanitizeForLog(url.split("?")[0], 300)}:`, sanitizeForLog(error.message, 500));
      }
      throw abortError() ?? describeFetchError(error);
    }

    logMcpDebug(`Response status: ${response.status}`);

    if (!response.ok) {
      const errorText = await readBody(() => readLimitedText(response, MAX_ERROR_BODY_BYTES, { truncate: true }));
      throw new Error(`InfluxDB API Error (${response.status}): ${errorText}`);
    }
    if (response.status === 204 || !response.body) return "";
    return await readBody(() => readLimitedText(response, MAX_RESPONSE_BYTES));
  } finally {
    clearTimeout(timeoutId);
    signal.removeEventListener("abort", onAbort);
  }
}

// influxRequest for endpoints that answer with JSON
export async function influxJson(endpoint, options, timeoutMs) {
  return JSON.parse(await influxRequest(endpoint, options, timeoutMs));
}
