import { once } from "node:events";

// Wait for an event, failing the test with a clear message if it does not
// arrive in time. Start waiting before triggering the event, so it cannot be missed.
export async function waitForEvent(emitter, name, description, timeoutMs = 5000) {
  try {
    await once(emitter, name, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error.name === "AbortError" || error.name === "TimeoutError") {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`);
    }
    throw error;
  }
}
