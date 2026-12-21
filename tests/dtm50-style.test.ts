import { test } from 'node:test';
import assert from 'node:assert/strict';
import RenderFeature from 'ol/render/Feature.js';
import type Style from 'ol/style/Style.js';
import { BUILDING_LABELS, FACILITY_LABELS, POINT_FACILITIES, SECOND_ORDER_BOUNDARY, createDtm50StyleFunction } from '../src/map/dtm50/style.ts';
import { mm } from '../src/map/dtm50/palette.ts';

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
