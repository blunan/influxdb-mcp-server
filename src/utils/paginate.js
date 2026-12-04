import { influxJson } from "./influxClient.js";

export const PAGE_SIZE = 100;
// Upper bound on pages per listing, so a server that never returns a short
// page cannot keep us looping (10,000 items at the default page size)
export const MAX_PAGES = 100;

// Fetch every item of an InfluxDB list endpoint (`key` is the array property
// of the response, e.g. "buckets") with limit/offset paging until a page that is
// not exactly full. Every page gets its own timeout and the caller's signal. When the page
// cap is reached with the last page still full, there may be more items and
// the result says so with truncated: true, decided by one probe request past
// the last page.
//
// Limitation: InfluxDB applies a token's permissions after limit and offset,
// so with a token that cannot read every bucket or org, a page can come back
// empty (or short) while later pages still hold readable items, and no stop
// rule can be complete. A complete listing needs a token that can read every
// bucket or org listed. Offset paging is also not a snapshot: a bucket or org
// created or deleted mid-listing can shift items across a page boundary, so one
// may be skipped or repeated.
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

  // MAX_PAGES full pages: one probe past them tells whether items were left out
  const probe = await influxJson(`${endpoint}?limit=1&offset=${MAX_PAGES * PAGE_SIZE}`, { signal }, timeoutMs);
  return { items, truncated: Array.isArray(probe?.[key]) && probe[key].length > 0 };
}
