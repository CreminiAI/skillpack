import fs from "node:fs";
import path from "node:path";

/** An explicit workspace is user-owned: never create it or store runtime state there. */
export function validateWorkspaceDir(
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  if (!value.trim() || !path.isAbsolute(value)) {
    throw new Error(
      "SKILLPACK_WORKSPACE_DIR must be an absolute directory path.",
    );
  }
  const directory = fs.realpathSync(value);
  if (!fs.statSync(directory).isDirectory()) {
    throw new Error("SKILLPACK_WORKSPACE_DIR must point to a directory.");
  }
  fs.accessSync(
    directory,
    fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK,
  );
  return directory;
}

export function resolveAgentDirectories(
  rootDir: string,
  channelId: string,
  workspaceDir?: string,
) {
  const stateDir = path.resolve(rootDir, "data", "workspaces", channelId);
  const cwd = validateWorkspaceDir(workspaceDir) ?? stateDir;
  fs.mkdirSync(stateDir, { recursive: true });
  return { cwd, stateDir };
}
