import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { afterEach, test } from "node:test"
import type { Request, Response } from "express"
import { authenticate, allowInsecureDevAuth, verifySocketToken } from "../src/middleware/auth.js"
import { ApiError } from "../src/utils/apiError.js"

const originalEnv = { ...process.env }
afterEach(() => {
  for (const key of ["NODE_ENV", "INTERNAL_API_SECRET", "ALLOW_INSECURE_DEV_AUTH"]) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
})

function authenticateHeaders(headers: Request["headers"]) {
  const req = { headers } as Request
  let error: unknown
  let calls = 0
  authenticate(req, {} as Response, (err) => { error = err; calls++ })
  assert.equal(calls, 1)
  return { req, error }
}

const identity = { "x-user-id": "user-1", "x-user-email": "user@example.test" }
const secret = "test-proxy-secret"
function signed(payload: unknown) {
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${data}.${createHmac("sha256", secret).update(data).digest("base64url")}`
}

test("proxy authentication accepts the shared secret and validated identity", () => {
  process.env.INTERNAL_API_SECRET = secret
  const { req, error } = authenticateHeaders({ ...identity, "x-internal-api-secret": secret })
  assert.equal(error, undefined)
  assert.deepEqual(req.user, { id: "user-1", email: "user@example.test", name: "Unknown", image: null })
})

test("proxy authentication rejects missing, wrong, and duplicate secrets", () => {
  process.env.INTERNAL_API_SECRET = secret
  for (const provided of [undefined, "", "wrong", `${secret}extra`, [secret, secret]]) {
    const { req, error } = authenticateHeaders({ ...identity, "x-internal-api-secret": provided })
    assert.ok(error instanceof ApiError && error.statusCode === 401)
    assert.equal(req.user, undefined)
  }
})

test("missing secret fails closed unless explicitly opted into insecure nonproduction auth", () => {
  delete process.env.INTERNAL_API_SECRET
  for (const environment of ["production", "development", "test", undefined]) {
    if (environment === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = environment
    for (const optIn of [undefined, "false", "1", "TRUE", "true"]) {
      if (optIn === undefined) delete process.env.ALLOW_INSECURE_DEV_AUTH
      else process.env.ALLOW_INSECURE_DEV_AUTH = optIn
      const allowed = environment !== "production" && optIn === "true"
      assert.equal(allowInsecureDevAuth(), allowed)
      assert.equal(authenticateHeaders(identity).error === undefined, allowed)
    }
  }
})

test("configured secret cannot be bypassed by the development opt-in", () => {
  process.env.INTERNAL_API_SECRET = secret
  process.env.NODE_ENV = "development"
  process.env.ALLOW_INSECURE_DEV_AUTH = "true"
  assert.ok(authenticateHeaders(identity).error instanceof ApiError)
})

test("identity headers must be scalar strings, and required values nonblank", () => {
  process.env.INTERNAL_API_SECRET = secret
  const headers = { ...identity, "x-internal-api-secret": secret }
  for (const key of ["x-user-id", "x-user-email", "x-user-name", "x-user-image"]) {
    assert.ok(authenticateHeaders({ ...headers, [key]: ["a", "b"] }).error instanceof ApiError)
  }
  for (const key of ["x-user-id", "x-user-email"]) {
    for (const value of [undefined, "", "   "]) {
      assert.ok(authenticateHeaders({ ...headers, [key]: value }).error instanceof ApiError)
    }
  }
})

test("socket signature accepts a valid millisecond-expiry token", () => {
  const identity = { userId: "u", userName: "User", userEmail: "u@example.test" }
  assert.deepEqual(verifySocketToken(signed({ ...identity, exp: 1001 }), secret, 1000), identity)
})

test("socket token rejects malformed, extra segments, and invalid signatures without throwing", () => {
  const token = signed({ userId: "u", exp: 1001 })
  for (const candidate of [undefined, null, {}, [], 12, "", ".", `${token}.extra`, `${token}.`,
    `${token}x`, token.replace(/.$/, "!"), "x".repeat(16385)]) {
    assert.equal(verifySocketToken(candidate, secret, 1000), null)
  }
  assert.equal(verifySocketToken(token, "wrong", 1000), null)
  assert.equal(verifySocketToken(token, "", 1000), null)
})

test("signed socket claims require a nonblank string user ID and strictly typed expiry", () => {
  for (const userId of [undefined, null, "", " ", 1, {}, []]) {
    assert.equal(verifySocketToken(signed({ userId, exp: 1001 }), secret, 1000), null)
  }
  for (const exp of [undefined, null, "1001", true, {}, [], 999, 1000, 1000.5, 1e100]) {
    assert.equal(verifySocketToken(signed({ userId: "u", exp }), secret, 1000), null)
  }
  for (const payload of [null, [], "u", 123]) {
    assert.equal(verifySocketToken(signed(payload), secret, 1000), null)
  }
})

test("signed optional socket identity claims must have the expected types", () => {
  for (const userEmail of [null, 1, {}, [], "", " "]) {
    assert.equal(verifySocketToken(signed({ userId: "u", exp: 1001, userEmail }), secret, 1000), null)
  }
  for (const userName of [null, 1, {}, []]) {
    assert.equal(verifySocketToken(signed({ userId: "u", exp: 1001, userName }), secret, 1000), null)
  }
})