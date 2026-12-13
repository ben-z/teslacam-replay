import { useCallback, useEffect, useState, type Ref } from "react";

const preference = "teslacam-grid-quality";
type Quality = "auto" | "standard" | "preview";

function readGridQuality(): Quality {
  try {
    const saved = sessionStorage.getItem(preference);
    if (saved === "preview" || saved === "standard") return saved;
  } catch {
    // Playback can still use the selection if browser storage is disabled.
  }
  return "auto";
}

export function useGridQuality(eventKey: string, grid: boolean, recovering: boolean, failed: boolean) {
  const [mode, setMode] = useState(readGridQuality);
  // Only an explicit preference lasts for the tab. Automatic changes stay
  // with this recording, including a trip into Focus to inspect detail.
  const [decision, setDecision] = useState<{ key: string; preview: boolean }>();
  const automatic = decision?.key === eventKey ? decision.preview : undefined;
  const preview = grid && (mode === "preview" || (mode === "auto" && automatic === true));

  useEffect(() => {
    if (!grid || mode !== "auto") return;
    if (automatic && failed) {
      // A server without a working encoder can still play standard video.
      // Never alternate between a failed conversion and the original.
      setDecision({ key: eventKey, preview: false });
    } else if (automatic === undefined && !failed && recovering) {
      // CameraSync filters out isolated stalls. Give a short refill a
      // chance to recover before replacing all six streams together.
      const timer = window.setTimeout(() => {
        if (!document.hidden) setDecision({ key: eventKey, preview: true });
      }, 700);
      return () => window.clearTimeout(timer);
    }
  }, [eventKey, grid, mode, automatic, failed, recovering]);

  function select(value: Quality) {
    setDecision(undefined);
    setMode(value);
    try {
      sessionStorage.setItem(preference, value);
    } catch {
      // Keep the current selection in memory.
    }
  }
  const startSmall = useCallback(() => {
    if (mode !== "auto" || automatic !== undefined) return false;
    setDecision({ key: eventKey, preview: true });
    return true;
  }, [mode, automatic, eventKey]);
  return { mode, preview, select, startSmall };
}

export function GridQuality({ mode, preview, onChange, ref }: {
  mode: Quality;
  preview: boolean;
  onChange: (value: Quality) => void;
  ref: Ref<HTMLSelectElement>;
}) {
  return (
    <label className="player-camera-picker">
      <span>Quality</span>
      <select ref={ref} className="player-camera-select" aria-label="Grid quality" data-preview={preview}
        title="Auto switches to Data saver if cameras fall behind. Data saver uses up to 512 pixels at 18 fps. Focus always uses standard quality."
        value={mode} onChange={(e) => onChange(e.target.value as Quality)}>
        <option value="auto">{mode !== "auto" ? "Auto" : preview ? "Auto · Saver" : "Auto · Full"}</option>
        <option value="standard">Standard</option>
        <option value="preview">Data saver</option>
      </select>
    </label>
  );
}
