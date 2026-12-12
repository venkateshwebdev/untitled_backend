import { Router, type ErrorRequestHandler } from "express"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { asyncHandler } from "../utils/asyncHandler.js"
import { createWorkspaceMcpServer } from "./server.js"

export const mcpRoutes = Router()

export const mcpBodyErrorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (error.type !== "entity.too.large" && error.type !== "entity.parse.failed") return next(error)
  res.setHeader("Cache-Control", "private, no-store")
  res.status(error.type === "entity.too.large" ? 413 : 400).json({
    jsonrpc: "2.0", id: null,
    error: { code: -32700, message: error.type === "entity.too.large" ? "MCP request is too large" : "Invalid JSON" },
  })
}

// Stateless JSON responses: no process-local session or user identity survives
// a request. Authenticate is mounted before this router, including discovery.
mcpRoutes.post("/", asyncHandler(async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store")
  const server = createWorkspaceMcpServer(req.user.id, req.user.name)
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  res.on("close", () => { void server.close().catch(() => undefined) })
  await server.connect(transport)
  await transport.handleRequest(req, res, req.body)
}))
mcpRoutes.all("/", (_req, res) => {
  res.setHeader("Cache-Control", "private, no-store")
  res.setHeader("Allow", "POST")
  res.status(405).json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Use POST; this endpoint has no event stream or persistent sessions" } })
})
