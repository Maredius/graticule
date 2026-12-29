import { defineConfig, type Plugin } from 'vite';

/**
 * En rendu « hybrid », OpenLayers pré-rend surfaces et lignes dans une image par tuile, mais
 * rejoue à chaque image de la carte les styles à rendu personnalisé (`renderer`). Ce sont les
 * marques répétées le long des lignes (haies, murs, clôtures, voies ferrées…) : des centaines
 * de milliers de petits traits redessinés à chaque image d'un déplacement ou d'un zoom, d'où
 * des saccades. Ce correctif les range avec les lignes, dans l'image de la tuile : elles ne sont
 * dessinées qu'une fois par tuile, dans l'ordre des zIndex des lignes. Le rendu « vector »
 * (export PDF vectoriel) n'est pas touché. OpenLayers est figé en version : si le texte attendu
 * n'est plus là, la construction échoue au lieu de perdre le correctif en silence.
 */
function hybridMarksInTileImage(): Plugin {
  const file = /node_modules\/ol\/renderer\/canvas\/VectorTileLayer\.js$/;
  const edits: [string, string][] = [
    ["'hybrid': ['Polygon', 'LineString'],", "'hybrid': ['Polygon', 'LineString', 'Default'],"],
    ["'hybrid': ['Image', 'Text', 'Default'],", "'hybrid': ['Image', 'Text'],"],
  ];
  return {
    name: 'graticule:hybrid-marks-in-tile-image',
    enforce: 'pre',
    transform(code, id) {
      if (!file.test(id.split('?')[0])) return null;
      let out = code;
      for (const [from, to] of edits) {
        if (out.split(from).length !== 2) throw new Error(`Correctif OpenLayers introuvable : ${from}`);
        out = out.replace(from, to);
      }
      return { code: out, map: null };
    },
  };
}

// Le budget de taille est tenu par `npm run check:bundle` (tailles compressées) ; l'avertissement
// de Vite, sur les tailles brutes, ferait double emploi.
export default defineConfig({
  plugins: [hybridMarksInTileImage()],
  build: { chunkSizeWarningLimit: 900 },
});
