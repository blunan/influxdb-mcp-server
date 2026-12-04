import { influxJson } from "./influxClient.js";
import { MAX_RESPONSE_BYTES } from "../config/env.js";

export const PAGE_SIZE = 100;
// Upper bound on pages per listing, so a server that never returns a short
// page cannot keep us looping (10,000 items at the default page size)
export const MAX_PAGES = 100;

// Fetch every item of an InfluxDB list endpoint (`key` is the array property
// of the response, e.g. "buckets") with limit/offset paging until a page that is
// not exactly full. The whole listing is bounded, not just each page: timeoutMs
// is one budget shared by every request including the probe (each request gets
// what is left), and the serialized items kept may not exceed
// MAX_RESPONSE_BYTES, so a listing costs about what one large response would.
// When the page cap is reached with the last page still full, there may be more
// items and the result says so with truncated: true, decided by one probe
// request past the last page.
//
// Limitation: InfluxDB applies a token's permissions after limit and offset,
// so with a token that cannot read every bucket or org, a page can come back
// empty (or short) while later pages still hold readable items, and no stop
// rule can be complete. A complete listing needs a token that can read every
// bucket or org listed. Offset paging is also not a snapshot: a bucket or org
// created or deleted mid-listing can shift items across a page boundary, so one
// may be skipped or repeated.
export async function listAllPages(endpoint, key, { signal, timeoutMs }) {
  // performance.now() is monotonic, so clock steps cannot stretch or cut the budget
  const deadline = performance.now() + timeoutMs;
  const request = async (path) => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error(`InfluxDB listing timed out after ${timeoutMs}ms`);
    try {
      return await influxJson(path, { signal }, Math.ceil(remaining));
    } catch (error) {
      // The request's own timeout is the remaining budget, so its TimeoutError means the
      // listing budget ran out; report that budget. Any other failure (a 401, an oversized
      // response, a cancellation) is the real cause and passes through unchanged
      if (error?.name === "TimeoutError") {
        throw new Error(`InfluxDB listing timed out after ${timeoutMs}ms`, { cause: error });
      }
      throw error;
    }
  };

  let items = [];
  let bytes = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await request(`${endpoint}?limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`);
    const batch = Array.isArray(data?.[key]) ? data[key] : [];
    bytes += Buffer.byteLength(JSON.stringify(batch));
    if (bytes > MAX_RESPONSE_BYTES) throw new Error(`InfluxDB listing exceeded ${MAX_RESPONSE_BYTES} bytes`);
    // concat, not push(...batch): a huge batch would overflow the argument limit
    items = page === 0 ? batch : items.concat(batch);
    // Anything but a full page ends the listing, so a server that ignores
    // limit costs one request, not MAX_PAGES
    if (batch.length !== PAGE_SIZE) return { items, truncated: false };
  }

  // MAX_PAGES full pages: one probe past them tells whether items were left out
  const probe = await request(`${endpoint}?limit=1&offset=${MAX_PAGES * PAGE_SIZE}`);
  return { items, truncated: Array.isArray(probe?.[key]) && probe[key].length > 0 };
}
