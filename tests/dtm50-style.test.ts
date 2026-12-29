import { test } from 'node:test';
import assert from 'node:assert/strict';
import type LineString from 'ol/geom/LineString.js';
import RenderFeature from 'ol/render/Feature.js';
import Style from 'ol/style/Style.js';
import { BUILDING_LABELS, FACILITY_LABELS, POINT_FACILITIES, RACETRACK_LABELS, SECOND_ORDER_BOUNDARY, createDtm50StyleFunction, splitStyleFunction } from '../src/map/dtm50/style.ts';
import { WATER_DOWNSTREAM, SPRING_PERENNIAL, WATER_LINE_NAME_LAYER, WATER_POINT_BUILT_UP, WATER_SURFACE_WIDTH } from '../src/map/dtm50/labels.ts';
import { DTM50, mm, pt } from '../src/map/dtm50/palette.ts';
import { routeMarkerShape } from '../src/map/dtm50/pictos.ts';

const boundary = (symbo: string) =>
  new RenderFeature('LineString', [0, 0, 10_000, 0], [4], 2, { layer: 'limite_lin', symbo }, undefined);
const zone = (nature: string) =>
  new RenderFeature('Polygon', [0, 0, 500, 0, 500, 500, 0, 500, 0, 0], [10], 2, { layer: 'bati_zai', symbo: 'ZAI', nature }, undefined);
const point = (symbo: string) => new RenderFeature('Point', [0, 0], [], 2, { layer: 'bati_ponc', symbo }, undefined);

/** Styles d'un objet au 1:50 000 (résolution 1 : l'échelle est passée directement). */
function styled(feature: RenderFeature, scale = 50_000): Style[] {
  const fn = createDtm50StyleFunction({ pixelRatio: () => 1, scaleDenominator: () => scale });
  const out = fn(feature, 1);
  return (Array.isArray(out) ? out : out ? [out] : []) as Style[];
}
const stylesAt = (symbo: string, scale = 50_000) => styled(boundary(symbo), scale);
const texts = (styles: Style[]) => styles.map((st) => st.getText()?.getText()).filter(Boolean);

test('limite de département : tiret de 7 mm et deux points par intervalle de 5,3 mm (PO_0182)', () => {
  const styles = stylesAt('LIM_DEPARTEMENT');
  assert.equal(styles.length, 3);
  const [dashStyle, ...dots] = styles;
  const dash = dashStyle.getStroke()!.getLineDash()!;
  assert.deepEqual(
    dash.map((d) => +d.toFixed(3)),
    [mm(7.0), mm(5.3)].map((d) => +d.toFixed(3)),
  );
  // Pas des points = pas du tireté ; décalages à 1,7 et 3,6 mm après la fin du tiret.
  const period = mm(SECOND_ORDER_BOUNDARY.dash + SECOND_ORDER_BOUNDARY.gap);
  const offsets = dots.map((d) => -d.getStroke()!.getLineDashOffset()!);
  for (const d of dots) assert.ok(Math.abs(d.getStroke()!.getLineDash()![1] - period) < 1e-9);
  assert.deepEqual(
    offsets.map((o) => +o.toFixed(3)),
    [mm(8.7), mm(10.6)].map((o) => +o.toFixed(3)),
  );
});

test('limites de département masquées en vue très lointaine, limites de commune non dessinées', () => {
  assert.equal(stylesAt('LIM_DEPARTEMENT', 2_000_000).length, 0);
  assert.equal(stylesAt('LIM_COMMUNE').length, 0);
});

test('installations du Plan IGN : contour tireté L00210 et nature écrite (SO_0022)', () => {
  for (const [nature, label] of [
    ['Usine', 'usine'],
    ['Zone industrielle', 'zone industrielle'],
    ['Etablissement pénitentiaire', 'prison'],
    ['Préfecture', 'préfecture'],
    ['Vestige archéologique', 'site archéologique'],
  ]) {
    assert.equal(FACILITY_LABELS[nature], label);
    const styles = styled(zone(nature));
    assert.ok(styles.some((st) => st.getStroke()?.getLineDash()?.length === 2), `${nature} : contour tireté absent`);
    assert.deepEqual(texts(styles), [label]);
  }
  // Gendarmerie : contour seul, l'écriture vient du nom de l'IGN.
  const gendarmerie = styled(zone('Gendarmerie'));
  assert.equal(gendarmerie.length, 1);
  assert.deepEqual(texts(gendarmerie), []);
  // Masquées au-delà du 1:60 000.
  assert.equal(styled(zone('Usine'), 100_000).length, 0);
});

test('stations de pompage du Plan IGN reprises en installations ponctuelles (PO_1989)', () => {
  // Le pictogramme P00006 est dessiné sur un canevas : vérifié dans le navigateur, pas ici.
  assert.equal(POINT_FACILITIES.STATION_DE_POMPAGE, 'station de pompage');
  assert.equal(POINT_FACILITIES.USINE_ELEVATRICE, 'station de pompage');
});

test('établissements d’enseignement en installations (PO_7222), centrales laissées à la BD TOPO', () => {
  assert.equal(FACILITY_LABELS['Enseignement primaire'], 'école');
  assert.equal(FACILITY_LABELS['Lycée'], 'lycée');
  assert.equal(FACILITY_LABELS['Université'], 'université');
  // Les centrales sont écrites selon leur source d'énergie par bdtopo.ts : pas de doublon.
  assert.equal(FACILITY_LABELS['Centrale électrique'], undefined);
});

test('châteaux et silos : bâtiment et écriture (PO_1601, PO_0109)', () => {
  assert.equal(BUILDING_LABELS.CHATEAU_SURF, 'château');
  assert.equal(BUILDING_LABELS.SILO_SURF, 'silo');
});

const bigZone = (nature: string, side: number) =>
  new RenderFeature('Polygon', [0, 0, side, 0, side, side, 0, side, 0, 0], [10], 2, { layer: 'bati_zai', symbo: 'ZAI', nature }, undefined);
const surf = (symbo: string) =>
  new RenderFeature('Polygon', [0, 0, 50, 0, 50, 25, 0, 25, 0, 0], [10], 2, { layer: 'bati_surf', symbo }, undefined);

test('hippodromes et circuits : trait noir de 0,4 mm et écriture (PO_1167)', () => {
  for (const [nature, label] of Object.entries(RACETRACK_LABELS)) {
    const styles = styled(zone(nature));
    assert.ok(styles.some((st) => st.getStroke() && !st.getStroke()?.getLineDash() && !st.getFill()), `${nature} : trait absent`);
    assert.deepEqual(texts(styles), [label]);
  }
});

/** Canvas factice : les pictos sont dessinés sur un canvas, absent sous Node. */
function withFakeCanvas<T>(run: () => T): T {
  const g = globalThis as { document?: unknown };
  const saved = g.document;
  const ctx2d = new Proxy({}, { get: (_t, key) => (key === 'canvas' ? undefined : () => undefined), set: () => true });
  g.document = { createElement: () => ({ width: 0, height: 0, getContext: () => ctx2d }) };
  try {
    return run();
  } finally {
    g.document = saved;
  }
}

test('camping : contour L00210, tente P00005, « camping » (PO_7031)', () => {
  const styles = withFakeCanvas(() => styled(zone('Camping')));
  assert.ok(styles.some((st) => st.getStroke()?.getLineDash()?.length === 2));
  assert.ok(styles.some((st) => st.getImage()));
  assert.deepEqual(texts(styles), ['camping']);
});

test('parcs : seulement à partir de 1 ha, écrits à partir de 4 ha (PO_7085)', () => {
  assert.equal(styled(bigZone('Espace public Vert', 50)).length, 0);
  const park = styled(bigZone('Espace public Vert', 150));
  assert.ok(park.some((st) => st.getFill() && st.getStroke()?.getLineDash()?.length === 2));
  assert.deepEqual(texts(park), []);
  assert.deepEqual(texts(styled(bigZone('Espace public Vert', 300))), ['parc']);
});

test('piscine : bassin cyan cerné de noir sans « S » (PO_1177) ; police, poste, palais de justice', () => {
  const pool = styled(surf('NATATION_SURF'));
  assert.ok(pool.some((st) => st.getFill()));
  assert.deepEqual(texts(pool), []);
  assert.equal(FACILITY_LABELS['Police'], 'police');
  assert.equal(FACILITY_LABELS['Palais de justice'], 'palais de justice');
  assert.equal(FACILITY_LABELS['Poste'], 'poste');
});

test('amphithéâtre (AK164, PO_2671) : contour noir de 0,2 mm sans aplat, « amphithéâtre »', () => {
  const styles = styled(surf('ARENE_THEATRE'));
  assert.ok(styles.some((st) => st.getStroke() && !st.getFill()));
  assert.ok(!styles.some((st) => st.getFill()));
  assert.deepEqual(texts(styles), ['amphithéâtre']);
});

test('lieux de culte (AL013) : croix, croissant ou « T » sur le bord nord, ou en point sur carré', async () => {
  const { WORSHIP_SYMBOLS, northEdgePoint } = await import('../src/map/dtm50/style.ts');
  assert.deepEqual(WORSHIP_SYMBOLS.EGLISE_SURF, { edge: 'churchCross', point: 'church' });
  assert.deepEqual(WORSHIP_SYMBOLS.MOSQUEE_SURF, { edge: 'mosqueCrescent', point: 'mosque' });
  assert.deepEqual(WORSHIP_SYMBOLS.SYNAGOGUE_SURF, { edge: 'synagogueT', point: 'synagogue' });
  assert.equal(WORSHIP_SYMBOLS.AUTRE_CULTE_SURF, undefined);
  // Trapèze : le côté nord (y = 40) a son milieu en (15, 40).
  const f = new RenderFeature('Polygon', [0, 0, 40, 0, 30, 40, 0, 40, 0, 0], [10], 2, {}, undefined);
  assert.deepEqual(northEdgePoint(f)?.getCoordinates(), [15, 40]);
});

test('cimetière israélite ou musulman d’après son nom (PO_0211 P00255, PO_0210 P00254)', async () => {
  const { annotateCemeteries, CEMETERY_RELIGION } = await import('../src/map/dtm50/buildings.ts');
  // Carpentras, en Web Mercator : carré de 100 m autour du centre relevé.
  const x = (5.05959 * Math.PI * 6378137) / 180;
  const y = 6378137 * Math.log(Math.tan(Math.PI / 4 + (44.06293 * Math.PI) / 360));
  const cem = new RenderFeature('Polygon', [x - 70, y - 70, x + 70, y - 70, x + 70, y + 70, x - 70, y + 70, x - 70, y - 70], [10], 2, { layer: 'bati_surf', symbo: 'CIMETIERE' }, undefined);
  const far = new RenderFeature('Polygon', [0, 0, 100, 0, 100, 100, 0, 100, 0, 0], [10], 2, { layer: 'bati_surf', symbo: 'CIMETIERE' }, undefined);
  annotateCemeteries([cem, far]);
  assert.equal(cem.get(CEMETERY_RELIGION), 'jewish');
  assert.equal(far.get(CEMETERY_RELIGION), undefined);
});

test('zone « Divers industriel » reconnue dépôt par la BD TOPO : « dépôt » (PO_1242)', () => {
  const depot = zone('Divers industriel');
  depot.getProperties().dtm50_depot = true;
  assert.deepEqual(texts(styled(depot)), ['dépôt']);
  assert.deepEqual(texts(styled(zone('Divers industriel'))), ['site industriel']);
});

test('écritures et symboles à part des tracés, pour rester au-dessus des routes', () => {
  const styles = [new Style({ zIndex: 1 }), new Style({ zIndex: 2 }), new Style({ zIndex: 81 })];
  const { below, above } = splitStyleFunction(() => styles, 2);
  const f = new RenderFeature('Point', [0, 0], [], 2, {}, undefined);
  assert.deepEqual(below(f, 1), [styles[0]]);
  assert.deepEqual(above(f, 1), [styles[1], styles[2]]);
  // Rien à dessiner : pas de tableau vide (OpenLayers préparerait la couche pour rien).
  assert.equal(splitStyleFunction(() => styles[2], 2).below(f, 1), undefined);
});

test('rôles mainAbove et mainSymbols : aucune écriture avec les réseaux, aucun tracé avec les écritures', () => {
  const of = (role: 'mainAbove' | 'mainSymbols', props: Record<string, unknown>) => {
    const fn = createDtm50StyleFunction({ pixelRatio: () => 1, scaleDenominator: () => 50_000, role });
    const f = new RenderFeature('Polygon', [0, 0, 2000, 0, 2000, 2000, 0, 2000, 0, 0], [10], 2, props, undefined);
    const out = fn(f, 14);
    return (Array.isArray(out) ? out : out ? [out] : []) as Style[];
  };
  const props = { layer: 'bati_zai', symbo: 'ZAI', nature: 'Usine' };
  const above = of('mainAbove', props);
  const symbols = of('mainSymbols', props);
  assert.ok(above.every((st) => !st.getText()));
  assert.ok(symbols.some((st) => st.getText()));
  assert.ok(symbols.every((st) => !st.getStroke() && !st.getFill()));
});

const lineFeature = (layer: string, symbo: string, props = {}, length = 10_000) =>
  new RenderFeature('LineString', [0, 0, length, 0], [4], 2, { layer, symbo, ...props }, undefined);
const mmOf = (px: number) => +(px / mm(1)).toFixed(3);

test('câble et remontée mécanique : tireté noir L00032 et nature écrite (PO_0908)', () => {
  for (const [symbo, label] of [
    ['CABLE', 'câble'],
    ['REMONTEE_MEC', 'remontée mécanique'],
  ]) {
    const styles = styled(lineFeature('bati_lin', symbo));
    const stroke = styles.find((st) => st.getStroke())!.getStroke()!;
    assert.equal(stroke.getColor(), DTM50.black);
    assert.equal(mmOf(stroke.getWidth()!), 0.2);
    assert.deepEqual(stroke.getLineDash()!.map(mmOf), [2, 0.5]);
    assert.deepEqual(texts(styles), [label]);
  }
  // Trop court pour son écriture : le trait seul.
  assert.deepEqual(texts(styled(lineFeature('bati_lin', 'CABLE', {}, 5))), []);
});

test('tramway et funiculaire : même symbole Carline, trait noir de 0,15 mm (PO_1992)', () => {
  for (const symbo of ['TRANSPORT_URBAIN', 'FUNI_CREMAILLERE']) {
    const strokes = styled(lineFeature('ferre', symbo)).flatMap((st) => st.getStroke() ?? []);
    assert.equal(strokes.length, 1);
    assert.equal(strokes[0].getColor(), DTM50.black);
  }
});

test('layon non dessiné (EC040), pistes en dur et en herbe en bleu 072 plein (PO_0054, PO_0055)', () => {
  assert.equal(styled(lineFeature('limite_lin', 'LAYON')).length, 0);
  for (const symbo of ['PISTE_DUR', 'PISTE_HERBE']) assert.equal(styled(surf(symbo))[0].getFill()!.getColor(), DTM50.blue072);
});

test('passerelle : trait L00011 et « V » d’extrémité (PO_7024)', () => {
  const [deck, ends] = styled(lineFeature('routier_liaison', 'PONT_PASSERELLE'));
  assert.equal(mmOf(deck.getStroke()!.getWidth()!), 0.3);
  assert.ok(ends.getRenderer());
});

test('col : symbole P00029 d’après le nom, les tuiles du 1:50 000 ne typant pas les cols (PO_1751)', () => {
  const relief = (texte: string) =>
    withFakeCanvas(() => styled(new RenderFeature('Point', [0, 0], [], 2, { layer: 'toponyme_oro_ponc', txt_typo: 'TYPO_G_7', texte }, undefined)));
  assert.ok(relief('Col du Midi')[0].getImage());
  for (const other of ['Collet Blanc', 'Colline du Fort', 'Pointe Lachenal']) assert.equal(relief(other)[0].getImage(), null);
});

test('cartouches de route : tailles du catalogue, élargis pour un long numéro (P00158, P00268, P00160, LPO_011)', () => {
  for (const kind of ['motorway', 'national'] as const) {
    assert.deepEqual([routeMarkerShape(kind, 2).w, routeMarkerShape(kind, 2).h], [4.5, 2.25]);
    assert.ok(routeMarkerShape(kind, 5).w > 5.5);
  }
  assert.deepEqual([routeMarkerShape('local', 2.5).w, routeMarkerShape('local', 2.5).h], [3.8, 3.8]);
  const long = routeMarkerShape('local', 5);
  assert.ok(long.w > 5.3 && long.h === 3.8);
});

/** Canevas factice, le temps d'un test : les symboles sont dessinés par le navigateur. */
function withCanvas(run: () => void): void {
  const context = new Proxy({}, { get: () => () => undefined, set: () => true });
  const globals = globalThis as { document?: unknown };
  const before = globals.document;
  globals.document = { createElement: () => ({ width: 0, height: 0, getContext: () => context }) };
  try {
    run();
  } finally {
    globals.document = before;
  }
}

const hydroName = (symbo: string, texte: string, txt_typo = '') =>
  new RenderFeature('Point', [0, 0], [], 2, { layer: 'toponyme_hydro_ponc', symbo, texte, txt_typo }, undefined);

test('fontaine au 1:50 000 : symbole P00251 et nom noir en 6 pt à sa droite (PO_0976, LPO_036)', () => withCanvas(() => {
  const symbol = (props = {}) => new RenderFeature('Point', [0, 0], [], 2, { layer: 'hydro_ponc', symbo: 'FONTAINE', ...props }, undefined);
  assert.equal(styled(symbol()).filter((st) => st.getImage()).length, 1);
  assert.equal(styled(symbol({ [WATER_POINT_BUILT_UP]: true })).length, 0, 'supprimée en zone bâtie (SPO_052)');
  const [name] = styled(hydroName('FONTAINE', 'Fontaine de Tiers', 'TYPO_D_8'));
  const text = name.getText()!;
  assert.equal(text.getText(), 'Fontaine de Tiers');
  assert.equal(text.getFill()!.getColor(), DTM50.black);
  assert.equal(text.getTextAlign(), 'left');
  assert.ok(text.getOffsetX() > mm(0.5));
}));

test('noms d’eau : capitales pour les surfaces, casse normale pour les points', () => {
  assert.deepEqual(texts(styled(hydroName('MARAIS', 'Marais de Poisy', 'TYPO_D_8'))), ['MARAIS DE POISY']);
  assert.deepEqual(texts(styled(hydroName('ESPACE_MARITIME', 'Chenal du Teychan', 'TYPO_D_8'))), ['CHENAL DU TEYCHAN']);
  // Sans classe IGN, le nom d'une source est écrit quand même.
  assert.deepEqual(texts(styled(hydroName('RESURGENCE', 'la Doue'))), ['la Doue']);
});

test('nom de cours d’eau : au-dessus du trait, ou en capitales entre les rives (LPO_039, LPO_001)', () => {
  const river = (props = {}) => {
    const flat = [0, 0, 5000, 0];
    const [style] = styled(new RenderFeature('LineString', flat, [4], 2, { layer: WATER_LINE_NAME_LAYER, texte: 'la Creuse', txt_typo: 'TYPO_D_4', ...props }, undefined));
    return { text: style.getText()!, above: (style.getGeometry() as LineString).getFlatCoordinates()[1] };
  };
  // L'ancrage est au milieu des lettres (capitale : 0,71 du corps).
  const middle = (size: number) => (pt(size) * 0.71) / 2;
  const lineName = river();
  assert.equal(lineName.text.getText(), 'la Creuse');
  assert.ok(Math.abs(lineName.above - mm(0.5) - middle(8)) < 1e-6);
  const wide = river({ [WATER_SURFACE_WIDTH]: 200 });
  assert.equal(wide.text.getText(), 'LA CREUSE');
  assert.equal(wide.above, 0);
  const narrow = river({ [WATER_SURFACE_WIDTH]: 50 });
  assert.equal(narrow.text.getText(), 'LA CREUSE');
  assert.ok(Math.abs(narrow.above - mm(1) - middle(8)) < 1e-6, '0,5 mm au-dessus de la rive');
  assert.ok(river({ symbo: 'CANAL' }).text.getFont()!.includes(` ${pt(6).toFixed(2)}px `), 'canal en ligne : 6 pt');
});

test('source : queue vers l’aval, cercle ouvert si la permanence est inconnue (PO_7077, PO_7080)', () => withCanvas(() => {
  const spring = (props = {}) => styled(new RenderFeature('Point', [0, 0], [], 2, { layer: 'hydro_ponc', symbo: 'SOURCE', ...props }, undefined))[0].getImage()!;
  assert.equal(spring().getRotation(), 0);
  const east = spring({ [WATER_DOWNSTREAM]: Math.PI / 2, [SPRING_PERENNIAL]: true });
  assert.ok(Math.abs(east.getRotation() + Math.PI / 2) < 1e-9);
}));

test("point d'eau sans pictogramme connu (symbo inconnu ou absent) : pas d'exception au dessin", () => {
  for (const symbo of ['', 'LAVOIR', 'SYMBOLE_INCONNU']) {
    const f = new RenderFeature('Point', [0, 0], [], 2, { layer: 'hydro_ponc', symbo }, undefined);
    assert.doesNotThrow(() => styled(f), `hydro_ponc « ${symbo} »`);
  }
});
