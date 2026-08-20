import http from "http"
import { env } from "./config/env.js"
import { connectDB } from "./config/db.js"
import { initSocket } from "./config/socket.js"
import app from "./app.js"

async function main() {
  await connectDB()

  const server = http.createServer(app)
  initSocket(server)

  server.listen(env.PORT, () => {
    console.log(`Server running on http://localhost:${env.PORT}`)
    console.log(`Socket.IO attached`)
    console.log(`Environment: ${env.NODE_ENV}`)
  })
}

main().catch((err) => {
  console.error("Failed to start server:", err)
  process.exit(1)
})
