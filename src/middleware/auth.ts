import { Request, Response, NextFunction } from "express"
import { ApiError } from "../utils/apiError.js"

/**
 * Authentication middleware.
 *
 * Expects an `x-user-id`, `x-user-name`, and `x-user-email` header set by an
 * upstream gateway / auth proxy, **or** a Bearer token that your own
 * `verifyToken` implementation resolves.
 *
 * Swap `extractUserFromHeaders` for JWT / OAuth / Passport as needed —
 * the rest of the codebase only depends on `req.user`.
 */
export function authenticate(req: Request, _res: Response, next: NextFunction) {
  try {
    const expectedInternalSecret = process.env.INTERNAL_API_SECRET
    if (expectedInternalSecret) {
      const provided = req.headers["x-internal-api-secret"] as string | undefined
      if (!provided || provided !== expectedInternalSecret) {
        throw ApiError.unauthorized("Invalid internal API secret")
      }
    }

    const userId = req.headers["x-user-id"] as string | undefined
    const userName = req.headers["x-user-name"] as string | undefined
    const userEmail = req.headers["x-user-email"] as string | undefined

    if (!userId || !userEmail) {
      throw ApiError.unauthorized("Missing authentication headers")
    }

    req.user = {
      id: userId,
      name: userName ?? "Unknown",
      email: userEmail,
      image: (req.headers["x-user-image"] as string) ?? null,
    }

    next()
  } catch (err) {
    next(err)
  }
}
