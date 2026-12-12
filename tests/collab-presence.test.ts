import assert from "node:assert/strict"
import { test } from "node:test"
import * as decoding from "lib0/decoding"
import * as encoding from "lib0/encoding"
import { authenticatedAwareness } from "../src/collab/awareness.js"
function packet(clientId: number, state: unknown) {
  const out = encoding.createEncoder()
  encoding.writeVarUint(out, 1); encoding.writeVarUint(out, clientId); encoding.writeVarUint(out, 4); encoding.writeVarString(out, JSON.stringify(state))
  return encoding.toUint8Array(out)
}
test("cursor attribution comes from authenticated identity while native relative selections are preserved", () => {
  const cursor = { anchor: { type: null, tname: "document-store", item: { client: 7, clock: 3 }, assoc: 0 } }
  const result = authenticatedAwareness(packet(7, { cursor, user: { id: "victim", name: "Fake name", color: "#2563eb" }, presence: { pointer: { x: 30, y: 40 } } }), 7, { id: "ana", name: "Ana Editor" })!
  const input = decoding.createDecoder(result)
  assert.equal(decoding.readVarUint(input), 1); assert.equal(decoding.readVarUint(input), 7); assert.equal(decoding.readVarUint(input), 4)
  const state = JSON.parse(decoding.readVarString(input))
  assert.deepEqual(state.user, { id: "ana", userId: "ana", name: "Ana Editor", color: "#2563eb" })
  assert.deepEqual(state.cursor, cursor)
  assert.deepEqual(state.presence.pointer, { x: 30, y: 40 })
})
test("malformed presence and another tab's cursor are refused; own disconnects are retained", () => {
  assert.equal(authenticatedAwareness(packet(8, null), 7, { id: "ana", name: "Ana" }), null)
  assert.equal(authenticatedAwareness(new Uint8Array([255]), 7, { id: "ana", name: "Ana" }), null)
  assert.equal(authenticatedAwareness(packet(7, []), 7, { id: "ana", name: "Ana" }), null)
  assert.ok(authenticatedAwareness(packet(7, null), 7, { id: "ana", name: "Ana" }))
})
