import type { FeatureLike } from 'ol/Feature.js';
import type OlVectorTile from 'ol/VectorTile.js';
import RenderFeature from 'ol/render/Feature.js';
import { equivalent, get as getProjection, getTransform, type ProjectionLike } from 'ol/proj.js';
import type Projection from 'ol/proj/Projection.js';

/**
 * Reprojection des tuiles vectorielles, une fois par tuile.
 *
 * La carte et l'export ne sont pas en Web Mercator mais dans la projection transverse de
 * Mercator de la feuille. OpenLayers reprojette alors chaque objet d'une tuile pour chaque
 * couche qui la dessine, et à chaque reconstruction de la tuile (changement de résolution) :
 * le fond DTM50 lit les mêmes tuiles dans une dizaine de couches (ordre du catalogue), d'où
 * l'essentiel du temps de rendu passé dans proj4. Ici, les objets sont reprojetés une seule
 * fois, au chargement, et la tuile est déclarée dans cette projection : OpenLayers les dessine
 * alors sans les copier. Si la vue change ensuite de projection (autre feuille), OpenLayers
 * reprojette ces tuiles comme avant, depuis la projection déclarée : le dessin reste juste.
 */
export type TargetProjection = () => ProjectionLike | null | undefined;

export function reprojectTileFeatures(
  vt: OlVectorTile<FeatureLike>,
  features: FeatureLike[],
  sourceProjection: Projection,
  target: TargetProjection | undefined,
): FeatureLike[] {
  const wanted = target?.();
  const to = wanted ? getProjection(wanted) : null;
  if (!to || equivalent(sourceProjection, to)) return features;
  const transform = getTransform(sourceProjection, to);
  if (!transform) return features;
  const out = features.map((f) => {
    if (!(f instanceof RenderFeature)) return f;
    // Copie : les traitements faits au chargement ont pu garder l'emprise ou des points
    // calculés en Web Mercator sur l'objet d'origine.
    const copy = f.clone();
    copy.applyTransform(transform);
    return copy;
  });
  vt.projection = to;
  return out;
}

/** Projection des objets d'une tuile chargée (celle de la source si non reprojetée). */
export function tileFeatureProjection(tile: OlVectorTile<FeatureLike>, fallback: ProjectionLike): ProjectionLike {
  return tile.projection ?? fallback;
}
