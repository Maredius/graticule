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
