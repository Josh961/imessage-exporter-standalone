// Runs inside the hidden window that src/video-stills.mjs opens, never in the
// main process. Turns one video into a JPEG: its first frame with something to
// see, with a play button drawn on it so a printed page shows it was a video.
//
// The thresholds for a blank frame match the ones the My Forever Books
// importer uses for the videos in other apps' exports
// (utils/video-still.utils.ts there), so both pick the same kind of frame.

const PROBE_EDGE = 32;
// Nothing in the frame is brighter than a dim grey: black, or a fade from it
const DARK_FRAME_MAX_BRIGHTNESS = 40;
// Its darkest and brightest parts are nearly the same: one flat color
const FLAT_FRAME_MAX_SPREAD = 16;

const OPENING_SECONDS = 3;
const OPENING_STEP_SECONDS = 0.2;
const LATER_FRACTIONS = [0.1, 0.25, 0.5, 0.75, 0.9];
// How long a fade from black takes to finish
const FADE_SECONDS = 0.6;

// The importer keeps pictures at 1024
const MAX_EDGE = 1600;
const JPEG_QUALITY = 0.9;

/**
 * Judge a frame from the RGBA pixels of a small copy of it. A dark scene with
 * a lit face or a lamp in it is not blank.
 */
export function measureFrame(rgba) {
  const pixels = rgba.length / 4;
  const brightness = new Uint8Array(pixels);
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const at = pixel * 4;
    brightness[pixel] = (rgba[at] * 77 + rgba[at + 1] * 150 + rgba[at + 2] * 29) >> 8;
  }
  brightness.sort();
  const darkest = brightness[Math.floor(pixels * 0.05)];
  const brightest = brightness[Math.floor(pixels * 0.95)];
  return {
    blank: brightest < DARK_FRAME_MAX_BRIGHTNESS || brightest - darkest < FLAT_FRAME_MAX_SPREAD,
    detail: brightest - darkest,
  };
}

/**
 * The moments to look at, in order: the very first frame, a few a second
 * through the opening, then further and further in for a video that stays
 * black for longer.
 */
export function candidateTimes(duration) {
  if (!Number.isFinite(duration) || duration <= 0) return [0];
  const times = [0];
  const steps = Math.round(OPENING_SECONDS / OPENING_STEP_SECONDS);
  for (let step = 1; step <= steps; step += 1) {
    times.push(step * OPENING_STEP_SECONDS);
  }
  times.push(
    ...LATER_FRACTIONS.map((fraction) => fraction * duration).filter(
      (time) => time > OPENING_SECONDS,
    ),
  );
  return times.filter((time) => time < duration);
}

export function fitWithin(width, height, maxEdge = MAX_EDGE) {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function once(target, eventName) {
  return new Promise((resolve, reject) => {
    target.addEventListener(eventName, resolve, { once: true });
    target.addEventListener(
      "error",
      () => reject(new Error(target.error?.message || "The video could not be decoded")),
      { once: true },
    );
  });
}

async function openVideo(url) {
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  const ready = once(video, "loadeddata");
  video.src = url;
  await ready;
  // An audio-only file loads without an error and has no size
  if (!video.videoWidth || !video.videoHeight) throw new Error("There is no picture in the file");
  return video;
}

async function seekTo(video, time) {
  if (video.currentTime === time) return;
  const seeked = once(video, "seeked");
  video.currentTime = time;
  await seeked;
}

async function goToFirstVisibleFrame(video) {
  const probe = new OffscreenCanvas(PROBE_EDGE, PROBE_EDGE).getContext("2d", {
    willReadFrequently: true,
  });
  const look = async (time) => {
    await seekTo(video, time);
    probe.drawImage(video, 0, 0, PROBE_EDGE, PROBE_EDGE);
    return { time, ...measureFrame(probe.getImageData(0, 0, PROBE_EDGE, PROBE_EDGE).data) };
  };

  let best = null;
  for (const time of candidateTimes(video.duration)) {
    const frame = await look(time);
    if (!best || frame.detail > best.detail) best = frame;
    if (frame.blank) continue;
    if (time === 0) return;
    // The picture may still be fading in, so take a clearer one just after
    const settledTime = time + FADE_SECONDS;
    if (settledTime < video.duration) {
      const settled = await look(settledTime);
      if (!settled.blank && settled.detail > frame.detail) return;
    }
    best = frame;
    break;
  }
  // Blank all the way through: the frame with the most in it stands
  await seekTo(video, best.time);
}

/** A white triangle on a see-through dark disc, readable on any picture and in black and white. */
function drawPlayButton(context, width, height) {
  const radius = Math.min(width, height) * 0.095;
  const centerX = width / 2;
  const centerY = height / 2;

  context.save();
  context.beginPath();
  context.arc(centerX, centerY, radius, 0, Math.PI * 2);
  context.fillStyle = "rgba(0, 0, 0, 0.45)";
  context.fill();
  context.lineWidth = radius * 0.07;
  context.strokeStyle = "rgba(255, 255, 255, 0.9)";
  context.stroke();

  // Centered on its centroid, which is what looks centered in a circle.
  // The thick round-joined outline is what rounds the corners.
  const reach = radius * 0.4;
  const halfHeight = reach * Math.sin(Math.PI / 3);
  context.beginPath();
  context.moveTo(centerX + reach, centerY);
  context.lineTo(centerX - reach / 2, centerY - halfHeight);
  context.lineTo(centerX - reach / 2, centerY + halfHeight);
  context.closePath();
  context.fillStyle = "white";
  context.strokeStyle = "white";
  context.lineJoin = "round";
  context.lineWidth = radius * 0.14;
  context.fill();
  context.stroke();
  context.restore();
}

/** The still for the video at `url`, as the bytes of a JPEG. Throws when none can be made. */
async function makeStill(url) {
  const video = await openVideo(url);
  try {
    await goToFirstVisibleFrame(video);
    const { width, height } = fitWithin(video.videoWidth, video.videoHeight);
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    context.imageSmoothingQuality = "high";
    context.drawImage(video, 0, 0, width, height);
    drawPlayButton(context, width, height);
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: JPEG_QUALITY });
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    // Stops any read still running and frees the decoder
    video.removeAttribute("src");
    video.load();
  }
}

// How the main process calls it
globalThis.makeStill = makeStill;
