import { listAllPages } from "../utils/paginate.js";
import { DEFAULT_TIMEOUT_MS } from "../utils/influxClient.js";
import { logMcpDebug, sanitizeForLog } from "../utils/loggerConfig.js";

// Resource: List Organizations
export async function listOrganizations(uri, extra) {
  try {
    const { items, truncated } = await listAllPages("/api/v2/orgs", "orgs", {
      signal: extra?.signal,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
    logMcpDebug(`Found ${items.length} organizations${truncated ? " (truncated at the page cap)" : ""}`);

    // The truncated flag is only present when the page cap cut the list short
    const text = JSON.stringify(truncated ? { orgs: items, truncated } : { orgs: items });

    return {
      contents: [{
        uri: uri.href,
        text,
      }],
    };
  } catch (error) {
    if (!extra?.signal?.aborted) {
      console.error("Error in list organizations resource:", sanitizeForLog(error.message, 500));
    }

    return {
      contents: [{
        uri: uri.href,
        text: JSON.stringify({
          error: `Error retrieving organizations: ${error.message}`,
        }),
      }],
    };
  }
}
