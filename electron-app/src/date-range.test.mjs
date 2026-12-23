// @vitest-environment node
import { describe, expect, it } from "vitest";
import { dateRangeArgs } from "./date-range.mjs";

describe("dateRangeArgs", () => {
  it("ends the export after the whole end day", () => {
    expect(dateRangeArgs("2017-02-15", "2021-12-30")).toEqual([
      "-s",
      "2017-02-15",
      "-e",
      "2021-12-31",
    ]);
  });

  it.each([
    ["2021-12-31", "2022-01-01"],
    ["2020-02-28", "2020-02-29"],
    ["2021-02-28", "2021-03-01"],
    // Clocks change on these days
    ["2021-03-14", "2021-03-15"],
    ["2021-11-07", "2021-11-08"],
  ])("moves %s to %s", (endDate, expected) => {
    expect(dateRangeArgs("", endDate)).toEqual(["-e", expected]);
  });

  it("leaves out dates that were not picked", () => {
    expect(dateRangeArgs("2017-02-15", "")).toEqual(["-s", "2017-02-15"]);
    expect(dateRangeArgs("", "")).toEqual([]);
  });

  it("has no end when the day after cannot be written as a date", () => {
    expect(dateRangeArgs("2017-02-15", "9999-12-31")).toEqual(["-s", "2017-02-15"]);
  });
});
