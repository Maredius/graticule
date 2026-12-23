# Spécifications techniques — Graticule, générateur de cartes militaires DTM50 / DTM100

## 0. Périmètre
- L'application produit **uniquement** des feuilles topographiques militaires **DTM50 (1:50 000)** et **DTM100 (1:100 000)** sur la coupure DTM (DPS DTM50 § 3.14.2).
- **Données exclusivement souveraines françaises** : IGN (Géoplateforme : Plan IGN, BD TOPO, RGE ALTI®, ADMIN EXPRESS, RPG, BD HAIE), Shom (objets maritimes), Agence ORE / Enedis (lignes HTA), ministère de l'Économie (stations-service), INSEE (geo.api.gouv.fr), SIA (obstacles). Aucun autre fond, aucune source étrangère ou collaborative.
- Hors périmètre : outils de dessin ou d'annotation, autres fonds de carte, gabarits libres (formats ISO, cartouche, légende automatique).

## 1. Identité visuelle et ergonomie
- Charte Graticule autonome : jetons CSS (`--bg-app`, `--bg-surface`, `--border-color`, `--text-primary`, `--accent-primary`, …), thème clair / sombre via `data-theme` sur `<html>`, mémorisé sous la clé `sig-carto-theme`.
- Typographies : interface `Inter` ; données techniques `JetBrains Mono` à chiffres tabulaires.
- Interface plein écran : carte, barre flottante de la feuille, panneau de droite (accordéons « Série & feuille », « Bandeau & mentions », « Éléments d'habillage », « Coupure DTM (avancé) »), export (PDF ou GeoTIFF), barre d'état (coordonnées MGRS / WGS84 / DMS, échelle).

## 2. Fond de carte
- Fond unique : tuiles vectorielles **Plan IGN** dessinées avec la symbologie du catalogue **DTM50** (DGIWG 252-2), complétées par les cultures (RPG), les haies (BD HAIE), les lignes HTA, les objets rares de la BD TOPO, les objets maritimes du Shom et les obstacles du SIA.
- Tuiles servies avec le site en fichiers PMTiles datés (édition des données, jour de fabrication) ; repli sur la Géoplateforme, sauf pour la HTA et le Shom.
- Symbologie calibrée au 1:50 000 (pixel normalisé de 0,28 mm) ; au 1:100 000, vue d'ensemble (symboles à la taille papier, détails masqués).

## 3. Feuille
- Choix de la série : DTM50 ou DTM100. La feuille DTM qui contient le centre de l'écran se cale automatiquement (numéro `CCRR` / `CCRR-q`, feuilles adjacentes, coupures voisines tracées), origine de série paramétrable (défaut 6° O / 41° N), quarts 1:50 000 numérotés -1 à -4 (DPS § 3.14.2.3).
- Nom de feuille par défaut : commune la plus peuplée (INSEE) de la feuille, à défaut le numéro de feuille ; modifiable.
- Feuille **fixable** sur le terrain (cadenas, touche `L`) ; recadrage de la vue sur la feuille (touche `F`).
- Projection : Mercator transverse centrée sur le méridien de la feuille ; quadrillage UTM / MGRS de 1 km, noir, avec étiquettes de bordure façon NGA.
- Masque hors feuille et repères de coupe ; papier calculé d'après la coupure.

## 4. Habillage (DGIWG 252-3)
- Bandeau (pays, échelle, nom, édition, série, numéro), mention de protection, coordonnées des angles et graduations, légende DTM50 fixe et note de publication, échelles graphiques km / mi / NM, équidistance, notes géodésiques, déclinaison WMM 2025, référence de carroyage, guide des pentes, guide des altitudes (RGE ALTI®), schéma des limites (ADMIN EXPRESS + limite d'État Plan IGN), assemblage, notes, pied de feuille.
- Chaque bloc peut être désactivé.
- Habillage calculé en primitives millimétriques uniques, peintes à l'identique sur l'aperçu Canvas et dans le PDF vectoriel ; police Roboto Condensed incorporée.
- Données externes chargées à la demande, en cache, avec nouvel essai différé ; échec signalé par une mention « indisponible ».
- Note d'actualité (AC § 3.4.2.1) : années des données sources par défaut, modifiable ; mention des sources datée au mois.

## 5. Export
- **PDF vectoriel** (par défaut) : feuille complète en objets PDF, textes sélectionnables, sans résolution.
- **PDF image** : feuille complète, fond en image à palette de 256 couleurs, 150 / 200 / 300 DPI ; quadrillage et habillage vectoriels.
- **GeoTIFF** (COG) : fond du cadre seul, sans quadrillage ni habillage, géoréférencé dans la projection de la feuille, 150 / 200 / 300 DPI.
- Papier aux dimensions exactes de la feuille ; assemblage dans un Web Worker ; export annulable.
- Alerte de fin d'export : tuiles manquantes, données absentes de la feuille, fichiers trop anciens.
- Nom de fichier : `<série>_<feuille>_<titre>_<date>_<heure>_<vectoriel | dpi>.<pdf | tif>`.

## Règles de développement
- Architecture modulaire (Vite + TypeScript strict).
- Commits Git fréquents à chaque étape validée.
- Types, build, budget de taille, tests unitaires et de bout en bout exigés avant toute mise en ligne (`check.yml`, appelé par `deploy.yml`).
- Chaque mise en ligne (site ou tuiles) garde la version remplacée et peut être défaite ; des exports de référence sur données réelles sont contrôlés après chacune (`reference-exports.yml`).
- Le détail du comportement est dans le README ; ce document en fixe le périmètre et doit suivre ses changements.
