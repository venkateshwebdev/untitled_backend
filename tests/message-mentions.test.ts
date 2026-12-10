import assert from "node:assert/strict";
import { test } from "node:test";
import {
  resolveMessageMentions,
  messagePreview,
} from "../src/utils/messageMentions.js";

test("@here targets every eligible participant, including offline members", () => {
  assert.deepEqual(
    resolveMessageMentions(
      "[@here](/_mentions/here)",
      ["owner", "alice", "offline-bob"],
      "owner",
    ),
    {
      here: true,
      userIds: [],
      recipientIds: ["alice", "offline-bob"],
    },
  );
});
test("user mentions preserve stable IDs and deduplicate recipients", () => {
  const text =
    "[@Alice](/_mentions/users/alice) [@Different label](/_mentions/users/alice)";
  assert.deepEqual(resolveMessageMentions(text, ["owner", "alice"], "owner"), {
    here: false,
    userIds: ["alice"],
    recipientIds: ["alice"],
  });
  assert.throws(
    () =>
      resolveMessageMentions(
        "[@Outsider](/_mentions/users/outsider)",
        ["owner", "alice"],
        "owner",
      ),
    /no longer has access/,
  );
});
test("code examples, external URLs and escaped links do not resolve mention recipients", () => {
  const text =
    "`[@here](/_mentions/here)`\n\n```\n[@Alice](/_mentions/users/alice)\n```\n\n[@here](https://example.com/_mentions/here)\n\\[@here](/_mentions/here)";
  assert.deepEqual(resolveMessageMentions(text, ["owner", "alice"], "owner"), {
    here: false,
    userIds: [],
    recipientIds: [],
  });
});

test("empty links and share-card titles cannot create hidden mentions", () => {
  for (const text of [
    "[](/_mentions/here)",
    "[ordinary link](/_mentions/users/alice)",
    JSON.stringify({
      _shareCard: true,
      entityTitle: "[@here](/_mentions/here)",
    }),
  ]) {
    assert.deepEqual(
      resolveMessageMentions(text, ["owner", "alice"], "owner"),
      { here: false, userIds: [], recipientIds: [] },
    );
  }
  assert.equal(
    messagePreview(
      "**Hello** [@Alice](/_mentions/users/alice) and [@here](/_mentions/here)",
    ),
    "Hello @Alice and @here",
  );
});
