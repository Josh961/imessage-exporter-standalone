import { execFile, spawn } from "child_process";
import fs from "fs/promises";
import path from "path";

// On Windows the exporter converts HEIC photos by running ImageMagick's
// `magick`, which it only looks for on PATH. The NSIS installer normally sets
// ImageMagick up, but that can be skipped, fail, or leave a PATH this process
// never sees. These helpers find an existing install wherever it lives so it
// can be put on the exporter's PATH, and run the bundled ImageMagick installer
// on demand when there is none.
//
// Everything here is Windows-specific, so paths use path.win32 explicitly and
// the tests can run on any host.

const win = path.win32;
const MAGICK_EXECUTABLE = "magick.exe";
const REGISTRY_KEY = String.raw`HKLM\SOFTWARE\ImageMagick\Current`;
const INSTALLER_PATTERN = /^ImageMagick-.*\.exe$/i;
const INSTALLER_PATH_ENV = "IMESSAGE_EXPORTER_IMAGEMAGICK_INSTALLER";
// Windows' ERROR_CANCELLED, reused for "the elevated installer never started"
const INSTALL_NOT_STARTED_EXIT_CODE = 1223;
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

// Start-Process -Verb RunAs raises the Windows permission prompt, which the
// installer needs and a plain spawn cannot trigger. The installer path travels
// in an environment variable so no quoting of the path is needed.
const ELEVATED_INSTALL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `try { $p = Start-Process -FilePath $env:${INSTALLER_PATH_ENV} -ArgumentList '/VERYSILENT','/NORESTART','/SUPPRESSMSGBOXES' -Verb RunAs -Wait -PassThru } catch { exit ${INSTALL_NOT_STARTED_EXIT_CODE} }`,
  "exit $p.ExitCode",
].join("; ");

// Windows environment variable names are case-insensitive, but a plain object
// copy of process.env is not
function envKey(env, name) {
  const wanted = name.toUpperCase();
  return Object.keys(env).find((key) => key.toUpperCase() === wanted);
}

function envValue(env, name) {
  const key = envKey(env, name);
  return key ? env[key] : undefined;
}

function systemTool(env, ...segments) {
  return win.join(envValue(env, "SystemRoot") || String.raw`C:\Windows`, "System32", ...segments);
}

export function getPathDirectories(env) {
  return (envValue(env, "PATH") ?? "")
    .split(win.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
}

export function withDirectoryOnPath(env, directory) {
  const key = envKey(env, "PATH") ?? "PATH";
  const current = env[key];
  return { ...env, [key]: current ? `${directory}${win.delimiter}${current}` : directory };
}

export function parseRegistryBinPath(output) {
  const match = /^\s*BinPath\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(output);
  return match ? match[1] : null;
}

function readRegistryBinPath(env) {
  return new Promise((resolve) => {
    execFile(
      systemTool(env, "reg.exe"),
      ["query", REGISTRY_KEY, "/v", "BinPath", "/reg:64"],
      { windowsHide: true },
      (error, stdout) => resolve(error ? null : parseRegistryBinPath(stdout)),
    );
  });
}

async function listProgramFilesInstalls(env) {
  const roots = new Set(
    [envValue(env, "ProgramW6432"), envValue(env, "ProgramFiles")].filter(Boolean),
  );
  const installs = [];
  for (const root of roots) {
    let names;
    try {
      names = await fs.readdir(root);
    } catch {
      continue;
    }
    // Newest version first
    const matching = names
      .filter((name) => /^ImageMagick-/i.test(name))
      .toSorted()
      .toReversed();
    installs.push(...matching.map((name) => win.join(root, name)));
  }
  return installs;
}

async function isFile(filePath) {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

// Returns { directory, onPath } for the first folder holding magick.exe, or
// null. PATH wins so the exporter keeps using whatever the user set up; the
// registry and Program Files cover installs this process's PATH does not show.
export async function findMagickDirectory({
  env = process.env,
  registryBinPath = () => readRegistryBinPath(env),
  programFilesInstalls = () => listProgramFilesInstalls(env),
  fileExists = isFile,
} = {}) {
  const firstWithMagick = async (directories) => {
    for (const directory of directories) {
      if (await fileExists(win.join(directory, MAGICK_EXECUTABLE))) {
        return directory;
      }
    }
    return null;
  };

  const onPath = await firstWithMagick(getPathDirectories(env));
  if (onPath) return { directory: onPath, onPath: true };

  const installed = await firstWithMagick(
    [await registryBinPath(), ...(await programFilesInstalls())].filter(Boolean),
  );
  return installed ? { directory: installed, onPath: false } : null;
}

export async function findBundledInstaller(
  directories,
  listDirectory = (directory) => fs.readdir(directory),
) {
  for (const directory of directories) {
    let names;
    try {
      names = await listDirectory(directory);
    } catch {
      continue;
    }
    const installer = names.find((name) => INSTALLER_PATTERN.test(name));
    if (installer) return path.join(directory, installer);
  }
  return null;
}

// Resolves with the installer's exit code, or null if it could not be run
function runInstallerElevated(installerPath, env) {
  return new Promise((resolve) => {
    const child = spawn(
      systemTool(env, "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", ELEVATED_INSTALL_SCRIPT],
      {
        env: { ...env, [INSTALLER_PATH_ENV]: installerPath },
        stdio: "ignore",
        timeout: INSTALL_TIMEOUT_MS,
        windowsHide: true,
      },
    );
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code));
  });
}

// Success is judged by magick.exe actually being there afterwards, not by the
// installer's exit code.
export async function installImageMagick({
  installerPath,
  env = process.env,
  runElevated = runInstallerElevated,
  findMagick = () => findMagickDirectory({ env }),
}) {
  if (!installerPath) {
    return {
      success: false,
      error:
        "The ImageMagick installer that comes with this app is missing. Reinstall iMessage Exporter and try again.",
    };
  }

  const exitCode = await runElevated(installerPath, env);
  if (await findMagick()) {
    return { success: true };
  }

  if (exitCode === INSTALL_NOT_STARTED_EXIT_CODE) {
    return {
      success: false,
      error: "The install did not start. When Windows asks whether to allow changes, choose Yes.",
    };
  }
  return {
    success: false,
    error: `ImageMagick could not be installed${
      exitCode === null ? "" : ` (installer exit code ${exitCode})`
    }. Try again, or restart your computer first.`,
  };
}
