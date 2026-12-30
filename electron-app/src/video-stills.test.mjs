// @vitest-environment node
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerStillRequest, createVideoStillMaker, parseRange } from "./video-stills.mjs";

let folder;
let source;
let output;

beforeEach(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "video-stills-"));
  source = path.join(folder, "clip");
  output = path.join(folder, "attachments", "1", "7.jpeg");
  await fs.writeFile(source, "0123456789");
});

afterEach(() => fs.rm(folder, { recursive: true, force: true }));

// Stands in for Electron: `runPage` is what the page does with a video's URL
function setUp(runPage, { load = () => Promise.resolve(), ...options } = {}) {
  let serve;
  const windows = [];
  class FakeWindow {
    destroyed = false;
    goneListeners = new Set();
    webContents = {
      executeJavaScript: (script) => {
        const url = JSON.parse(/^window\.makeStill\((.*)\)$/.exec(script)[1]);
        return runPage({
          url,
          read: (headers = {}, target = url) => serve(new Request(target, { headers })),
          crash: () => this.goneListeners.forEach((listener) => listener()),
        });
      },
      once: (_event, listener) => this.goneListeners.add(listener),
      off: (_event, listener) => this.goneListeners.delete(listener),
    };
    constructor() {
      windows.push(this);
    }
    loadURL() {
      return load(windows.length);
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
  }
  const onError = vi.fn();
  const maker = createVideoStillMaker({
    BrowserWindow: FakeWindow,
    session: {
      fromPartition: () => ({ protocol: { handle: (_scheme, handler) => (serve = handler) } }),
    },
    onError,
    ...options,
  });
  return { maker, windows, onError };
}

const jpeg = new Uint8Array([0xff, 0xd8, 0xff]);

describe("parseRange", () => {
  it("reads the ranges a browser asks for", () => {
    expect(parseRange(null, 10)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=0-", 10)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=4-", 10)).toEqual({ start: 4, end: 9 });
    expect(parseRange("bytes=2-5", 10)).toEqual({ start: 2, end: 5 });
    expect(parseRange("bytes=2-500", 10)).toEqual({ start: 2, end: 9 });
    expect(parseRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
  });

  it("turns down a range outside the file", () => {
    expect(parseRange("bytes=10-", 10)).toBeNull();
    expect(parseRange("bytes=5-2", 10)).toBeNull();
    expect(parseRange("bytes=-", 10)).toBeNull();
    expect(parseRange("bytes=0-1,4-5", 10)).toBeNull();
    expect(parseRange(null, 0)).toBeNull();
  });
});

describe("createVideoStillMaker", () => {
  it("writes the picture, making its folder, and keeps one window for the next video", async () => {
    const { maker, windows } = setUp(() => Promise.resolve(jpeg));
    expect(await maker.make(source, output)).toBe(true);
    expect(await maker.make(source, output)).toBe(true);
    expect(new Uint8Array(await fs.readFile(output))).toEqual(jpeg);
    expect(windows).toHaveLength(1);

    maker.close();
    expect(windows[0].destroyed).toBe(true);
    expect(await maker.make(source, output)).toBe(true);
    expect(windows).toHaveLength(2);
  });

  it("serves the video in parts, and only while its still is being made", async () => {
    let part;
    let full;
    let readLater;
    const { maker } = setUp(async ({ read }) => {
      part = await read({ range: "bytes=2-4" });
      full = await read();
      readLater = read;
      return jpeg;
    });
    await maker.make(source, output);

    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 2-4/10");
    expect(await part.text()).toBe("234");
    expect(await full.text()).toBe("0123456789");
    expect((await readLater()).status).toBe(404);
    expect((await readLater({}, "video-still://app/C:/secret.txt")).status).toBe(404);
  });

  it("reports a video that cannot be decoded and carries on in the same window", async () => {
    let broken = true;
    const { maker, windows, onError } = setUp(() =>
      broken ? Promise.reject(new Error("DECODER_ERROR")) : Promise.resolve(jpeg),
    );
    expect(await maker.make(source, output)).toBe(false);
    expect(onError).toHaveBeenCalledOnce();
    await expect(fs.access(output)).rejects.toThrow("ENOENT");

    broken = false;
    expect(await maker.make(source, output)).toBe(true);
    expect(windows).toHaveLength(1);
  });

  it.each([
    ["hangs", () => new Promise(() => {})],
    [
      "crashes",
      ({ crash }) => {
        setTimeout(crash, 0);
        return new Promise(() => {});
      },
    ],
  ])("replaces a window that %s", async (_name, misbehave) => {
    let first = true;
    const { maker, windows } = setUp(
      (page) => {
        if (!first) return Promise.resolve(jpeg);
        first = false;
        return misbehave(page);
      },
      { timeoutMs: 200 },
    );
    expect(await maker.make(source, output)).toBe(false);
    expect(windows[0].destroyed).toBe(true);
    expect(await maker.make(source, output)).toBe(true);
    expect(windows).toHaveLength(2);
  });
});

describe("a window that does not open", () => {
  it.each([
    ["never loads", () => new Promise(() => {})],
    ["fails to load", () => Promise.reject(new Error("ERR_FAILED"))],
  ])("is replaced when it %s", async (_name, misbehave) => {
    const { maker, windows } = setUp(() => Promise.resolve(jpeg), {
      load: (count) => (count === 1 ? misbehave() : Promise.resolve()),
      timeoutMs: 200,
    });
    expect(await maker.make(source, output)).toBe(false);
    expect(windows[0].destroyed).toBe(true);
    expect(await maker.make(source, output)).toBe(true);
  });
});

describe("answerStillRequest", () => {
  const request = 'VIDEO_STILL_JSON: {"source":"/a.mov","output":"/7.jpeg"}';

  it.each([
    ["ok\n", () => Promise.resolve(true)],
    ["failed\n", () => Promise.resolve(false)],
    ["failed\n", () => Promise.reject(new Error("unexpected"))],
  ])("answers %j", async (answer, result) => {
    const make = vi.fn(result);
    const exporterInput = { write: vi.fn() };
    expect(answerStillRequest(request, make, exporterInput)).toBe(true);
    await vi.waitFor(() => expect(exporterInput.write).toHaveBeenCalledOnce());
    expect(make).toHaveBeenCalledWith("/a.mov", "/7.jpeg");
    expect(exporterInput.write).toHaveBeenCalledWith(answer);
  });

  it("answers a request it cannot read, so the exporter never waits forever", () => {
    const exporterInput = { write: vi.fn() };
    expect(answerStillRequest("VIDEO_STILL_JSON: {", vi.fn(), exporterInput)).toBe(true);
    expect(exporterInput.write).toHaveBeenCalledWith("failed\n");
  });

  it("leaves every other line alone", () => {
    const exporterInput = { write: vi.fn() };
    expect(answerStillRequest('PROGRESS_JSON: {"phase":"x"}', vi.fn(), exporterInput)).toBe(false);
    expect(exporterInput.write).not.toHaveBeenCalled();
  });
});
