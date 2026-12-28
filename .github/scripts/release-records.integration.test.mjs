import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { planPackage } from "./auto-publish.mjs";

const file = "packages/example/package.json";
const pkg = { name: "@test/example", version: "0.0.0" };

function fixture(t) {
  const previous = process.cwd();
  const root = mkdtempSync(join(previous, ".release-test-"));
  process.chdir(root);
  t.after(() => {
    process.chdir(previous);
    rmSync(root, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Release Test", "-c", "user.email=release-test@example.invalid", ...args,
  ], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: join(root, "empty"), GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "--initial-branch=main");
  mkdirSync("packages/example", { recursive: true });
  function commit(message, manifest = pkg) {
    writeFileSync(file, JSON.stringify(manifest));
    git("add", file);
    git("commit", "--allow-empty", "-m", message);
  }
  return { git, commit };
}

test("a new package includes its public debut but not breaking experiments while private", t => {
  const { commit } = fixture(t);
  commit("feat(example)!: experiment", { ...pkg, private: true });
  commit("feat(example): make public");
  commit("fix(example): polish");
  assert.equal(planPackage(file, pkg, null).version, "0.1.0");
});

test("a historical release snapshot outside main excludes the already published changes", t => {
  const { git, commit } = fixture(t);
  commit("feat(example): export files");
  git("switch", "-q", "--detach");
  commit("release: snapshot", { ...pkg, version: "2.1.0" });
  git("tag", "@test/example@2.1.0");
  git("switch", "-q", "main");
  commit("chore: record release");
  assert.equal(planPackage(file, pkg, "2.1.0"), null);
  commit("fix(example): encoding");
  assert.equal(planPackage(file, pkg, "2.1.0").version, "2.1.1");
  assert.throws(() => planPackage(file, pkg, "2.1.1"), /disagree/);
  assert.throws(() => planPackage(file, pkg, null), /disagree/);
});
