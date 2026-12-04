import { influxRequest, WRITE_TIMEOUT_MS } from "../utils/influxClient.js";
import { DEFAULT_ORG, DEFAULT_BUCKET } from "../config/env.js";
import { logMcpDebug, sanitizeForLog } from "../utils/loggerConfig.js";

// Tool: Write Data
export async function writeData({ org: orgParam, bucket: bucketParam, data, precision }, extra) {
  const org = orgParam || DEFAULT_ORG;
  const bucket = bucketParam || DEFAULT_BUCKET;

  if (!org) {
    return {
      content: [{ type: "text", text: "Error: org is required. Provide it as a parameter or set INFLUXDB_ORG environment variable." }],
      isError: true,
    };
  }
  if (!bucket) {
    return {
      content: [{ type: "text", text: "Error: bucket is required. Provide it as a parameter or set INFLUXDB_BUCKET environment variable." }],
      isError: true,
    };
  }

  logMcpDebug(`Writing to org: ${sanitizeForLog(org, 255)}, bucket: ${sanitizeForLog(bucket, 255)}, data length: ${data.length}`);

  try {
    const params = new URLSearchParams({ org, bucket });
    if (precision) {
      params.set("precision", precision);
    }

    await influxRequest(
      `/api/v2/write?${params}`,
      {
        method: "POST",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: data,
        signal: extra?.signal,
      },
      WRITE_TIMEOUT_MS,
    );

    return {
      content: [{
        type: "text",
        text: "Data written successfully",
      }],
    };
  } catch (error) {
    if (extra?.signal?.aborted) {
      // Not an error, but the points may already have been written; visible with DEBUG=mcp:*
      logMcpDebug(`Write-data cancelled by the client: ${sanitizeForLog(error.message, 500)}`);
    } else {
      console.error(`Write-data tool error: ${sanitizeForLog(error.message, 500)}`);
    }
    return {
      content: [{
        type: "text",
        text: `Error writing data: ${error.message}`,
      }],
      isError: true,
    };
  }
}
