// A voice note from Telegram, in the inbox: its sound read back from base64,
// the line that names it, and where its transcript goes.

import { describe, expect, it } from "vitest";
import { audioBytes, voiceNoteLine, withTranscript, CANNOT_DECODE } from "../src/vault/voiceNoteOps";

describe("a voice note in the inbox", () => {
  it("reads its sound back byte for byte", () => {
    const bytes = new Uint8Array([79, 103, 103, 83, 0, 255, 7]);
    expect(new Uint8Array(audioBytes(Buffer.from(bytes).toString("base64")))).toEqual(bytes);
  });

  it("is named by how long it is", () => {
    expect(voiceNoteLine(0)).toBe("Voice note");
    expect(voiceNoteLine(1)).toBe("Voice note, 1 second");
    expect(voiceNoteLine(4.4)).toBe("Voice note, 4 seconds");
    expect(voiceNoteLine(60)).toBe("Voice note, 1 minute");
    expect(voiceNoteLine(125)).toBe("Voice note, 2 minutes 5 seconds");
  });

  it("puts the transcript after any text sent with it", () => {
    expect(withTranscript("", "  remember the   milk ")).toBe("remember the milk");
    expect(withTranscript("From the car", "remember the milk")).toBe("From the car\n\nremember the milk");
    expect(withTranscript("From the car", "  ")).toBe("From the car");
  });

  it("says plainly when the browser cannot decode it", () => {
    expect(CANNOT_DECODE).toBe("This browser cannot play this voice note's format, so it cannot be turned into text here. Try in Chrome or Firefox on a computer.");
  });
});
