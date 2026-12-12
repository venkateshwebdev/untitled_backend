import { ObjectId } from "mongodb";
import { getDB } from "../config/db.js";
import { assertDocumentAccess } from "../utils/documentAccess.js";
import { ApiError } from "../utils/apiError.js";

export type WorkspaceKind = "design" | "notebook" | "workflow";
export interface MeetingFile {
  id: string;
  type: WorkspaceKind;
  name: string;
  sharedBy: string;
}
interface Workspace {
  _id: string;
  files: MeetingFile[];
  activeId: string | null;
  activeSession: string | null;
  activeGranted?: string[];
}
const workspaces = () => getDB().collection<Workspace>("halo_workspaces");
const isKind = (value: unknown): value is WorkspaceKind =>
  ["design", "notebook", "workflow"].includes(String(value));
async function roomProject(roomId: string) {
  const match = /^halo-(channel|conversation):([a-f0-9]{24})$/.exec(roomId);
  if (!match) throw ApiError.badRequest("Invalid meeting room");
  const resource = await getDB()
    .collection(match[1] === "channel" ? "channels" : "conversations")
    .findOne({ _id: new ObjectId(match[2]) });
  if (!resource) throw ApiError.notFound("Conversation not found");
  return resource.projectId as string;
}
async function grantRoomEditors(
  file: MeetingFile,
  projectId: string,
  members: string[],
) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const document = await assertDocumentAccess(
      { docType: file.type, docId: file.id },
      file.sharedBy,
      true,
    );
    if (document.projectId !== projectId)
      throw ApiError.forbidden("Choose a file from this project");
    const admin =
      document.ownerId === file.sharedBy ||
      document.collaborators?.some(
        (member: { userId: string; access: string }) =>
          member.userId === file.sharedBy && member.access === "admin",
      );
    const missing = members.filter(
      (id) =>
        id !== document.ownerId &&
        !document.collaborators?.some(
          (member: { userId: string; access: string }) =>
            member.userId === id && ["edit", "admin"].includes(member.access),
        ) &&
        !(
          ["project", "public"].includes(document.sharing?.visibility) &&
          document.sharing?.generalAccess === "edit"
        ),
    );
    if (missing.length && !admin)
      throw ApiError.forbidden(
        "The file owner or an admin must share edit access with this room",
      );
    const project = await getDB()
      .collection("projects")
      .findOne({ _id: new ObjectId(projectId), deletedAt: null });
    const eligible = members.filter((id) =>
      project?.members?.some(
        (member: { userId: string }) => member.userId === id,
      ),
    );
    if (
      !missing.length &&
      eligible.every((id) => document.savedBy?.includes(id))
    )
      return;
    const collaborators = [
      ...(document.collaborators ?? []).filter(
        (member: { userId: string }) => !missing.includes(member.userId),
      ),
      ...missing
        .filter((id) => eligible.includes(id))
        .map((id) => {
          const member = project!.members.find(
            (member: { userId: string }) => member.userId === id,
          );
          return {
            userId: id,
            name: member.name ?? "Teammate",
            email: member.email ?? "",
            access: "edit",
          };
        }),
    ];
    const changed = await getDB()
      .collection("documents")
      .updateOne(
        { _id: document._id, updatedAt: document.updatedAt, deletedAt: null },
        {
          ...(missing.length
            ? { $set: { collaborators, updatedAt: new Date().toISOString() } }
            : {}),
          $addToSet: { savedBy: { $each: eligible } },
        },
      );
    if (changed.matchedCount) return;
  }
  throw ApiError.conflict("The file's sharing changed. Please try again.");
}
export async function shareMeetingFile(
  scope: string,
  roomId: string,
  sessionId: string,
  actor: string,
  members: string[],
  id: unknown,
) {
  if (typeof id !== "string" || !/^[a-f0-9]{24}$/i.test(id))
    throw ApiError.badRequest("Choose a saved document");
  const document = await getDB()
    .collection("documents")
    .findOne({ _id: new ObjectId(id), deletedAt: null });
  if (!document || !isKind(document.type))
    throw ApiError.notFound("File not found");
  await assertDocumentAccess(
    { docType: document.type, docId: id },
    actor,
    true,
  );
  const file: MeetingFile = {
    id,
    type: document.type,
    name: document.name,
    sharedBy: actor,
  };
  const projectId = await roomProject(roomId);
  await grantRoomEditors(file, projectId, members);
  const current = await workspaces().findOne({ _id: scope });
  const files = [
    ...(current?.files ?? []).filter((item) => item.id !== id),
    file,
  ].slice(-100);
  await workspaces().updateOne(
    { _id: scope },
    { $set: { files, activeId: id, activeSession: sessionId, activeGranted: members } },
    { upsert: true },
  );
  return file;
}
export async function closeMeetingFile(scope: string) {
  await workspaces().updateOne(
    { _id: scope },
    { $set: { activeId: null, activeSession: null } },
  );
}
export async function meetingWorkspace(
  scope: string,
  roomId: string,
  sessionId: string,
  actor: string,
  members: string[],
) {
  const projectId = await roomProject(roomId);
  const workspace = await workspaces().findOne({ _id: scope });
  const active =
    workspace?.activeSession === sessionId
      ? workspace.files.find((file) => file.id === workspace.activeId)
      : null;
  let accessMessage: string | null = null;
  if (active) {
    const newcomers = members.filter((id) => !workspace?.activeGranted?.includes(id));
    if (newcomers.length) {
      try {
        await grantRoomEditors(active, projectId, newcomers);
        await workspaces().updateOne({ _id: scope, activeId: active.id, activeSession: sessionId }, { $addToSet: { activeGranted: { $each: newcomers } } });
      } catch (error) {
        accessMessage = error instanceof ApiError ? error.message : "Unable to refresh file sharing";
      }
    }
  }

  const ids = (workspace?.files ?? []).map((file) => new ObjectId(file.id));
  const documents = ids.length
    ? await getDB()
        .collection("documents")
        .find({ _id: { $in: ids }, projectId, deletedAt: null })
        .project({ content: 0, versions: 0 })
        .toArray()
    : [];
  const files = (workspace?.files ?? []).flatMap((file) => {
    const doc = documents.find(
      (document) => document._id.toString() === file.id,
    );
    if (
      !doc ||
      !(
        doc.ownerId === actor ||
        doc.collaborators?.some(
          (member: { userId: string }) => member.userId === actor,
        ) ||
        ["project", "public"].includes(doc.sharing?.visibility)
      )
    )
      return [];
    return [{ ...file, name: doc.name as string }];
  });
  // Earlier call boards are read-only import sources; their original records are preserved.
  const legacyBoard = !files.length
    ? await getDB()
        .collection("halo_whiteboards")
        .findOne({ _id: scope as unknown as ObjectId })
    : null;
  return {
    projectId,
    files,
    active: files.find((file) => file.id === active?.id) ?? null,
    accessMessage,
    legacyBoard: legacyBoard?.elements?.some(
      (element: { deleted?: boolean }) => !element.deleted,
    )
      ? legacyBoard
      : null,
  };
}
