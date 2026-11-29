# Graticule — SIG Web

Application de cartographie et d'édition vectorielle **100 % côté client**, accessible sur [app.graticule.fr](https://app.graticule.fr). Aucun backend, routeur ni persistance : les dessins restent en mémoire dans le navigateur et sont perdus au rechargement (seul le thème clair/sombre est mémorisé).

## Fonctionnalités

### Fonds de carte
- Plan IGN v2 (par défaut), OpenStreetMap et orthophotos IGN via la Géoplateforme WMTS, sans clé d'API.
- Affichage plein écran, panneaux latéraux flottants, thème clair/sombre mémorisé localement.

### Dessin et édition vectorielle
- Outils point, ligne, polygone, cercle et étiquette libre.
- Aimantation (*snapping*) des sommets et segments existants, activable via l'icône aimant ou la touche `S`.
- Édition des sommets : déplacement, insertion au milieu d'un segment, suppression avec `Alt+clic`.
- Style par objet : trait (épaisseur, continu/tirets/pointillés, couleur, opacité), remplissage, points, étiquettes multilignes (police, graisse, halo, boîte de fond, contour).
- Copie du style complet d'une entité vers une ou plusieurs cibles.
- Sélection multiple (`Ctrl`/`Cmd` ou `Maj` + clic), translation et rotation de groupe, poignées de transformation.
- Gomme, suppression par touche `Suppr`, historique Annuler/Rétablir (`Ctrl+Z` / `Ctrl+Y`).
- Liste des entités : visibilité, zoom, renommage, suppression et réorganisation de l'ordre d'empilement (`zIndex`) par glisser-déposer ou flèches.

### Coordonnées et grilles
- Coordonnées du curseur en WGS84, DMS et MGRS dans la barre d'état.
- Grilles de mise en page MGRS, UTM ou WGS84, pas configurable, style des lignes et étiquettes de bordure.
- Reprojection dynamique de la vue dans le fuseau UTM majoritaire (`EPSG:326xx` / `EPSG:327xx`) ; les géométries restent stockées en `EPSG:3857`.

### Mise en page cartographique
- Formats ISO A4 à A0, portrait ou paysage, échelle cible `1/N` (valeurs prédéfinies ou saisie libre).
- Cadre d'emprise centré et verrouillable sur des coordonnées géographiques réelles.
- Flèche du Nord (3 styles), légende automatique éditable, cartouche, barre d'échelle et repères de coupe.
- Loupe 1:1 affichant un extrait papier à l'échelle réelle du PDF final.

### Gabarit « carte topographique militaire »
- Bascule *Standard / Carte militaire* dans la mise en page : marges asymétriques (bandeau de titre, marges de coordonnées, large bande d’habillage inférieure) inspirées des séries AMS / NGA (V7xx, L7xxx) et des cartes OTAN au 1:50 000.
- Bandeau supérieur : pays ou région et échelle, nom de la feuille en romain espacé, édition, série et numéro de feuille ; mention de protection (« NON PROTÉGÉ » par défaut) en tête et en pied.
- Cadre : filet noir, coordonnées géographiques des quatre angles, graduations géographiques (minutes / secondes selon l’échelle) le long du filet, en plus du carroyage MGRS / UTM / WGS84 existant.
- Bande inférieure, mise en page automatique selon la largeur disponible : producteur et date des informations, légende, échelles graphiques (kilomètres, miles terrestres, milles nautiques) avec talon subdivisé, équidistance des courbes, notes géodésiques (ellipsoïde, système, projection, carroyage, référence altimétrique), diagramme de déclinaison NG / Nq / Nm (modèle WMM 2025, convergence des méridiens, millièmes OTAN, variation annuelle), référence de carroyage MGRS avec exemple de lecture, guide des pentes calculé depuis l’équidistance et l’échelle, tableau d’assemblage des feuilles adjacentes, notes et sources.
- **Coupure MGCP Topographic Map (MTM)** : en gabarit militaire, échelles limitées au 1:50 000 et au 1:100 000 et calage de la feuille sur le découpage DGIWG DTM50 (15′ en latitude, largeur 15′ à 36′ selon la bande de latitude, feuille 1:100 000 = 4 feuilles 1:50 000, numéro `CCRR` et quarts `-1` à `-4` dans le sens horaire depuis le NE, ou `I` à `IV`). L’origine de série (coin SO de la feuille `1010`) est paramétrable. Le filet suit les méridiens et parallèles de la coupure, le format papier est calculé, les feuilles adjacentes sont déterminées automatiquement et la grille d’assemblage voisine est tracée autour de la feuille dans l’aperçu.
- Étiquettes du quadrillage UTM au filet façon NGA (deux chiffres principaux, valeur complète `⁴24 000m E.` sur la première ligne).
- Blocs façon NGA : encadré de référence de carroyage (exemple de carré de 1 000 m, identification des carrés de 100 000 m avec leurs limites, désignation de zone, mode opératoire à 100 m), guide des pentes trapézoïdal (AB / AC, pourcentages et degrés), diagramme de déclinaison avec arcs, millièmes et règles de conversion gisement / azimut magnétique.
- Guide des altitudes (teintes haut / moyen / bas, isolignes de séparation, points cotés, quadrillage de 10 km) à partir du MNT ouvert *Terrain Tiles* (AWS), et schéma des limites administratives (OpenStreetMap via Overpass) ; données chargées en tâche de fond pour l’aperçu et attendues avant l’export.
- Chaque élément est activable ; les blocs les moins prioritaires sont retirés automatiquement sur les petits formats (les notes passent alors sous la légende).
- Rendu strictement identique entre l’aperçu et le PDF : l’habillage est calculé une seule fois sous forme de primitives en millimètres (`src/layout/military-marginalia.ts`), puis peint sur le canevas ou en vectoriel jsPDF (`src/export/pdf-marginalia.ts`).

### Export PDF haute résolution
- Export aux dimensions ISO exactes, à 150, 200 ou 300 DPI, fond de carte compris.
- Rendu par blocs dans un Web Worker pour absorber les grands formats (jusqu'à A0) sans saturer la mémoire.
- Texte vectoriel sélectionnable en Helvetica (police PDF standard, aucune police embarquée).

## Stack technique

- **TypeScript** strict (`noUnusedLocals`, `noUnusedParameters`, `verbatimModuleSyntax`).
- **Vite** pour le développement et le build.
- **OpenLayers** pour la carte, les interactions et le rendu vectoriel.
- **proj4** pour les projections UTM, **mgrs** pour le carroyage militaire, **@turf/turf** pour les calculs géométriques, **geomagnetism** (WMM) pour la déclinaison magnétique.
- **jsPDF** pour l'assemblage des PDF, exécuté dans un module Worker.
- **Charte Graticule autonome** : jetons CSS (`src/theme.css`) et pictogrammes SVG en masque CSS (`src/icons.css`), sans framework UI externe.

### Organisation du code

```
src/
├── main.ts                     # Contrôleur central : carte, outils, sélection, raccourcis
├── types.ts                    # Types partagés (outils, styles, mise en page)
├── theme.css / icons.css       # Charte et pictogrammes
├── map/                        # Fonds, styles, projections, gizmo, géométrie
├── layout/                     # Mise en page, grilles, habillage, loupe
├── export/                     # Export PDF et Web Worker
└── state/                      # Historique Annuler/Rétablir
```

## Installation et lancement

Prérequis : Node.js et npm.

```bash
npm install     # installe les dépendances
npm run dev     # lance le serveur de développement Vite
npm run build   # vérifie les types (tsc) et génère dist/
npm run preview # sert le build de production
```

Le build est la seule commande de vérification du projet : il n'existe ni script de test, ni linter séparé.

## Raccourcis clavier

| Touche | Action |
| --- | --- |
| `H` / `Échap` | Main (navigation) |
| `V` | Sélection |
| `P` / `L` / `G` / `C` | Point / Ligne / Polygone / Cercle |
| `T` | Étiquette libre |
| `E` | Gomme |
| `S` | Aimantation |
| `Suppr` | Supprimer la sélection |
| `Ctrl+Z` / `Ctrl+Y` | Annuler / Rétablir |
| `?` | Aide des raccourcis |

## Licence

Distribué sous licence **MIT**.
