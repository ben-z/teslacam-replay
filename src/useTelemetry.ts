import { useState, useEffect, useMemo } from "react";
import { fetchTelemetry } from "./api";
import type { DashcamEvent, TelemetryFrame, TelemetryData } from "./types";
import { telemetryFrameAt } from "./telemetry";

interface UseTelemetryResult {
  frame: TelemetryFrame | null;
  data: TelemetryData | null;
  loading: boolean;
  error: string | null;
  available: boolean | null;
}

export function useTelemetry(
  event: DashcamEvent,
  segmentIdx: number,
  displayTime: number,
  segmentOffsets: number[]
): UseTelemetryResult {
  const segTimestamp = event.clips[segmentIdx]?.timestamp;
  const cameras = event.clips[segmentIdx]?.cameras;
  const camera = cameras?.includes("front") ? "front" : cameras?.[0];
  const [result, setResult] = useState<{
    event: DashcamEvent;
    segment: string;
    data: TelemetryData | null;
    error: string | null;
  } | null>(null);
  const current = result?.event === event && result.segment === segTimestamp ? result : null;
  const data = current?.data;

  // Retain the last successful result when the user hides the panel. A
  // failed read may be retried by opening it again.
  const loaded = current?.error === null;
  useEffect(() => {
    if (!segTimestamp || loaded) return;
    const controller = new AbortController();
    setResult(null);
    fetchTelemetry(event.type, event.id, segTimestamp, controller.signal, camera).then(
      (result) => {
        if (!controller.signal.aborted) setResult({ event, segment: segTimestamp, data: result, error: null });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setResult({ event, segment: segTimestamp, data: null, error: error instanceof Error ? error.message : String(error) });
      }
    );
    return () => controller.abort();
  }, [event, segTimestamp, camera, loaded]);

  // Binary search for the frame matching current playback position
  const frame = useMemo(() => {
    if (!data) return null;
    const segOff = segmentOffsets[segmentIdx];
    const localTimeMs = (displayTime - segOff) * 1000;
    return telemetryFrameAt(data, localTimeMs);
  }, [data, displayTime, segmentIdx, segmentOffsets]);

  return {
    frame,
    data: data ?? null,
    loading: Boolean(segTimestamp) && current === null,
    error: current?.error ?? null,
    available: current === null || current.error !== null ? null : current.data !== null,
  };
}
