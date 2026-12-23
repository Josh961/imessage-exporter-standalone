import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, type ReactNode } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { WizardProvider, useWizard } from "../../context/wizard-context";
import { installMockElectronAPI } from "../../test/mock-electron-api";
import type { Contact } from "../../types";
import { Step3DateRange } from "./step-3-date-range";

const selectedChat: Contact = {
  type: "GROUP",
  contact: "Family Chat",
  messageCount: 1250,
  firstMessageDate: "2024-01-01T12:00:00Z",
  lastMessageDate: "2024-12-31T12:00:00Z",
  participants: "+15551112222,+15553334444",
  chatIds: "12",
};

function SeedWizard({ children, contact }: { children: ReactNode; contact: Contact }) {
  const { setSelectedContact, setStartDate, setEndDate } = useWizard();

  useEffect(() => {
    setSelectedContact(contact);
    setStartDate("");
    setEndDate("");
  }, [contact, setEndDate, setSelectedContact, setStartDate]);

  return children;
}

function renderStep3(contact = selectedChat) {
  return render(
    <WizardProvider>
      <SeedWizard contact={contact}>
        <Step3DateRange />
      </SeedWizard>
    </WizardProvider>,
  );
}

beforeEach(() => {
  installMockElectronAPI();
});

describe("Step3DateRange", () => {
  it("requires a start date before continuing", async () => {
    const user = userEvent.setup();
    renderStep3();

    await user.click(await screen.findByRole("button", { name: "Continue" }));

    expect(screen.getByText("Start date is required")).toBeInTheDocument();
  });

  it("starts on the day of an evening first message, not the next one", async () => {
    const user = userEvent.setup();
    renderStep3({ ...selectedChat, firstMessageDate: "Dec 31, 2016  9:41:00 PM" });

    await user.click(
      await screen.findByRole("button", { name: "Use earliest date (Dec 31, 2016)" }),
    );

    expect(screen.getByLabelText(/Start date/i)).toHaveValue("2016-12-31");
  });

  it("does not suggest an unknown date", async () => {
    renderStep3({ ...selectedChat, firstMessageDate: "Unknown" });

    expect(await screen.findByText("Family Chat")).toBeInTheDocument();
    expect(screen.queryByText(/Invalid Date|earliest date|Messages available/)).toBeNull();
  });

  it("rejects a date range where the start date is after the end date", async () => {
    const user = userEvent.setup();
    renderStep3();

    await user.type(await screen.findByLabelText(/Start date/i), "2024-12-31");
    await user.type(screen.getByLabelText(/End date/i), "2024-01-01");
    await user.click(screen.getByRole("button", { name: "Continue" }));

    expect(screen.getByText("Start date cannot be after end date")).toBeInTheDocument();
  });
});
