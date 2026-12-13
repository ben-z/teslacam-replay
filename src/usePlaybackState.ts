import { useCallback, useRef, useState } from "react";
import type { CameraAngle } from "./types";

interface PlaybackState {
  isPlaying: boolean;
  displayTime: number;
  segmentIdx: number;
  segmentLoading: boolean;
  videoErrors: ReadonlySet<CameraAngle>;
  bufferingCameras: ReadonlySet<CameraAngle>;
  endedCameras: ReadonlySet<CameraAngle>;
}

// Several media events can fire before React renders. Apply each change
// once to an immutable snapshot. Media callbacks see it immediately and
// React displays that same snapshot on the next render.
export function usePlaybackState(initialTime: number) {
  const [state, render] = useState<PlaybackState>(() => ({
    isPlaying: false, displayTime: initialTime, segmentIdx: 0, segmentLoading: false,
    videoErrors: new Set(), bufferingCameras: new Set(), endedCameras: new Set(),
  }));
  const live = useRef(state);

  const update = useCallback((changes: Partial<PlaybackState>) => {
    live.current = { ...live.current, ...changes };
    render(live.current);
  }, []);

  const setCamera = useCallback((field: "videoErrors" | "bufferingCameras" | "endedCameras", camera: CameraAngle, present: boolean) => {
    const previous = live.current[field];
    if (previous.has(camera) === present) return;
    const next = new Set(previous);
    if (present) next.add(camera);
    else next.delete(camera);
    update({ [field]: next });
  }, [update]);

  return { state, live, update, setCamera };
}
