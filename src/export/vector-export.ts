/**
 * Rendu du fond en vectoriel pour l'export PDF : la feuille entière est dessinée en une seule
 * image OpenLayers (tuiles en mode `vector`), dont chaque couche écrit dans un canevas
 * enregistreur (voir `vector-recorder.ts`) au lieu de pixels.
 */

import type OlMap from 'ol/Map.js';
import type BaseLayer from 'ol/layer/Base.js';
import type LayerGroup from 'ol/layer/Group.js';
import type Layer from 'ol/layer/Layer.js';
import type { VectorMapBody } from './pdf-types.ts';
import { labelCanvases } from '../map/basemaps.ts';
import {
  type Mat,
  RecordingContext2D,
  VectorResources,
  canvasTextMeasurer,
  collectVectorBody,
  mul,
} from './vector-recorder.ts';

const MM_TO_PT = 72 / 25.4;

interface PatchableRenderer {
  context: CanvasRenderingContext2D | RecordingContext2D | null;
  pixelTransform: number[];
  useContainer: (...args: unknown[]) => void;
}

/** Placement de l'image OpenLayers sur la page (pixels CSS de la vue → points PDF). */
export interface VectorPagePlacement {
  /** Millimètres de papier par pixel CSS de la vue. */
  mmPerCss: number;
  /** Pixel CSS de la vue où commence le cadre utile (coin haut gauche). */
  u0: number;
  v0: number;
  /** Coin haut gauche du cadre utile sur la page, en mm. */
  mapLeftMm: number;
  mapTopMm: number;
  pageWidthMm: number;
  pageHeightMm: number;
}

/** Matrice pixels CSS de la vue → points PDF de la page (origine en bas à gauche). */
export function cssToPageMatrix(p: VectorPagePlacement): Mat {
  const s = p.mmPerCss * MM_TO_PT;
  return [s, 0, 0, -s, (p.mapLeftMm - p.u0 * p.mmPerCss) * MM_TO_PT, (p.pageHeightMm - p.mapTopMm + p.v0 * p.mmPerCss) * MM_TO_PT];
}

function layersOf(group: BaseLayer): Layer[] {
  const g = group as LayerGroup;
  return typeof g.getLayersArray === 'function' ? g.getLayersArray() : [group as Layer];
}

/**
 * Branche les canevas enregistreurs sur les couches du fond. À chaque image, OpenLayers obtient
 * le contexte de sa couche par `useContainer` : l'enregistreur du canevas le remplace.
 */
export function installRecorders(group: BaseLayer, placement: VectorPagePlacement) {
  // OpenLayers vérifie que le contexte d'un événement de rendu est un vrai contexte 2D
  // (`getVectorContext`, masques des zones bâties) : l'enregistreur en hérite. Ses propres
  // méthodes et propriétés masquent celles du navigateur.
  if (typeof CanvasRenderingContext2D !== 'undefined' && !(RecordingContext2D.prototype instanceof CanvasRenderingContext2D)) {
    Object.setPrototypeOf(RecordingContext2D.prototype, CanvasRenderingContext2D.prototype);
  }
  const res = new VectorResources();
  const measure = canvasTextMeasurer();
  const recorders = new Map<HTMLCanvasElement, RecordingContext2D>();
  const css2page = cssToPageMatrix(placement);
  let frame = 0;
  let recording = false;
  const begun = new WeakMap<RecordingContext2D, number>();

  for (const layer of layersOf(group)) {
    const renderer = layer.getRenderer() as unknown as PatchableRenderer | null;
    if (!renderer || typeof renderer.useContainer !== 'function') continue;
    const original = renderer.useContainer.bind(renderer);
    renderer.useContainer = (...args: unknown[]) => {
      original(...args);
      const ctx = renderer.context;
      if (!ctx) return;
      let rec: RecordingContext2D;
      if (ctx instanceof RecordingContext2D) rec = ctx;
      else {
        const canvas = ctx.canvas as HTMLCanvasElement;
        rec = recorders.get(canvas) ?? new RecordingContext2D(canvas, res, measure);
        recorders.set(canvas, rec);
        renderer.context = rec;
      }
      if (recording && begun.get(rec) !== frame) {
        const t = renderer.pixelTransform;
        const canvasToCss: Mat = [t[0], t[1], t[2], t[3], t[4], t[5]];
        rec.begin(mul(css2page, canvasToCss));
        begun.set(rec, frame);
      } else if (!recording) {
        rec.active = false;
      }
    };
  }

  return {
    /** Dessine une image complète de la carte en l'enregistrant. */
    record(map: OlMap): void {
      frame += 1;
      recording = true;
      try {
        map.renderSync();
      } finally {
        recording = false;
        for (const rec of recorders.values()) rec.active = false;
      }
    },
    /** Contenu enregistré, couches dans l'ordre d'empilement de la page. */
    collect(hostEl: HTMLElement): VectorMapBody {
      const ordered: RecordingContext2D[] = [];
      hostEl.querySelectorAll<HTMLCanvasElement>('.ol-layer canvas, canvas.ol-layer').forEach((canvas) => {
        const rec = recorders.get(canvas);
        if (rec && begun.get(rec) === frame && !ordered.includes(rec)) ordered.push(rec);
      });
      const labels = new Set(labelCanvases(hostEl).map((canvas) => recorders.get(canvas)));
      const firstLabels = ordered.findIndex((rec) => labels.has(rec));
      return collectVectorBody(
        ordered,
        res,
        placement.pageWidthMm * MM_TO_PT,
        placement.pageHeightMm * MM_TO_PT,
        firstLabels < 0 ? undefined : firstLabels,
      );
    },
  };
}
