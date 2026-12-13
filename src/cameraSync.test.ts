import { describe, expect, it } from "vitest";
import { CameraSync } from "./cameraSync";

function video() {
  return {
    currentTime: 1, duration: 60, playbackRate: 2, readyState: 4, paused: false, seeking: false,
    buffered: { length: 1, start: () => 0, end: () => 8 },
    quality: { creationTime: 0, totalVideoFrames: 0, droppedVideoFrames: 0, corruptedVideoFrames: 0 },
    getVideoPlaybackQuality() { return { ...this.quality }; },
  };
}

function grid() {
  const sync = new CameraSync();
  sync.reset(2);
  const cameras = [video(), video(), video()];
  sync.pace(cameras, 2, 0);
  return { sync, cameras };
}

describe("multi-camera recovery", () => {
  it("resumes a fast refill at the chosen speed only once per recovery window", () => {
    const { sync, cameras } = grid();
    function sample(now: number, stalled: boolean) {
      for (const camera of cameras) {
        camera.readyState = stalled ? 2 : 4;
        camera.buffered.end = () => stalled ? 1.02 : 2.8;
      }
      sync.pace(cameras, 2, now);
    }
    sample(200, true);
    expect(sync.holding).toBe(true);
    sample(800, false);
    expect(sync.holding).toBe(false);
    sample(1000, false);
    expect(sync.rate).toBe(2);
    sample(1600, true);
    expect(sync.holding).toBe(true);
    sample(1800, false);
    expect(sync.rate).toBe(1);
    sample(9800, false);
    expect(sync.rate).toBe(2);
  });

  it("requires every angle and a prompt refill to retry the chosen speed", () => {
    for (const late of [false, true]) {
      const { sync, cameras } = grid();
      for (const camera of cameras) {
        camera.readyState = 2;
        camera.buffered.end = () => 1.03;
      }
      sync.pace(cameras, 2, 100);
      for (const camera of cameras) {
        camera.readyState = 4;
        camera.buffered.end = () => 5;
      }
      sync.pace(late ? cameras : cameras.slice(1), 2, late ? 800 : 400, cameras.length);
      expect(sync.rate).toBe(1);
      expect(sync.holding).toBe(false);
    }
  });

  it.each(["refilled", "missing", "slow", "seeking", "drops", "late", "repeated"])(
    "only retries a delayed refill when the entire grid can sustain it (%s)", (scenario) => {
      const { sync, cameras } = grid();
      const starve = (time: number) => {
        for (const camera of cameras) {
          camera.readyState = 2;
          camera.buffered.end = () => 1.03;
        }
        sync.pace(cameras, 2, time);
        expect(sync.holding).toBe(true);
        for (const camera of cameras) {
          camera.readyState = 4;
          camera.buffered.end = () => 2.3;
        }
        sync.pace(cameras, 2, time + 800);
        expect(sync.holding).toBe(false);
        expect(sync.rate).toBe(1);
      };
      starve(200);
      for (const camera of cameras) camera.buffered.end = () => 4.1;
      if (scenario === "seeking") cameras[1].seeking = true;
      if (scenario === "slow") cameras[2].buffered.end = () => 2.5;
      if (scenario === "drops") {
        for (const camera of cameras) {
          camera.quality.totalVideoFrames += 20;
          camera.quality.droppedVideoFrames += 9;
        }
      }
      sync.pace(scenario === "missing" ? cameras.slice(1) : cameras, 2, scenario === "late" ? 4800 : 1450, cameras.length);
      expect(sync.rate).toBe(["refilled", "repeated"].includes(scenario) ? 2 : 1);
      if (scenario === "repeated") {
        starve(2300);
        for (const camera of cameras) camera.buffered.end = () => 5;
        sync.pace(cameras, 2, 3350);
        expect(sync.rate).toBe(1);
        sync.pace(cameras, 2, 10300);
        expect(sync.rate).toBe(2);
      }
    },
  );

  it("uses the normal buffer target as soon as the 2× retry window expires", () => {
    const { sync, cameras } = grid();
    for (const camera of cameras) {
      camera.readyState = 2;
      camera.buffered.end = () => 1.03;
    }
    sync.pace(cameras, 2, 200);
    expect(sync.holding).toBe(true);
    for (const camera of cameras) {
      camera.readyState = 4;
      camera.buffered.end = () => 1.6;
    }
    sync.pace(cameras, 2, 600);
    expect(sync.holding).toBe(true);
    sync.pace(cameras, 2, 900);
    expect(sync.holding).toBe(false);
    expect(sync.rate).toBe(1);
  });

  it("keeps selected speed through frame drops while playback stays aligned", () => {
    const { sync, cameras } = grid();
    cameras[0].currentTime += 0.09;
    for (const camera of cameras) {
      camera.quality.totalVideoFrames += 20;
      camera.quality.droppedVideoFrames += 12;
      camera.readyState = 2; // decode delay with plenty of data
    }
    expect(sync.pace(cameras, 2, 200)).toBeUndefined();
    expect(sync.rate).toBe(2);
    expect(sync.holding).toBe(false);
    cameras[0].currentTime += 0.25;
    for (const camera of cameras) {
      camera.quality.totalVideoFrames += 18;
      camera.quality.droppedVideoFrames += 9;
    }
    expect(sync.pace(cameras, 2, 400)).toBeUndefined();
    expect(sync.rate).toBe(2);
    expect(sync.holding).toBe(false);
    for (const camera of cameras) {
      camera.quality.totalVideoFrames += 18;
      camera.quality.droppedVideoFrames += 9;
    }
    expect(sync.pace(cameras, 2, 600)).toBe("overloaded");
    expect(sync.holding).toBe(true);
    expect(sync.rate).toBe(1);
    for (const camera of cameras) camera.readyState = 4;
    sync.pace(cameras, 2, 800);
    expect(sync.holding).toBe(false);
    expect(sync.rate).toBe(1);
    sync.pace(cameras, 2, 8600);
    expect(sync.rate).toBe(2);
  });

  it("gives a single decoder hiccup time to clear without slowing the grid", () => {
    const { sync, cameras } = grid();
    for (const [index, gap] of [0.18, 0.03, 0.24, 0, 0.18].entries()) {
      cameras[0].currentTime = 1 + gap;
      cameras[0].quality.totalVideoFrames += 20;
      cameras[0].quality.droppedVideoFrames += 10;
      sync.pace(cameras, 2, 200 * (index + 1));
      expect(sync.rate).toBe(2);
      expect(sync.holding).toBe(false);
    }
  });

  it("waits briefly when multiple streams run out, never on a single stalled angle", () => {
    const { sync, cameras } = grid();
    cameras[0].buffered.end = () => 1.03;
    cameras[0].readyState = 2;
    sync.pace(cameras, 2, 200);
    expect(sync.holding).toBe(false);
    cameras[1].buffered.end = () => 1.07;
    sync.pace(cameras, 2, 400);
    expect(sync.holding).toBe(true);
    sync.pace(cameras, 2, 1300);
    expect(sync.holding).toBe(true);
    sync.pace(cameras, 2, 1900);
    expect(sync.holding).toBe(false);
    expect(sync.rate).toBe(1);
    sync.pace(cameras, 2, 2100);
    expect(sync.holding).toBe(false);
    sync.reset(2);
    expect(sync.rate).toBe(2);
  });

  it.each([1, 2])("can refill again at normal speed after a %d× start without pausing continuously", (requested) => {
    const { sync, cameras } = grid();
    sync.reset(requested);
    for (const camera of cameras) {
      camera.readyState = 2;
      camera.buffered.end = () => 1.05;
    }
    sync.pace(cameras, requested, 200);
    expect(sync.holding).toBe(true);
    const resumed = requested === 1 ? 1_000 : 1_700;
    sync.pace(cameras, requested, resumed);
    expect(sync.holding).toBe(false);
    sync.pace(cameras, requested, resumed + 200);
    expect(sync.holding).toBe(false);
    sync.pace(cameras, requested, resumed + 900);
    expect(sync.holding).toBe(true);
    for (const camera of cameras) {
      camera.readyState = 3;
      camera.buffered.end = () => 1.6;
    }
    sync.pace(cameras, requested, resumed + 1100);
    expect(sync.holding).toBe(false);
    expect(sync.rate).toBe(1);
    sync.pace(cameras, requested, resumed + 9000);
    expect(sync.rate).toBe(requested);
  });

  it("ignores historical drops on a new participant and keeps a recent limit while decoders are stalled", () => {
    const { sync, cameras } = grid();
    const angle = video();
    angle.currentTime += 0.6;
    angle.quality.totalVideoFrames = 300;
    angle.quality.droppedVideoFrames = 90;
    sync.pace([...cameras, angle], 2, 200);
    expect(sync.rate).toBe(2);
    angle.quality.totalVideoFrames += 15;
    angle.quality.droppedVideoFrames += 5;
    sync.pace([...cameras, angle], 2, 400);
    expect(sync.holding).toBe(true);
    sync.pace(cameras, 2, 600);
    sync.pace([cameras[0]], 2, 800, cameras.length);
    expect(sync.rate).toBe(1);
  });

  it("distinguishes clip endings, pending seeks and slow starts from exhausted buffers", () => {
    const { sync, cameras } = grid();
    for (const camera of cameras) {
      camera.buffered.end = () => 1.02;
      camera.readyState = 2;
      camera.duration = 1.02;
    }
    sync.pace(cameras, 2, 200);
    expect(sync.holding).toBe(false);
    for (const camera of cameras) { camera.duration = 60; camera.seeking = true; }
    sync.pace(cameras, 2, 400);
    expect(sync.holding).toBe(false);
    for (const camera of cameras) { camera.seeking = false; camera.readyState = 1; }
    sync.pace(cameras, 2, 600);
    expect(sync.holding).toBe(false);
  });

  it("releases the grid immediately on an explicit speed change or a return to one camera", () => {
    for (const focus of [true, false]) {
      const { sync, cameras } = grid();
      for (const camera of cameras) { camera.readyState = 2; camera.buffered.length = 0; }
      sync.pace(cameras, 2, 200);
      expect(sync.holding).toBe(true);
      if (focus) sync.pace([cameras[0]], 2, 400);
      else sync.reset(0.5);
      expect(sync.holding).toBe(false);
      expect(sync.rate).toBe(focus ? 2 : 0.5);
    }
  });

  it("closes a quarter-second gap at normal speed without a decoder seek", () => {
    const sync = new CameraSync();
    const rear = video();
    sync.correct(rear, 1.25, 60, true, 200);
    expect(rear.playbackRate).toBe(1.25);
    expect(rear.currentTime).toBe(1);
    rear.currentTime = 2.25;
    sync.correct(rear, 2.25, 60, true, 1200);
    expect(rear.playbackRate).toBe(1);
    sync.correct(rear, 2, 60, true, 1400);
    expect(rear.playbackRate).toBe(0.75);
    expect(rear.currentTime).toBe(2.25);
  });

  it("bounds repeated decoder seeks without delaying paused or explicit seeks", () => {
    const { sync, cameras: [rear] } = grid();
    sync.correct(rear, 2, 60, true, 200);
    expect(rear.currentTime).toBe(2);
    sync.correct(rear, 3, 60, true, 400);
    expect(rear.currentTime).toBe(2);
    expect(rear.playbackRate).toBeCloseTo(2.3);
    sync.correct(rear, 4, 60, true, 1200);
    expect(rear.currentTime).toBe(4);
    rear.paused = true;
    sync.correct(rear, 7, 6, false, 1400);
    expect(rear.currentTime).toBe(6);
  });
});
