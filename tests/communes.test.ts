import { test } from 'node:test';
import assert from 'node:assert/strict';
import { communeRank, indexCommunes, populationRank } from '../src/map/dtm50/communes.ts';

indexCommunes([
  // Chef-lieu de canton de 1 200 habitants : 4e rang (rôle administratif).
  ['Boussac', 2.2253, 46.3494, 1200, 0, 4],
  // Petit bourg voisin sans rôle : 5e rang.
  ['Lavaud', 2.2, 46.3, 300, 0, 0],
  // Préfecture de 13 000 habitants : 2e rang, mieux que le 4e de sa population.
  ['Guéret', 1.8717, 46.1711, 13000, 0, 2],
  // Ville de 30 000 habitants chef-lieu de canton : sa population (3e rang) l'emporte.
  ['Vierzon', 2.0689, 47.2219, 26000, 0, 4],
  // Commune déléguée non chef-lieu : jamais de rang administratif.
  ['Bourg-Délégué', 3, 46, 900, 2, 4],
  // Fichier ancien, sans 6e champ.
  ['Ancien', 4, 46, 6000, 0],
]);

test('rang de population, catalogue § 3.6.1.1', () => {
  assert.equal(populationRank(600_000), 1);
  assert.equal(populationRank(100_000), 2);
  assert.equal(populationRank(4_999), 5);
});

test('le plus important du rang de population et du rang administratif', () => {
  assert.equal(communeRank('Boussac', 2.226, 46.35), 4);
  assert.equal(communeRank('Lavaud', 2.2, 46.3), 5);
  assert.equal(communeRank('Gueret', 1.87, 46.17), 2);
  assert.equal(communeRank('Vierzon', 2.07, 47.22), 3);
  assert.equal(communeRank('Bourg-Délégué', 3, 46), 5);
  assert.equal(communeRank('Ancien', 4, 46), 4);
  assert.equal(communeRank('Paris', 2.35, 48.86), 1);
  assert.equal(communeRank('Boussac', 5, 44), null);
});
