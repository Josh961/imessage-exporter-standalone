// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  findBundledInstaller,
  findMagickDirectory,
  getPathDirectories,
  installImageMagick,
  parseRegistryBinPath,
  withDirectoryOnPath,
} from "./image-converter.mjs";

// Everything is driven through injected lookups, so these run on any host
const INSTALL_DIR = String.raw`C:\Program Files\ImageMagick-7.1.1-Q16-HDRI`;
const MAGICK = String.raw`${INSTALL_DIR}\magick.exe`;

function existing(...files) {
  return (filePath) => Promise.resolve(files.includes(filePath));
}

describe("getPathDirectories", () => {
  it("reads PATH whatever its casing, dropping blanks and quotes", () => {
    expect(getPathDirectories({ Path: String.raw`C:\a;;"C:\b c"; C:\d ` })).toEqual([
      String.raw`C:\a`,
      String.raw`C:\b c`,
      String.raw`C:\d`,
    ]);
    expect(getPathDirectories({})).toEqual([]);
  });
});

describe("withDirectoryOnPath", () => {
  it("prepends to the existing PATH variable without adding a second one", () => {
    const env = withDirectoryOnPath({ Path: String.raw`C:\Windows`, OTHER: "1" }, INSTALL_DIR);

    expect(env).toEqual({ Path: String.raw`${INSTALL_DIR};C:\Windows`, OTHER: "1" });
  });

  it("creates PATH when there is none", () => {
    expect(withDirectoryOnPath({}, INSTALL_DIR)).toEqual({ PATH: INSTALL_DIR });
  });
});

describe("parseRegistryBinPath", () => {
  it("extracts the folder from reg query output", () => {
    const output = [
      "",
      String.raw`HKEY_LOCAL_MACHINE\SOFTWARE\ImageMagick\Current`,
      String.raw`    BinPath    REG_SZ    ${INSTALL_DIR}`,
      "",
    ].join("\r\n");

    expect(parseRegistryBinPath(output)).toBe(INSTALL_DIR);
  });

  it("returns null when the value is absent", () => {
    expect(parseRegistryBinPath("ERROR: The system was unable to find the key.")).toBeNull();
  });
});

describe("findMagickDirectory", () => {
  it("prefers a copy already on PATH", async () => {
    const registryBinPath = vi.fn();

    const result = await findMagickDirectory({
      env: { Path: String.raw`C:\Windows;${INSTALL_DIR}` },
      registryBinPath,
      programFilesInstalls: () => [],
      fileExists: existing(MAGICK),
    });

    expect(result).toEqual({ directory: INSTALL_DIR, onPath: true });
    expect(registryBinPath).not.toHaveBeenCalled();
  });

  it("falls back to the registered install when PATH does not have it", async () => {
    const result = await findMagickDirectory({
      env: { Path: String.raw`C:\Windows` },
      registryBinPath: () => INSTALL_DIR,
      programFilesInstalls: () => [],
      fileExists: existing(MAGICK),
    });

    expect(result).toEqual({ directory: INSTALL_DIR, onPath: false });
  });

  it("falls back to a Program Files install with no registry entry", async () => {
    const result = await findMagickDirectory({
      env: {},
      registryBinPath: () => null,
      programFilesInstalls: () => [INSTALL_DIR],
      fileExists: existing(MAGICK),
    });

    expect(result).toEqual({ directory: INSTALL_DIR, onPath: false });
  });

  it("ignores a registered install without magick.exe, such as ImageMagick 6", async () => {
    const legacyDir = String.raw`C:\Program Files\ImageMagick-6.9.13-Q16`;

    const result = await findMagickDirectory({
      env: { Path: legacyDir },
      registryBinPath: () => legacyDir,
      programFilesInstalls: () => [legacyDir],
      fileExists: existing(String.raw`${legacyDir}\convert.exe`),
    });

    expect(result).toBeNull();
  });
});

describe("findBundledInstaller", () => {
  it("returns the first ImageMagick installer in the given folders", async () => {
    const listDirectory = (directory) => {
      if (directory === "missing") return Promise.reject(new Error("ENOENT"));
      if (directory === "app") return Promise.resolve(["iMessage Exporter.exe", "LICENSE.txt"]);
      return Promise.resolve(["app.asar", "ImageMagick-7.1.1-35-Q16-HDRI-x64-dll.exe"]);
    };

    const installer = await findBundledInstaller(["missing", "app", "resources"], listDirectory);

    expect(installer).toMatch(/^resources[\\/]ImageMagick-7\.1\.1-35-Q16-HDRI-x64-dll\.exe$/);
  });

  it("returns null when no folder has one", async () => {
    expect(await findBundledInstaller(["app"], () => Promise.resolve(["app.exe"]))).toBeNull();
  });
});

describe("installImageMagick", () => {
  it("fails without running anything when the installer is missing", async () => {
    const runElevated = vi.fn();

    const result = await installImageMagick({ installerPath: null, runElevated });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/installer that comes with this app is missing/);
    expect(runElevated).not.toHaveBeenCalled();
  });

  it("succeeds once magick is found after the installer runs", async () => {
    const runElevated = vi.fn().mockResolvedValue(0);
    const env = { Path: "" };

    const result = await installImageMagick({
      installerPath: "installer.exe",
      env,
      runElevated,
      findMagick: () => ({ directory: INSTALL_DIR, onPath: false }),
    });

    expect(result).toEqual({ success: true });
    expect(runElevated).toHaveBeenCalledWith("installer.exe", env);
  });

  it("does not trust a clean exit code when magick is still missing", async () => {
    const result = await installImageMagick({
      installerPath: "installer.exe",
      runElevated: () => 0,
      findMagick: () => null,
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/installer exit code 0/);
  });

  it("explains a declined Windows permission prompt", async () => {
    const result = await installImageMagick({
      installerPath: "installer.exe",
      runElevated: () => 1223,
      findMagick: () => null,
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/choose Yes/);
  });
});
