import { useEffect, useState } from "react";
import { useLocalStorage } from "../hooks/use-local-storage";
import type { ImageConverterInstallResult } from "../types";

type InstallState = "idle" | "installing" | "installed";

const SIMULATED_INSTALL_MS = 1500;

function simulateInstall(): Promise<ImageConverterInstallResult> {
  return new Promise((resolve) => {
    setTimeout(() => resolve({ success: true }), SIMULATED_INSTALL_MS);
  });
}

// Windows needs ImageMagick to convert iPhone (HEIC) photos. The app installer
// normally sets it up; this is the fallback for when it is not there at launch.
export function ImageConverterBanner() {
  const [missing, setMissing] = useState(false);
  const [installState, setInstallState] = useState<InstallState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [simulateMissing] = useLocalStorage("simulateMissingImageConverter", false);
  const simulating = import.meta.env.DEV && simulateMissing;

  useEffect(() => {
    let cancelled = false;
    const checkStatus = async () => {
      try {
        const status = await window.electronAPI.getImageConverterStatus();
        if (!cancelled) setMissing(status.needed && !status.available);
      } catch {
        // If the check itself fails, stay out of the way
      }
    };
    checkStatus();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleInstall = async () => {
    setInstallState("installing");
    setError(null);
    try {
      const result = simulating
        ? await simulateInstall()
        : await window.electronAPI.installImageConverter();
      if (result.success) {
        setMissing(false);
        setInstallState("installed");
      } else {
        setError(result.error);
        setInstallState("idle");
      }
    } catch {
      setError("ImageMagick could not be installed. Try again.");
      setInstallState("idle");
    }
  };

  if (installState === "installed") {
    return (
      <div className="mx-auto w-full max-w-2xl px-4 pt-6">
        <output className="block rounded-2xl bg-emerald-50 p-5 text-sm text-emerald-800 ring-1 ring-emerald-200">
          ImageMagick is installed. Your photos will be converted when you export.
        </output>
      </div>
    );
  }

  if (!missing && !simulating) {
    return null;
  }

  const installing = installState === "installing";

  return (
    <div className="mx-auto w-full max-w-2xl px-4 pt-6">
      <div className="flex flex-col gap-4 rounded-2xl bg-amber-50 p-5 ring-1 ring-amber-200 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="font-semibold text-slate-800">Photo converter needed</h2>
          <p className="mt-1 text-sm text-slate-600">
            iPhone photos use a format (HEIC) that most programs cannot open. This app converts them
            with ImageMagick, a free tool that is not on this computer yet. Without it, those photos
            are exported as they are and may not display correctly.
          </p>
          {installing && (
            <output className="mt-2 block text-sm text-slate-700">
              Windows will ask for permission. Choose Yes. This can take a minute.
            </output>
          )}
          {error && (
            <p role="alert" className="mt-2 text-sm text-red-700">
              {error}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={handleInstall}
          disabled={installing}
          className="shrink-0 rounded-lg bg-sky-500 px-6 py-2 font-medium text-white hover:bg-sky-600 disabled:opacity-50"
        >
          {installing ? "Installing..." : error ? "Try again" : "Install ImageMagick"}
        </button>
      </div>
    </div>
  );
}
