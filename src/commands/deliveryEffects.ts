import { getIO } from "../config/socket.js"
import type { Delivery } from "./delivery.js"

/** Sockets are invalidation hints. A transport failure after commit must not
 * turn an accepted command into an ambiguous HTTP failure. */
export function publishDeliveryResult(result: { replayed: boolean; delivery: Delivery & { _id: string } }) {
  if (result.replayed) return
  try {
    getIO().to(`project:${result.delivery.projectId}`).emit("deliverable-updated", result.delivery)
  } catch {
    console.warn("[delivery] Realtime hint unavailable; clients must refresh accepted state")
  }
}
