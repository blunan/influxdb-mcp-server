import { influxJson } from "../utils/influxClient.js";
import { logMcpDebug, sanitizeForLog } from "../utils/loggerConfig.js";

// Resource: List Organizations
export async function listOrganizations(uri, extra) {
  try {
    const data = await influxJson("/api/v2/orgs", { signal: extra?.signal }, 5000);
    logMcpDebug(`Found ${data.orgs?.length || 0} organizations`);

    // Return an empty list when there are none, otherwise the API response
    const text = !data.orgs || data.orgs.length === 0
      ? JSON.stringify({ orgs: [] })
      : JSON.stringify(data);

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
