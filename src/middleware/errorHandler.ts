import { Request, Response, NextFunction } from "express"
import { ApiError } from "../utils/apiError.js"
import { env } from "../config/env.js"

export function errorHandler(
  err: Error,
  _req: Request,
  res: Response,
  _next: NextFunction,
) {
  if (err instanceof ApiError) {
    return res.status(err.statusCode).json({ error: err.message })
  }

  console.error("Unhandled error:", err)

  const statusCode = 500
  const message =
    env.NODE_ENV === "production"
      ? "Internal server error"
      : err.message || "Internal server error"

  return res.status(statusCode).json({ error: message })
}
