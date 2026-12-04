import { influxJson } from "../utils/influxClient.js";

// Tool: Create Organization
export async function createOrg({ name, description }, extra) {
  try {
    const orgData = {
      name,
      description,
    };

    const org = await influxJson("/api/v2/orgs", {
      method: "POST",
      body: JSON.stringify(orgData),
      signal: extra?.signal,
    });


    return {
      content: [{
        type: "text",
        text:
          `Organization created successfully:\nID: ${org.id}\nName: ${org.name}\nDescription: ${org.description || "N/A"
          }`,
      }],
    };
  } catch (error) {
    return {
      content: [{
        type: "text",
        text: `Error creating organization: ${error.message}`,
      }],
      isError: true,
    };
  }
}
