/**
 * Surface et longueur d'un objet, qu'il vienne du WFS (`Feature`) ou de tuiles vectorielles
 * (`RenderFeature`, coordonnées à plat), en unités de la projection de la vue.
 */

import type { FeatureLike } from 'ol/Feature.js';
import type MultiLineString from 'ol/geom/MultiLineString.js';
import type MultiPolygon from 'ol/geom/MultiPolygon.js';
import type LineString from 'ol/geom/LineString.js';
import type Polygon from 'ol/geom/Polygon.js';
import RenderFeature from 'ol/render/Feature.js';
import { linearRings } from 'ol/geom/flat/area.js';
import { lineStringLength } from 'ol/geom/flat/length.js';

function flatEnds(rf: RenderFeature): { flat: number[]; ends: number[]; stride: number } {
  const flat = rf.getFlatCoordinates();
  const raw = rf.getEnds() ?? [flat.length];
  const ends = (raw as Array<number | number[]>).flat() as number[];
  return { flat, ends, stride: rf.getStride() };
}

/** Surface d'une surface (0 pour un autre type). */
export function featureArea(feature: FeatureLike): number {
  if (feature instanceof RenderFeature) {
    const type = feature.getType();
    if (type !== 'Polygon') return 0;
    const { flat, ends, stride } = flatEnds(feature);
    // Anneaux extérieurs et trous sont de sens opposés : la somme signée donne la surface.
    return Math.abs(linearRings(flat, 0, ends, stride));
  }
  const geometry = feature.getGeometry();
  const type = geometry?.getType();
  if (type === 'Polygon') return (geometry as Polygon).getArea();
  if (type === 'MultiPolygon') return (geometry as MultiPolygon).getArea();
  return 0;
}

/** Longueur d'une ligne (0 pour un autre type). */
export function featureLength(feature: FeatureLike): number {
  if (feature instanceof RenderFeature) {
    const type = feature.getType();
    if (type !== 'LineString' && type !== 'MultiLineString') return 0;
    const { flat, ends, stride } = flatEnds(feature);
    let total = 0;
    let offset = 0;
    for (const end of ends) {
      total += lineStringLength(flat, offset, end, stride);
      offset = end;
    }
    return total;
  }
  const geometry = feature.getGeometry();
  const type = geometry?.getType();
  if (type === 'LineString') return (geometry as LineString).getLength();
  if (type === 'MultiLineString') return (geometry as MultiLineString).getLineStrings().reduce((a, l) => a + l.getLength(), 0);
  return 0;
}

/** Vrai si la ligne se referme sur elle-même (contour entier d'un îlot, non coupé par la tuile). */
export function isClosedLine(feature: FeatureLike): boolean {
  if (!('getFlatCoordinates' in feature) || feature.getType() !== 'LineString') return false;
  const flat = (feature as RenderFeature).getFlatCoordinates();
  const n = flat.length;
  return n >= 8 && flat[0] === flat[n - 2] && flat[1] === flat[n - 1];
}

/** Périmètre d'une surface, trous compris (0 pour un autre type). */
export function featurePerimeter(feature: FeatureLike): number {
  if (feature instanceof RenderFeature) {
    if (feature.getType() !== 'Polygon') return 0;
    const { flat, ends, stride } = flatEnds(feature);
    let total = 0;
    let offset = 0;
    for (const end of ends) {
      total += lineStringLength(flat, offset, end, stride);
      // Anneau fermé : dernier sommet relié au premier s'il n'est pas répété.
      const n = end - offset;
      if (n >= 2 * stride) {
        const dx = flat[offset] - flat[end - stride];
        const dy = flat[offset + 1] - flat[end - stride + 1];
        total += Math.hypot(dx, dy);
      }
      offset = end;
    }
    return total;
  }
  const geometry = feature.getGeometry();
  const type = geometry?.getType();
  const rings =
    type === 'Polygon'
      ? (geometry as Polygon).getLinearRings()
      : type === 'MultiPolygon'
        ? (geometry as MultiPolygon).getPolygons().flatMap((p) => p.getLinearRings())
        : [];
  return rings.reduce((a, r) => {
    const c = r.getCoordinates();
    let l = 0;
    for (let i = 1; i < c.length; i++) l += Math.hypot(c[i][0] - c[i - 1][0], c[i][1] - c[i - 1][1]);
    return a + l;
  }, 0);
}

/**
 * Vrai pour une bande étroite et allongée : largeur moyenne (2 × surface / périmètre) sous
 * `maxWidth` et forme allongée (périmètre² / surface au-dessus de 30 ; 16 pour un carré,
 * 25 pour un rectangle de 1 sur 4).
 */
export function isNarrowStrip(feature: FeatureLike, maxWidth: number): boolean {
  const a = featureArea(feature);
  const p = featurePerimeter(feature);
  if (a <= 0 || p <= 0) return false;
  return (2 * a) / p < maxWidth && (p * p) / a > 30;
}
