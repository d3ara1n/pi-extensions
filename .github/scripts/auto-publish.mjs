import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, globSync } from "node:fs";
import { basename, dirname } from "node:path";

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trimEnd();
}

function impact(message, scope) {
  const header = /^([a-z]+)\(([^)\n]+)\)(!)?:[ \t]+/.exec(message);
  if (!header || !header[2].split(",").some(s => s.trim() === scope)) return 0;
  if (header[3] || /^BREAKING CHANGE:/m.test(message)) return 3;
  return header[1] === "feat" ? 2 : header[1] === "fix" ? 1 : 0;
}

export function nextVersion(version, messages, scope) {
  const level = messages.reduce((best, message) => Math.max(best, impact(message, scope)), 0);
  if (!level) return null;
  const [major, minor, patch] = version.split(".").map(Number);
  if (level === 3) return [major + 1, 0, 0].join(".");
  if (level === 2) return [major, minor + 1, 0].join(".");
  return [major, minor, patch + 1].join(".");
}

// Include the commit making the package public, never its private development history.
function firstPublicCommit(file, name) {
  const changes = git("log", "--first-parent", "--format=%H", "HEAD", "--", file);
  let start;
  for (const sha of changes.split("\n").filter(Boolean)) {
    if (!git("ls-tree", sha, "--", file)) break;
    const pkg = JSON.parse(git("show", sha + ":" + file));
    if (pkg.private || pkg.name !== name) break;
    start = sha;
  }
  if (!start) throw new Error("No committed public manifest for " + name);
  return start;
}

export function planPackage(file, pkg, published) {
  if (pkg.private) return null;
  const { name } = pkg;
  const tags = git("tag", "--list", name + "@*", "--sort=-version:refname");
  const tag = tags.split("\n").find(t => /@\d+\.\d+\.\d+$/.test(t) && !t.endsWith("@0.0.0"));
  if (published !== null && !/^\d+\.\d+\.\d+$/.test(published)) {
    throw new Error("Expected a stable npm latest for " + name);
  }
  if ((tag ?? null) !== (published === null ? null : name + "@" + published)) {
    throw new Error(name + ": npm latest (" + published + ") and Git release tag (" + tag + ") disagree. Check release records.");
  }

  // Older tags can point to release commits outside main. Exclude all their ancestors.
  const log = ["log", "-z", "--format=%B", "HEAD"];
  if (tag) {
    git("merge-base", tag, "HEAD");
    log.push("^" + tag);
  } else {
    const start = firstPublicCommit(file, name);
    const parent = git("show", "-s", "--format=%P", start).split(" ")[0];
    if (parent) log.push("^" + parent);
  }
  const messages = git(...log).split("\0");
  const version = nextVersion(published ?? "0.0.0", messages, basename(dirname(file)));
  return version && { file, name, version };
}

async function latest(name) {
  const response = await fetch("https://registry.npmjs.org/" + encodeURIComponent(name));
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(name + ": npm registry HTTP " + response.status);
  const data = await response.json();
  return data["dist-tags"]?.latest;
}

function publish({ file, name, version }) {
  const source = readFileSync(file, "utf8");
  try {
    writeFileSync(file, JSON.stringify({ ...JSON.parse(source), version }, null, 2) + "\n");
    execFileSync("npm", ["publish", "--workspace", name, "--access", "public", "--provenance"], { stdio: "inherit" });
  } finally {
    writeFileSync(file, source);
  }
  const tag = name + "@" + version;
  git("tag", tag, "HEAD");
  git("push", "origin", "refs/tags/" + tag);
}

async function main() {
  const write = process.argv[2] === "--publish";
  if (write && (process.env.GITHUB_ACTIONS !== "true" || process.env.GITHUB_REF !== "refs/heads/main")) {
    throw new Error("Publish from the main GitHub Actions workflow.");
  }
  if (git("rev-parse", "--is-shallow-repository") === "true") throw new Error("Fetch complete history and tags.");
  const plan = [];
  for (const file of globSync("packages/*/package.json").sort()) {
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    if (pkg.private) continue;
    const release = planPackage(file.replaceAll("\\", "/"), pkg, await latest(pkg.name));
    if (release) plan.push(release);
  }
  console.log("Release plan:", plan);
  if (write) for (const release of plan) publish(release);
}

if (import.meta.main) await main();
