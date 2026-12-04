import { influxJson } from "../utils/influxClient.js";
import { logMcpDebug, sanitizeForLog } from "../utils/loggerConfig.js";

// Resource: List Buckets
export async function listBuckets(uri, extra) {
  try {
    const data = await influxJson("/api/v2/buckets", { signal: extra?.signal }, 5000);
    logMcpDebug(`Found ${data.buckets?.length || 0} buckets`);

    // Return an empty list when there are none, otherwise the API response
    const text = !data.buckets || data.buckets.length === 0
      ? JSON.stringify({ buckets: [] })
      : JSON.stringify(data);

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
