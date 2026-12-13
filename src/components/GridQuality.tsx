import { useState, type Ref } from "react";

// Keep an explicit choice for the rest of this tab, including when moving
// between recordings. A shared device starts each new session in Standard.
const preference = "teslacam-grid-quality";

function readGridQuality() {
  try {
    return sessionStorage.getItem(preference) === "preview";
  } catch {
    return false;
  }
}

export function useGridQuality() {
  const [preview, setPreview] = useState(readGridQuality);
  function select(value: boolean) {
    setPreview(value);
    try {
      sessionStorage.setItem(preference, value ? "preview" : "standard");
    } catch {
      // Playback can still use the selection if browser storage is disabled.
    }
  }
  return [preview, select] as const;
}

export function GridQuality({ preview, onChange, ref }: {
  preview: boolean;
  onChange: (value: boolean) => void;
  ref: Ref<HTMLSelectElement>;
}) {
  return (
    <label className="player-camera-picker">
      <span>Quality</span>
      <select ref={ref} className="player-camera-select" aria-label="Grid quality"
        title="Data saver uses video up to 512 pixels wide at 18 fps. Focus always uses standard quality."
        value={preview ? "preview" : "standard"} onChange={(e) => onChange(e.target.value === "preview")}>
        <option value="standard">Standard</option>
        <option value="preview">Data saver</option>
      </select>
    </label>
  );
}
