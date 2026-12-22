import fs from "fs/promises";
import path from "path";

// A Mac keeps its Messages history in ~/Library/Messages: chat.db holds the
// texts, and the photos sit next to it in Attachments. chat.db only stores each
// photo's path as "~/Library/Messages/Attachments/...", which the exporter
// expands to the home folder of the computer it runs on. A Messages folder
// copied somewhere else (an external drive, another computer) therefore needs
// both its chat.db and its own Attachments folder pointed out explicitly.

const CHAT_DB = "chat.db";
const ATTACHMENTS = "Attachments";

async function statOrNull(target) {
  try {
    return await fs.stat(target);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

async function hasChatDb(folder) {
  try {
    return (await statOrNull(path.join(folder, CHAT_DB)))?.isFile() ?? false;
  } catch {
    // It exists but macOS won't let us look at it yet. Let the exporter open it
    // so the customer sees the permission error, not a missing backup error.
    return true;
  }
}

async function hasAttachments(folder) {
  try {
    return (await statOrNull(path.join(folder, ATTACHMENTS)))?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

/**
 * Turn the folder the customer picked into what the exporter needs to read it.
 * A folder without a chat.db is passed through as an iPhone backup.
 */
export async function resolveMessagesSource(inputFolder, { defaultMessagesFolder = "" } = {}) {
  const isDefaultFolder =
    defaultMessagesFolder !== "" &&
    path.resolve(inputFolder) === path.resolve(defaultMessagesFolder);

  if (isDefaultFolder) {
    return { databasePath: path.join(inputFolder, CHAT_DB), attachmentRoot: null };
  }
  if (!(await hasChatDb(inputFolder))) {
    return { databasePath: inputFolder, attachmentRoot: null };
  }
  return {
    databasePath: path.join(inputFolder, CHAT_DB),
    attachmentRoot: (await hasAttachments(inputFolder)) ? path.resolve(inputFolder) : null,
  };
}

/** Exporter arguments that select the source resolved above. */
export function messagesSourceArgs({ databasePath, attachmentRoot }) {
  const args = ["-p", databasePath];
  if (attachmentRoot) args.push("--attachment-root", attachmentRoot);
  return args;
}
