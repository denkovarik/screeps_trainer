// Mount the shared renderer on a page that gets private-server SAMPLES (the test server's live view and its
// recorded replays, served by Screeps-Agent scripts/room_live_server.py and room_snapshot.py). The page keeps
// its own HUD; this draws the room, redrawing every animation frame so effects (beams, pulses, the turret
// swivel) animate between samples.
import { frameFromSample, type SampleStatic } from "./fromSample.js";
import { createRenderer, type RenderOptions } from "./renderer.js";
import type { RoomFrame } from "./frame.js";

export function mountSampleViewer(canvas: HTMLCanvasElement, terrain: string, stat: SampleStatic, roomName: string,
                                  opts: RenderOptions = {}) {
  const renderer = createRenderer(canvas, opts);
  let frame: RoomFrame | null = null;
  const loop = () => {
    if (frame) renderer.draw(frame);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  return {
    /** Show a new sample (anything the sampler produced; missing fields are fine). */
    show(sample: unknown) { frame = frameFromSample(sample, terrain, stat, roomName); },
  };
}
