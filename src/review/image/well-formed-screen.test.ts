import { describe, expect, it } from 'vitest';
import { makeFingerprinter } from '../measure/fingerprint.js';
import { analyzeImage } from './analyze.js';
import { canvas, fillRect, icon, strokeRect, textLine, type Canvas } from './testkit.js';
import { encodePng } from './raster.js';

// The composition checks must stay quiet on a screen a design expert would call good: the iOS Messages and Mail pattern the calibration case is told to
// follow (one navigation bar, a large title, rows of a title, a preview and a date with inset separators, one content margin).

const fp = makeFingerprinter({ productId: 'supplied', screenKey: 'good/list', deviceClass: 'phone' });

function messagesList(rowCount: number): Canvas {
  const c = canvas(390, 844, 3);
  icon(c, 16, 64, 9, 18); // back chevron
  icon(c, 350, 62, 24, 22); // compose, its right edge on the margin
  textLine(c, 16, 104, 230, 28, [20, 20, 20]); // large title
  for (let i = 0; i < rowCount; i++) {
    const y = 168 + i * 58;
    textLine(c, 16, y, 200, 14); // title
    textLine(c, 330, y + 1, 44, 12, [120, 120, 120]); // date
    fillRect(c, 372, y + 1, 2, 12, [120, 120, 120]); // its last stem sits on the margin
    textLine(c, 16, y + 20, 280, 12, [120, 120, 120]); // preview
    fillRect(c, 16, y + 44, 358, 0.5, [215, 215, 215]); // inset separator
  }
  return c;
}

describe('a well-formed list screen', () => {
  it('raises no composition signal', () => {
    const c = messagesList(10);
    const a = analyzeImage({ png: encodePng(c), platform: 'ios', device: { width: 390, height: 844, scale: 3 }, fingerprint: fp });
    const signals = a.observations.filter((o) => o.outcome === 'signal').map((o) => `${o.check}: ${o.summary ?? ''}`);
    expect(signals).toEqual([]);
    expect(a.observations.find((o) => o.check === 'hk:header-bands')!.value).toMatchObject({ bands: 2 });
    expect(a.observations.find((o) => o.check === 'hk:row-structure')!.value).toMatchObject({ linesPerRow: Array(10).fill(2), hasSeparators: true });
    expect(a.observations.find((o) => o.check === 'hk:edge-alignment')!.value).toMatchObject({ leftClusters: 1, rightClusters: 1 });
  });

  it('is a sparse list too, but with a clear next step below it the dead space is not flagged', () => {
    const sparse = messagesList(2);
    const a = analyzeImage({ png: encodePng(sparse), platform: 'ios', device: { width: 390, height: 844, scale: 3 }, fingerprint: fp });
    expect(a.observations.find((o) => o.check === 'hk:dead-space')!.outcome).toBe('signal'); // two rows over an empty screen and nothing below
    const withAction = messagesList(2);
    strokeRect(withAction, 16, 500, 358, 48, [20, 110, 90], 1);
    textLine(withAction, 120, 518, 150, 12);
    const b = analyzeImage({ png: encodePng(withAction), platform: 'ios', device: { width: 390, height: 844, scale: 3 }, fingerprint: fp });
    expect(b.observations.find((o) => o.check === 'hk:dead-space')!.outcome).toBe('pass-summary');
  });
});
