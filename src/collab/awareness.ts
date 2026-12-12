import * as decoding from "lib0/decoding"
import * as encoding from "lib0/encoding"

/** A tab may announce only its registered Yjs client, under its authenticated name. */
export function authenticatedAwareness(update: Uint8Array, clientId: number, user: { id: string; name: string }): Uint8Array | null {
  try {
    const input = decoding.createDecoder(update)
    if (decoding.readVarUint(input) !== 1) return null
    const id = decoding.readVarUint(input)
    const clock = decoding.readVarUint(input)
    const raw: unknown = JSON.parse(decoding.readVarString(input))
    if (id !== clientId || decoding.hasContent(input) || (raw !== null && (typeof raw !== "object" || Array.isArray(raw)))) return null
    let state = raw as Record<string, unknown> | null
    if (state) {
      const announced = state.user as Record<string, unknown> | null
      const color = announced && typeof announced.color === "string" && /^#[0-9a-f]{6}$/i.test(announced.color) ? announced.color : "#4f46e5"
      state = { ...state, user: { id: user.id, userId: user.id, name: user.name.slice(0, 80), color } }
    }
    const output = encoding.createEncoder()
    encoding.writeVarUint(output, 1); encoding.writeVarUint(output, id); encoding.writeVarUint(output, clock)
    encoding.writeVarString(output, JSON.stringify(state))
    return encoding.toUint8Array(output)
  } catch { return null }
}
