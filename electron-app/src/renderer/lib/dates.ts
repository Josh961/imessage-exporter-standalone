const DISPLAY_FORMAT: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "short",
  day: "numeric",
};

/**
 * Read a message date from the exporter, which prints it in this computer's
 * time zone. Returns null for a date it could not work out ("Unknown").
 */
function parseMessageDate(value: string): Date | null {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The day a message was sent, for display. */
export function formatMessageDate(value: string): string | null {
  return parseMessageDate(value)?.toLocaleDateString("en-US", DISPLAY_FORMAT) ?? null;
}

/**
 * The day a message was sent, as the YYYY-MM-DD a date field takes. Uses the
 * local day: toISOString would turn an evening message into the next day.
 */
export function toDateInputValue(value: string): string | null {
  const date = parseMessageDate(value);
  if (!date) return null;
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Display a YYYY-MM-DD from a date field, which has no time zone of its own. */
export function formatDateInput(value: string): string {
  return new Date(`${value}T00:00:00Z`).toLocaleDateString("en-US", {
    ...DISPLAY_FORMAT,
    timeZone: "UTC",
  });
}
