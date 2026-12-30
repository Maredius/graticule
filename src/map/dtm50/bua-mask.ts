import type Layer from 'ol/layer/Layer.js';
import type VectorTileLayer from 'ol/layer/VectorTile.js';
import type RenderEvent from 'ol/render/Event.js';
import type VectorRenderTile from 'ol/VectorRenderTile.js';
import RenderFeature, { toGeometry } from 'ol/render/Feature.js';
import type Geometry from 'ol/geom/Geometry.js';
import { equivalent, get as getProjection, transformExtent, type ProjectionLike } from 'ol/proj.js';
import { tileFeatureProjection } from './tile-projection.ts';
import { getVectorContext } from 'ol/render.js';
import { intersects, type Extent } from 'ol/extent.js';
import { Fill, Stroke, Style } from 'ol/style.js';
import { mm } from './palette.ts';
import { dtm50RenderContext, transportSymbolWidthMm, type Dtm50StyleOptions } from './style.ts';

/**
 * Masques des couches venues d'autres sources que le Plan IGN (haies PO_0146, lignes de
 * distribution PO_7033), d'après les tuiles Plan IGN dessinées dans la même image :
 *
 * - zones bâties (`bati_zone_surf`) : ni haie ni ligne de distribution (SPO_052) ;
 * - routes et chemins, pour les haies seulement : une haie ne doit pas empiéter sur une voie
 *   (SPO_025, SPO_055). La bande effacée couvre le symbole de la voie et 0,25 mm de chaque côté,
 *   soit la demi-largeur des traits de la haie : une haie qui longe la route à quelques mètres
 *   ne déborde plus de part et d'autre du symbole routier.
 *
 * Après le rendu de la couche, ces formes sont effacées de son canevas (`destination-out`). La
 * couche doit avoir son propre canevas : une classe CSS distincte (`BUA_MASKED_CLASS`) empêche
 * OpenLayers de le partager avec la couche précédente, qui serait effacée elle aussi.
 */
export const BUA_MASKED_CLASS = 'ol-layer dtm50-bua-masked';

/** Marge (mm) de part et d'autre du symbole d'une voie, effacée des haies. */
const TRANSPORT_MARGIN_MM = 0.25;

const FILL_STYLE = new Style({ fill: new Fill({ color: '#000000' }) });
const strokeStyles = new Map<number, Style>();
function strokeStyle(widthPx: number): Style {
  const key = Math.round(widthPx * 4) / 4;
  let st = strokeStyles.get(key);
  if (!st) {
    st = new Style({ stroke: new Stroke({ color: '#000000', width: key, lineCap: 'butt', lineJoin: 'round' }) });
    strokeStyles.set(key, st);
  }
  return st;
}

interface MaskCandidate {
  f: RenderFeature;
  /** Largeur du trait effacé (pixels) ; `null` : surface (zone bâtie). */
  widthPx: number | null;
}

/**
 * Objets à effacer de chaque tuile source, triés une fois par échelle d'affichage : chaque image
 * ne fait plus que les retenir dans l'emprise de la vue. Avant, chaque image reparcourait tous
 * les objets des tuiles et recalculait la largeur des voies. Un cache par couche masquée : les
 * haies et les lignes HTA n'effacent pas les mêmes formes.
 */
type TileMaskCache = WeakMap<object, { key: string; candidates: MaskCandidate[] }>;

/**
 * Objets à effacer des tuiles dessinées par la couche à la dernière image. `getFeaturesInExtent`
 * ne convient pas : il ne lit que le niveau de la grille par défaut, alors que les sources du
 * fond choisissent leur niveau elles-mêmes (`zDirection`). Tuiles en Web Mercator, quelle que
 * soit la projection de la vue.
 */
function renderedMaskCandidates(
  layer: VectorTileLayer,
  viewExtent: Extent,
  viewProj: ProjectionLike,
  sourceProj: ProjectionLike,
  key: string,
  widthOf: (f: RenderFeature) => number | null,
  tileMasks: TileMaskCache,
): Array<MaskCandidate & { proj: ProjectionLike }> {
  const renderer = layer.getRenderer() as unknown as { renderedTiles?: VectorRenderTile[] } | null;
  const out: Array<MaskCandidate & { proj: ProjectionLike }> = [];
  const seen = new Set<string>();
  // Emprise de la vue dans la projection des objets de chaque tuile (Web Mercator, ou celle
  // de la vue quand la tuile a été reprojetée au chargement, voir `tile-projection.ts`).
  const extents = new Map<ProjectionLike, Extent>();
  for (const tile of renderer?.renderedTiles ?? []) {
    for (const st of tile.getSourceTiles()) {
      const tileKey = st.getKey() + st.tileCoord.join('/');
      if (seen.has(tileKey)) continue;
      seen.add(tileKey);
      const proj = tileFeatureProjection(st, sourceProj);
      let extent = extents.get(proj);
      if (!extent) {
        extent = transformExtent(viewExtent, viewProj, proj);
        extents.set(proj, extent);
      }
      let cached = tileMasks.get(st);
      if (!cached || cached.key !== key) {
        const candidates: MaskCandidate[] = [];
        for (const f of (st.getFeatures() ?? []) as RenderFeature[]) {
          if (isBuiltUp(f)) candidates.push({ f, widthPx: null });
          else {
            const widthPx = widthOf(f);
            if (widthPx !== null) candidates.push({ f, widthPx });
          }
        }
        cached = { key, candidates };
        tileMasks.set(st, cached);
      }
      for (const c of cached.candidates) if (intersects(extent, c.f.getExtent())) out.push({ ...c, proj });
    }
  }
  return out;
}

/** Géométries reprojetées dans la projection de la vue, gardées tant que la tuile vit. */
const projected = new WeakMap<RenderFeature, { proj: ProjectionLike; geom: Geometry }>();

function inViewProjection(f: RenderFeature, sourceProj: ProjectionLike, viewProj: ProjectionLike): Geometry {
  const hit = projected.get(f);
  if (hit && hit.proj === viewProj) return hit.geom;
  if (equivalent(getProjection(sourceProj)!, getProjection(viewProj)!)) {
    // Objet déjà dans la projection de la vue : pas de copie (rien ne le modifie).
    const geom = toGeometry(f);
    projected.set(f, { proj: viewProj, geom });
    return geom;
  }
  // `toGeometry` partage le tableau de coordonnées de la tuile : copie avant reprojection, sans
  // quoi les autres couches qui lisent la même tuile (routes…) seraient déplacées.
  const geom = toGeometry(f).clone();
  geom.transform(sourceProj, viewProj);
  projected.set(f, { proj: viewProj, geom });
  return geom;
}

const isBuiltUp = (f: RenderFeature) => f.get('layer') === 'bati_zone_surf' && f.getType() === 'Polygon';

export interface MaskOptions {
  /** Couches Plan IGN dont les tuiles fournissent les zones bâties (et les voies). */
  sources: () => VectorTileLayer[];
  /** Effacer aussi les routes et chemins (haies : SPO_025, SPO_055), au style du fond. */
  transport?: Pick<Dtm50StyleOptions, 'pixelRatio' | 'scaleDenominator' | 'loupe'>;
}

export function maskBuiltUpAreas(layers: Layer[], options: MaskOptions): void {
  for (const layer of layers) {
    const tileMasks: TileMaskCache = new WeakMap();
    layer.on('postrender', (event: RenderEvent) => {
      const frame = event.frameState;
      const ctx = event.context as CanvasRenderingContext2D | null;
      if (!frame?.extent || !ctx) return;
      const viewProj = frame.viewState.projection;
      const resolution = frame.viewState.resolution;
      const styleCtx = options.transport ? dtm50RenderContext(options.transport, resolution) : null;
      const areas: Geometry[] = [];
      const lines: Array<{ geom: Geometry; widthPx: number }> = [];
      for (const l of options.sources()) {
        if (!l.getVisible() || resolution < l.getMinResolution() || resolution >= l.getMaxResolution()) continue;
        const sourceProj = l.getSource()?.getProjection() ?? 'EPSG:3857';
        const widthOf = (f: RenderFeature): number | null => {
          if (!styleCtx) return null;
          const type = f.getType();
          if (type !== 'LineString' && type !== 'MultiLineString') return null;
          const w = transportSymbolWidthMm(String(f.get('layer') ?? ''), String(f.get('symbo') ?? ''), styleCtx.s);
          return w === null ? null : mm(w + 2 * TRANSPORT_MARGIN_MM) * styleCtx.k;
        };
        const key = styleCtx ? String(resolution) : '';
        for (const { f, widthPx, proj } of renderedMaskCandidates(l, frame.extent as Extent, viewProj, sourceProj, key, widthOf, tileMasks)) {
          const geom = inViewProjection(f, proj, viewProj);
          if (widthPx === null) areas.push(geom);
          else lines.push({ geom, widthPx });
        }
      }
      if (!areas.length && !lines.length) return;
      const vectorContext = getVectorContext(event);
      ctx.save();
      ctx.globalCompositeOperation = 'destination-out';
      vectorContext.setStyle(FILL_STYLE);
      for (const g of areas) vectorContext.drawGeometry(g);
      for (const { geom, widthPx } of lines) {
        vectorContext.setStyle(strokeStyle(widthPx));
        vectorContext.drawGeometry(geom);
      }
      ctx.restore();
    });
  }
}
