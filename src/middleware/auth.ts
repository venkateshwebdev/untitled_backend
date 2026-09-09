import { Request, Response, NextFunction } from "express"
import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import { ApiError } from "../utils/apiError.js"

export function allowInsecureDevAuth(): boolean {
  return process.env.NODE_ENV !== "production" && process.env.ALLOW_INSECURE_DEV_AUTH === "true"
}

function nonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

export function verifySocketToken(token: unknown, secret: string, now = Date.now()): {
  userId: string; userEmail?: string; userName?: string
} | null {
  if (!secret || typeof token !== "string" || token.length > 16384) return null
  const parts = token.split(".")
  if (parts.length !== 2) return null
  const [payload, signature] = parts
  if (!/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return null
  const expected = createHmac("sha256", secret).update(payload).digest("base64url")
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null
  try {
    const decoded = Buffer.from(payload, "base64url")
    if (decoded.toString("base64url") !== payload) return null
    const parsed = JSON.parse(decoded.toString("utf8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    if (!nonemptyString(parsed.userId) || !Number.isSafeInteger(parsed.exp) || parsed.exp <= now) return null
    if (parsed.userEmail !== undefined && !nonemptyString(parsed.userEmail)) return null
    if (parsed.userName !== undefined && typeof parsed.userName !== "string") return null
    return { userId: parsed.userId, userEmail: parsed.userEmail, userName: parsed.userName }
  } catch {
    return null
  }
}

/**
 * Authentication middleware.
 *
 * Trusts identity headers only across the shared-secret Next proxy boundary.
 * Raw identities require an explicit nonproduction development opt-in.
 */
export function authenticate(req: Request, _res: Response, next: NextFunction) {
  try {
    const expectedInternalSecret = process.env.INTERNAL_API_SECRET
    if (expectedInternalSecret) {
      const provided = req.headers["x-internal-api-secret"]
      // Hash both inputs to fixed-length buffers before the constant-time comparison.
      if (typeof provided !== "string" || !timingSafeEqual(
        createHash("sha256").update(provided).digest(),
        createHash("sha256").update(expectedInternalSecret).digest(),
      )) {
        throw ApiError.unauthorized("Invalid internal API secret")
      }
    } else if (!allowInsecureDevAuth()) {
      throw ApiError.unauthorized("Internal authentication is not configured")
    }

    const userId = req.headers["x-user-id"]
    const userName = req.headers["x-user-name"]
    const userEmail = req.headers["x-user-email"]
    const userImage = req.headers["x-user-image"]

    if (!nonemptyString(userId) || !nonemptyString(userEmail) ||
        (userName !== undefined && typeof userName !== "string") ||
        (userImage !== undefined && typeof userImage !== "string")) {
      throw ApiError.unauthorized("Missing or invalid authentication headers")
    }

    req.user = {
      id: userId,
      name: userName ?? "Unknown",
      email: userEmail,
      image: userImage ?? null,
    }

    next()
  } catch (err) {
    next(err)
  }
}
