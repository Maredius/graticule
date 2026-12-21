/**
 * Objets du simili DTM50 absents des tuiles Plan IGN, pris dans la BD TOPO.
 *
 * Ce sont des objets rares (environ 27 000 pour la France). Ils sont servis avec le site dans
 * `tiles/bdtopo.pmtiles`, fabriqué par `scripts/bdtopo-tiles.py` (workflow « Build agri
 * tiles ») avec les mêmes requêtes que `QUERIES` : la carte n'envoie alors aucune requête WFS
 * pour eux. Sans ce fichier (développement local), ils sont lus sur le WFS de la Géoplateforme
 * (`BDTOPO_V3:…`), par dalles de 16 km ; si le service ne répond pas, la carte sort sans eux.
 *
 * - Héliports (aérodromes de nature « Héliport ») : PO_0064, contour L00210, « héliport ».
 * - Piscicultures (zones d'activité « Aquaculture », hors pêcheries déjà dessinées depuis les
 *   tuiles) : PO_0135, contour L00210, « pisciculture ».
 * - Élevages (zones d'activité « Elevage ») : installation agricole (PO_7222), contour L00210,
 *   « élevage ».
 * - Usines de production d'eau potable : PO_1281 (Waterwork), contour L00210, « usine d'eau ».
 * - Conduites forcées (tronçons hydrographiques « Conduit forcé ») : PO_1955, trait cyan de
 *   0,3 mm (L00016), tireté quand la conduite est enterrée (PO_1954), « conduite forcée ».
 * - Grottes et gouffres (détails orographiques) : PO_1745, symbole P00183. La BD TOPO ne
 *   donne pas la pente : le symbole n'est pas orienté vers l'amont comme le veut le catalogue.
 * - Stands de tir (zones d'activité) : Firing Range (FA015, PO_0949), contour L00210, « stand de tir ».
 * - Terrils (détails orographiques, en point) : Waste Heap (AB507), écriture « terril ».
 * - Équipements de transport : gares de triage (Railway Yard AN060, PO_2087), ports (BB009,
 *   PO_1871), gares de marchandises, routières et maritimes (Transportation Station AQ125,
 *   PO_2109), en contour L00210 et nature écrite ; tours de contrôle (AQ060, PO_0019) en objet
 *   localisé P00010 et « tour de contrôle » ; stations-service (AQ170, PO_2145) en symbole
 *   P00165 ; échangeurs (Road Interchange AP020, PO_2365 : pas de symbole) en écriture
 *   « échangeur » et numéro de sortie. Une emprise calculée par l'IGN (`fictif`) n'a pas de contour.
 * - Tombeaux (zones d'activité « Tombeau », sans les crématoriums ni les cimetières d'animaux) :
 *   Tomb (AL036, PO_0235), symbole P00271 et « tombeau ».
 * - Cales de mise à l'eau (constructions « Cale », quais de nature détaillée « Cale ») :
 *   Shoreline Ramp (BB082), contour L00007 (PO_1878) ou trait L00009 (PO_1884), « cale ».
 * - Sémaphores (zones d'activité « Surveillance maritime ») : Maritime Signal Station (BB155,
 *   PO_1868), nom de la station.
 * - Récifs (rochers en mer à fleur d'eau) : Hazardous Rock (BD130, PO_1696), symbole P00095.
 * - Épaves servant d'amer : Wreck (BD180, PO_1703), symbole P00206.
 * - Formes de radoub (« Cale » nommées ainsi) : Dry Dock (BB090, PO_1893), contour L00009.
 * - Parcs de réservoirs et champs d'antennes (Aerial Farm AT012, PO_0253) : groupes formés par
 *   `scripts/bdtopo-tiles.py`, seulement dans le fichier national.
 */

import type Feature from 'ol/Feature.js';
import type Geometry from 'ol/geom/Geometry.js';
import Style, { type StyleFunction } from 'ol/style/Style.js';
import type VectorSource from 'ol/source/Vector.js';
import { DTM50 } from './palette.ts';
import { areaLabel, descriptiveLabel, dtm50RenderContext, interiorPoint, line, outline, picto, type Dtm50StyleOptions } from './style.ts';
import { createWfsCellSource, type WfsLoadStats } from './wfs.ts';

/** Crédit de la source. */
export const BDTOPO_ATTRIBUTION = '© IGN — BD TOPO';

/** Échelle au-delà de laquelle ces objets ne sont ni chargés ni dessinés. */
export const BDTOPO_EXTRA_MAX_SCALE = 110_000;

/** Attribut posé sur chaque objet lu : sa représentation. */
export const KIND = 'dtm50_bdtopo';

export type Kind =
  | 'heliport'
  | 'fishFarm'
  | 'livestock'
  | 'waterwork'
  | 'firingRange'
  | 'penstock'
  | 'penstockBuried'
  | 'cave'
  | 'wasteHeap'
  | 'railYard'
  | 'port'
  | 'freightStation'
  | 'busStation'
  | 'ferryStation'
  | 'controlTower'
  | 'fuelStation'
  | 'interchange'
  | 'solarFarm'
  | 'windFarm'
  | 'hydroPower'
  | 'thermalPower'
  | 'powerStation'
  | 'tankFarm'
  | 'aerialFarm'
  | 'tomb'
  | 'slipway'
  | 'slipwayLine'
  | 'ditch'
  | 'ditchDry'
  | 'depot'
  | 'semaphore'
  | 'dryDock'
  | 'reef'
  | 'wreck';

interface Query {
  typeName: string;
  propertyNames: string[];
  cqlFilter: string;
  label: string;
  kind: (f: Feature<Geometry>) => Kind | null;
}

const FACILITY_KIND: Record<string, Kind> = {
  Aquaculture: 'fishFarm',
  Elevage: 'livestock',
  "Usine de production d'eau potable": 'waterwork',
  'Stand de tir': 'firingRange',
};

/**
 * Centrales électriques selon leur nature détaillée : Solar Farm (AD025, PO_1067), Wind Farm
 * (AD060, PO_1073), Electric Power Station (AD010, PO_1029, « [powerSource] Power plant »).
 */
export function powerKind(natureDetaillee: unknown): Kind {
  const n = typeof natureDetaillee === 'string' ? natureDetaillee : '';
  if (n.startsWith('Centrale photovoltaïque')) return 'solarFarm';
  if (n === 'Parc éolien') return 'windFarm';
  if (n === 'Centrale hydroélectrique') return 'hydroPower';
  if (n === 'Centrale thermique') return 'thermalPower';
  return 'powerStation';
}

/** Tombeaux de la BD TOPO qui n'en sont pas : crématoriums et cimetières d'animaux. */
export const NOT_TOMBS = ['Crématorium', 'Cimetière animalier'];

/** Sémaphore qui n'est plus une station de signaux (« Ancien Sémaphore de… »). */
const FORMER = /^ancien/i;
/** Formes de radoub parmi les cales de la BD TOPO, d'après leur nom. */
const DRY_DOCK = /radoub|cale sèche/i;

const nameOf = (f: Feature<Geometry>): string => String(f.get('toponyme') ?? '');

/** Écriture d'un sémaphore (LO_0484) : son nom, suivi de la nature s'il ne la contient pas (LPO_042). */
export function semaphoreText(nom: unknown): string {
  const n = typeof nom === 'string' ? nom.trim() : '';
  if (!n) return 'sémaphore';
  return /sémaphore/i.test(n) ? n : `${n} (sémaphore)`;
}

function facilityKind(f: Feature<Geometry>): Kind | null {
  if (f.get('nature') === 'Surveillance maritime') {
    return f.get('nature_detaillee') === 'Sémaphore' && !FORMER.test(nameOf(f)) ? 'semaphore' : null;
  }
  if (f.get('nature_detaillee') === 'Pêcherie') return null;
  if (f.get('nature') === 'Tombeau') return NOT_TOMBS.includes(String(f.get('nature_detaillee'))) ? null : 'tomb';
  if (f.get('nature') === 'Centrale électrique') return powerKind(f.get('nature_detaillee'));
  return FACILITY_KIND[String(f.get('nature'))] ?? null;
}

const TRANSPORT_KIND: Record<string, Kind> = {
  'Aire de triage': 'railYard',
  'Tour de contrôle aérien': 'controlTower',
  Port: 'port',
  'Gare fret uniquement': 'freightStation',
  'Gare routière': 'busStation',
  'Gare maritime': 'ferryStation',
};

const TRANSPORT_DETAIL_KIND: Record<string, Kind> = {
  Echangeur: 'interchange',
  'Echangeur complet': 'interchange',
  'Echangeur partiel': 'interchange',
  'Station service': 'fuelStation',
};

/**
 * Fossé (Ditch BH030) : tronçon hydrographique `fosse` à l'air libre, hors conduites ; pérenne
 * (PO_1488, aussi faute d'information) ou intermittent / à sec (PO_1487).
 */
export function ditchKind(persistance: unknown, position: unknown): Kind | null {
  if (Number(position) < 0) return null;
  return persistance === 'Intermittent' || persistance === 'Sec' ? 'ditchDry' : 'ditch';
}

const QUERIES: Query[] = [
  {
    typeName: 'BDTOPO_V3:aerodrome',
    propertyNames: ['nature', 'geometrie'],
    cqlFilter: "nature='Héliport'",
    label: 'Héliports',
    kind: () => 'heliport',
  },
  {
    typeName: 'BDTOPO_V3:zone_d_activite_ou_d_interet',
    propertyNames: ['nature', 'nature_detaillee', 'fictif', 'toponyme', 'geometrie'],
    cqlFilter: "nature IN ('Aquaculture','Elevage','Usine de production d''eau potable','Stand de tir','Centrale électrique','Tombeau','Surveillance maritime')",
    label: "Zones d'activité BD TOPO",
    kind: facilityKind,
  },
  {
    typeName: 'BDTOPO_V3:troncon_hydrographique',
    propertyNames: ['nature', 'position_par_rapport_au_sol', 'geometrie'],
    cqlFilter: "nature='Conduit forcé'",
    label: 'Conduites forcées',
    kind: (f) => (Number(f.get('position_par_rapport_au_sol')) < 0 ? 'penstockBuried' : 'penstock'),
  },
  {
    typeName: 'BDTOPO_V3:detail_orographique',
    propertyNames: ['nature', 'geometrie'],
    cqlFilter: "nature IN ('Grotte','Gouffre','Terril','Récif')",
    label: 'Grottes, récifs',
    kind: (f) => (f.get('nature') === 'Terril' ? 'wasteHeap' : f.get('nature') === 'Récif' ? 'reef' : 'cave'),
  },
  {
    typeName: 'BDTOPO_V3:detail_hydrographique',
    propertyNames: ['nature_detaillee', 'geometrie'],
    cqlFilter: "nature_detaillee='Epave'",
    label: 'Épaves',
    kind: () => 'wreck',
  },
  {
    typeName: 'BDTOPO_V3:equipement_de_transport',
    propertyNames: ['nature', 'nature_detaillee', 'numero', 'fictif', 'geometrie'],
    cqlFilter:
      "nature IN ('Aire de triage','Tour de contrôle aérien','Port','Gare fret uniquement','Gare routière','Gare maritime')" +
      " OR nature_detaillee IN ('Echangeur','Echangeur complet','Echangeur partiel','Station service')",
    label: 'Équipements de transport',
    kind: (f) => TRANSPORT_DETAIL_KIND[String(f.get('nature_detaillee'))] ?? TRANSPORT_KIND[String(f.get('nature'))] ?? null,
  },
  {
    typeName: 'BDTOPO_V3:construction_surfacique',
    propertyNames: ['nature', 'toponyme', 'geometrie'],
    cqlFilter: "nature='Cale'",
    label: 'Cales de mise à l’eau',
    kind: (f) => (DRY_DOCK.test(nameOf(f)) ? 'dryDock' : 'slipway'),
  },
  {
    typeName: 'BDTOPO_V3:construction_lineaire',
    propertyNames: ['nature', 'nature_detaillee', 'geometrie'],
    cqlFilter: "nature_detaillee='Cale'",
    label: 'Cales de mise à l’eau (lignes)',
    kind: () => 'slipwayLine',
  },
  {
    typeName: 'BDTOPO_V3:troncon_hydrographique',
    propertyNames: ['persistance', 'position_par_rapport_au_sol', 'geometrie'],
    cqlFilter: "fosse=true AND nature NOT IN ('Conduit forcé','Conduit buse')",
    label: 'Fossés',
    kind: (f) => ditchKind(f.get('persistance'), f.get('position_par_rapport_au_sol')),
  },
  {
    // Storage Depot (AM010, PO_1242) : rien n'est dessiné ici, la zone d'activité du Plan IGN
    // qui le recouvre est écrite « dépôt » (voir `bdtopo-overlay.ts`).
    typeName: 'BDTOPO_V3:zone_d_activite_ou_d_interet',
    propertyNames: ['nature', 'nature_detaillee', 'geometrie'],
    cqlFilter: "nature='Divers industriel' AND nature_detaillee IN ('Entrepôt','Dépôt d''hydrocarbures')",
    label: 'Dépôts',
    kind: () => 'depot',
  },
];

/** Nombre de requêtes WFS (et de sources du repli). */
export const BDTOPO_QUERY_COUNT = QUERIES.length;

/** Classes et filtres des requêtes (les mêmes que dans `scripts/bdtopo-tiles.py`). */
export const BDTOPO_QUERIES = QUERIES.map((q) => ({ typeName: q.typeName, cqlFilter: q.cqlFilter }));

/** Sources WFS des objets BD TOPO, une par requête (chargées par dalles, voir `wfs.ts`). */
export function createBdtopoSources(onProgress?: (stats: WfsLoadStats) => void): VectorSource<Feature<Geometry>>[] {
  const all: WfsLoadStats[] = QUERIES.map(() => ({ requested: 0, settled: 0, failed: 0 }));
  const report = () =>
    onProgress?.({
      requested: all.reduce((a, s) => a + s.requested, 0),
      settled: all.reduce((a, s) => a + s.settled, 0),
      failed: all.reduce((a, s) => a + s.failed, 0),
    });
  return QUERIES.map((q, i) =>
    createWfsCellSource({
      typeName: q.typeName,
      propertyNames: q.propertyNames,
      cqlFilter: q.cqlFilter,
      // Objets rares : dalles de 16 km, soit une douzaine de requêtes par couche et par feuille
      // au lieu de 70 (les dalles de 4 km valaient au service des refus 429 à l'export).
      cellSizeM: 16_384,
      attributions: BDTOPO_ATTRIBUTION,
      label: q.label,
      onProgress: onProgress
        ? (stats) => {
            all[i] = { ...stats };
            report();
          }
        : undefined,
      accept: (f) => {
        const kind = q.kind(f);
        if (!kind) return false;
        f.set(KIND, kind, true);
        return true;
      },
    }),
  );
}

/** Installations en emprise (SO_0022) : nature écrite au centre. */
export const FACILITY_TEXT: Partial<Record<Kind, string>> = {
  heliport: 'héliport',
  fishFarm: 'pisciculture',
  livestock: 'élevage',
  waterwork: "usine d'eau",
  firingRange: 'stand de tir',
  railYard: 'gare de triage',
  port: 'port',
  freightStation: 'gare de marchandises',
  busStation: 'gare routière',
  ferryStation: 'gare maritime',
  solarFarm: 'centrale solaire',
  windFarm: 'parc éolien',
  hydroPower: 'centrale hydroélectrique',
  thermalPower: 'centrale thermique',
  powerStation: 'centrale électrique',
  // Tank Farm (AM071, PO_1266) : groupes de réservoirs industriels, formés par
  // `scripts/bdtopo-tiles.py` (absents du repli WFS).
  tankFarm: 'parc de réservoirs',
  // Aerial Farm (AT012, PO_0253) : groupes d'antennes hors antennes-relais, formés par le
  // même script (absents du repli WFS).
  aerialFarm: "champ d'antennes",
};

/** Écriture d'un échangeur : « échangeur » et son numéro de sortie s'il en a un. */
export function interchangeText(numero: unknown): string {
  const n = typeof numero === 'string' || typeof numero === 'number' ? String(numero).trim() : '';
  return n ? `échangeur ${n}` : 'échangeur';
}

/** Écriture descriptive à droite du point intérieur d'une emprise (ou du point lui-même). */
function labelAtInterior(ctx: Parameters<typeof descriptiveLabel>[0], text: string): Style {
  const st = descriptiveLabel(ctx, text);
  st.setGeometry(interiorPoint);
  return st;
}

/**
 * Fossé : trait L00108 (cyan 0,1 mm) s'il est pérenne (PO_1488), tireté L00246 (cyan 0,1 mm,
 * 2,0 / 0,5 mm) s'il est intermittent ou à sec (PO_1487). Pas d'écriture (« n/a »).
 */
function ditchStyles(ctx: Parameters<typeof line>[0], kind: 'ditch' | 'ditchDry'): Style[] {
  return [line(ctx, DTM50.cyan, 0.1, 1, kind === 'ditchDry' ? [2.0, 0.5] : undefined)];
}

/** Fonction de style des objets BD TOPO. */
export function createBdtopoStyleFunction(
  options: Pick<Dtm50StyleOptions, 'pixelRatio' | 'scaleDenominator' | 'loupe'>,
): StyleFunction {
  let cacheKey = '';
  const cache = new Map<string, Style[] | null>();
  const build = (ctx: ReturnType<typeof dtm50RenderContext>, kind: Kind, fictif: boolean, detail: unknown): Style[] | null => {
    const s = ctx.s;
    const text = FACILITY_TEXT[kind];
    if (text) {
      // SO_0022 : contour tireté L00210 (noir 0,1 mm), écriture de nature centrée. Pas de
      // contour pour une emprise calculée par l'IGN (`fictif`), qui n'est pas celle du terrain.
      if (s > 60_000) return null;
      const label = areaLabel(ctx, text);
      return fictif ? [label] : [new Style({ zIndex: 1, stroke: outline(ctx, DTM50.black, 0.1, [1.0, 0.5]) }), label];
    }
    if (s > 60_000) {
      if (kind === 'cave' && s <= 75_000) return [picto(ctx, 'cave', 2)];
    if (kind === 'ditch' || kind === 'ditchDry') return ditchStyles(ctx, kind);
      if (kind === 'penstock' || kind === 'penstockBuried') {
        return s <= 110_000 ? [line(ctx, DTM50.cyan, 0.3, 1, kind === 'penstockBuried' ? [1.0, 0.5] : undefined)] : null;
      }
      return null;
    }
    if (kind === 'controlTower') return [picto(ctx, 'located', 2, true), labelAtInterior(ctx, 'tour de contrôle')];
    if (kind === 'fuelStation') return [picto(ctx, 'fuelStation', 2, true)];
    if (kind === 'interchange') return [labelAtInterior(ctx, interchangeText(detail))];
    if (kind === 'wasteHeap') return [labelAtInterior(ctx, 'terril')];
    // Tombeau (AL036, PO_0235) : symbole P00271 (la BD TOPO ne dit pas la religion) et
    // « Tomb », au point intérieur, même pour une emprise relevée.
    if (kind === 'tomb') return [picto(ctx, 'tomb', 2, true), labelAtInterior(ctx, 'tombeau')];
    // Cale de mise à l'eau hors d'eau (BB082) : en emprise, contour L00007 (noir 0,1 mm,
    // PO_1878/PO_1881) ; en ligne, trait L00009 (noir 0,2 mm, PO_1884) ; « Slipway », « Ramp ».
    if (kind === 'slipway') return [new Style({ zIndex: 1, stroke: outline(ctx, DTM50.black, 0.1) }), labelAtInterior(ctx, 'cale')];
    if (kind === 'slipwayLine') return [line(ctx, DTM50.black, 0.2, 1), descriptiveLabel(ctx, 'cale')];
    // Roche dangereuse, récif (BD130 PO_1696, BD120 PO_1710) et épave (BD180, PO_1703) : pas d'écriture.
    if (kind === 'reef') return [picto(ctx, 'hazardousRock', 2, true)];
    if (kind === 'wreck') return [picto(ctx, 'wreck', 2, true)];
    // Sémaphore (BB155, PO_1868) : le symbole P00006 est supprimé sur les bâtiments de la
    // station (SPO_060), que la carte dessine ; seule l'écriture est gardée.
    if (kind === 'semaphore') return [labelAtInterior(ctx, semaphoreText(detail))];
    // Forme de radoub (Dry Dock BB090, PO_1893) : contour L00009 (noir 0,2 mm), « Dry dock ».
    if (kind === 'dryDock') return [new Style({ zIndex: 1, stroke: outline(ctx, DTM50.black, 0.2) }), labelAtInterior(ctx, 'forme de radoub')];
    if (kind === 'penstock' || kind === 'penstockBuried') {
      if (s > 110_000) return null;
      const out = [line(ctx, DTM50.cyan, 0.3, 1, kind === 'penstockBuried' ? [1.0, 0.5] : undefined)];
      if (s <= 60_000) out.push(descriptiveLabel(ctx, 'conduite forcée'));
      return out;
    }
    if (kind === 'cave') return s <= 75_000 ? [picto(ctx, 'cave', 2)] : null;
    if (kind === 'ditch' || kind === 'ditchDry') return ditchStyles(ctx, kind);
    return null;
  };
  return (feature, resolution) => {
    const ctx = dtm50RenderContext(options, resolution);
    if (ctx.s > BDTOPO_EXTRA_MAX_SCALE) return undefined;
    const key = `${ctx.k}|${ctx.pr}|${ctx.s}`;
    if (key !== cacheKey) {
      cacheKey = key;
      cache.clear();
    }
    const kind = feature.get(KIND) as Kind | undefined;
    if (!kind) return undefined;
    // Tuiles : `fictif` n'est présent que s'il est vrai ; WFS : booléen.
    const fictif = feature.get('fictif') === true || feature.get('fictif') === 'true';
    // Tuiles : `nom` ; WFS : `toponyme`.
    const detail =
      kind === 'interchange' ? feature.get('numero') : kind === 'semaphore' ? feature.get('nom') ?? feature.get('toponyme') : undefined;
    const styleKey = `${kind}|${fictif}|${detail ?? ''}`;
    let styles = cache.get(styleKey);
    if (styles === undefined) {
      styles = build(ctx, kind, fictif, detail);
      cache.set(styleKey, styles);
    }
    return styles ?? undefined;
  };
}
