# Spécifications techniques — Application SIG Web (Graticule)

## 1. Identité visuelle et ergonomie (Graticule)
- Charte Graticule autonome, sans dépendance à un système de design externe : jetons CSS (`--bg-app`, `--bg-surface`, `--bg-subtle`, `--border-color`, `--text-primary`, `--text-secondary`, `--accent-primary`, `--accent-hover`, `--accent-soft`, `--danger`, `--warning-*`, `--radius-*`, `--shadow-panel`).
- Palette sobre et neutre : fonds `#ffffff` / `#f6f8fa`, bordures `#d0d7de`, texte `#1f2328`, accent `#1b4965`, survol `#13354a`, accent doux `#e8f1f5`.
- Typographies : interface `Inter` avec repli système ; données techniques `JetBrains Mono` avec chiffres tabulaires.
- En-tête compact, barre d'outils latérale rétractable, panneaux d'accordéons (`ui-accordion`), modale native (`<dialog>`), boutons (`ui-btn`), sélecteurs (`ui-select`), curseurs (`ui-range`), onglets (`ui-tab` pilotés par `aria-selected`).
- Interface plein écran (100vh) sans défilement parasite de page.
- Thème clair/sombre via l'attribut `data-theme` sur `<html>`, mémorisé sous la clé `sig-carto-theme`.

## 2. Moteur SIG et dessin vectoriel
- Bibliothèque principale : openlayers (ol), accompagnée de mgrs, @turf/turf et jspdf.
- Fonds cartographiques : sélecteur de couches (IGN Plan v2 par défaut, OpenStreetMap et Orthophotos via Géoplateforme WMTS sans clé).
- Outils de création : point, ligne (LineString), polygone (Polygon), cercle (Circle).
- Snapping (aimantation) : bouton d'activation et désactivation rapide (icône aimant) agissant sur les sommets et segments existants (ol/interaction/Snap).
- Édition complète de style par objet :
  - géométrie : déplacement des sommets, ajout et suppression de nœuds (ol/interaction/Modify).
  - lignes et contours : épaisseur (px), style (continu, tirets, pointillés), couleur (hex), opacité (0-100%).
  - remplissage (polygones et cercles) : couleur (hex), opacité (0-100%).
  - points : taille (rayon), couleur de remplissage, couleur et épaisseur de contour, opacité.
- Pipette (copier la mise en forme) : outil permettant de cliquer sur une entité source puis d'appliquer instantanément son style complet à une ou plusieurs entités cibles.
- Gestion des superpositions : au clic sur une zone où plusieurs entités se chevauchent, afficher un menu contextuel flottant (style Graticule) listant toutes les entités sous le curseur (type, nom ou étiquette, aperçu couleur) pour sélectionner précisément celle à éditer.
- Panneau des couches : réorganisation fluide de l'ordre d'empilement (`zIndex`) des couches par glisser-déposer (poignée `⋮⋮` avec repère d'insertion au-dessus/en-dessous et réordonnancement au clavier `↑`/`↓`).
- Sélection multiple : `Ctrl`/`Cmd` ou `Maj` + clic sur la carte pour ajouter ou retirer des entités de la sélection ; afficher l'ensemble des sommets et une poignée de rotation commune autour de l'emprise globale (centroïde du groupe) pour déplacer et pivoter le groupe en une seule gestuelle.

## 3. Étiquettes (Labels)
- Chaque entité ou point d'annotation peut porter une étiquette configurable indépendamment :
  - texte libre (multiligne).
  - typographie : Inter, arial, courier new, georgia.
  - style : gras, italique, taille (px), couleur du texte.
  - boîte de fond : activation ou désactivation, couleur de fond, opacité du fond (0-100%), marge interne (padding).
  - contour de boîte : activation ou désactivation, épaisseur, couleur, opacité (0-100%).

## 4. Suppression
- Outil gomme pour suppression directe au clic (avec historique d'annulation Ctrl+Z) et bouton de suppression dans le panneau de propriétés de l'entité sélectionnée.

## 5. Mode mise en page cartographique (Print Layout)
- Activation d'un mode « Mise en page » dédié.
- Paramètres : format papier (A4, A3, A2, A1, A0), orientation (Portrait ou Paysage), échelle cible (1/10 000, 1/25 000, 1/50 000, 1/100 000 ou saisie libre).
- Comportement du cadre d'emprise (Viewport Frame) :
  - par défaut : un masque semi-opaque recouvre l'écran en laissant apparaître au centre exact de la fenêtre le rectangle correspondant précisément aux dimensions géographiques de la feuille choisie à l'échelle cible. Ce cadre reste centré dynamiquement lors du zoom ou déplacement de la carte.
  - bouton « Fixer l'emprise géographique » (cadenas) : lorsqu'il est activé, le rectangle de mise en page est ancré à ses coordonnées géographiques réelles. L'utilisateur peut alors zoomer, se déplacer ou continuer à dessiner et éditer des formes de précision sans que le cadre d'export ne bouge de sa zone géographique. L'état exact de la vue (centre, résolution, rotation) est mémorisé au verrouillage et automatiquement restauré au déverrouillage.
- Habillage cartographique configurable dans le cadre :
  - flèche du Nord : choix parmi 3 styles sobres, positionnement, taille.
  - légende automatique : générée dynamiquement à partir des symboles et styles distincts présents sur la carte (avec libellés éditables), positionnable ; titre optionnel (masqué entièrement sans espace résiduel lorsqu'il est vide) ; entrées réordonnables par glisser-déposer, ordre répercuté dans l'aperçu et l'export PDF.
  - grille de coordonnées : MGRS ou géographique (WGS84) et UTM, pas de grille configurable, style des lignes et étiquettes de bordure (police, taille, couleur).
- Aperçu à l'échelle réelle (loupe PDF) : encart fixe sur le côté affichant un extrait réel (ex. 5 cm x 5 cm papier) rendu exactement à la résolution et à l'échelle physique du PDF final, quel que soit le niveau de zoom sur l'interface principale.
- Prévisualisation des habillages à l'échelle réelle : la légende, le cartouche, la barre d'échelle et la flèche du Nord sont dimensionnés à leur taille physique exacte en millimètres proportionnellement au format papier choisi, identique au rendu du PDF final (vérifiable en zoomant sur la feuille une fois l'emprise figée).

## 5 bis. Gabarit de feuille topographique militaire
- Sélecteur de gabarit « Standard » / « Carte militaire ». Le gabarit militaire remplace les marges ISO homogènes par des marges asymétriques (haut 21 mm, côtés 14 mm, bas 60 mm à l'échelle A3, ×coefficient de format, bande basse plafonnée à 27 % de la hauteur) ; le cadre utile, l'emprise terrain, le centrage dans le corridor et l'export suivent cette géométrie.
- Habillage hors-cadre : bandeau (pays, échelle, nom de feuille, édition, série, numéro), mention de protection, coordonnées des angles, graduations géographiques, légende, échelles graphiques km / mi / NM, équidistance, notes géodésiques, déclinaison WMM (NG / Nq / Nm), référence MGRS, guide des pentes, assemblage, notes, pied de feuille.
- Dans ce gabarit, le cartouche et la légende intérieurs au cadre ne sont pas dessinés ; la flèche du Nord est désactivée au passage en gabarit militaire (réactivable).
- Coupure MTM (DGIWG DTM50) : échelles 1:50 000 / 1:100 000, calage de la feuille sur la coupure contenant le centre du corridor, cadre utile circonscrit au quadrilatère géographique (masque blanc hors coupure, filet sur méridiens et parallèles), papier calculé (cadre + marges), feuilles adjacentes automatiques, origine de série paramétrable (défaut 6° O / 41° N).
- Données d'habillage externes : Terrain Tiles (Terrarium, AWS) pour le guide des altitudes, Overpass (OSM, admin_level 2/4/6) pour le schéma des limites ; échec silencieux avec mention « indisponible ».
- Habillage calculé en primitives millimétriques uniques, peintes à l'identique sur l'aperçu Canvas et dans le PDF vectoriel.

## 6. Export PDF
- Génération d'un fichier PDF aux dimensions exactes choisies (A4 à A0) à 300 DPI intégrant le fond de carte à l'échelle exacte
- Texte vectoriel sélectionnable avec la famille PDF standard Helvetica (aucune police externe embarquée), pipeline raster/vectoriel inchangé.
## Règles de développement
- Architecture modulaire propre (Vite + JavaScript ES6 ou TypeScript).
- Commits Git fréquents à chaque étape validée.
- Vérification systématique de la compilation (npm run build).
