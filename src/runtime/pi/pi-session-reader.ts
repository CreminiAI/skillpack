import fs from "node:fs";
import path from "node:path";
import {
  migrateSessionEntries,
  parseSessionEntries,
  SessionManager,
  type FileEntry,
  type SessionEntry,
  type SessionHeader,
} from "@earendil-works/pi-coding-agent";

export type { SessionEntry } from "@earendil-works/pi-coding-agent";

interface SavedSession {
  file: string;
  header: SessionHeader;
  entries: FileEntry[];
  mtime: number;
}

function readEntries(file: string): FileEntry[] {
  return parseSessionEntries(fs.readFileSync(file, "utf-8")).filter(
    (entry) => entry && typeof entry.type === "string",
  );
}

function readRecentSession(sessionDir: string): SavedSession | undefined {
  if (!fs.statSync(sessionDir, { throwIfNoEntry: false })?.isDirectory())
    return undefined;
  const candidates = fs
    .readdirSync(sessionDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .flatMap(({ name }) => {
      const file = path.join(sessionDir, name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      return stat ? [{ file, mtime: stat.mtimeMs }] : [];
    })
    .sort((a, b) => b.mtime - a.mtime);
  let latest: SavedSession | undefined;
  for (const { file, mtime } of candidates) {
    if (latest && mtime < latest.mtime) break;
    try {
      const entries = readEntries(file);
      const header = entries[0];
      if (header?.type !== "session" || typeof header.id !== "string") continue;
      const byTimestamp = (header.timestamp ?? "").localeCompare(
        latest?.header.timestamp ?? "",
      );
      if (
        !latest ||
        byTimestamp > 0 ||
        (byTimestamp === 0 && file > latest.file)
      ) {
        latest = { file, header, entries, mtime };
      }
    } catch {
      // A missing or unreadable file can be skipped during discovery.
    }
  }
  return latest;
}

export function continueChannelSession(
  rootDir: string,
  sessionDir: string,
): SessionManager {
  const latest = readRecentSession(sessionDir);
  // A channel owns its session directory even if the workspace was moved.
  return latest
    ? SessionManager.open(latest.file, sessionDir, rootDir)
    : SessionManager.create(rootDir, sessionDir);
}

export function readChannelHistory(
  sessionDir: string,
): { file: string; entries: SessionEntry[] } | undefined {
  const latest = readRecentSession(sessionDir);
  if (!latest) return undefined;
  migrateSessionEntries(latest.entries);
  const entries = latest.entries.filter(
    (entry): entry is SessionEntry =>
      entry.type !== "session" && typeof entry.id === "string",
  );
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const visited = new Set<string>();
  const branch: SessionEntry[] = [];
  let entry = entries.at(-1);
  while (entry && !visited.has(entry.id)) {
    visited.add(entry.id);
    branch.push(entry);
    entry = entry.parentId ? byId.get(entry.parentId) : undefined;
  }
  branch.reverse();

  const omitted = new Set(
    branch.flatMap((item) =>
      item.type === "context_edit" && item.replacement === null
        ? [item.targetId]
        : [],
    ),
  );
  return {
    file: latest.file,
    entries: branch.filter((item) => {
      if (item.type !== "message") return false;
      const message = item.message;
      if (message?.role === "user") return true;
      if (message?.role === "assistant") {
        return (
          message.stopReason !== "error" &&
          !(message.stopReason === "aborted" && omitted.has(item.id))
        );
      }
      return message?.role === "toolResult" && !omitted.has(item.id);
    }),
  };
}
