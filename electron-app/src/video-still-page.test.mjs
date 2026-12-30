// @vitest-environment node
import { describe, expect, it } from "vitest";
import { candidateTimes, fitWithin, measureFrame } from "./video-still-page.mjs";

function pixels(...greys) {
  return Uint8ClampedArray.from(
    Array.from({ length: 1024 }, (_, index) => greys[index % greys.length]).flatMap((grey) => [
      grey,
      grey,
      grey,
      255,
    ]),
  );
}

describe("measureFrame", () => {
  it("calls black, near black and one flat color blank", () => {
    expect(measureFrame(pixels(0)).blank).toBe(true);
    expect(measureFrame(pixels(0, 30)).blank).toBe(true);
    expect(measureFrame(pixels(200)).blank).toBe(true);
  });

  it("keeps a picture, and a dark scene with a light in it", () => {
    expect(measureFrame(pixels(20, 90, 200)).blank).toBe(false);
    expect(measureFrame(pixels(0, 0, 0, 0, 0, 0, 0, 0, 0, 180)).blank).toBe(false);
  });
});

describe("candidateTimes", () => {
  it("starts with the first frame, then goes through the opening and beyond", () => {
    const times = candidateTimes(60);
    expect(times.slice(0, 2)).toEqual([0, 0.2]);
    expect(times).toEqual(times.toSorted((a, b) => a - b));
    expect(times.at(-1)).toBe(54);
  });

  it("stays inside a short video and copes with an unknown length", () => {
    expect(Math.max(...candidateTimes(0.5))).toBeLessThan(0.5);
    expect(candidateTimes(Number.POSITIVE_INFINITY)).toEqual([0]);
    expect(candidateTimes(Number.NaN)).toEqual([0]);
  });
});

describe("fitWithin", () => {
  it("shrinks to the longest edge and never enlarges", () => {
    expect(fitWithin(3840, 2160, 1600)).toEqual({ width: 1600, height: 900 });
    expect(fitWithin(1080, 1920, 1600)).toEqual({ width: 900, height: 1600 });
    expect(fitWithin(320, 240, 1600)).toEqual({ width: 320, height: 240 });
  });
});
