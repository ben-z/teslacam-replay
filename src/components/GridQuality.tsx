// Keep an explicit choice for the rest of this tab, including when moving
// between recordings. A shared device starts each new session in Standard.
const preference = "teslacam-grid-quality";

export function readGridQuality() {
  try {
    return sessionStorage.getItem(preference) === "preview";
  } catch {
    return false;
  }
}

export function GridQuality({ preview, onChange }: { preview: boolean; onChange: (value: boolean) => void }) {
  function select(value: string) {
    onChange(value === "preview");
    try {
      sessionStorage.setItem(preference, value);
    } catch {
      // Playback can still use the selection if browser storage is disabled.
    }
  }
  return (
    <label className="player-camera-picker">
      <span>Quality</span>
      <select className="player-camera-select" aria-label="Grid quality"
        title="Data saver uses video up to 512 pixels wide at 18 fps. Focus always uses standard quality."
        value={preview ? "preview" : "standard"} onChange={(e) => select(e.target.value)}>
        <option value="standard">Standard</option>
        <option value="preview">Data saver</option>
      </select>
    </label>
  );
}
