import archiver from "archiver";
import { spawn } from "child_process";
import { app, BrowserWindow, dialog, ipcMain, protocol, session, shell } from "electron";
import Store from "electron-store";
import { createWriteStream } from "fs";
import fs, { rm } from "fs/promises";
import os from "os";
import path from "path";
import { createInterface } from "readline";
import { fileURLToPath } from "url";
import {
  deleteStoredBackup,
  getBackupLocationStatus,
  getDefaultBackupLocations,
  getScannableBackupPaths,
  listStoredBackups,
  relocateBackupLocation,
  revertBackupLocation,
} from "./backup-location.mjs";
import { dateRangeArgs } from "./date-range.mjs";
import {
  cleanupProgress,
  completeProgress,
  createProgressThrottle,
  finalizingProgress,
  mapExporterProgress,
  measureFolder,
  zipProgress,
} from "./export-progress.mjs";
import {
  findBundledInstaller,
  findMagickDirectory,
  installImageMagick,
  withDirectoryOnPath,
} from "./image-converter.mjs";
import { messagesSourceArgs, resolveMessagesSource } from "./messages-source.mjs";
import {
  answerStillRequest,
  createVideoStillMaker,
  registerVideoStillScheme,
} from "./video-stills.mjs";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Set by scripts/check-packaged-app.mjs to verify a packaged build boots:
// the app runs hidden, and exits 0 once the renderer finishes loading
const SMOKE_TEST = process.env.IMESSAGE_EXPORTER_SMOKE_TEST === "1";
if (SMOKE_TEST) {
  process.on("uncaughtException", (error) => {
    console.error(`SMOKE_TEST_FAIL uncaught exception: ${error?.stack || error}`);
    app.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    console.error(`SMOKE_TEST_FAIL unhandled rejection: ${reason}`);
    app.exit(1);
  });
}

registerVideoStillScheme(protocol);
let videoStills = null;
function getVideoStills() {
  videoStills ??= createVideoStillMaker({
    BrowserWindow,
    session,
    onError: (error) => console.error(`No still could be made of a video: ${error.message}`),
  });
  return videoStills;
}

const store = new Store();
// Hashed storage name of Library/SMS/sms.db inside an iOS backup; present in both
// encrypted and unencrypted backups once the backup has finished writing
const IOS_BACKUP_MESSAGES_BLOB = path.join("3d", "3d0d7e5fb2ce288813306e4d4636395e047a3d28");
const BACKUP_PASSWORD_ENV = "IMESSAGE_EXPORTER_BACKUP_PASSWORD";
const BACKUP_PASSWORD_REQUIRED_ERROR =
  "No terminal available to prompt for the iOS backup password";
const INVALID_BACKUP_PASSWORD_ERROR = "The iOS backup password was incorrect";

// Utility functions for filtering
function normalizeIdentifier(identifier) {
  let normalized = identifier.replace(/[+\s().-]/g, "");

  // For emails, convert to lowercase for case-insensitive matching
  if (normalized.includes("@")) {
    normalized = normalized.toLowerCase();
  }

  return normalized;
}

function identifiersMatch(filter, handle) {
  // Check for exact match first
  if (filter === handle) {
    return true;
  }

  // For phone numbers (both long and short), try intelligent matching
  const bothAreNumeric =
    !handle.includes("@") && !filter.includes("@") && /^\d+$/.test(handle) && /^\d+$/.test(filter);

  if (bothAreNumeric) {
    // For long phone numbers (10+ digits), use suffix matching
    if (handle.length >= 10 && filter.length >= 10) {
      const handleSuffix = handle.slice(-10);
      const filterSuffix = filter.slice(-10);
      return handleSuffix === filterSuffix;
    }

    // For shorter numbers (5-9 digits), try suffix matching with the shorter length
    // This handles toll-free numbers, short codes, etc.
    if (handle.length >= 5 && filter.length >= 5) {
      const minLen = Math.min(handle.length, filter.length);
      const handleSuffix = handle.slice(-minLen);
      const filterSuffix = filter.slice(-minLen);
      return handleSuffix === filterSuffix;
    }
  }

  return false;
}

function extractIdentifiersFromFilename(filename) {
  // Remove .txt extension
  const nameWithoutExt = filename.replace(/\.txt$/, "");

  // Split by common separators and clean up
  const parts = nameWithoutExt.split(/[_\-\s,]+/).filter((part) => part.length > 0);

  const identifiers = [];
  for (const part of parts) {
    // Check if it looks like an email
    if (part.includes("@")) {
      identifiers.push(part);
    }
    // Check if it looks like a phone number (5+ digits)
    else if (/\d{5,}/.test(part)) {
      // Extract the numeric part
      const numbers = part.match(/\d+/g);
      if (numbers) {
        identifiers.push(...numbers.filter((num) => num.length >= 5));
      }
    }
  }

  return identifiers;
}

let mainWindow;

// Define executables for different platforms and architectures
const EXECUTABLES = {
  darwin: {
    arm64: "imessage-exporter-mac-arm64",
    x64: "imessage-exporter-mac-x64",
  },
  win32: "imessage-exporter-win.exe",
};

// Application lifecycle
app.whenReady().then(() => {
  createWindow();

  app.on("activate", function () {
    if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 950,
    show: !SMOKE_TEST,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // The hidden window that makes video stills must not keep the app running
  mainWindow.on("closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  // In development, load from Vite dev server
  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
    mainWindow.webContents.openDevTools();
  } else {
    // In production, load from dist folder (relative to app root)
    const indexPath = path.join(__dirname, "..", "dist", "index.html");
    mainWindow.loadFile(indexPath);
  }

  if (SMOKE_TEST) {
    mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription) => {
      console.error(`SMOKE_TEST_FAIL renderer did-fail-load: ${errorCode} ${errorDescription}`);
      app.exit(1);
    });
  }

  mainWindow.webContents.on("did-finish-load", () => {
    if (SMOKE_TEST) {
      finishSmokeTest();
      return;
    }
    checkFullDiskAccess();
  });
}

// The page that makes video stills is only ever loaded by an export, so a
// packaged build proves here that it can make one
async function finishSmokeTest() {
  const video = process.env.IMESSAGE_EXPORTER_SMOKE_TEST_VIDEO;
  if (video && !(await getVideoStills().make(video, `${video}.jpeg`))) {
    console.error("SMOKE_TEST_FAIL no still could be made of the sample video");
    app.exit(1);
    return;
  }
  console.log("SMOKE_TEST_OK");
  app.exit(0);
}

async function checkFullDiskAccess() {
  const hasAccess = await checkFullDiskAccessPermission();
  if (!hasAccess) {
    mainWindow.webContents.send("show-permissions-modal");
  }
}

async function checkFullDiskAccessPermission() {
  if (process.platform === "darwin") {
    const protectedDirs = [
      path.join(app.getPath("home"), "Library", "Messages"),
      path.join(app.getPath("home"), "Library", "Mail"),
      path.join(app.getPath("home"), "Library", "Safari"),
      path.join(app.getPath("home"), "Library", "Cookies"),
      path.join(app.getPath("home"), "Library", "HomeKit"),
      path.join(app.getPath("home"), "Library", "IdentityServices"),
    ];

    for (const dir of protectedDirs) {
      try {
        await fs.readdir(dir);
        return true; // If we can read any directory, we have full disk access
      } catch (err) {
        if (err.code !== "ENOENT") {
          // Ignore "no such file or directory" errors
          console.log(`Access denied to ${dir}`);
        }
        // Continue checking other directories
      }
    }
    return false; // If we couldn't read any of the directories, we don't have full disk access
  }
  return true; // For non-macOS platforms
}

// IPC Handlers
// System information
ipcMain.handle("get-platform", () => {
  return process.platform;
});

ipcMain.handle("open-system-preferences", () => {
  shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles");
});

ipcMain.handle("check-full-disk-access", checkFullDiskAccessPermission);

ipcMain.handle("restart-app", () => {
  app.relaunch();
  app.exit(0);
});

// File and folder operations
ipcMain.handle("open-external-link", (event, url) => shell.openExternal(url));
ipcMain.handle("show-item-in-folder", (event, filePath) => shell.showItemInFolder(filePath));

ipcMain.handle("expand-path", async (event, inputPath) => {
  if (process.platform === "win32") {
    return inputPath.replace(/%([^%]+)%/g, (_, n) => process.env[n]);
  } else {
    return inputPath.replace(/^~/, os.homedir());
  }
});

ipcMain.handle("check-path-exists", async (event, checkPath) => {
  try {
    await fs.access(checkPath);
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle("get-nested-folders", async (event, folderPath) => {
  try {
    const entries = await fs.readdir(folderPath, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(folderPath, entry.name));
  } catch (error) {
    console.error("Error getting nested folders:", error);
    return [];
  }
});

ipcMain.handle("get-documents-folder", () => app.getPath("documents"));

ipcMain.handle("select-folder", async (event, currentPath, type) => {
  let defaultPath = app.getPath("documents");

  if (currentPath) {
    try {
      await fs.access(currentPath);
      defaultPath = currentPath;
    } catch {
      console.error(`Current path does not exist: ${currentPath}`);
    }
  } else if (type === "input") {
    defaultPath = store.get("lastInputFolder", defaultPath);
  } else if (type === "output") {
    defaultPath = store.get("lastOutputFolder", defaultPath);
  }

  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory"],
    defaultPath: defaultPath,
  });

  if (result.canceled) {
    return null;
  } else {
    const selectedPath = result.filePaths[0];
    if (type === "input") {
      store.set("lastInputFolder", selectedPath);
    } else if (type === "output") {
      store.set("lastOutputFolder", selectedPath);
    }
    return selectedPath;
  }
});

// Store operations
ipcMain.handle("get-last-input-folder", () => store.get("lastInputFolder", ""));
ipcMain.handle("get-last-output-folder", () =>
  store.get("lastOutputFolder", app.getPath("documents")),
);
ipcMain.handle("save-last-input-folder", (event, folder) => store.set("lastInputFolder", folder));
ipcMain.handle("save-last-output-folder", (event, folder) => store.set("lastOutputFolder", folder));

// Backup folder operations
ipcMain.handle("get-default-messages-folder", () => {
  return getDefaultMessagesFolder();
});

ipcMain.handle("scan-iphone-backups", async () => {
  const locations = resolveBackupLocations();
  if (locations.length === 0) {
    return { success: false, backups: [] };
  }
  // Active folders (read through the link when the location was moved) plus
  // any "Backup (old)" folders set aside by a location move
  const backupPaths = await getScannableBackupPaths(locations);

  try {
    const backups = [];
    const seenIds = new Set();

    for (const backupPath of backupPaths) {
      try {
        await fs.access(backupPath);

        const entries = await fs.readdir(backupPath, { withFileTypes: true });
        const backupDirs = entries.filter((entry) => entry.isDirectory());

        for (const entry of backupDirs) {
          // Deduplicate by folder name in case both paths point to the same backup
          if (seenIds.has(entry.name)) continue;
          seenIds.add(entry.name);

          const fullPath = path.join(backupPath, entry.name);
          const stats = await fs.stat(fullPath);

          let isComplete = true;
          try {
            await fs.access(path.join(fullPath, IOS_BACKUP_MESSAGES_BLOB));
          } catch {
            isComplete = false;
          }

          // Finder reuses one folder per device, so the folder's birthtime is the
          // first-ever backup. Status.plist is rewritten when each backup finishes,
          // making its mtime the date of the latest backup.
          let backupDate = stats.mtime;
          try {
            const statusStats = await fs.stat(path.join(fullPath, "Status.plist"));
            backupDate = statusStats.mtime;
          } catch {
            // Incomplete backup without Status.plist; the folder itself is the best guess
          }

          backups.push({
            id: entry.name,
            path: fullPath,
            folderName: entry.name,
            backupDate,
            isComplete,
          });
        }
      } catch {
        // This backup path doesn't exist, skip it
      }
    }

    // Sort by creation date, newest first
    const sortedBackups = backups.toSorted((a, b) => b.backupDate - a.backupDate);

    return { success: true, backups: sortedBackups };
  } catch (error) {
    return { success: false, backups: [], error: error.message };
  }
});

// Backup location operations (move iTunes/Apple Devices/Finder backups to another drive)
function resolveBackupLocations() {
  return getDefaultBackupLocations({
    platform: process.platform,
    home: app.getPath("home"),
    appData: app.getPath("appData"),
  });
}

function findBackupLocation(locationId) {
  return resolveBackupLocations().find((location) => location.id === locationId) || null;
}

function getBackupLocationErrorMessage(error) {
  if (error?.friendly) return error.message;
  if (error?.code === "EBUSY" || error?.code === "EPERM" || error?.code === "EACCES") {
    return "A file in the backup folder is in use or protected. Quit iTunes, Apple Devices, or Finder, then try again.";
  }
  return error?.message || "Something went wrong while moving the backup folder.";
}

ipcMain.handle("get-backup-locations", async () => {
  try {
    const locations = await Promise.all(resolveBackupLocations().map(getBackupLocationStatus));
    return { success: true, locations };
  } catch (error) {
    return { success: false, locations: [], error: getBackupLocationErrorMessage(error) };
  }
});

ipcMain.handle("relocate-backup-location", async (event, locationId, targetBase) => {
  const location = findBackupLocation(locationId);
  if (!location) return { success: false, error: "Unknown backup location." };
  try {
    const status = await relocateBackupLocation({
      location,
      targetBase,
      platform: process.platform,
    });
    return { success: true, location: status };
  } catch (error) {
    return { success: false, error: getBackupLocationErrorMessage(error) };
  }
});

ipcMain.handle("revert-backup-location", async (event, locationId) => {
  const location = findBackupLocation(locationId);
  if (!location) return { success: false, error: "Unknown backup location." };
  try {
    const status = await revertBackupLocation({ location, platform: process.platform });
    return { success: true, location: status };
  } catch (error) {
    return { success: false, error: getBackupLocationErrorMessage(error) };
  }
});

ipcMain.handle("list-stored-backups", async (event, locationId) => {
  const location = findBackupLocation(locationId);
  if (!location) return { success: false, backups: [], error: "Unknown backup location." };
  try {
    const backups = await listStoredBackups(location);
    return { success: true, backups };
  } catch (error) {
    return { success: false, backups: [], error: getBackupLocationErrorMessage(error) };
  }
});

ipcMain.handle("delete-stored-backup", async (event, locationId, source, folderName) => {
  const location = findBackupLocation(locationId);
  if (!location) return { success: false, error: "Unknown backup location." };
  try {
    await deleteStoredBackup({ location, source, folderName });
    return { success: true };
  } catch (error) {
    return { success: false, error: getBackupLocationErrorMessage(error) };
  }
});

// Image converter operations. Only Windows needs one installed: macOS converts
// HEIC photos with its built-in sips.
ipcMain.handle("get-image-converter-status", async () => {
  if (process.platform !== "win32") return { needed: false, available: true };
  return { needed: true, available: (await findMagickDirectory()) !== null };
});

let imageConverterInstall = null;
ipcMain.handle("install-image-converter", () => {
  if (process.platform !== "win32") return { success: true };
  // One install at a time, however often the button is clicked
  imageConverterInstall ??= (async () => {
    try {
      const installerPath = await findBundledInstaller(getImageMagickInstallerFolders());
      return await installImageMagick({ installerPath });
    } catch (error) {
      return { success: false, error: error.message || "ImageMagick could not be installed." };
    } finally {
      imageConverterInstall = null;
    }
  })();
  return imageConverterInstall;
});

// iMessage exporter operations
ipcMain.handle("list-contacts", async (event, inputFolder, options = {}) => {
  const executablePath = getResourcePath();
  const source = await getMessagesSource(inputFolder);
  const env = await getExporterEnv(options.backupPassword);

  return new Promise((resolve) => {
    // spawn streams output instead of buffering it like execFile, whose maxBuffer cap
    // large contact lists exceed ("stdout maxBuffer length exceeded")
    const listProcess = spawn(executablePath, ["-b", ...messagesSourceArgs(source), "-n"], { env });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const fail = (errorText) => {
      if (settled) return;
      settled = true;
      const errorCode = getExporterErrorCode(errorText);
      resolve({
        success: false,
        error: getFriendlyExporterError(errorText, "Failed to load contacts"),
        ...(errorCode ? { errorCode } : {}),
      });
    };

    // Collect raw Buffers and decode once at the end so multi-byte characters
    // (emoji in contact names) split across chunk boundaries stay intact
    listProcess.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    listProcess.stderr.on("data", (chunk) => stderrChunks.push(chunk));

    listProcess.on("error", (error) => fail(error.message || "Failed to launch the exporter."));

    listProcess.on("close", (code, signal) => {
      if (settled) return;
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        const exitReason = signal
          ? `Process terminated by signal ${signal}`
          : `Process exited with code ${code}`;
        fail([stderr, exitReason].filter(Boolean).join("\n"));
        return;
      }
      settled = true;
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const contacts = stdout
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => {
          const parts = line.split("|");
          if (parts[0] === "CONTACT") {
            // CONTACT format: CONTACT|contact_id|message_count|first_date|last_date|chat_ids|display_name
            const [
              type,
              contact,
              messageCount,
              firstMessageDate,
              lastMessageDate,
              chatIds,
              displayName,
            ] = parts;
            return {
              type,
              contact,
              messageCount: parseInt(messageCount),
              firstMessageDate,
              lastMessageDate,
              chatIds,
              displayName: displayName || undefined,
            };
          } else if (parts[0] === "GROUP") {
            // GROUP format: GROUP|name|message_count|first_date|last_date|participants|chat_ids|participant_handles
            const [
              type,
              contact,
              messageCount,
              firstMessageDate,
              lastMessageDate,
              participants,
              chatIds,
              participantHandles,
            ] = parts;
            return {
              type,
              contact,
              messageCount: parseInt(messageCount),
              firstMessageDate,
              lastMessageDate,
              participants,
              chatIds,
              participantHandles: participantHandles || undefined,
            };
          } else {
            // Skip any other lines (like Total DMs, Total Group Chats, etc.)
            return null;
          }
        })
        .filter((contact) => contact !== null)
        .toSorted((a, b) => {
          const dateA = new Date(a.lastMessageDate).getTime() || 0;
          const dateB = new Date(b.lastMessageDate).getTime() || 0;
          return dateB - dateA;
        });
      resolve({ success: true, contacts });
    });
  });
});

ipcMain.handle("run-exporter", async (event, exportParams) => {
  const {
    inputFolder,
    outputFolder,
    startDate,
    endDate,
    selectedContacts,
    selectedChatIds,
    backupPassword,
    debugMode,
    isFullExport,
    isFilteredExport,
  } = exportParams;

  try {
    const uniqueTempFolder = await createUniqueFolder(outputFolder);
    const uniqueZipPath = await getUniqueZipPath(outputFolder);
    const executablePath = getResourcePath();
    const source = await getMessagesSource(inputFolder);
    const exporterEnv = await getExporterEnv(backupPassword);

    let params = [];
    // A book shows a picture of each video, and the videos themselves would
    // bloat the upload. The exporter asks this app for the pictures.
    params.push("-f", "txt", "-c", "basic", "-b", "--video-stills");
    params.push(...messagesSourceArgs(source), "-o", uniqueTempFolder);
    params.push(...dateRangeArgs(startDate, endDate));

    if (!isFullExport && selectedChatIds && selectedChatIds.length > 0) {
      params.push("--chat-ids", selectedChatIds.join(","));
    } else if (
      !isFullExport &&
      !isFilteredExport &&
      selectedContacts &&
      selectedContacts.length > 0
    ) {
      const contactsString = selectedContacts
        .map((contact) => (contact.includes(",") ? `"${contact}"` : contact))
        .join(";");
      params.push("-t", contactsString);
    }

    // One progress channel for the whole run: the CLI's own progress is scaled
    // into the first part of the bar, and zipping/cleanup fill the rest, so the
    // renderer never shows 100% while work is still happening.
    const sendProgress = createProgressThrottle((progress) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("export-progress", progress);
      }
    });

    return new Promise((resolve) => {
      const exportProcess = spawn(executablePath, params, { env: exporterEnv });
      let stdout = "";
      let stderr = "";

      // An answer can cross with the exporter stopping
      exportProcess.stdin.on("error", () => {});

      // Listen for progress updates and requests from the Rust exporter. Read
      // by line: a request cut in two would leave the exporter waiting.
      createInterface({ input: exportProcess.stdout }).on("line", (line) => {
        stdout += `${line}\n`;
        if (answerStillRequest(line, getVideoStills().make, exportProcess.stdin)) return;
        if (line.startsWith("PROGRESS_JSON: ")) {
          try {
            const progressData = JSON.parse(line.substring("PROGRESS_JSON: ".length));
            sendProgress(mapExporterProgress(progressData));
          } catch {
            // Ignore JSON parse errors
          }
        }
      });

      exportProcess.stderr.on("data", (data) => {
        const output = data.toString();
        stderr += output;

        // Also check stderr for progress updates (Rust might write there)
        const lines = output.split("\n");
        for (const line of lines) {
          if (line.startsWith("PROGRESS_JSON: ")) {
            try {
              const progressData = JSON.parse(line.substring("PROGRESS_JSON: ".length));
              sendProgress(mapExporterProgress(progressData));
            } catch {
              // Ignore JSON parse errors
            }
          }
        }
      });

      exportProcess.on("close", async (code) => {
        getVideoStills().close();
        const error = code !== 0 ? new Error(`Process exited with code ${code}`) : null;
        const command = `"${executablePath}" ${params.join(" ")}`;
        const debugLogContent = debugMode
          ? `Command: ${command}\n\nOutput:\n${stdout}\n\nErrors:\n${stderr}${error ? "\n\nError:\n" + error.message : ""}`
          : null;

        if (error) {
          if (debugMode) {
            const { fullPath: debugLogPath } = await createUniqueName(
              outputFolder,
              "debug",
              ".log",
            );
            await fs.writeFile(debugLogPath, debugLogContent);
          }
          await deleteTempFolder(uniqueTempFolder);
          const errorText = [stderr, stdout, error.message].filter(Boolean).join("\n");
          const errorCode = getExporterErrorCode(errorText);
          resolve({
            success: false,
            error: `${getFriendlyExporterError(errorText, error.message)}${
              debugMode ? " Debug log has been written to the export folder." : ""
            }`,
            ...(errorCode ? { errorCode } : {}),
          });
        } else {
          try {
            // The CLI is done, but the export is not: files still need to be
            // renamed, filtered, zipped, and cleaned up.
            sendProgress(finalizingProgress(), { force: true });

            if (stdout.includes("No chatrooms were found with the supplied contacts.")) {
              if (debugMode) {
                const { fullPath: debugLogPath } = await createUniqueName(
                  outputFolder,
                  "debug",
                  ".log",
                );
                await fs.writeFile(debugLogPath, debugLogContent);
              }
              await deleteTempFolder(uniqueTempFolder);
              resolve({
                success: false,
                errorCode: "NO_CHAT_MATCH",
                error:
                  "No chats were found with the supplied contacts." +
                  (debugMode ? " Debug log has been written to the export folder." : ""),
              });
              return;
            }

            await sanitizeFileNames(uniqueTempFolder);

            let filteringLog = "";
            if (isFilteredExport && selectedContacts && selectedContacts.length > 0) {
              filteringLog = await filterExportedFiles(uniqueTempFolder, selectedContacts);
            }

            if (debugMode) {
              const fullDebugContent =
                debugLogContent +
                (filteringLog ? "\n\n=== FILTERING LOG ===\n" + filteringLog : "");
              await fs.writeFile(path.join(uniqueTempFolder, "debug.log"), fullDebugContent);
            }

            // Check if we actually exported any messages (excluding orphaned.txt)
            const files = await fs.readdir(uniqueTempFolder);
            const txtFiles = files.filter(
              (file) => file.endsWith(".txt") && file !== "orphaned.txt",
            );
            const hasMessages = txtFiles.length > 0;

            if (!hasMessages) {
              // No messages found - don't create zip, just clean up and return
              await deleteTempFolder(uniqueTempFolder);
              resolve({ success: true, hasMessages: false });
              return;
            }

            const finalZipPath = await zipFolder(uniqueTempFolder, uniqueZipPath, sendProgress);
            sendProgress(completeProgress(), { force: true });
            resolve({ success: true, zipPath: finalZipPath, hasMessages });
          } catch (err) {
            if (debugMode) {
              const { fullPath: debugLogPath } = await createUniqueName(
                outputFolder,
                "debug",
                ".log",
              );
              await fs.writeFile(debugLogPath, debugLogContent);
            }
            await deleteTempFolder(uniqueTempFolder);
            const errorText = [stderr, stdout, err.message].filter(Boolean).join("\n");
            const errorCode = getExporterErrorCode(errorText);
            resolve({
              success: false,
              error: `${getFriendlyExporterError(errorText, err.message)}${
                debugMode ? " Debug log has been written to the export folder." : ""
              }`,
              ...(errorCode ? { errorCode } : {}),
            });
          }
        }
      });
    });
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Utility functions
async function getExporterEnv(backupPassword) {
  let env = process.env;
  if (process.platform === "win32") {
    // The exporter only finds ImageMagick through PATH, which can be missing
    // it right after an install, so point it at wherever magick.exe really is
    try {
      const magick = await findMagickDirectory();
      if (magick && !magick.onPath) {
        env = withDirectoryOnPath(env, magick.directory);
      }
    } catch {
      // Not finding a converter must never block an export
    }
  }
  return backupPassword ? { ...env, [BACKUP_PASSWORD_ENV]: backupPassword } : env;
}

// electron-builder puts the ImageMagick installer next to the app executable
// (win.extraFiles) and in the resources folder (extraResources)
function getImageMagickInstallerFolders() {
  return app.isPackaged
    ? [path.dirname(process.execPath), process.resourcesPath]
    : [path.join(__dirname, "..", "resources")];
}

function getExporterErrorCode(output) {
  if (output.includes(BACKUP_PASSWORD_REQUIRED_ERROR)) {
    return "ENCRYPTED_BACKUP_PASSWORD_REQUIRED";
  }
  if (output.includes(INVALID_BACKUP_PASSWORD_ERROR)) {
    return "INVALID_BACKUP_PASSWORD";
  }
  return null;
}

function getFriendlyExporterError(output, fallback) {
  const errorCode = getExporterErrorCode(output);
  if (errorCode === "ENCRYPTED_BACKUP_PASSWORD_REQUIRED") {
    return "This iPhone backup is encrypted. Enter the backup password to continue.";
  }
  if (errorCode === "INVALID_BACKUP_PASSWORD") {
    return "That backup password was not accepted. Try again.";
  }
  return output.trim() || fallback;
}

function getResourcePath() {
  const executableName = getExecutableName();
  return app.isPackaged
    ? path.join(process.resourcesPath, executableName)
    : path.join(__dirname, "..", "resources", executableName);
}

function getExecutableName() {
  if (process.platform === "darwin") {
    // Detect CPU architecture for macOS
    const arch = process.arch; // Will be 'arm64' for Apple Silicon or 'x64' for Intel
    return EXECUTABLES.darwin[arch] || EXECUTABLES.darwin.x64; // Default to x64 if arch not recognized
  }
  return EXECUTABLES[process.platform] || EXECUTABLES.win32; // Default to Windows executable if platform is not recognized
}

async function createUniqueFolder(basePath) {
  const { fullPath } = await createUniqueName(basePath, "imessage-export-temp");
  await fs.mkdir(fullPath, { recursive: true });
  return fullPath;
}

async function getUniqueZipPath(basePath) {
  const { fullPath } = await createUniqueName(basePath, "imessage-export", ".zip");
  return fullPath;
}

async function createUniqueName(basePath, prefix, extension = "") {
  let counter = 2; // Start at 2
  let uniqueName = prefix;
  let fullPath = path.join(basePath, uniqueName + extension);

  try {
    await fs.access(fullPath);
    // If the file exists without a number, immediately move to numbered versions
    uniqueName = `${prefix}(${counter})`;
    fullPath = path.join(basePath, uniqueName + extension);
    counter++;
  } catch {
    // If the file doesn't exist, we can use the name without a number
    return { uniqueName, fullPath };
  }

  while (true) {
    try {
      await fs.access(fullPath);
      uniqueName = `${prefix}(${counter})`;
      fullPath = path.join(basePath, uniqueName + extension);
      counter++;
    } catch {
      break;
    }
  }

  return { uniqueName, fullPath };
}

function getDefaultMessagesFolder() {
  return process.platform === "darwin" ? path.join(app.getPath("home"), "Library", "Messages") : "";
}

function getMessagesSource(inputFolder) {
  return resolveMessagesSource(inputFolder, { defaultMessagesFolder: getDefaultMessagesFolder() });
}

async function sanitizeFileNames(directory) {
  try {
    const files = await fs.readdir(directory);
    for (const file of files) {
      if (file.endsWith(".txt")) {
        const oldPath = path.join(directory, file);
        const newFileName = sanitizeFileName(file);
        const newPath = path.join(directory, newFileName);

        if (oldPath !== newPath) {
          await fs.rename(oldPath, newPath);
        }
      }
    }
  } catch (error) {
    console.error("Error sanitizing file names:", error);
  }
}

function sanitizeFileName(fileName) {
  // Remove emoji and special characters, replace spaces with underscores
  return fileName
    .replace(/[\u{1F600}-\u{1F64F}]/gu, "") // Remove emoji
    .replace(/[\u{1F300}-\u{1F5FF}]/gu, "") // Remove symbols & pictographs
    .replace(/[\u{1F680}-\u{1F6FF}]/gu, "") // Remove transport & map symbols
    .replace(/[\u{2600}-\u{26FF}]/gu, "") // Remove miscellaneous symbols
    .replace(/[\u{2700}-\u{27BF}]/gu, "") // Remove dingbats
    .replace(/_+/g, "_") // Replace multiple underscores with a single one
    .replace(/^_|_$/g, "") // Remove leading and trailing underscores
    .replace(/^\.+|\.+$/g, "") // Remove leading and trailing dots
    .replace(/\.{2,}/g, "."); // Replace multiple dots with a single one
}

async function zipFolder(folderPath, zipPath, onProgress = () => {}) {
  // Measure up front so zip progress has a stable denominator; archiver's own
  // total grows while it is still discovering entries.
  const { totalBytes } = await measureFolder(folderPath);
  onProgress(zipProgress(0, totalBytes), { force: true });

  const output = createWriteStream(zipPath);
  const archive = archiver("zip");

  return new Promise((resolve, reject) => {
    output.on("close", async () => {
      onProgress(zipProgress(totalBytes, totalBytes), { force: true });
      onProgress(cleanupProgress(), { force: true });
      await deleteTempFolder(folderPath);
      resolve(zipPath);
    });
    archive.on("error", reject);
    archive.on("progress", (data) => {
      onProgress(zipProgress(data.fs.processedBytes, totalBytes));
    });

    archive.pipe(output);
    archive.directory(folderPath, false);
    archive.finalize();
  });
}

async function deleteTempFolder(folderPath) {
  try {
    await rm(folderPath, { recursive: true, force: true });
  } catch (error) {
    console.error("Error deleting temp folder:", error);
  }
}

async function filterExportedFiles(tempFolder, selectedContacts) {
  const logMessages = [];

  try {
    const files = await fs.readdir(tempFolder);
    const txtFiles = files.filter((file) => file.endsWith(".txt"));

    logMessages.push(`Starting filtered export cleanup...`);
    logMessages.push(`Found ${txtFiles.length} conversation files to process`);
    logMessages.push(`Selected contacts: ${JSON.stringify(selectedContacts, null, 2)}`);

    // Helper function to check if a group matches
    const isGroupMatch = (filename, selectedContact) => {
      if (!Array.isArray(selectedContact)) return false;

      const filenameIdentifiers = extractIdentifiersFromFilename(filename);
      const normalizedFilename = filenameIdentifiers.map(normalizeIdentifier);
      const normalizedSelected = selectedContact.map(normalizeIdentifier);

      // Check if all selected contacts have a match in the filename
      return (
        normalizedSelected.every((selectedId) =>
          normalizedFilename.some((filenameId) => identifiersMatch(selectedId, filenameId)),
        ) && normalizedSelected.length === normalizedFilename.length
      );
    };

    // Helper function to check if an individual contact matches EXACTLY (no group chats)
    const isIndividualMatch = (filename, selectedContact) => {
      if (Array.isArray(selectedContact)) return false;

      const filenameIdentifiers = extractIdentifiersFromFilename(filename);
      const normalizedFilename = filenameIdentifiers.map(normalizeIdentifier);
      const normalizedSelected = normalizeIdentifier(selectedContact);

      // For individual contacts, the file should contain EXACTLY one identifier that matches
      const result =
        normalizedFilename.length === 1 &&
        normalizedFilename.some((filenameId) => identifiersMatch(normalizedSelected, filenameId));

      return result;
    };

    // Determine which files to keep
    const filesToKeep = new Set();

    logMessages.push(`\nAnalyzing conversation files...`);
    for (const txtFile of txtFiles) {
      const shouldKeep = selectedContacts.some((selectedContact) => {
        if (Array.isArray(selectedContact)) {
          return isGroupMatch(txtFile, selectedContact);
        } else {
          return isIndividualMatch(txtFile, selectedContact);
        }
      });

      if (shouldKeep) {
        filesToKeep.add(txtFile);
        // Log which contact type matched
        const matchingContact = selectedContacts.find((selectedContact) => {
          if (Array.isArray(selectedContact)) {
            return isGroupMatch(txtFile, selectedContact);
          } else {
            return isIndividualMatch(txtFile, selectedContact);
          }
        });

        if (Array.isArray(matchingContact)) {
          logMessages.push(
            `✓ Keeping group chat file: ${txtFile} (matches ${matchingContact.join(", ")})`,
          );
        } else {
          logMessages.push(
            `✓ Keeping individual chat file: ${txtFile} (matches ${matchingContact})`,
          );
        }
      } else {
        logMessages.push(`✗ Will delete unmatched file: ${txtFile}`);
      }
    }

    // Delete files that don't match selected contacts
    logMessages.push(`\nDeleting unmatched conversation files...`);
    for (const txtFile of txtFiles) {
      if (!filesToKeep.has(txtFile)) {
        const filePath = path.join(tempFolder, txtFile);
        await fs.unlink(filePath);
        logMessages.push(`Deleted: ${txtFile}`);
      }
    }

    // Handle attachments folder - only keep attachments referenced by kept files
    const attachmentsFolder = path.join(tempFolder, "attachments");
    try {
      await fs.access(attachmentsFolder);

      // Read all kept txt files to find referenced attachments
      const referencedAttachmentPaths = new Set();

      logMessages.push(`\nScanning kept files for attachment references...`);
      for (const keptFile of filesToKeep) {
        const filePath = path.join(tempFolder, keptFile);
        const content = await fs.readFile(filePath, "utf8");
        const lines = content.split("\n");
        let attachmentCount = 0;

        for (const line of lines) {
          const trimmedLine = line.trim();
          // Check if line looks like an attachment path (starts with "attachments\" or "attachments/")
          if (trimmedLine.startsWith("attachments\\") || trimmedLine.startsWith("attachments/")) {
            // Normalize path separators and add to referenced set
            const normalizedPath = trimmedLine.replace(/\\/g, "/");
            referencedAttachmentPaths.add(normalizedPath);
            attachmentCount++;
          }
        }

        if (attachmentCount > 0) {
          logMessages.push(`Found ${attachmentCount} attachment references in ${keptFile}`);
        }
      }

      logMessages.push(`Total unique attachments referenced: ${referencedAttachmentPaths.size}`);

      // Recursively process attachments folder to delete unreferenced files and empty folders
      const attachmentLog = await cleanupAttachmentsFolder(
        attachmentsFolder,
        referencedAttachmentPaths,
      );
      logMessages.push(...attachmentLog);
    } catch {
      // Attachments folder doesn't exist, which is fine
      logMessages.push("No attachments folder found");
    }

    logMessages.push(`\n=== FILTERING SUMMARY ===`);
    logMessages.push(`Kept ${filesToKeep.size} out of ${txtFiles.length} conversation files`);
    logMessages.push(`Deleted ${txtFiles.length - filesToKeep.size} conversation files`);
    logMessages.push(`Filtered export cleanup complete`);

    return logMessages.join("\n");
  } catch (error) {
    logMessages.push(`ERROR during filtering: ${error.message}`);
    logMessages.push(`Stack trace: ${error.stack}`);
    return logMessages.join("\n");
  }
}

async function cleanupAttachmentsFolder(attachmentsFolder, referencedAttachmentPaths) {
  const logMessages = [];

  try {
    // Get all subdirectories in attachments folder (like "25", "26", etc.)
    const attachmentSubdirs = await fs.readdir(attachmentsFolder, { withFileTypes: true });

    logMessages.push(
      `\nProcessing attachments folder with ${attachmentSubdirs.length} subdirectories...`,
    );

    for (const subdir of attachmentSubdirs) {
      if (subdir.isDirectory()) {
        const subdirPath = path.join(attachmentsFolder, subdir.name);
        const subdirFiles = await fs.readdir(subdirPath);
        let hasReferencedFiles = false;
        let keptCount = 0;
        let deletedCount = 0;

        // Check each file in the subdirectory
        for (const fileName of subdirFiles) {
          const relativePath = `attachments/${subdir.name}/${fileName}`;

          if (referencedAttachmentPaths.has(relativePath)) {
            hasReferencedFiles = true;
            keptCount++;
          } else {
            // Delete unreferenced file
            const filePath = path.join(subdirPath, fileName);
            await fs.unlink(filePath);
            deletedCount++;
          }
        }

        logMessages.push(
          `Subdirectory ${subdir.name}: kept ${keptCount}, deleted ${deletedCount} files`,
        );

        // If no files are left in the subdirectory, delete the subdirectory
        if (!hasReferencedFiles) {
          try {
            await fs.rmdir(subdirPath);
            logMessages.push(`Deleted empty attachment subdirectory: ${subdir.name}`);
          } catch (error) {
            // Directory might not be empty due to hidden files, etc.
            logMessages.push(`Could not delete subdirectory ${subdir.name}: ${error.message}`);
          }
        }
      }
    }

    // Check if attachments folder is now empty and delete if so
    try {
      const remainingItems = await fs.readdir(attachmentsFolder);
      if (remainingItems.length === 0) {
        await fs.rmdir(attachmentsFolder);
        logMessages.push("Deleted empty attachments folder");
      } else {
        logMessages.push(`Attachments folder still contains ${remainingItems.length} items`);
      }
    } catch (error) {
      logMessages.push(`Could not delete attachments folder: ${error.message}`);
    }
  } catch (error) {
    logMessages.push(`ERROR cleaning up attachments folder: ${error.message}`);
  }

  return logMessages;
}
