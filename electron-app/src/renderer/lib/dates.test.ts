import { describe, expect, it } from "vitest";
import { formatDateInput, formatMessageDate, toDateInputValue } from "./dates";

// vite.config.ts runs the tests in New York time, where a UTC mix-up moves
// evening messages to the next day
describe("message dates", () => {
  it("runs in a time zone behind UTC", () => {
    expect(new Date(2016, 11, 31).getTimezoneOffset()).toBe(300);
  });

  it.each([
    ["Dec 31, 2016  9:41:00 PM", "2016-12-31", "Dec 31, 2016"],
    ["Jan 01, 2017 12:00:00 AM", "2017-01-01", "Jan 1, 2017"],
    ["Jul 04, 2021 11:59:59 PM", "2021-07-04", "Jul 4, 2021"],
  ])("keeps %s on its own day", (messageDate, inputValue, display) => {
    expect(toDateInputValue(messageDate)).toBe(inputValue);
    expect(formatMessageDate(messageDate)).toBe(display);
  });

  it("has no day for an unknown date", () => {
    expect(toDateInputValue("Unknown")).toBeNull();
    expect(formatMessageDate("Unknown")).toBeNull();
  });
});

describe("formatDateInput", () => {
  it("shows the day that was picked", () => {
    expect(formatDateInput("2017-02-15")).toBe("Feb 15, 2017");
    expect(formatDateInput("2021-12-31")).toBe("Dec 31, 2021");
  });
});
