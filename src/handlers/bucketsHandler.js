import { listAllPages } from "../utils/paginate.js";
import { DEFAULT_TIMEOUT_MS } from "../utils/influxClient.js";
import { logMcpDebug, sanitizeForLog } from "../utils/loggerConfig.js";

// Resource: List Buckets
export async function listBuckets(uri, extra) {
  try {
    const { items, truncated } = await listAllPages("/api/v2/buckets", "buckets", {
      signal: extra?.signal,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
    logMcpDebug(`Found ${items.length} buckets${truncated ? " (truncated at the page cap)" : ""}`);

    // The truncated flag is only present when the page cap cut the list short
    const text = JSON.stringify(truncated ? { buckets: items, truncated } : { buckets: items });

    return {
      contents: [{
        uri: uri.href,
        text,
      }],
    };
  } catch (error) {
    if (!extra?.signal?.aborted) {
      console.error("Error in list buckets resource:", sanitizeForLog(error.message, 500));
    }

    return {
      contents: [{
        uri: uri.href,
        text: JSON.stringify({
          error: `Error retrieving buckets: ${error.message}`,
        }),
      }],
    };
  }
}
