import express from "express"
import cors from "cors"
import { authenticate } from "./middleware/auth.js"
import { projectAccess } from "./middleware/projectAccess.js"
import { errorHandler } from "./middleware/errorHandler.js"
import apiRoutes from "./routes/index.js"
import { mcpRoutes, mcpBodyErrorHandler } from "./mcp/routes.js"

const app = express()

const allowedOrigins = (process.env.CORS_ORIGIN ?? "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean)

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true)
    if (allowedOrigins.length === 0) {
      return callback(
        process.env.NODE_ENV === "production"
          ? new Error("CORS origin not configured")
          : null,
        process.env.NODE_ENV !== "production",
      )
    }
    return callback(null, allowedOrigins.includes(origin))
  },
  credentials: true,
}))

app.use("/api/mcp", express.json({ limit: "64kb" }), mcpBodyErrorHandler)
app.use(express.json({ limit: "10mb" }))
app.use(express.urlencoded({ extended: true }))

app.use((_req, res, next) => {
  const start = Date.now()
  const originalEnd = res.end.bind(res)
  res.end = ((...args: Parameters<typeof originalEnd>) => {
    const duration = Date.now() - start
    if (!res.headersSent) {
      res.setHeader("X-Response-Time", `${duration}ms`)
    }
    return originalEnd(...args)
  }) as typeof res.end
  res.on("finish", () => {
    const duration = Date.now() - start
    if (duration > 1000) {
      console.warn(`[SLOW] ${_req.method} ${_req.originalUrl} took ${duration}ms`)
    }
  })
  next()
})

app.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() })
})

app.use("/api/mcp", authenticate, mcpRoutes)
app.use("/api/v1", authenticate, projectAccess, apiRoutes)

app.use((_req, res) => {
  res.status(404).json({ error: "Route not found" })
})

app.use(errorHandler)

export default app
