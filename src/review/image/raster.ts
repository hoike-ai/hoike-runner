import { PNG } from 'pngjs';

// A screenshot decoded to pixels. The upload service re-encodes every supplied image to PNG before it reaches the analysis, and a
// capture's own screenshots are PNGs, so PNG is the one format this module reads.

/** Decoded pixels: `data` is RGBA, 4 bytes a pixel, row by row from the top-left. */
export interface RasterImage {
  width: number;
  height: number;
  data: Uint8Array;
}

/** Decodes PNG bytes. Throws on bytes that are not a PNG. */
export function decodePng(bytes: Uint8Array): RasterImage {
  const png = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  return { width: png.width, height: png.height, data: png.data };
}

/** Encodes a raster as PNG (tests and the DOM-basis cross-check build images with it). */
export function encodePng(img: RasterImage): Uint8Array {
  const png = new PNG({ width: img.width, height: img.height });
  png.data = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength);
  return new Uint8Array(PNG.sync.write(png));
}
