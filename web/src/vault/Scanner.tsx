"use client";

import { useEffect, useRef, useState } from "react";
import { Notice } from "./ui";

interface Detector {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>;
}

export function scannerAvailable(): boolean {
  return typeof window !== "undefined" && "BarcodeDetector" in window && !!navigator.mediaDevices?.getUserMedia;
}

/** Reads a QR code from the camera with the browser's own detector. Nothing leaves the page. */
export function Scanner({ onFound, onClose }: { onFound(text: string): void; onClose(): void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer = 0;
    let stopped = false;
    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
        if (stopped || !video.current) return;
        video.current.srcObject = stream;
        await video.current.play();
        const Ctor = (window as unknown as { BarcodeDetector: new (o: { formats: string[] }) => Detector }).BarcodeDetector;
        const detector = new Ctor({ formats: ["qr_code"] });
        const tick = async () => {
          if (stopped || !video.current) return;
          try {
            const found = await detector.detect(video.current);
            if (found[0]?.rawValue) {
              onFound(found[0].rawValue);
              return;
            }
          } catch {
            // The frame was not ready; try the next one.
          }
          timer = window.setTimeout(tick, 250);
        };
        void tick();
      } catch {
        setError("The camera could not be opened. Type the code instead, or scan it with your camera app.");
      }
    })();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [onFound]);

  return (
    <div className="scanner">
      {error ? <Notice kind="error">{error}</Notice> : <video ref={video} className="scanner-video" muted playsInline aria-label="Camera" />}
      <button type="button" className="button button-small button-ghost" onClick={onClose}>
        Stop scanning
      </button>
    </div>
  );
}
