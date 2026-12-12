import * as Y from "yjs"

export type SceneKind = "design" | "workflow"
export type SceneItem = Record<string, unknown> & { id: string }
export interface SceneContent {
  elements?: SceneItem[]
  files?: Record<string, unknown>
  appState?: Record<string, unknown>
  nodes?: SceneItem[]
  edges?: SceneItem[]
}
const groups = ["elements", "nodes", "edges"] as const
const clean = (value: unknown): unknown =>
  value === undefined ? null : JSON.parse(JSON.stringify(value))
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function mapFor(parent: Y.Map<unknown>, key: string) {
  let map = parent.get(key)
  if (!(map instanceof Y.Map)) {
    map = new Y.Map<unknown>()
    parent.set(key, map)
  }
  return map as Y.Map<unknown>
}
function updateFields(
  map: Y.Map<unknown>,
  value: Record<string, unknown>,
  previous: Record<string, unknown>
) {
  for (const key of new Set([
    ...Object.keys(previous),
    ...Object.keys(value),
  ])) {
    if (
      ["__proto__", "prototype", "constructor"].includes(key) ||
      same(value[key], previous[key])
    )
      continue
    if (value[key] === undefined) {
      map.delete(key)
      continue
    }
    const next = value[key],
      before = previous[key]
    if (next && typeof next === "object" && !Array.isArray(next))
      updateFields(
        mapFor(map, key),
        next as Record<string, unknown>,
        before && typeof before === "object" && !Array.isArray(before)
          ? (before as Record<string, unknown>)
          : {}
      )
    else map.set(key, clean(next))
  }
}
/** Only fields changed by this editor are written; missing concurrent additions stay intact. */
export function applySceneChange(
  doc: Y.Doc,
  next: SceneContent,
  previous: SceneContent = {},
  origin?: unknown
) {
  doc.transact(() => {
    const root = doc.getMap("scene")
    if (!root.has("format")) root.set("format", 1)
    for (const group of groups) {
      if (!next[group]) continue
      const map = mapFor(root, group)
      const stable = (item: SceneItem) => {
        const value = { ...item }
        for (const field of ["selected", "dragging", "resizing", "measured"])
          delete value[field]
        return value
      }
      const before = new Map(
        (previous[group] ?? []).map((item) => [item.id, stable(item)])
      )
      const ids = new Set(next[group]!.map((item) => item.id))
      for (const id of before.keys()) if (!ids.has(id)) map.delete(id)
      for (const [index, raw] of next[group]!.entries()) {
        const item = stable(raw)
        const prior = before.get(item.id)
        if (same(item, prior)) continue
        const entry = mapFor(map, item.id)
        updateFields(entry, item, prior ?? {})
        if (
          !prior ||
          previous[group]?.findIndex((old) => old.id === item.id) !== index
        )
          entry.set("$order", index)
      }
    }
    if (next.files)
      updateFields(mapFor(root, "files"), next.files, previous.files ?? {})
    if (
      next.appState &&
      next.appState.viewBackgroundColor !==
        previous.appState?.viewBackgroundColor
    )
      mapFor(root, "appState").set(
        "viewBackgroundColor",
        next.appState.viewBackgroundColor ?? "#ffffff"
      )
  }, origin)
}
export function materializeScene(doc: Y.Doc, kind: SceneKind): SceneContent {
  const root = doc.getMap("scene")
  const list = (key: string): SceneItem[] => {
    const map = root.get(key)
    if (!(map instanceof Y.Map)) return []
    return [...map.values()]
      .filter((value): value is Y.Map<unknown> => value instanceof Y.Map)
      .map((value) => value.toJSON() as SceneItem)
      .filter((value) => typeof value.id === "string")
      .sort(
        (a, b) =>
          Number(a.$order ?? 0) - Number(b.$order ?? 0) ||
          a.id.localeCompare(b.id)
      )
      .map((item) => {
        const value = { ...item }
        delete value.$order
        return value
      })
  }
  const fields = (key: string): Record<string, unknown> => {
    const value = root.get(key)
    return value instanceof Y.Map ? value.toJSON() : {}
  }
  return kind === "design"
    ? {
        elements: list("elements"),
        files: fields("files"),
        appState: fields("appState"),
      }
    : { nodes: list("nodes"), edges: list("edges") }
}
export function seedScene(kind: SceneKind, content: SceneContent) {
  const doc = new Y.Doc()
  applySceneChange(
    doc,
    kind === "design"
      ? {
          elements: content.elements ?? [],
          files: content.files ?? {},
          appState: content.appState ?? {},
        }
      : { nodes: content.nodes ?? [], edges: content.edges ?? [] }
  )
  const update = Y.encodeStateAsUpdate(doc)
  doc.destroy()
  return update
}
