import { createReadStream } from "fs";
import fs from "fs/promises";
import path from "path";
import { Readable } from "stream";
import { fileURLToPath } from "url";

// Turns the videos in a conversation into pictures for the export, so a book
// shows a frame of the video and the export stays small.
//
// The exporter has no video decoder and customers' computers have no ffmpeg,
// but this app is a browser and brings one. A hidden window plays that part:
// it gets the video over a private scheme and gives back a JPEG
// (src/video-still-page.mjs).

const SCHEME = "video-still";
const ORIGIN = `${SCHEME}://app`;
const PAGE_MODULE = path.join(path.dirname(fileURLToPath(import.meta.url)), "video-still-page.mjs");
const PAGE_HTML = `<!doctype html><meta charset="utf-8"><script type="module" src="/page.mjs"></script>`;
const STILL_TIMEOUT_MS = 30_000;
const REQUEST_PREFIX = "VIDEO_STILL_JSON: ";

/** Must run before the app is ready. */
export function registerVideoStillScheme(protocol) {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true, stream: true } },
  ]);
}

/** The bytes a Range header asks for, as inclusive offsets, or null when it cannot be served. */
export function parseRange(header, size) {
  if (size === 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? "bytes=0-");
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : null;
}

async function serveVideo(filePath, request) {
  const { size } = await fs.stat(filePath);
  const range = parseRange(request.headers.get("range"), size);
  if (!range) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  }
  return new Response(Readable.toWeb(createReadStream(filePath, range)), {
    status: 206,
    headers: {
      "Accept-Ranges": "bytes",
      "Content-Length": String(range.end - range.start + 1),
      "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
      // Files in an iPhone backup have no extension. The real type is read
      // from the bytes whatever this says.
      "Content-Type": "video/mp4",
    },
  });
}

/**
 * Makes stills one at a time. Create it once: it owns the scheme. The window is
 * opened for the first video and replaced after a crash or a hang, so one bad
 * file costs only its own still.
 */
export function createVideoStillMaker({
  BrowserWindow,
  session,
  timeoutMs = STILL_TIMEOUT_MS,
  onError = () => {},
}) {
  const videos = new Map();
  let nextId = 1;
  let opened = null;

  // In memory, and apart from the session the app's own window uses
  const stillSession = session.fromPartition("video-stills");
  stillSession.protocol.handle(SCHEME, serve);

  async function serve(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/") {
      return new Response(PAGE_HTML, { headers: { "Content-Type": "text/html" } });
    }
    if (pathname === "/page.mjs") {
      return new Response(await fs.readFile(PAGE_MODULE), {
        headers: { "Content-Type": "text/javascript" },
      });
    }
    // Only the video being worked on can be read, never a path from the page
    const filePath = videos.get(pathname);
    if (!filePath) return new Response(null, { status: 404 });
    return serveVideo(filePath, request);
  }

  function openWindow() {
    const window = new BrowserWindow({
      show: false,
      webPreferences: {
        session: stillSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    return { window, loaded: window.loadURL(`${ORIGIN}/`) };
  }

  function closeWindow() {
    const window = opened?.window;
    opened = null;
    if (window && !window.isDestroyed()) window.destroy();
  }

  async function runInWindow(url) {
    if (opened?.window.isDestroyed()) opened = null;
    opened ??= openWindow();
    const { window, loaded } = opened;
    let timer;
    let onGone;
    // Covers opening the window too: the exporter waits until there is an answer
    const failed = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new StillWindowError("timed out")), timeoutMs);
      onGone = () => reject(new StillWindowError("the decoder crashed"));
      window.webContents.once("render-process-gone", onGone);
    });
    const still = async () => {
      try {
        await loaded;
      } catch (error) {
        throw new StillWindowError(`the page did not load: ${error.message}`);
      }
      return window.webContents.executeJavaScript(`window.makeStill(${JSON.stringify(url)})`);
    };
    try {
      return await Promise.race([still(), failed]);
    } finally {
      clearTimeout(timer);
      if (!window.isDestroyed()) window.webContents.off("render-process-gone", onGone);
    }
  }

  /** Writes the still of `source` to `output`. Resolves to whether there is one; never rejects. */
  async function make(source, output) {
    const pathname = `/video/${nextId++}`;
    videos.set(pathname, source);
    try {
      const jpeg = await runInWindow(`${ORIGIN}${pathname}`);
      await fs.mkdir(path.dirname(output), { recursive: true });
      await fs.writeFile(output, jpeg);
      return true;
    } catch (error) {
      onError(error);
      if (error instanceof StillWindowError) closeWindow();
      return false;
    } finally {
      videos.delete(pathname);
    }
  }

  return { make, close: closeWindow };
}

/**
 * Answers a line of the exporter's output if it asks for a still, by writing
 * one line back to it. Returns whether it did. The exporter waits for the
 * answer, so there always is one.
 */
export function answerStillRequest(line, make, exporterInput) {
  if (!line.startsWith(REQUEST_PREFIX)) return false;
  const respond = (made) => exporterInput.write(made ? "ok\n" : "failed\n");
  let request;
  try {
    request = JSON.parse(line.slice(REQUEST_PREFIX.length));
  } catch {
    respond(false);
    return true;
  }
  make(request.source, request.output).then(respond, () => respond(false));
  return true;
}

class StillWindowError extends Error {}
