import { expect, it } from 'vitest';
import { pictureAtUs } from './layerTiming';
import { timeUsAtFrame } from './eval';
import { exactTime } from './timeMapping';

// Every whole-frame speed shows each source frame it lands on, wherever the clip
// was cut and placed: rounding to whole µs never costs a frame.
it.each([[24, 1], [30, 1], [30000, 1001], [60, 1]])('shows the frame a clip lands on at %i/%i fps', (num, den) => {
  const at = (frame: number) => timeUsAtFrame(frame, num, den);
  for (const speed of [1, 2, 3, 20]) for (const slow of [1, 2, 4]) for (const start of [0, 1, 2]) for (const cut of [0, 1, 2])
    for (const clockRate of [1, 2]) for (let k = 0; k < 60; k++) {
      const params = { kind: 'VideoClip', src_in_us: at(cut), time_map: { kind: 'Affine' as const, rate: exactTime(speed, slow) } };
      const picture = pictureAtUs(params, (at(start + k * slow) - at(start)) * clockRate, clockRate);
      const frame = cut + k * speed * clockRate;
      expect(picture).toBeGreaterThanOrEqual(at(frame));
      expect(picture).toBeLessThan(at(frame + 1));
    }
});
