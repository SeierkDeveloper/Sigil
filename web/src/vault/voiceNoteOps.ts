"use client";

// A voice note sealed into the inbox from Telegram, turned into text on this
// device: the sound is decoded by the browser, made into 16 kHz samples and
// read by the speech model in its worker here. Nothing leaves the device, and
// the sound itself is not kept in the memory, only the text the owner approves.

import { toSpeechSamples, type ProposalAudio } from "@sigil/core";
import { SpeechEngine, voiceConfig } from "@/voice/voice";

export const CANNOT_DECODE = "This browser cannot play this voice note's format, so it cannot be turned into text here. Try in Chrome or Firefox on a computer.";
export const VOICE_OFF = "Voice is turned off on this node, so voice notes cannot be turned into text here. Type what it says instead.";

/** The sound's bytes, from the base64 the proposal carries. */
export function audioBytes(data: string): ArrayBuffer {
  const bin = atob(data);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

/** "Voice note, 4 seconds" or "Voice note, 2 minutes 5 seconds". */
export function voiceNoteLine(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s === 0) return "Voice note";
  const m = Math.floor(s / 60);
  const r = s % 60;
  const part = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  return `Voice note, ${m ? `${part(m, "minute")}${r ? ` ${part(r, "second")}` : ""}` : part(r, "second")}`;
}

/** Puts the transcript where the body was: after any text that came with the note, or alone. */
export function withTranscript(body: string, transcript: string): string {
  const t = transcript.replace(/\s+/g, " ").trim();
  if (!t) return body;
  const b = body.trim();
  return b ? `${b}\n\n${t}` : t;
}

/** Decodes and transcribes a voice note on this device. Throws with a plain reason when it cannot. */
export async function transcribeVoiceNote(audio: ProposalAudio, onProgress?: (done: number, total: number) => void): Promise<string> {
  const config = await voiceConfig();
  if (!config.enabled) throw new Error(VOICE_OFF);
  let samples: Float32Array;
  const ctx = new AudioContext();
  try {
    const decoded = await ctx.decodeAudioData(audioBytes(audio.data));
    samples = toSpeechSamples(Array.from({ length: decoded.numberOfChannels }, (_, i) => decoded.getChannelData(i)), decoded.sampleRate);
  } catch {
    throw new Error(CANNOT_DECODE);
  } finally {
    void ctx.close();
  }
  const engine = await SpeechEngine.start(config.model, onProgress);
  return (await engine.transcribe(samples)).trim();
}
