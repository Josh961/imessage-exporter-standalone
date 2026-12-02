import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMockElectronAPI } from "../test/mock-electron-api";
import { ImageConverterBanner } from "./image-converter-banner";

beforeEach(() => {
  localStorage.clear();
});

describe("ImageConverterBanner", () => {
  it("stays hidden when no converter needs installing", async () => {
    const api = installMockElectronAPI();

    render(<ImageConverterBanner />);

    await expect.poll(() => api.getImageConverterStatus.mock.results.length).toBe(1);
    expect(screen.queryByRole("button", { name: "Install ImageMagick" })).not.toBeInTheDocument();
  });

  it("stays hidden when the converter is already installed", async () => {
    const api = installMockElectronAPI({
      getImageConverterStatus: vi.fn().mockResolvedValue({ needed: true, available: true }),
    });

    render(<ImageConverterBanner />);

    await expect.poll(() => api.getImageConverterStatus.mock.results.length).toBe(1);
    expect(screen.queryByRole("button", { name: "Install ImageMagick" })).not.toBeInTheDocument();
  });

  it("installs the converter with one click when it is missing", async () => {
    const user = userEvent.setup();
    const api = installMockElectronAPI({
      getImageConverterStatus: vi.fn().mockResolvedValue({ needed: true, available: false }),
    });

    render(<ImageConverterBanner />);

    await user.click(await screen.findByRole("button", { name: "Install ImageMagick" }));

    expect(api.installImageConverter).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/ImageMagick is installed/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows why an install failed and lets the user try again", async () => {
    const user = userEvent.setup();
    const api = installMockElectronAPI({
      getImageConverterStatus: vi.fn().mockResolvedValue({ needed: true, available: false }),
      installImageConverter: vi
        .fn()
        .mockResolvedValueOnce({ success: false, error: "The install did not start." })
        .mockResolvedValueOnce({ success: true }),
    });

    render(<ImageConverterBanner />);

    await user.click(await screen.findByRole("button", { name: "Install ImageMagick" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("The install did not start.");

    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(api.installImageConverter).toHaveBeenCalledTimes(2);
    expect(await screen.findByText(/ImageMagick is installed/)).toBeInTheDocument();
  });
});
