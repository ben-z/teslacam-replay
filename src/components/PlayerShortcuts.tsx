import { useEffect, useEffectEvent, useRef } from "react";
import { Icon } from "./Icon";
import { RECORDING_NAVIGATION } from "../recordingNavigation";

const bindings = [
  ["Space", "Play or pause"],
  ["← →", `Seek ${RECORDING_NAVIGATION.seekStepSec} seconds`],
  ["Shift + ← →", "Previous or next clip"],
  ["[ ]", "Previous or next recording"],
  ["F", "Switch Focus and Grid"],
  ["1–6", "Choose a camera"],
  ["M", "Mute or unmute Front"],
  ["T", "Show or hide driving data"],
  ["Esc", "Exit fullscreen or return to recordings"],
];
const timelineBindings = [
  ["Home / End", "First or last position"],
  ["Page Up / Down", "Seek by one window"],
];

function rows(items: string[][]) {
  return items.map(([key, action]) => (
    <div key={key} className="player-shortcut-row"><kbd>{key}</kbd><span>{action}</span></div>
  ));
}

// Keep one listener for the lifetime of the player. Native modal behavior
// handles Escape, background controls and returning focus to the opener.
export function PlayerShortcuts({ available, onKey }: { available: boolean; onKey: (event: KeyboardEvent) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const handle = useEffectEvent((event: KeyboardEvent) => {
    if (dialog.current?.open || event.defaultPrevented || event.isComposing ||
      event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target?.closest("input, textarea, select") || target?.isContentEditable) return;
    if (target?.closest("button, a") && (event.key === " " || event.key === "Enter")) return;
    if (event.key === "?") dialog.current?.showModal();
    else onKey(event);
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent) => handle(event);
    window.addEventListener("keydown", listen);
    return () => window.removeEventListener("keydown", listen);
  }, []);

  if (!available) return null;
  return (
    <>
      <button className="player-shortcuts-hint" aria-label="Keyboard shortcuts" aria-haspopup="dialog"
        onClick={() => dialog.current?.showModal()}>
        <Icon name="help" />
      </button>
      <dialog ref={dialog} aria-labelledby="player-shortcuts-title" className="player-shortcuts-panel"
        onClick={(event) => {
          if (event.target !== event.currentTarget) return;
          const rect = event.currentTarget.getBoundingClientRect();
          if (event.clientX < rect.left || event.clientX > rect.right ||
            event.clientY < rect.top || event.clientY > rect.bottom) event.currentTarget.close();
        }}>
        <div className="player-shortcuts-title">
          <h2 id="player-shortcuts-title">Keyboard shortcuts</h2>
          <button className="player-shortcuts-close" onClick={() => dialog.current?.close()} aria-label="Close keyboard shortcuts">
            <Icon name="close" size={18} />
          </button>
        </div>
        <div className="player-shortcuts-grid">
          {rows(bindings)}
          <h3>With the timeline focused</h3>
          {rows(timelineBindings)}
        </div>
      </dialog>
    </>
  );
}
