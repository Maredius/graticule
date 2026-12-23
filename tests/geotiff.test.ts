import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unzlibSync } from 'fflate';
import { encodeGeoTiff, geoTiffProjectionOf, halveRgb } from '../src/export/geotiff.ts';

/** Étiquettes d'un IFD : identifiant → [type, nombre, valeur ou décalage]. */
function readIfd(buf: Uint8Array, at: number): { tags: Map<number, [number, number, number]>; next: number } {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const n = v.getUint16(at, true);
  const tags = new Map<number, [number, number, number]>();
  for (let i = 0; i < n; i++) {
    const e = at + 2 + i * 12;
    const type = v.getUint16(e + 2, true);
    const count = v.getUint32(e + 4, true);
    const value = type === 3 && count === 1 ? v.getUint16(e + 8, true) : v.getUint32(e + 8, true);
    tags.set(v.getUint16(e, true), [type, count, value]);
  }
  return { tags, next: v.getUint32(at + 2 + n * 12, true) };
}

function sampleImage(w: number, h: number): Uint8Array {
  const rgb = new Uint8Array(w * h * 3).fill(255);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if ((x >> 5) % 3 === 0 || y % 97 < 3) {
        const o = (y * w + x) * 3;
        rgb[o] = 120;
        rgb[o + 1] = 60;
        rgb[o + 2] = 30;
      }
    }
  }
  return rgb;
}

test('projection : UTM par code EPSG, transverse de Mercator de feuille par paramètres', () => {
  assert.deepEqual(geoTiffProjectionOf('EPSG:32631', ''), { epsg: 32631, citation: 'EPSG:32631' });
  const p = geoTiffProjectionOf('DTM-TM:2.1667', '+proj=tmerc +lat_0=0 +lon_0=2.1667 +k=0.9996 +x_0=500000 +y_0=0 +datum=WGS84 +units=m +no_defs');
  assert.equal(p.epsg, 0);
  assert.deepEqual(p.tmerc, { lon0: 2.1667, lat0: 0, k: 0.9996, x0: 500000, y0: 0 });
});

test('réduction de moitié : moyenne de 2 × 2 pixels, bords impairs', () => {
  const rgb = new Uint8Array([0, 0, 0, 255, 255, 255, 10, 10, 10, 0, 0, 0, 255, 255, 255, 10, 10, 10]);
  const half = halveRgb(rgb, 3, 2);
  assert.equal(half.width, 2);
  assert.equal(half.height, 1);
  assert.deepEqual([...half.rgb], [128, 128, 128, 10, 10, 10]);
});

test('GeoTIFF : palette, tuiles 512 px, aperçus et géoréférencement', () => {
  const w = 1100;
  const h = 700;
  const rgb = sampleImage(w, h);
  const tif = encodeGeoTiff({
    width: w,
    height: h,
    rgb: rgb.slice(),
    originX: 487000,
    originY: 5177000,
    pixelSizeX: 4.2,
    pixelSizeY: 4.2,
    projection: geoTiffProjectionOf('DTM-TM:2.1667', '+proj=tmerc +lat_0=0 +lon_0=2.1667 +k=0.9996 +x_0=500000 +y_0=0'),
    dpi: 300,
    description: 'Châteaumeillant — 1:50000',
  });
  assert.equal(String.fromCharCode(tif[0], tif[1]), 'II');
  const v = new DataView(tif.buffer, tif.byteOffset, tif.byteLength);
  assert.equal(v.getUint16(2, true), 42);

  // Pleine résolution, puis 550 × 350, puis 275 × 175 (tient dans une tuile : dernier aperçu).
  const ifd0 = readIfd(tif, v.getUint32(4, true));
  const ifd1 = readIfd(tif, ifd0.next);
  const ifd2 = readIfd(tif, ifd1.next);
  assert.equal(ifd2.next, 0);
  assert.equal(ifd2.tags.get(256)![2], 275);
  assert.equal(ifd0.tags.get(256)![2], w);
  assert.equal(ifd0.tags.get(257)![2], h);
  assert.equal(ifd0.tags.get(262)![2], 3, 'palette');
  assert.equal(ifd0.tags.get(320)![1], 768, 'table de 256 couleurs');
  assert.equal(ifd0.tags.get(324)![1], 6, '3 × 2 tuiles');
  assert.equal(ifd1.tags.get(254)![2], 1, 'aperçu');
  assert.equal(ifd1.tags.get(256)![2], 550);
  assert.ok(ifd0.tags.has(34735) && ifd0.tags.has(33550) && ifd0.tags.has(33922));
  assert.ok(!ifd1.tags.has(34735), 'géoréférencement sur la pleine résolution seulement');

  // Description : accents en UTF-8, terminée par un octet nul.
  const [, count, at] = ifd0.tags.get(270)!;
  assert.equal(new TextDecoder().decode(tif.subarray(at, at + count)), 'Châteaumeillant — 1:50000\0');

  // Point d'attache : coin haut gauche du premier pixel.
  const tie = ifd0.tags.get(33922)![2];
  assert.equal(v.getFloat64(tie + 24, true), 487000);
  assert.equal(v.getFloat64(tie + 32, true), 5177000);

  // Clés : projection définie par ses paramètres (transverse de Mercator, méridien 2,1667°).
  const dirAt = ifd0.tags.get(34735)![2];
  const keyCount = v.getUint16(dirAt + 6, true);
  const keys = new Map<number, [number, number]>();
  for (let i = 0; i < keyCount; i++) {
    const k = dirAt + 8 + i * 8;
    keys.set(v.getUint16(k, true), [v.getUint16(k + 2, true), v.getUint16(k + 6, true)]);
  }
  assert.deepEqual(keys.get(3072), [0, 32767]);
  assert.deepEqual(keys.get(3075), [0, 1]);
  const doublesAt = ifd0.tags.get(34736)![2];
  assert.equal(v.getFloat64(doublesAt + 8 * keys.get(3080)![1], true), 2.1667);
  assert.equal(v.getFloat64(doublesAt + 8 * keys.get(3092)![1], true), 0.9996);

  // Première tuile : indices qui redonnent les couleurs d'origine (deux couleurs exactes).
  const offsets = ifd0.tags.get(324)![2];
  const counts = ifd0.tags.get(325)![2];
  const off = v.getUint32(offsets, true);
  const len = v.getUint32(counts, true);
  const tile = unzlibSync(tif.subarray(off, off + len));
  assert.equal(tile.length, 512 * 512);
  const cmAt = ifd0.tags.get(320)![2];
  const color = (i: number) => [0, 1, 2].map((c) => v.getUint16(cmAt + 2 * (c * 256 + i), true) >> 8);
  for (const [x, y] of [[0, 0], [40, 10], [100, 50], [10, 98]]) {
    const o = (y * w + x) * 3;
    assert.deepEqual(color(tile[y * 512 + x]), [rgb[o], rgb[o + 1], rgb[o + 2]], `pixel ${x},${y}`);
  }
  // Les tuiles des aperçus précèdent celles de la pleine résolution (ordre COG).
  const ovOff = v.getUint32(ifd1.tags.get(324)![2], true);
  assert.ok(ovOff < off);
});
