import { useEffect, useRef } from "react";

// Reuse only the card image the browser has already requested. Drawing
// the detached image avoids fetching a second copy during video startup.
export function OpeningImage({ image }: { image: HTMLImageElement }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const surface = canvas.current!;
    surface.hidden = true;
    function paint() {
      if (!image.naturalWidth || !image.naturalHeight) return;
      try {
        const context = surface.getContext("2d");
        if (!context) return;
        const scale = Math.min(1, 640 / image.naturalWidth, 480 / image.naturalHeight);
        surface.width = Math.max(1, Math.round(image.naturalWidth * scale));
        surface.height = Math.max(1, Math.round(image.naturalHeight * scale));
        context.drawImage(image, 0, 0, surface.width, surface.height);
        surface.hidden = false;
      } catch {
        // The browser may have discarded the decoded image already.
        // A missing preview must never interrupt the video.
      }
    }
    if (image.complete) paint();
    else image.addEventListener("load", paint);
    return () => image.removeEventListener("load", paint);
  }, [image]);

  return (
    <div className="player-opening-image">
      <canvas hidden aria-hidden="true" ref={canvas} />
      <span className="player-cam-label">Recording preview</span>
    </div>
  );
}
