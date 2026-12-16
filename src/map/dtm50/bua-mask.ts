import type Layer from 'ol/layer/Layer.js';
import type VectorTileLayer from 'ol/layer/VectorTile.js';
import type RenderEvent from 'ol/render/Event.js';
import type VectorRenderTile from 'ol/VectorRenderTile.js';
import RenderFeature, { toGeometry } from 'ol/render/Feature.js';
import type Geometry from 'ol/geom/Geometry.js';
import { transformExtent, type ProjectionLike } from 'ol/proj.js';
import { getVectorContext } from 'ol/render.js';
import { intersects, type Extent } from 'ol/extent.js';
import { Fill, Style } from 'ol/style.js';

/**
 * Suppression en zone bâtie (PC DTM50, règle SPO_052) des haies (PO_0146) et des lignes de
 * distribution (PO_7033), qui viennent d'autres sources que le Plan IGN.
 *
 * Après le rendu de la couche, les zones bâties du Plan IGN (`bati_zone_surf`) des tuiles
 * dessinées dans la même image sont effacées de son canevas (`destination-out`). La couche doit
 * avoir son propre canevas : une classe CSS distincte (`BUA_MASKED_CLASS`) empêche OpenLayers
 * de le partager avec la couche précédente, qui serait effacée elle aussi.
 */
export const BUA_MASKED_CLASS = 'ol-layer dtm50-bua-masked';

const MASK_STYLE = new Style({ fill: new Fill({ color: '#000000' }) });

/**
 * Zones bâties des tuiles dessinées par la couche à la dernière image. `getFeaturesInExtent`
 * ne convient pas : il ne lit que le niveau de la grille par défaut, alors que les sources du
 * fond choisissent leur niveau elles-mêmes (`zDirection`).
 */
function renderedBuiltUpAreas(layer: VectorTileLayer, extent: Extent): RenderFeature[] {
  // Tuiles lues dans leur projection (Web Mercator), quelle que soit celle de la vue.
  const renderer = layer.getRenderer() as unknown as { renderedTiles?: VectorRenderTile[] } | null;
  const out: RenderFeature[] = [];
  const seen = new Set<string>();
  for (const tile of renderer?.renderedTiles ?? []) {
    for (const st of tile.getSourceTiles()) {
      const key = st.getKey() + st.tileCoord.join('/');
      if (seen.has(key)) continue;
      seen.add(key);
      for (const f of (st.getFeatures() ?? []) as RenderFeature[]) {
        if (f.get('layer') !== 'bati_zone_surf') continue;
        const type = f.getType();
        if (type === 'Polygon' && intersects(extent, f.getExtent())) out.push(f);
      }
    }
  }
  return out;
}

/** Géométries reprojetées dans la projection de la vue, gardées tant que la tuile vit. */
const projected = new WeakMap<RenderFeature, { proj: ProjectionLike; geom: Geometry }>();

function inViewProjection(f: RenderFeature, sourceProj: ProjectionLike, viewProj: ProjectionLike): Geometry {
  const hit = projected.get(f);
  if (hit && hit.proj === viewProj) return hit.geom;
  const geom = toGeometry(f);
  if (sourceProj !== viewProj) geom.transform(sourceProj, viewProj);
  projected.set(f, { proj: viewProj, geom });
  return geom;
}

export function maskBuiltUpAreas(layers: Layer[], buaLayers: () => VectorTileLayer[]): void {
  for (const layer of layers) {
    layer.on('postrender', (event: RenderEvent) => {
      const frame = event.frameState;
      const ctx = event.context as CanvasRenderingContext2D | null;
      if (!frame?.extent || !ctx) return;
      const viewProj = frame.viewState.projection;
      const resolution = frame.viewState.resolution;
      const zones = buaLayers()
        .filter((l) => l.getVisible() && resolution >= l.getMinResolution() && resolution < l.getMaxResolution())
        .flatMap((l) => {
          const sourceProj = l.getSource()?.getProjection() ?? 'EPSG:3857';
          const extent = transformExtent(frame.extent as Extent, viewProj, sourceProj);
          return renderedBuiltUpAreas(l, extent).map((f) => inViewProjection(f, sourceProj, viewProj));
        });
      if (!zones.length) return;
      const vectorContext = getVectorContext(event);
      ctx.save();
      ctx.globalCompositeOperation = 'destination-out';
      vectorContext.setStyle(MASK_STYLE);
      for (const g of zones) vectorContext.drawGeometry(g);
      ctx.restore();
    });
  }
}
