/**
 * Cultures du simili DTM50 : parcelles du Registre parcellaire graphique (RPG), lues sur le
 * service WFS de la Géoplateforme et représentées selon le catalogue DTM50 (DGIWG 252-2).
 *
 * Le Plan IGN ne porte que les vignes et vergers de la BD TOPO : les terres cultivées et les
 * prairies n'y figurent pas. Le RPG décrit chaque parcelle déclarée à la PAC par son code de
 * culture (`code_cultu`) et son groupe de cultures (`code_group`) ; chaque parcelle est
 * rattachée à un objet DTM50 du catalogue (annexe A) :
 *
 * | Objet DTM50                         | Symbole                                   | RPG                                   |
 * | ----------------------------------- | ----------------------------------------- | ------------------------------------- |
 * | Crop Land (EA010), PO_7003          | trame brun 1815 à 7 % (A00060) + A00118   | céréales, oléagineux, fourrages, gel… |
 * | Grassland (EB010), PO_2422          | A00126                                    | prairies permanentes, estives, landes |
 * | Orchard (EA040), PO_7165            | A00028                                    | vergers, fruits à coque, oliviers…    |
 * | Plant Nursery (EA030), PO_0152      | A00028                                    | pépinières                            |
 * | Vineyard (EA050), PO_7140           | A00029                                    | vignes                                |
 * | Hop Field (EA055), PO_7059          | A00029, écriture « houblon »              | houblon                               |
 * | Rice Field (BH135), PO_2642         | A00019 (cyan)                             | riz                                   |
 * | Cane (EC010), PO_0140               | A00050                                    | canne à sucre                         |
 * | Greenhouse (AJ110), PO_0116         | A00059 + A00124, contour L00007           | cultures sous serre hors sol          |
 *
 * Le RPG ne dit pas si une parcelle est irriguée en permanence (PO_7005) ni en terrasses : on
 * retient la terre cultivée ordinaire. Les surfaces non agricoles du RPG (bordures, bandes
 * tampons, surfaces boisées, marais salants…) ne sont pas représentées : la BD TOPO du Plan IGN
 * les décrit déjà.
 *
 * Règles du catalogue appliquées :
 * - FRO_001 : les parcelles contiguës de même symbole forment une seule surface. Les surfaces
 *   sont dessinées sans contour, et les motifs sont calés sur la carte : deux parcelles voisines
 *   se fondent en une seule.
 * - LPO_008 : pas d'écriture sur une surface de moins de 144 mm² sur la carte.
 * - Superposition : les cultures sont sous la zone bâtie, la végétation et l'eau du Plan IGN,
 *   et sous les routes (SPO_025, SPO_055).
 */

import Feature from 'ol/Feature.js';
import GeoJSON from 'ol/format/GeoJSON.js';
import type Geometry from 'ol/geom/Geometry.js';
import type MultiPolygon from 'ol/geom/MultiPolygon.js';
import type Polygon from 'ol/geom/Polygon.js';
import Fill from 'ol/style/Fill.js';
import Stroke from 'ol/style/Stroke.js';
import Style, { type StyleFunction } from 'ol/style/Style.js';
import Text from 'ol/style/Text.js';
import type { Extent } from 'ol/extent.js';
import { transformExtent } from 'ol/proj.js';
import type Projection from 'ol/proj/Projection.js';
import VectorSource from 'ol/source/Vector.js';
import { DTM50, mm, pt } from './palette.ts';
import { getPattern, type PatternName } from './pictos.ts';
import { dtm50RenderContext, type Dtm50StyleOptions } from './style.ts';

/** Service WFS de la Géoplateforme et couche du dernier millésime du RPG. */
export const RPG_WFS_URL = 'https://data.geopf.fr/wfs/ows';
export const RPG_TYPENAME = 'RPG.LATEST:parcelles_graphiques';

/** Crédit de la source (licence ouverte Etalab). */
export const RPG_ATTRIBUTION = '© IGN — Registre parcellaire graphique (RPG), ASP';

/**
 * Échelle au-delà de laquelle les cultures ne sont ni chargées ni dessinées. Les motifs de
 * végétation du Plan IGN s'arrêtent au 1:150 000 ; les parcelles du RPG, très nombreuses
 * (plusieurs dizaines de milliers sur une feuille), sont limitées aux échelles de la feuille.
 */
export const CROPS_MAX_SCALE = 110_000;

/** Nombre maximal d'objets par requête WFS (`CountDefault` du service). */
const WFS_PAGE_SIZE = 5000;

/** Côté des dalles de chargement, en mètres de la projection de la vue (Web Mercator ou UTM). */
const CELL_SIZE_M = 4096;

/** Surface minimale (mm² sur la carte) d'une surface écrite (LPO_008 : 12 × 12 mm). */
const LABEL_MIN_AREA_MM2 = 144;

/** Objet DTM50 d'une parcelle du RPG. */
export type CropClass =
  | 'cropland'
  | 'grassland'
  | 'orchard'
  | 'nursery'
  | 'vineyard'
  | 'hops'
  | 'rice'
  | 'cane'
  | 'greenhouse';

/** Codes de culture rattachés à un objet précis, avant le classement par groupe. */
const CODE_CLASS: Record<string, CropClass | null> = {
  // Houblon (EA055).
  HBL: 'hops',
  // Pépinières (EA030).
  PEP: 'nursery',
  // Cultures sous serre hors sol (AJ110).
  CSS: 'greenhouse',
  // Vignes (EA050).
  VRC: 'vineyard',
  VRT: 'vineyard',
  VRN: 'vineyard',
  // Vergers (EA040) : fruitiers, fruits à coque, oliviers, petits fruits, truffières.
  VRG: 'orchard',
  VGD: 'orchard',
  AGR: 'orchard',
  CBT: 'orchard',
  PRU: 'orchard',
  PWT: 'orchard',
  PVT: 'orchard',
  NOS: 'orchard',
  NOX: 'orchard',
  CTG: 'orchard',
  CAE: 'orchard',
  PIS: 'orchard',
  CAB: 'orchard',
  OLI: 'orchard',
  PFR: 'orchard',
  TRU: 'orchard',
  // Riz (BH135).
  RIZ: 'rice',
  // Canne à sucre (EC010).
  CSA: 'cane',
  CSF: 'cane',
  CSI: 'cane',
  CSP: 'cane',
  CSR: 'cane',
  // Groupe « divers » : cultures retenues comme terres cultivées.
  MPA: 'cropland',
  MCT: 'cropland',
  ACP: 'cropland',
  CID: 'cropland',
  CIT: 'cropland',
  // Groupe « divers » : surfaces non agricoles ou non cultivées, décrites par la BD TOPO.
  SNE: null,
  SBO: null,
  TCR: null,
  MRS: null,
  BFP: null,
  BFS: null,
  BTA: null,
  BOR: null,
};

/** Groupes de cultures du RPG (`code_group`). */
const GROUP_CLASS: Record<string, CropClass | null> = {
  '1': 'cropland', // blé tendre
  '2': 'cropland', // maïs grain et ensilage
  '3': 'cropland', // orge
  '4': 'cropland', // autres céréales
  '5': 'cropland', // colza
  '6': 'cropland', // tournesol
  '7': 'cropland', // autres oléagineux
  '8': 'cropland', // protéagineux
  '9': 'cropland', // plantes à fibres
  '10': 'cropland', // semences
  '11': 'cropland', // gel (surfaces gelées sans production) : jachère, farmingMethod = fallow
  '12': 'cropland', // gel industriel
  '13': 'cropland', // autres gels
  '14': 'rice', // riz
  '15': 'cropland', // légumineuses à grains
  '16': 'cropland', // fourrage
  '17': 'grassland', // estives et landes
  '18': 'grassland', // prairies permanentes
  '19': 'cropland', // prairies temporaires (en rotation avec les cultures)
  '20': 'orchard', // vergers
  '21': 'vineyard', // vignes
  '22': 'orchard', // fruits à coque
  '23': 'orchard', // oliviers
  '24': 'cropland', // autres cultures industrielles
  '25': 'cropland', // légumes ou fleurs
  '26': 'cane', // canne à sucre
  '27': 'orchard', // arboriculture
  '28': null, // divers : voir les codes de culture
};

/** Objet DTM50 d'une parcelle, ou `null` si elle n'est pas représentée. */
export function cropClassOf(codeCultu: unknown, codeGroup: unknown): CropClass | null {
  const code = String(codeCultu ?? '').trim().toUpperCase();
  if (code in CODE_CLASS) return CODE_CLASS[code];
  const group = String(codeGroup ?? '').trim();
  return GROUP_CLASS[group] ?? null;
}

/** Propriété des objets : objet DTM50 de la parcelle. */
const CLASS_PROP = 'dtm50Crop';

// ---------------------------------------------------------------------------------------------
// Chargement (WFS)
// ---------------------------------------------------------------------------------------------

/** Dalles carrées de `CELL_SIZE_M` couvrant l'emprise (unités métriques de la projection). */
function cellStrategy(extent: Extent): Extent[] {
  const out: Extent[] = [];
  const x0 = Math.floor(extent[0] / CELL_SIZE_M);
  const y0 = Math.floor(extent[1] / CELL_SIZE_M);
  const x1 = Math.floor(extent[2] / CELL_SIZE_M);
  const y1 = Math.floor(extent[3] / CELL_SIZE_M);
  // Garde-fou : une emprise démesurée (vue d'ensemble) ne déclenche pas de chargement.
  if ((x1 - x0 + 1) * (y1 - y0 + 1) > 4000) return [];
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) {
      out.push([x * CELL_SIZE_M, y * CELL_SIZE_M, (x + 1) * CELL_SIZE_M, (y + 1) * CELL_SIZE_M]);
    }
  }
  return out;
}

/** URL d'une page de la requête GetFeature (emprise en Web Mercator). */
export function rpgGetFeatureUrl(bbox3857: Extent, startIndex: number): string {
  const params = new URLSearchParams({
    SERVICE: 'WFS',
    VERSION: '2.0.0',
    REQUEST: 'GetFeature',
    TYPENAMES: RPG_TYPENAME,
    OUTPUTFORMAT: 'application/json',
    SRSNAME: 'EPSG:3857',
    BBOX: `${bbox3857.map((v) => v.toFixed(1)).join(',')},EPSG:3857`,
    PROPERTYNAME: 'code_cultu,code_group,geom',
    COUNT: String(WFS_PAGE_SIZE),
    STARTINDEX: String(startIndex),
  });
  return `${RPG_WFS_URL}?${params.toString()}`;
}

export interface CropLoadStats {
  requested: number;
  settled: number;
  failed: number;
}

async function fetchJson(url: string, attempts = 3): Promise<unknown> {
  let lastError: unknown = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
      lastError = new Error(`HTTP ${response.status}`);
      if (response.status < 500 && response.status !== 429) break;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 600 * (i + 1)));
  }
  throw lastError;
}

/**
 * Source des parcelles du RPG, chargée par dalles de 4 km dans la projection de la vue. Les
 * parcelles à cheval sur deux dalles ne sont gardées qu'une fois (identifiant WFS).
 */
export function createCropSource(onProgress?: (stats: CropLoadStats) => void): VectorSource<Feature<Geometry>> {
  const stats: CropLoadStats = { requested: 0, settled: 0, failed: 0 };
  const format = new GeoJSON();
  const source: VectorSource<Feature<Geometry>> = new VectorSource({
    attributions: RPG_ATTRIBUTION,
    strategy: cellStrategy,
    loader: (extent, _resolution, projection: Projection, success, failure) => {
      stats.requested += 1;
      onProgress?.(stats);
      const bbox = transformExtent(extent, projection, 'EPSG:3857');
      void (async () => {
        const loaded: Feature<Geometry>[] = [];
        try {
          for (let start = 0; ; start += WFS_PAGE_SIZE) {
            const json = await fetchJson(rpgGetFeatureUrl(bbox, start));
            const features = format.readFeatures(json, {
              dataProjection: 'EPSG:3857',
              featureProjection: projection,
            }) as Feature<Geometry>[];
            for (const f of features) {
              const cls = cropClassOf(f.get('code_cultu'), f.get('code_group'));
              if (!cls) continue;
              f.set(CLASS_PROP, cls, true);
              loaded.push(f);
            }
            if (features.length < WFS_PAGE_SIZE) break;
          }
          source.addFeatures(loaded);
          stats.settled += 1;
          onProgress?.(stats);
          success?.(loaded);
        } catch (err) {
          console.warn('[SIG-Graticule] Parcelles RPG indisponibles :', err);
          stats.settled += 1;
          stats.failed += 1;
          onProgress?.(stats);
          failure?.();
        }
      })();
    },
  });
  return source;
}

// ---------------------------------------------------------------------------------------------
// Représentation
// ---------------------------------------------------------------------------------------------

/** Trame et motif de chaque objet (annexe A : composants, du dessous vers le dessus). */
const SYMBOLS: Record<CropClass, { tint?: string; pattern: PatternName; outline?: boolean }> = {
  // SO_0030 : A00060 (brun 1815 à 7 %) puis A00118.
  cropland: { tint: DTM50.brown07, pattern: 'cropland' },
  // SO_0049 : A00126.
  grassland: { pattern: 'grassland' },
  // SO_0031 : A00028.
  orchard: { pattern: 'orchard' },
  nursery: { pattern: 'orchard' },
  // SO_0034 : A00029.
  vineyard: { pattern: 'vineyard' },
  hops: { pattern: 'vineyard' },
  // SO_0301 : A00019.
  rice: { pattern: 'rice' },
  // SO_0029 : A00050.
  cane: { pattern: 'cane' },
  // SO_0027 : L00007 sur le pourtour, A00059 puis A00124.
  greenhouse: { tint: DTM50.green42, pattern: 'greenhouse', outline: true },
};

/** Écritures descriptives (annexe A : LO_0432 « Hops », LO_0557 « Nursery »). */
const LABELS: Partial<Record<CropClass, string>> = {
  hops: 'houblon',
  nursery: 'pépinière',
};

const FONT_FAMILY = '"Graticule Condensed", "Roboto Condensed", "Arial Narrow", sans-serif';

/** Rang des cultures : trame, puis motif, puis écriture. */
const Z_TINT = 1;
const Z_PATTERN = 2;
const Z_LABEL = 3;

function areaOf(geometry: Geometry | undefined): number {
  if (!geometry) return 0;
  const type = geometry.getType();
  if (type === 'Polygon') return (geometry as Polygon).getArea();
  if (type === 'MultiPolygon') return (geometry as MultiPolygon).getArea();
  return 0;
}

/** Fonction de style de la couche des cultures. */
export function createCropStyleFunction(
  options: Pick<Dtm50StyleOptions, 'pixelRatio' | 'scaleDenominator' | 'loupe'>,
): StyleFunction {
  const cache = new Map<string, Style[]>();
  let cacheKey = '';
  return (feature, resolution) => {
    const ctx = dtm50RenderContext(options, resolution);
    if (ctx.s > CROPS_MAX_SCALE) return undefined;
    const cls = feature.get(CLASS_PROP) as CropClass | undefined;
    if (!cls) return undefined;
    const key = `${ctx.k}|${ctx.pr}`;
    if (key !== cacheKey) {
      cache.clear();
      cacheKey = key;
    }
    let styles = cache.get(cls);
    if (!styles) {
      const def = SYMBOLS[cls];
      styles = [];
      if (def.tint) styles.push(new Style({ zIndex: Z_TINT, fill: new Fill({ color: def.tint }) }));
      styles.push(
        new Style({
          zIndex: Z_PATTERN,
          fill: new Fill({ color: getPattern(def.pattern, ctx.pr, ctx.k) }),
          stroke: def.outline
            ? new Stroke({ color: DTM50.black, width: Math.max(0.5, mm(0.1) * ctx.k), lineJoin: 'round' })
            : undefined,
        }),
      );
      cache.set(cls, styles);
    }
    const label = LABELS[cls];
    if (!label) return styles;
    // LPO_008 : surface d'au moins 144 mm² sur la carte (12 × 12 mm).
    const mapMm = (mm(1) * ctx.k * resolution) ** 2;
    if (areaOf(feature.getGeometry() as Geometry | undefined) < LABEL_MIN_AREA_MM2 * mapMm) return styles;
    // Annexe D, caractéristique 1 : noir, 6 pt ; halo de 0,5 mm sur un motif (LPO_022).
    return [
      ...styles,
      new Style({
        zIndex: Z_LABEL,
        text: new Text({
          text: label,
          font: `400 ${(pt(6) * ctx.k).toFixed(2)}px ${FONT_FAMILY}`,
          fill: new Fill({ color: DTM50.black }),
          stroke: new Stroke({ color: DTM50.paper, width: mm(1.0) * ctx.k }),
          overflow: false,
        }),
      }),
    ];
  };
}
