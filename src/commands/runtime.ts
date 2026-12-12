import { createHash } from "node:crypto";
import { ObjectId, type ClientSession } from "mongodb";
import { getDB, withTransaction } from "../config/db.js";
import { assertActiveProject } from "../middleware/projectAccess.js";
import { ApiError } from "../utils/apiError.js";

export type CommandActor = { id: string; name: string };
type Envelope = { projectId: string; operationId: string; type: string };
interface Receipt<T> {
  _id: string;
  actorId: string;
  projectId: string;
  hash: string;
  result: T;
  createdAt: string;
}
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const keyOf = (command: Envelope, actor: CommandActor) =>
  digest(`${actor.id}:${command.operationId}`);
// Callers supply schema-parsed commands, giving a stable property order/defaults.
const hashOf = (command: Envelope) => digest(JSON.stringify(command));

export async function commandReceipt<T>(
  command: Envelope,
  actor: CommandActor,
  session?: ClientSession,
) {
  await assertActiveProject(command.projectId, actor.id, false, session);
  const receipt = await getDB()
    .collection<Receipt<T>>("command_receipts")
    .findOne({ _id: keyOf(command, actor) }, { session });
  if (!receipt) return null;
  if (
    receipt.hash !== hashOf(command) ||
    receipt.actorId !== actor.id ||
    receipt.projectId !== command.projectId
  )
    throw ApiError.conflict(
      "Operation ID was already used for a different command",
    );
  return { value: receipt.result, replayed: true, receiptId: receipt._id };
}

/** Domain changes, actor-bound receipts and non-content audit attribution commit
 * together. Writing the project fences concurrent lifecycle/member changes. */
export async function runRecordedCommand<T>(
  command: Envelope,
  actor: CommandActor,
  work: (
    session: ClientSession,
  ) => Promise<{ value: T; resourceId: string; revision: number }>,
) {
  try {
    return await withTransaction(async (session) => {
      const prior = await commandReceipt<T>(command, actor, session);
      if (prior) return prior;
      await assertActiveProject(command.projectId, actor.id, true, session);
      const fenced = await getDB()
        .collection("projects")
        .updateOne(
          {
            _id: new ObjectId(command.projectId),
            deletedAt: null,
            "members.userId": actor.id,
          },
          { $inc: { commandFence: 1 } },
          { session },
        );
      if (!fenced.matchedCount)
        throw ApiError.forbidden("Project access changed");
      const { value, resourceId, revision } = await work(session);
      const key = keyOf(command, actor),
        now = new Date().toISOString();
      await getDB()
        .collection<Receipt<T>>("command_receipts")
        .insertOne(
          {
            _id: key,
            actorId: actor.id,
            projectId: command.projectId,
            hash: hashOf(command),
            result: value,
            createdAt: now,
          },
          { session },
        );
      await getDB()
        .collection("audit_events")
        .insertOne(
          {
            projectId: command.projectId,
            operationId: `command:${key}`,
            actorId: actor.id,
            command: command.type,
            resourceId,
            revision,
            createdAt: now,
          },
          { session },
        );
      return { value, replayed: false, receiptId: key };
    });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      const prior = await commandReceipt<T>(command, actor);
      if (prior) return prior;
    }
    throw error;
  }
}
