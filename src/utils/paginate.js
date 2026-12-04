import { influxJson } from "./influxClient.js";

export const PAGE_SIZE = 100;
// Upper bound on pages per listing, so a server that never returns a short
// page cannot keep us looping (10,000 items at the default page size)
export const MAX_PAGES = 100;

// Fetch every item of an InfluxDB list endpoint (`key` is the array property
// of the response, e.g. "buckets") with limit/offset paging until a short
// page. Every page gets its own timeout and the caller's signal. When the page
// cap is reached with the last page still full, there may be more items and
// the result says so with truncated: true.
export async function listAllPages(endpoint, key, { signal, timeoutMs }) {
  const items = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await influxJson(`${endpoint}?limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`, { signal }, timeoutMs);
    const batch = Array.isArray(data?.[key]) ? data[key] : [];
    items.push(...batch);
    // Anything but a full page ends the listing, so a server that ignores
    // limit costs one request, not MAX_PAGES
    if (batch.length !== PAGE_SIZE) return { items, truncated: false };
  }
  return { items, truncated: true };
}
