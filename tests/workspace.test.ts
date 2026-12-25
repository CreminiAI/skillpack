import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  resolveAgentDirectories,
  validateWorkspaceDir,
} from "../src/runtime/workspace.js";

test("external workspaces keep state in the pack and can be shared by independent packs", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "skillpack-workspace-"));
  try {
    const workspace = path.join(temp, "中文 workspace");
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, "keep.txt"), "user data");
    const first = resolveAgentDirectories(
      path.join(temp, "one"),
      "web",
      workspace,
    );
    const second = resolveAgentDirectories(
      path.join(temp, "two"),
      "web",
      workspace,
    );
    assert.equal(first.cwd, fs.realpathSync(workspace));
    assert.equal(second.cwd, first.cwd);
    assert.notEqual(first.stateDir, second.stateDir);
    assert.deepEqual(fs.readdirSync(workspace), ["keep.txt"]);
    assert.ok(fs.existsSync(first.stateDir));
    const legacy = resolveAgentDirectories(path.join(temp, "legacy"), "web");
    assert.equal(legacy.cwd, legacy.stateDir);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("invalid explicit workspaces fail without creating them or falling back", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "skillpack-workspace-"));
  try {
    for (const value of ["", "relative", path.join(temp, "missing")]) {
      assert.throws(() =>
        resolveAgentDirectories(path.join(temp, "pack"), "web", value),
      );
    }
    fs.writeFileSync(path.join(temp, "file"), "");
    assert.throws(() => validateWorkspaceDir(path.join(temp, "file")));
    assert.equal(fs.existsSync(path.join(temp, "pack")), false);
    assert.equal(validateWorkspaceDir(undefined), undefined);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
