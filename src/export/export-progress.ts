/**
 * Avancement de l'export : part de la barre donnée à chaque étape et avancement du chargement
 * des tuiles.
 */

/** Part de la barre (en %) où commence et finit le rendu du fond, puis chaque étape suivante. */
export interface ExportStages {
  mapStart: number;
  mapEnd: number;
  assembly: number;
  marginData: number;
  writing: number;
}

/**
 * PDF vectoriel : les tuiles sont l'essentiel de l'attente, mais la conversion en objets PDF et
 * surtout l'écriture du fichier (compression des tracés) comptent aussi.
 */
export const VECTOR_STAGES: ExportStages = { mapStart: 8, mapEnd: 74, assembly: 80, marginData: 81, writing: 84 };

/** PDF image et GeoTIFF : le fond, rendu bloc par bloc, prend presque tout le temps. */
export const RASTER_STAGES: ExportStages = { mapStart: 8, mapEnd: 86, assembly: 90, marginData: 91, writing: 93 };

/**
 * Avancement (0 à 1) des tuiles d'une passe de rendu, d'après le nombre de tuiles qu'il reste à
 * charger. Le rapport « reçues / demandées » ne convient pas : OpenLayers demande les tuiles par
 * vagues, le total grandit donc en cours de route et la barre reculerait.
 */
export function createTilePassProgress(): (pending: number) => number {
  let peak = 0;
  let ratio = 0;
  return (pending) => {
    peak = Math.max(peak, pending);
    if (peak > 0) ratio = Math.max(ratio, 1 - pending / peak);
    return ratio;
  };
}

/** Position dans la barre (en %) du rendu du fond : passe `pass` sur `passes`, avancée de `ratio`. */
export function mapProgressPct(stages: ExportStages, pass: number, passes: number, ratio: number): number {
  return stages.mapStart + ((pass + ratio) / passes) * (stages.mapEnd - stages.mapStart);
}

/** Enveloppe un afficheur d'avancement pour que la barre ne recule jamais. */
export function neverBackwards(report: (percent: number, label: string) => void): (percent: number, label: string) => void {
  let highest = 0;
  return (percent, label) => {
    highest = Math.max(highest, percent);
    report(highest, label);
  };
}
