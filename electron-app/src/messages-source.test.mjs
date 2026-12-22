// @vitest-environment node
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messagesSourceArgs, resolveMessagesSource } from "./messages-source.mjs";

describe("resolveMessagesSource", () => {
  let root;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "messages-source-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function createMessagesFolder(...segments) {
    const folder = path.join(root, ...segments);
    await fs.mkdir(path.join(folder, "Attachments"), { recursive: true });
    await fs.writeFile(path.join(folder, "chat.db"), "");
    return folder;
  }

  it.each([
    ["directly on a drive", ["Messages"]],
    ["under another name", ["Old Mac", "my texts 2019"]],
    ["inside a Library folder", ["Library", "Messages"]],
  ])("reads a copied Messages folder %s", async (_label, segments) => {
    const folder = await createMessagesFolder(...segments);

    expect(await resolveMessagesSource(folder)).toEqual({
      databasePath: path.join(folder, "chat.db"),
      attachmentRoot: folder,
    });
  });

  it("leaves out the attachment root when the photos were not copied", async () => {
    const folder = await createMessagesFolder("Messages");
    await fs.rm(path.join(folder, "Attachments"), { recursive: true });

    expect(await resolveMessagesSource(folder)).toEqual({
      databasePath: path.join(folder, "chat.db"),
      attachmentRoot: null,
    });
  });

  it("passes an iPhone backup folder through unchanged", async () => {
    const backup = path.join(root, "00008110-000A1B2C3D4E5F6A");
    await fs.mkdir(path.join(backup, "3d"), { recursive: true });
    await fs.writeFile(path.join(backup, "Manifest.db"), "");

    expect(await resolveMessagesSource(backup)).toEqual({
      databasePath: backup,
      attachmentRoot: null,
    });
  });

  it("passes a missing folder through so the exporter reports it", async () => {
    const missing = path.join(root, "unplugged-drive");

    expect(await resolveMessagesSource(missing)).toEqual({
      databasePath: missing,
      attachmentRoot: null,
    });
  });

  it("keeps this Mac's own Messages folder on the exporter's defaults", async () => {
    const folder = await createMessagesFolder("Library", "Messages");

    expect(
      await resolveMessagesSource(`${folder}${path.sep}`, { defaultMessagesFolder: folder }),
    ).toEqual({ databasePath: path.join(folder, "chat.db"), attachmentRoot: null });
  });

  it("still points at chat.db when macOS blocks access to it", async () => {
    const folder = await createMessagesFolder("Messages");
    vi.spyOn(fs, "stat").mockRejectedValue(Object.assign(new Error("denied"), { code: "EPERM" }));

    expect(await resolveMessagesSource(folder)).toEqual({
      databasePath: path.join(folder, "chat.db"),
      attachmentRoot: null,
    });
  });
});

describe("messagesSourceArgs", () => {
  it("adds the attachment root only when there is one", () => {
    expect(messagesSourceArgs({ databasePath: "/backup", attachmentRoot: null })).toEqual([
      "-p",
      "/backup",
    ]);
    expect(
      messagesSourceArgs({ databasePath: "/Messages/chat.db", attachmentRoot: "/Messages" }),
    ).toEqual(["-p", "/Messages/chat.db", "--attachment-root", "/Messages"]);
  });
});
