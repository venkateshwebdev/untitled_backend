import {
  commandReceipt,
  runRecordedCommand,
  type CommandActor,
} from "./runtime.js";
import { ObjectId, type ClientSession } from "mongodb";
import { z } from "zod";
import { getDB } from "../config/db.js";
import { assertActiveProject } from "../middleware/projectAccess.js";
import {
  assertDeliveryTransition,
  type DeliveryStatus,
} from "../utils/deliveryPolicy.js";
import { ApiError } from "../utils/apiError.js";

const id = z
  .string()
  .regex(/^[a-f\d]{24}$/i)
  .transform((value) => value.toLowerCase());
const common = { projectId: id, operationId: z.string().uuid() };
export const deliveryCommandSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...common,
      type: z.literal("delivery.create"),
      title: z.string().max(160).trim().min(1),
      description: z.string().max(10000).trim().default(""),
      dueDate: z
        .string()
        .max(40)
        .refine(
          (value) => Number.isFinite(Date.parse(value)),
          "Invalid due date",
        )
        .optional(),
    })
    .strict(),
  z
    .object({
      ...common,
      type: z.literal("delivery.transition"),
      id,
      revision: z.number().int().min(1),
      status: z.enum(["submitted", "approved", "changes_requested"]),
      note: z.string().max(4000).trim().default(""),
    })
    .strict(),
]);
type Command = z.infer<typeof deliveryCommandSchema>;
export type { CommandActor } from "./runtime.js";
export interface Delivery {
  projectId: string;
  title: string;
  description: string;
  dueDate: string | null;
  status: DeliveryStatus;
  createdBy: string;
  createdByName: string;
  submittedBy?: string;
  history: {
    action: string;
    userId: string;
    userName: string;
    note: string;
    createdAt: string;
  }[];
  revision: number;
  createdAt: string;
  updatedAt: string;
}
const deliveries = () => getDB().collection<Delivery>("deliverables");

function parse(input: unknown): Command {
  const result = deliveryCommandSchema.safeParse(input);
  if (!result.success)
    throw ApiError.badRequest(
      result.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; "),
    );
  return result.data;
}
async function authorize(
  command: Command,
  actor: CommandActor,
  session?: ClientSession,
) {
  const project = await assertActiveProject(
    command.projectId,
    actor.id,
    true,
    session,
  );
  const role =
    project.members?.find((member) => member.userId === actor.id)?.role ??
    "viewer";
  if (command.type === "delivery.create") {
    if (!["owner", "admin", "member"].includes(role))
      throw ApiError.forbidden("Only the project team can create deliverables");
    return null;
  }
  const item = await deliveries().findOne(
    { _id: new ObjectId(command.id), projectId: command.projectId },
    { session },
  );
  if (!item) throw ApiError.notFound("Deliverable not found");
  if (item.revision !== command.revision)
    throw ApiError.conflict(
      "This deliverable changed. Refresh and review the latest version",
    );
  assertDeliveryTransition(item, command.status, actor.id, role, command.note);
  return item;
}

export async function previewDeliveryCommand(
  input: unknown,
  actor: CommandActor,
) {
  const command = parse(input);
  const prior = await commandReceipt<Delivery & { _id: string }>(
    command,
    actor,
  );
  if (prior)
    return {
      command,
      delivery: prior.value,
      replayed: true,
      receiptId: prior.receiptId,
      alreadyApplied: true,
    };
  const before = await authorize(command, actor);
  return {
    command,
    alreadyApplied: false,
    before: before
      ? {
          id: before._id.toString(),
          title: before.title,
          status: before.status,
          revision: before.revision,
        }
      : null,
    after:
      command.type === "delivery.create"
        ? {
            title: command.title,
            description: command.description,
            dueDate: command.dueDate ?? null,
            status: "planned",
            revision: 1,
          }
        : {
            status: command.status,
            revision: command.revision + 1,
            note: command.note,
          },
  };
}

/** Used by REST and MCP. Domain change, receipt and audit attribution commit
 * together. An unknown HTTP outcome can safely retry the same command ID. */
export async function executeDeliveryCommand(
  input: unknown,
  actor: CommandActor,
) {
  const command = parse(input);
  const outcome = await runRecordedCommand(command, actor, async (session) => {
    const item = await authorize(command, actor, session);
    const now = new Date().toISOString();
    let result: Delivery & { _id: string };
    if (command.type === "delivery.create") {
      const created: Delivery = {
        projectId: command.projectId,
        title: command.title,
        description: command.description,
        dueDate: command.dueDate
          ? new Date(command.dueDate).toISOString()
          : null,
        status: "planned",
        createdBy: actor.id,
        createdByName: actor.name,
        history: [
          {
            action: "created",
            userId: actor.id,
            userName: actor.name,
            note: "",
            createdAt: now,
          },
        ],
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      const inserted = await deliveries().insertOne(created, { session });
      result = { ...created, _id: inserted.insertedId.toString() };
    } else {
      const updated = await deliveries().findOneAndUpdate(
        {
          _id: item!._id,
          projectId: command.projectId,
          revision: command.revision,
          status: item!.status,
        },
        {
          $set: {
            status: command.status,
            updatedAt: now,
            ...(command.status === "submitted"
              ? { submittedBy: actor.id }
              : {}),
          },
          $inc: { revision: 1 },
          $push: {
            history: {
              action: command.status,
              userId: actor.id,
              userName: actor.name,
              note: command.note,
              createdAt: now,
            },
          },
        },
        { session, returnDocument: "after" },
      );
      if (!updated)
        throw ApiError.conflict(
          "This deliverable changed. Refresh and review the latest version",
        );
      result = { ...updated, _id: updated._id.toString() };
    }
    return { value: result, resourceId: result._id, revision: result.revision };
  });
  return {
    delivery: outcome.value,
    replayed: outcome.replayed,
    receiptId: outcome.receiptId,
  };
}
