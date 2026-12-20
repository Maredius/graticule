/**
 * Compression du GeoTIFF hors du fil principal (plusieurs dizaines de millions de pixels).
 */
import { encodeGeoTiff, type GeoTiffInput } from './geotiff.ts';

self.onmessage = (event: MessageEvent<GeoTiffInput>) => {
  try {
    let last = 0;
    const bytes = encodeGeoTiff(event.data, (ratio) => {
      if (ratio - last >= 0.02 || ratio === 1) {
        last = ratio;
        (self as unknown as Worker).postMessage({ type: 'progress', ratio });
      }
    });
    (self as unknown as Worker).postMessage({ type: 'done', buffer: bytes.buffer }, [bytes.buffer]);
  } catch (err) {
    (self as unknown as Worker).postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};
