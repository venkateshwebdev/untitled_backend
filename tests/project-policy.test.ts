import assert from "node:assert/strict"
import { test } from "node:test"
import { assertInvitableRole, getProjectReadOnlyReason, validateAccessExpiry, validateSeatLimit } from "../src/utils/projectPolicy.js"
import { assertDeliveryTransition } from "../src/utils/deliveryPolicy.js"

test("capacity includes the owner and cannot fall below occupied seats", () => {
  for (const value of [0, -1, 101, 1.5, "3", null, undefined, NaN]) assert.throws(() => validateSeatLimit(value))
  assert.equal(validateSeatLimit(3, 3), 3)
  assert.throws(() => validateSeatLimit(2, 3))
})

test("expiry is explicit, normalized and strictly future", () => {
  const now = Date.parse("2026-09-09T00:00:00Z")
  assert.equal(validateAccessExpiry("2026-10-01T12:00:00+05:30", now), "2026-10-01T06:30:00.000Z")
  for (const value of [null, "", "invalid", 123, "2026-09-09T00:00:00Z"]) assert.throws(() => validateAccessExpiry(value, now))
  assert.equal(getProjectReadOnlyReason({ status: "active" }, now), null)
  assert.ok(getProjectReadOnlyReason({ status: "active", accessExpiresAt: "invalid" }, now))
  assert.ok(getProjectReadOnlyReason({ status: "on_hold" }, now))
})

test("invites cannot grant ownership or arbitrary roles", () => {
  for (const role of ["admin", "member", "viewer", "client"]) assert.doesNotThrow(() => assertInvitableRole(role))
  for (const role of ["owner", "root", { $ne: null }, null]) assert.throws(() => assertInvitableRole(role))
})

test("delivery review separates submission from approval", () => {
  const planned = { status: "planned" as const, createdBy: "freelancer" }
  assert.doesNotThrow(() => assertDeliveryTransition(planned, "submitted", "freelancer", "member", ""))
  assert.throws(() => assertDeliveryTransition(planned, "submitted", "owner", "owner", ""))
  const submitted = { ...planned, status: "submitted" as const, submittedBy: "freelancer" }
  assert.doesNotThrow(() => assertDeliveryTransition(submitted, "approved", "client", "client", ""))
  assert.throws(() => assertDeliveryTransition(submitted, "approved", "freelancer", "owner", ""))
  assert.throws(() => assertDeliveryTransition(submitted, "approved", "other", "member", ""))
  assert.throws(() => assertDeliveryTransition(submitted, "changes_requested", "client", "client", "   "))
  assert.doesNotThrow(() => assertDeliveryTransition(submitted, "changes_requested", "client", "client", "Please include mobile layouts"))
  assert.throws(() => assertDeliveryTransition({ ...submitted, status: "approved" }, "submitted", "freelancer", "member", ""))
})