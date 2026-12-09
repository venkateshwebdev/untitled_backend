import { mkdir, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { spawn } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { MongoClient } from "mongodb"

const root = resolve(import.meta.dirname, "..")
const cache = resolve(homedir(), ".cache/mongodb-binaries")
const prefix = `mongod-${process.arch}-${process.platform}-`
const candidates = await readdir(cache).catch(() => [])
const cached = candidates.filter((name) => name.startsWith(prefix) && !name.endsWith(".lock"))
  .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0]
const binary = process.env.MONGOD_BINARY ?? (cached ? resolve(cache, cached) : "mongod")
const directory = resolve(root, ".local-data")
await mkdir(resolve(directory, "mongodb"), { recursive: true })
const child = spawn(binary, [
  "--dbpath", resolve(directory, "mongodb"),
  "--bind_ip", "127.0.0.1", "--port", "27017",
  "--logpath", resolve(directory, "mongodb.log"), "--logappend",
  // Transactions (member removal) need a replica set; one local node is enough.
  "--replSet", "rs0",
], { stdio: "inherit" })
child.on("spawn", () => console.log("Starting persistent local MongoDB on 127.0.0.1:27017. Data: .local-data/mongodb"))
child.on("error", () => {
  console.error("Could not start MongoDB. Install mongod or set MONGOD_BINARY to its executable path.")
  process.exitCode = 1
})
child.on("exit", (code) => { process.exitCode = code ?? 0 })
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal))

// Initiate the single-node set once. Existing data in .local-data is kept.
for (let attempt = 0; attempt < 30 && child.exitCode === null; attempt++) {
  const client = new MongoClient("mongodb://127.0.0.1:27017/?directConnection=true", { serverSelectionTimeoutMS: 1000 })
  try {
    await client.connect()
    const admin = client.db("admin")
    try {
      await admin.command({ replSetGetStatus: 1 })
    } catch (error) {
      if (error.code !== 94) throw error // NotYetInitialized
      await admin.command({ replSetInitiate: { _id: "rs0", members: [{ _id: 0, host: "127.0.0.1:27017" }] } })
      console.log("Initialized local replica set rs0.")
    }
    break
  } catch {
    await delay(1000)
  } finally {
    await client.close()
  }
}
