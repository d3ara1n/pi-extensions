import assert from "node:assert/strict";
import test from "node:test";
import { nextVersion } from "./auto-publish.mjs";

test("only matching directory scopes count, including in multi-package changes", () => {
  const messages = ["feat(notes-extra): add export", "feat: add search", "chore(notes): lint", "docs(notes): edit"];
  assert.equal(nextVersion("1.2.3", messages, "notes"), null);
  assert.equal(nextVersion("1.2.3", [...messages, "fix(editor, notes): handle CRLF"], "notes"), "1.2.4");
});

test("the highest impact wins once, with breaking changes independent of commit type", () => {
  const messages = ["fix(notes): encoding", "feat(notes): search", "feat(notes): export"];
  assert.equal(nextVersion("1.2.3", messages, "notes"), "1.3.0");
  assert.equal(nextVersion("1.2.3", [...messages, "refactor(notes)!: change IDs"], "notes"), "2.0.0");
  assert.equal(nextVersion("0.2.3", ["feat(notes): import\n\nBREAKING CHANGE: new format"], "notes"), "1.0.0");
});
