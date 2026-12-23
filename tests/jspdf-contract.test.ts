import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jsPDF } from 'jspdf';

/**
 * Le fond vectoriel (`pdf-vector-body.ts`) s'appuie sur des fonctions internes de jsPDF, figé
 * dans `package.json`. Une montée de version qui les change échoue ici, avec la cause.
 */
test('jsPDF : fonctions internes utilisées par le fond vectoriel', () => {
  const doc = new jsPDF({ unit: 'mm', format: [100, 100] });
  const internal = doc.internal as unknown as Record<string, unknown> & {
    events: { subscribe: (n: string, f: () => void) => void };
    getFont: (f: string, s: string) => { id: string; encoding: string; objectNumber: number };
  };
  for (const name of ['write', 'newObject', 'putStream', 'getFont']) assert.equal(typeof internal[name], 'function', name);
  assert.equal(typeof (doc as unknown as { pdfEscape16: unknown }).pdfEscape16, 'function');
  assert.ok(internal.getFont('helvetica', 'bold').id);

  // Évènements d'écriture des ressources, dans l'ordre attendu.
  const seen: string[] = [];
  internal.events.subscribe('putResources', () => {
    seen.push('putResources');
    for (const n of ['putGStateDict', 'putXobjectDict']) internal.events.subscribe(n, () => seen.push(n));
  });
  doc.addGState('Test', doc.GState({ opacity: 1 }));
  doc.output('arraybuffer');
  assert.deepEqual([...new Set(seen)].sort(), ['putGStateDict', 'putResources', 'putXobjectDict']);
  assert.equal(seen[0], 'putResources');
});
