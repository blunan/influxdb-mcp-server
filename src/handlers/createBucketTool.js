import { influxJson } from "../utils/influxClient.js";
import { logMcpDebug, sanitizeForLog } from "../utils/loggerConfig.js";

// Tool: Create Bucket
export async function createBucket({ name, orgID, retentionPeriodSeconds }, extra) {
  logMcpDebug(`Creating bucket: ${sanitizeForLog(name, 255)}, orgID: ${sanitizeForLog(orgID)}`);

  try {
    const bucketData = {
      name,
      orgID,
      retentionRules: retentionPeriodSeconds
        ? [
          { type: "expire", everySeconds: retentionPeriodSeconds },
        ]
        : undefined,
    };

    const bucketResponse = await influxJson("/api/v2/buckets", {
      method: "POST",
      body: JSON.stringify(bucketData),
      signal: extra?.signal,
    });

    return {
      content: [{
        type: "text",
        text:
          `Bucket created successfully:\nID: ${bucketResponse.id}\nName: ${bucketResponse.name}\nOrganization ID: ${bucketResponse.orgID}`,
      }],
    };
  } catch (error) {
    if (!extra?.signal?.aborted) {
      console.error(`Create-bucket tool error: ${sanitizeForLog(error.message, 500)}`);
    }
    return {
      content: [{
        type: "text",
        text: `Error creating bucket: ${error.message}`,
      }],
      isError: true,
    };
  }
}
