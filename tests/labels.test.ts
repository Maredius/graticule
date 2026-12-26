import { test } from 'node:test';
import assert from 'node:assert/strict';
import RenderFeature from 'ol/render/Feature.js';
import type { FeatureLike } from 'ol/Feature.js';
import {
  LABEL_ANCHOR,
  LOCALITY_THINNED,
  SPOT_THINNED,
  WATER_AREA_NAME_LAYER,
  WATER_LINE_NAME_LAYER,
  WATER_MAJOR,
  WATER_NAME_REPLACED,
  mergeLines,
  placeLocalityLabels,
  mainWaterName,
  markWaterPoints,
  orientWaterPoints,
  placeWaterNames,
  spotValue,
  thinLocalityNames,
  thinSpotHeights,
  waterAreaSize,
  SMALL_POND,
  SPRING_PERENNIAL,
  WATER_DOWNSTREAM,
  WATER_POINT_BUILT_UP,
  WATER_SURFACE_WIDTH,
} from '../src/map/dtm50/labels.ts';

// Tuile de 10 km de côté vers 46° N (Web Mercator : environ 1,44 unité par mètre au sol).
const TILE = [0, 5_780_000, 14_400, 5_794_400];
const Y0 = 5_787_000;
const M = 1 / Math.cos((46.0 * Math.PI) / 180); // unités Web Mercator par mètre au sol

const point = (props: Record<string, unknown>, x: number, y: number) => new RenderFeature('Point', [x, y], [], 2, props, undefined);
const line = (props: Record<string, unknown>, flat: number[]) => new RenderFeature('LineString', flat, [flat.length], 2, props, undefined);
const square = (props: Record<string, unknown>, x: number, y: number, half: number) =>
  new RenderFeature('Polygon', [x - half, y - half, x + half, y - half, x + half, y + half, x - half, y + half, x - half, y - half], [10], 2, props, undefined);

test('cote : entier arrondi, pas de cote pour un nom', () => {
  assert.equal(spotValue(point({ texte: '431' }, 0, 0)), 431);
  assert.equal(spotValue(point({ texte: '430,6' }, 0, 0)), 431);
  assert.equal(spotValue(point({ texte: 'Teutatès ou la Bascule' }, 0, 0)), null);
  assert.equal(spotValue(point({}, 0, 0)), null);
});

test('points cotés : 25 mm au moins entre deux cotes, les plus hautes gardées', () => {
  const spot = (z: number, x: number) => point({ layer: 'oro_ponc', symbo: 'POINT_COTE', texte: String(z) }, x, Y0);
  // 25 mm au 1:50 000 = 1 250 m au sol.
  const a = spot(400, 1000);
  const b = spot(450, 1000 + 800 * M); // à 800 m de a : trop près, mais plus haute
  const c = spot(380, 1000 + 2000 * M); // à 1 200 m de b : trop près de b
  const d = spot(390, 1000 + 2600 * M); // à 1 800 m de b : gardée
  const features: FeatureLike[] = [a, b, c, d];
  thinSpotHeights(features);
  assert.equal(b.get(SPOT_THINNED), undefined);
  assert.equal(a.get(SPOT_THINNED), true);
  assert.equal(c.get(SPOT_THINNED), true);
  assert.equal(d.get(SPOT_THINNED), undefined);
});

test('raccord des tronçons bout à bout, quel que soit leur sens', () => {
  const merged = mergeLines([
    [0, 0, 1, 0],
    [2, 0, 1, 0],
    [2, 0, 3, 1],
    [10, 10, 11, 11],
  ]);
  assert.equal(merged.length, 2);
  const long = merged.find((l) => l.length > 4);
  assert.ok(long);
  assert.equal(long.length, 8);
});

const size = () => ({ size: 8 });

test('hameau : nom en haut à droite de ses bâtiments, pas au centre', () => {
  const x = 7000;
  const name = point({ layer: 'toponyme_localite_ponc', txt_typo: 'TYPO_A_8', texte: 'les Chaumes' }, x, Y0);
  const features: FeatureLike[] = [name];
  // Bâtiments du niveau détaillé, autour du point, sur 150 m.
  const buildings = [
    [x - 150 * M, Y0 - 100 * M, x - 130 * M, Y0 - 80 * M],
    [x + 120 * M, Y0 + 90 * M, x + 140 * M, Y0 + 110 * M],
    // Trop loin (600 m) : n'appartient pas au hameau.
    [x + 600 * M, Y0 + 600 * M, x + 620 * M, Y0 + 620 * M],
  ];
  placeLocalityLabels(features, TILE, size, buildings);
  const placed = features[0] as RenderFeature;
  assert.notEqual(placed, name, 'objet déplacé (copie)');
  assert.equal(placed.get(LABEL_ANCHOR), 'ne');
  assert.equal(placed.get('texte'), 'les Chaumes');
  const [px, py] = placed.getFlatCoordinates();
  assert.ok(Math.abs(px - (x + 140 * M)) < 1e-6 && Math.abs(py - (Y0 + 110 * M)) < 1e-6, 'coin nord-est du groupe');
});

test('village dans une grande zone bâtie : nom gardé au centre', () => {
  const x = 7000;
  const name = point({ layer: 'toponyme_localite_ponc', txt_typo: 'TYPO_A_5', texte: 'Lavaud' }, x, Y0);
  const zone = square({ layer: 'bati_zone_surf' }, x, Y0, 800 * M);
  const features: FeatureLike[] = [zone, name];
  placeLocalityLabels(features, TILE, size);
  assert.equal(features[1], name);
});

test('ville au bord de sa zone bâtie : nom déplacé là où il tient dans la zone', () => {
  // Point de l'IGN à 50 m du bord sud d'une zone de 800 m de côté : le nom (10 pt) n'y tient pas.
  const x = 7000;
  const name = point({ layer: 'toponyme_localite_ponc', txt_typo: 'TYPO_A_3', texte: 'Boussac' }, x, Y0);
  const zone = square({ layer: 'bati_zone_surf' }, x, Y0 + 350 * M, 400 * M);
  const features: FeatureLike[] = [zone, name];
  placeLocalityLabels(features, TILE, () => ({ size: 10 }));
  const placed = features[1] as RenderFeature;
  assert.notEqual(placed, name);
  assert.equal(placed.get(LABEL_ANCHOR), undefined, 'centré');
  const [px, py] = placed.getFlatCoordinates();
  assert.ok(py > Y0 && py < Y0 + 400 * M, 'dans la zone, au plus près du point');
  assert.ok(Math.abs(px - x) < 1, 'déplacé vers le nord seulement');
});

test('village dans une petite zone bâtie : nom en haut à droite du point de l’IGN', () => {
  const x = 7000;
  const name = point({ layer: 'toponyme_localite_ponc', txt_typo: 'TYPO_A_5', texte: 'Saint-Silvain-Bas-le-Roc' }, x, Y0);
  // Point de l'IGN décalé du centre de la zone : l'ancre reste au point de l'IGN.
  const zone = square({ layer: 'bati_zone_surf' }, x - 20 * M, Y0 + 10 * M, 60 * M);
  const features: FeatureLike[] = [zone, name];
  placeLocalityLabels(features, TILE, size);
  const placed = features[1] as RenderFeature;
  assert.equal(placed.get(LABEL_ANCHOR), 'ne');
  const [px, py] = placed.getFlatCoordinates();
  assert.ok(Math.abs(px - x) < 1e-6 && Math.abs(py - Y0) < 1e-6, 'ancré au point de l’IGN');
});

test('point d’ancrage gardé dans la tuile', () => {
  const x = TILE[2] - 10;
  const name = point({ layer: 'toponyme_localite_ponc', txt_typo: 'TYPO_A_8', texte: 'le Bord' }, x, Y0);
  const features: FeatureLike[] = [name];
  placeLocalityLabels(features, TILE, size, [[x - 10, Y0 - 10, x + 300, Y0 + 300]]);
  const [px, py] = (features[0] as RenderFeature).getFlatCoordinates();
  assert.ok(px < TILE[2] && py < TILE[3]);
});

test('cours d’eau : nom sur le tracé raccordé du réseau, écriture du Plan IGN écartée', () => {
  const ign = line({ layer: 'toponyme_hydro_lin', txt_typo: 'TYPO_D_8', texte: 'la Petite Creuse' }, [1000, Y0, 1300, Y0]);
  const r1 = line({ layer: 'hydro_reseau', toponyme: 'la Petite Creuse' }, [500, Y0, 2500, Y0 + 100]);
  const r2 = line({ layer: 'hydro_reseau', toponyme: 'la Petite Creuse' }, [2500, Y0 + 100, 6000, Y0 + 50]);
  const features: FeatureLike[] = [ign, r1, r2];
  placeWaterNames(features, TILE, () => 7);
  const added = features.filter((f) => f.get('layer') === WATER_LINE_NAME_LAYER) as RenderFeature[];
  assert.equal(added.length, 1);
  assert.equal(added[0].getType(), 'LineString', 'tronçons raccordés');
  assert.equal(added[0].get('txt_typo'), 'TYPO_D_8');
  assert.equal(added[0].get(WATER_MAJOR), true, 'plus de 2 km dans la tuile');
  assert.equal(ign.get(WATER_NAME_REPLACED), true);
});

test('cours d’eau sans nom sur le réseau : tronçons longés par l’écriture du Plan IGN', () => {
  const ign = line({ layer: 'toponyme_hydro_lin', txt_typo: 'TYPO_D_8', texte: 'le Béroux' }, [1000, Y0, 1300, Y0]);
  const near = line({ layer: 'hydro_reseau' }, [800, Y0 + 10, 3000, Y0 + 20]);
  const far = line({ layer: 'hydro_reseau' }, [800, Y0 + 2000, 3000, Y0 + 2000]);
  const features: FeatureLike[] = [ign, near, far];
  placeWaterNames(features, TILE, () => 7);
  const added = features.filter((f) => f.get('layer') === WATER_LINE_NAME_LAYER) as RenderFeature[];
  assert.equal(added.length, 1);
  assert.deepEqual(added[0].getFlatCoordinates(), [800, Y0 + 10, 3000, Y0 + 20]);
});

test('étang : nom dans l’eau s’il y tient, sinon au nord-est', () => {
  const big = square({ layer: 'hydro_surf', toponyme: 'Étang des Landes' }, 5000, Y0, 600 * M);
  const small = square({ layer: 'hydro_surf', toponyme: 'Étang du Montet' }, 9000, Y0, 30 * M);
  const features: FeatureLike[] = [big, small];
  placeWaterNames(features, TILE, () => 7);
  const names = features.filter((f) => f.get('layer') === WATER_AREA_NAME_LAYER) as RenderFeature[];
  const landes = names.find((f) => f.get('texte') === 'Étang des Landes');
  const montet = names.find((f) => f.get('texte') === 'Étang du Montet');
  assert.ok(landes && montet);
  assert.equal(landes.get(LABEL_ANCHOR), undefined);
  assert.equal(landes.get(WATER_MAJOR), true, '144 ha');
  assert.equal(montet.get(LABEL_ANCHOR), 'ne');
  assert.equal(montet.get(WATER_MAJOR), false);
  assert.ok(montet.getFlatCoordinates()[0] >= 9000 + 30 * M - 1e-6);
});

test('noms de hameaux et de fermes : espacés, les villages et les gros hameaux d’abord', () => {
  const loc = (typo: string, texte: string, x: number) => point({ layer: 'toponyme_localite_ponc', txt_typo: typo, texte }, x, Y0);
  // Au 1:50 000 : 20 mm = 1 000 m au sol, 25 mm = 1 250 m, 30 mm = 1 500 m.
  const village = loc('TYPO_A_5', 'Lavaud', 1000);
  const ferme = loc('TYPO_A_9', 'la Borde', 1000 + 1200 * M); // à 1 200 m du village : écartée
  const gros = loc('TYPO_A_7', 'Chez Brunet', 1000 + 2100 * M); // à 2 100 m du village : gardé
  const petit = loc('TYPO_A_8', 'le Puy', 1000 + 2900 * M); // à 800 m du gros hameau : écarté
  const isole = loc('TYPO_A_10', 'les Rues', 1000 + 3700 * M); // à 1 600 m du gros hameau : gardé
  thinLocalityNames([ferme, petit, gros, isole, village]);
  assert.equal(village.get(LOCALITY_THINNED), undefined);
  assert.equal(gros.get(LOCALITY_THINNED), undefined);
  assert.equal(isole.get(LOCALITY_THINNED), undefined);
  assert.equal(petit.get(LOCALITY_THINNED), true);
  assert.equal(ferme.get(LOCALITY_THINNED), true);
});

test('noms de hameaux : un hameau qui a sa zone bâtie passe avant un hameau sans zone', () => {
  const loc = (texte: string, y: number) => point({ layer: 'toponyme_localite_ponc', txt_typo: 'TYPO_A_7', texte }, 7000, y);
  const sansZone = loc('Puy Maury', Y0 + 600 * M); // plus au nord : retenu d'abord sans la zone
  const avecZone = loc('la Verrière', Y0);
  // Zone bâtie du niveau détaillé seulement (absente de la tuile principale).
  const zone = square({ layer: 'bati_zone_surf' }, 7000, Y0, 100 * M);
  thinLocalityNames([sansZone, avecZone], [zone]);
  assert.equal(avecZone.get(LOCALITY_THINNED), undefined);
  assert.equal(sansZone.get(LOCALITY_THINNED), true);
});

test('noms de lieux : une zone bâtie ne reste pas sans nom à cause de l’espacement', () => {
  const loc = (typo: string, texte: string, x: number) => point({ layer: 'toponyme_localite_ponc', txt_typo: typo, texte }, x, Y0);
  const village = loc('TYPO_A_5', 'Availlé', 3000);
  const hameau = loc('TYPO_A_8', 'la Jaltière', 3000 + 600 * M); // à 12 mm du village, dans sa zone
  const doublon = loc('TYPO_A_9', 'la Petite Jaltière', 3000 + 640 * M); // même zone, déjà nommée
  const zone = square({ layer: 'bati_zone_surf' }, 3000 + 600 * M, Y0, 80 * M);
  thinLocalityNames([village, hameau, doublon], [zone]);
  assert.equal(hameau.get(LOCALITY_THINNED), undefined);
  assert.equal(doublon.get(LOCALITY_THINNED), true);
});

test('nom d’eau : nom principal seul, sans variante ni nature entre parenthèses (§ 3.3.4)', () => {
  assert.equal(mainWaterName('la Pierre Bure/Ruisseau de la Pierre Bure'), 'la Pierre Bure');
  assert.equal(mainWaterName('Marchais Noir (Mare)'), 'Marchais Noir');
  assert.equal(mainWaterName('la Creuse'), 'la Creuse');
  assert.equal(mainWaterName(undefined), '');
});

test('corps du nom d’un plan d’eau selon son étendue (LPO_032, 7 pt au moins)', () => {
  assert.deepEqual([1, 2300, 2301, 5200, 9800, 16_000, 40_000].map(waterAreaSize), [7, 7, 8, 9, 10, 12, 16]);
});

test('mare plus petite que le symbole P00261 : point et nom de point (PO_1552)', () => {
  const features: FeatureLike[] = [square({ layer: 'hydro_surf', symbo: 'SURFACE_D_EAU', toponyme: 'Mare aux Faisans' }, 5000, Y0, 8 * M)];
  placeWaterNames(features, TILE, () => 7);
  assert.ok(features.some((f) => f.get('layer') === 'hydro_ponc' && f.get('symbo') === SMALL_POND));
  const name = features.find((f) => f.get('layer') === WATER_AREA_NAME_LAYER);
  assert.equal(name?.get('symbo'), SMALL_POND);
});

test('rivière en partie dessinée en surface : un nom pour la surface, un pour la ligne (LPO_001)', () => {
  const band = (props: Record<string, unknown>, x0: number, x1: number, half: number) =>
    new RenderFeature('Polygon', [x0, Y0 - half, x1, Y0 - half, x1, Y0 + half, x0, Y0 + half, x0, Y0 - half], [10], 2, props, undefined);
  const axis: number[] = [];
  for (let x = 1000; x <= 9000; x += 100) axis.push(x, Y0);
  const river = () => line({ layer: 'hydro_reseau', symbo: 'COURS_D_EAU', toponyme: 'la Creuse' }, axis);
  const names = (surface: RenderFeature) => {
    const features: FeatureLike[] = [river(), surface];
    placeWaterNames(features, TILE, () => 7);
    return features.filter((f) => f.get('layer') === WATER_LINE_NAME_LAYER) as RenderFeature[];
  };
  // 60 m de large sur la moitié est du tracé.
  const mixed = names(band({ layer: 'hydro_surf', symbo: 'SURFACE_D_EAU' }, 5000, 9500, 30 * M));
  assert.equal(mixed.length, 2);
  const wide = mixed.find((f) => f.get(WATER_SURFACE_WIDTH) !== undefined);
  assert.ok(wide && Math.abs(Number(wide.get(WATER_SURFACE_WIDTH)) - 60) < 5);
  assert.ok(wide.getFlatCoordinates()[0] >= 5000);
  // Moins de 25 m de large : cours d'eau en ligne.
  const narrow = names(band({ layer: 'hydro_surf', symbo: 'SURFACE_D_EAU' }, 5000, 9500, 8 * M));
  assert.deepEqual(narrow.map((f) => f.get(WATER_SURFACE_WIDTH)), [undefined]);
  // Étang court sur le tracé : le nom n'est pas coupé.
  const pond = names(band({ layer: 'hydro_surf', symbo: 'SURFACE_D_EAU' }, 5000, 5000 + 200 * M, 60 * M));
  assert.deepEqual(pond.map((f) => f.get(WATER_SURFACE_WIDTH)), [undefined]);
  assert.equal(pond[0].getType(), 'LineString');
  // Lac d'un autre nom : la rivière n'y écrit pas le sien.
  const lake = names(band({ layer: 'hydro_surf', symbo: 'SURFACE_D_EAU', toponyme: 'Lac de Chambon' }, 5000, 9500, 200 * M));
  assert.equal(lake.length, 1);
  assert.ok(Math.max(...lake[0].getFlatCoordinates().filter((_, i) => i % 2 === 0)) <= 5000);
});

test('source : permanence et aval du cours d’eau qui en part ; cascade : direction du cours d’eau', () => {
  const at = (symbo: string, x: number) => point({ layer: 'hydro_ponc', symbo }, x, Y0);
  const [permanent, dry, alone, fall] = [at('SOURCE', 1000), at('SOURCE', 3000), at('SOURCE', 6000), at('CASCADE', 1500)];
  orientWaterPoints([
    permanent,
    dry,
    alone,
    fall,
    line({ layer: 'hydro_reseau', symbo: 'COURS_D_EAU' }, [1000, Y0, 2000, Y0]),
    line({ layer: 'hydro_reseau', symbo: 'COURS_D_EAU_TEMP' }, [3000, Y0, 3000, Y0 - 900]),
  ]);
  assert.ok(Math.abs(Number(permanent.get(WATER_DOWNSTREAM)) - Math.PI / 2) < 1e-9, 'vers l’est');
  assert.equal(permanent.get(SPRING_PERENNIAL), true);
  assert.ok(Math.abs(Number(dry.get(WATER_DOWNSTREAM)) - Math.PI) < 1e-9, 'vers le sud');
  assert.equal(dry.get(SPRING_PERENNIAL), false);
  assert.equal(alone.get(WATER_DOWNSTREAM), undefined);
  assert.ok(Math.abs(Number(fall.get(WATER_DOWNSTREAM)) - Math.PI / 2) < 1e-9);
});

test('fontaine, source et puits : marqués en zone bâtie (SPO_052)', () => {
  const zone = square({ layer: 'bati_zone_surf' }, 5000, Y0, 100);
  const inTown = [point({ layer: 'hydro_ponc', symbo: 'FONTAINE' }, 5000, Y0), point({ layer: 'bati_ponc', symbo: 'PUITS' }, 5010, Y0)];
  const outside = point({ layer: 'hydro_ponc', symbo: 'FONTAINE' }, 6000, Y0);
  const church = point({ layer: 'bati_ponc', symbo: 'EGLISE' }, 5000, Y0);
  const fall = point({ layer: 'hydro_ponc', symbo: 'CASCADE' }, 5000, Y0);
  markWaterPoints([...inTown, outside, church, fall], [zone]);
  for (const f of inTown) assert.equal(f.get(WATER_POINT_BUILT_UP), true);
  assert.equal(outside.get(WATER_POINT_BUILT_UP), undefined);
  assert.equal(church.get(WATER_POINT_BUILT_UP), undefined);
  assert.equal(fall.get(WATER_POINT_BUILT_UP), undefined);
});
