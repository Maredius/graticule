# Graticule

**Éditeur de cartes topographiques dans le navigateur** : dessin vectoriel, carroyage MGRS / UTM, mise en page à l'échelle et export PDF haute résolution, avec un gabarit complet de **carte topographique militaire** (habillage façon AMS / NGA, coupure MGCP Topographic Map 1:50 000 et 1:100 000).

👉 **[app.graticule.fr](https://app.graticule.fr)**

L'application fonctionne **100 % côté client** : pas de serveur applicatif, pas de compte, pas de base de données. Les fonds de carte et les données d'habillage proviennent de services publics (voir [Services externes](#services-externes)).

> [!IMPORTANT]
> Les dessins ne sont **pas sauvegardés** : ils restent en mémoire et disparaissent au rechargement de la page. Seul le choix du thème clair / sombre est mémorisé. Exportez votre carte en PDF avant de fermer l'onglet.

---

## Sommaire

- [Prise en main](#prise-en-main)
- [Fonctionnalités](#fonctionnalités)
  - [Fonds de carte](#fonds-de-carte)
  - [Dessin et édition vectorielle](#dessin-et-édition-vectorielle)
  - [Coordonnées, projections et carroyage](#coordonnées-projections-et-carroyage)
  - [Mise en page](#mise-en-page)
  - [Carte topographique militaire](#carte-topographique-militaire)
  - [Export PDF](#export-pdf)
- [Services externes](#services-externes)
- [Limites connues](#limites-connues)
- [Raccourcis clavier](#raccourcis-clavier)
- [Développement](#développement)
- [Déploiement](#déploiement)
- [Licence](#licence)

---

## Prise en main

1. **Dessinez** sur la carte avec la barre d'outils de gauche (point, ligne, polygone, cercle, étiquette) et réglez le style de chaque objet dans le panneau **Entité**.
2. Ouvrez la **Mise en page** (icône carte, en bas de la barre d'outils) : une feuille apparaît au centre de l'écran, à l'échelle choisie.
3. Choisissez le **gabarit** : *Standard* (format ISO A4 à A0) ou *Carte militaire* (habillage complet, coupure MTM).
4. Déplacez la carte sous la feuille, puis **fixez l'emprise** (cadenas) pour l'ancrer sur le terrain.
5. Vérifiez le rendu avec la **loupe 1:1** (extrait 5 × 5 cm à la taille réelle du papier), puis **exportez en PDF**.

---

## Fonctionnalités

### Fonds de carte

| Fond | Source |
| --- | --- |
| Plan IGN vectoriel *(par défaut)* | IGN — Géoplateforme (tuiles vectorielles TMS, style « standard ») |
| Simili DTM50 militaire | IGN — Géoplateforme (mêmes tuiles vectorielles), symbologie inspirée du DTM50 |
| Plan IGN v2 images | IGN — Géoplateforme (WMTS) |
| Orthophotographies | IGN — Géoplateforme (WMTS) |
| OpenStreetMap | Tuiles standard OSM |

Le Plan IGN vectoriel est dessiné par le navigateur (bibliothèque `ol-mapbox-style`) : routes, bâtiments, courbes de niveau et toponymes restent nets à toutes les résolutions, à l'écran comme à l'export. Si son style est injoignable, l'application bascule sur le Plan IGN en images.

#### Simili DTM50 militaire

Les tuiles vectorielles du Plan IGN sont dessinées avec une symbologie reprise du catalogue de représentation DTM50 (DGIWG 252-2) : routes à bord noir et âme brun 1815 (largeur selon le nombre de voies), voies ferrées à traverses, courbes de niveau brunes (maîtresses 0,2 mm, normales 0,1 mm), hydrographie cyan, forêts vert 362 tramé avec motif d'arbres selon l'essence, bâti noir sur zone bâtie tramée, frontières et limites de région du catalogue. Les écritures sont en Roboto Condensed, aux corps de l'annexe D ; les noms d'eau sont en bleu foncé 662 (lecture en lumière rouge). La table de correspondance entre codes IGN et objets DTM50 est tenue à part ; le code est dans `src/map/dtm50/`.

La symbologie est calibrée pour le **1:50 000** : épaisseurs et corps sont des millimètres et des points papier, rendus avec le pixel normalisé de 0,28 mm. À l'écran, l'encart du fond indique l'échelle courante et propose de caler l'affichage au 1:50 000 :

| Échelle à l'écran | Rendu |
| --- | --- |
| 1:50 000 (± 5 %) | Conforme : la carte s'affiche comme elle sera imprimée. |
| Plus grande | Loupe : la carte au 1:50 000 est agrandie (symboles et écritures grossissent, contenu figé), jusqu'à 8 fois. |
| Jusqu'au 1:75 000 | Symboles et écritures à leur taille papier, carte un peu plus chargée. |
| Au-delà du 1:75 000 | Vue d'ensemble : symboles réduits, détails (bâtiments, chemins, courbes normales…) masqués. |

À l'export, pas d'effet loupe : imprimée à une autre échelle que le 1:50 000, la carte garde ses symboles à la taille papier (au-delà du 1:75 000, vue d'ensemble), ce que la mise en page rappelle.

Bâtiments : au niveau de tuiles du 1:50 000, le Plan IGN ne garde que les gros bâtiments (hangars, silos, serres). Le fond lit donc la seule couche des bâtiments, et la zone bâtie, dans le niveau suivant, en dessous du 1:150 000. Il applique ensuite les règles du catalogue : hors zone bâtie, chaque bâtiment est représenté, en carré noir de 0,5 mm (environ 25 m au sol) ou à sa forme réelle s'il est plus grand ; dans la zone bâtie, seuls les bâtiments remarquables (édifices religieux avec leur croix, châteaux d'eau, châteaux, tours et moulins, monuments, gares, silos) et les très grands bâtiments sont retenus. Les levées de terre et les stèles sont aussi représentées ; les croix et calvaires, absents du catalogue, ne le sont pas. Les deux niveaux de tuiles sont dessinés dans l'ordre du catalogue : zone bâtie, surfaces (végétation, eau), bâtiments, puis routes et écritures, et enfin les pictogrammes des bâtiments (croix des églises, châteaux d'eau, tours et moulins), qui restent visibles au milieu des rues des centres anciens.

Écritures des objets linéaires : un nom de cours d'eau, de canal ou de vallée n'est répété qu'à 150 mm d'intervalle au moins (catalogue § 3.8.1 : 150 à 300 mm), sur le tronçon le plus rectiligne de la ligne ; un cartouche de numéro de route, tous les 80 mm. Les courbes maîtresses (multiples de 50 m) portent leur cote, en brun sur la courbe, par séries espacées de 120 mm (§ 3.11) ; une cote cède la place à un nom. Dans les zones bâties, les voies non classées entièrement comprises dans la zone prennent le symbole de rue (voie blanche bordée de noir), les routes classées gardent leur symbole de route (§ 2.1.1.1, figure 1).

Noms des villes et villages : leur rang (catalogue § 3.6.1.1, styles « 1st » à « 5th class » de l'annexe D) vient de la population municipale de l'INSEE : plus de 500 000 habitants (et Paris) au 1er rang, de 100 000 à 500 000 au 2e, de 25 000 à 100 000 au 3e, de 5 000 à 25 000 au 4e, moins de 5 000 au 5e. Un nom de commune du Plan IGN prend la population de la commune de même nom dont le centre est à moins de 15 km ; une commune déléguée d'une commune nouvelle (Caumont-l'Éventé dans Caumont-sur-Aure) prend la population de la commune nouvelle si elle en est le chef-lieu, sinon le 5e rang ; sans correspondance (quartier), le classement de l'IGN est gardé. Les noms administratifs « Commune de… » que l'IGN pose au milieu des communes nouvelles ne sont pas écrits : seuls les noms de bourgs le sont. Le fichier `public/dtm50/communes-population.json` est produit à chaque mise en ligne par `python3 scripts/communes-population.py` (API geo.api.gouv.fr) ; il n'est pas dans le dépôt, et sans lui (développement local) le classement de l'IGN est gardé. Les noms des communes passent avant tous les autres noms et symboles. Placement (§ 3.6.2, figure 21) : le nom est écrit dans la zone bâtie du bourg s'il y tient, sinon à côté, au bord de la zone en partant du centre vers le nord-est. Il reste au point d'écriture de l'IGN (centre du bourg) quand le bourg n'a pas de zone bâtie, ou quand ce bord est à plus de 12 mm ou hors de la tuile : la zone y est coupée, et OpenLayers n'écrit pas un texte ancré hors de sa tuile.

Allègement : seuls les noms d'édifices utiles au terrain sont écrits (châteaux, forts et ruines, aérodromes, écluses et barrages, gares, sites militaires, centrales, phares) ; écoles, maisons de retraite, gymnases, services administratifs ou de secours ne le sont pas. Les gendarmeries sont signalées par l'écriture descriptive « gendarmerie » (en toutes lettres, sans le nom de la brigade). Les traits d'extrémité des ponts ne sont dessinés qu'aux extrémités libres d'un ouvrage d'au moins 40 m, même quand l'IGN le découpe en plusieurs tronçons.

Motifs et pictogrammes viennent du catalogue : les motifs (forêts, broussailles, vignes, vergers, cultures, marais, sable, graviers, glaciers…) sont les tuiles de l'annexe I, extraites à leur taille réelle et recolorées avec le jeton du catalogue (`public/dtm50/patterns/`) ; les pictogrammes (éolienne, pylône, tour, château d'eau, phare, obstacle vertical, poste électrique, mine, gare, col, grotte, point géodésique…) sont redessinés en vecteur aux cotes de l'annexe H. Les marques le long des lignes suivent les règles de placement de l'annexe A (traverses tous les 6,4 mm, pylônes tous les 20 mm, croix de clôture dans les intervalles…). Les couleurs écran sont relevées sur les échantillons du catalogue. Sources, feux et balises, absents du catalogue, ont un symbole maison.

Cultures (annexe A du catalogue) : le Plan IGN ne contient pas les terres agricoles. Les parcelles du Registre parcellaire graphique (RPG, dernier millésime) sont affichées jusqu'au 1:110 000 (voir [Tuiles des cultures et des haies](#tuiles-des-cultures-et-des-haies) pour leur chargement) et rattachées à un objet DTM50 par leur code de culture ou, à défaut, leur groupe de cultures :

| Objet DTM50 | Symbole | Parcelles du RPG |
| --- | --- | --- |
| Terre cultivée (EA010, PO_7003) | trame brun 1815 à 7 % + points verts de 0,2 mm (A00060 + A00118) | céréales, oléagineux, protéagineux, fourrages, prairies temporaires, gel, légumes et fleurs, cultures industrielles |
| Prairie (EB010, PO_2422) | touffes d'herbe (A00126) | prairies permanentes, estives et landes |
| Verger (EA040), pépinière (EA030) | A00028 | vergers, fruits à coque, oliviers, petits fruits, truffières ; pépinières (écriture « pépinière ») |
| Vigne (EA050), houblonnière (EA055) | A00029 | vignes ; houblon (écriture « houblon ») |
| Rizière (BH135) | motif cyan A00019 | riz |
| Canne à sucre (EC010) | A00050 | canne à sucre |
| Serre (AJ110) | trame vert 362 à 42 %, hachures A00124, contour noir | cultures sous serre hors sol |

Les surfaces non agricoles déclarées au RPG (bordures, bandes tampons, surfaces boisées, marais salants…) ne sont pas représentées : la BD TOPO du Plan IGN les décrit déjà. Les parcelles sont dessinées sans contour, sous la zone bâtie, la végétation, l'eau et les routes du Plan IGN, et deux parcelles voisines de même culture se fondent en une seule surface (règle FRO_001). Une écriture n'est posée que sur une surface d'au moins 144 mm² sur la carte (LPO_008).

Haies (Hedgerow EA020, PO_0146) : les haies de la BD HAIE de l'IGN sont affichées jusqu'au 1:110 000, chargées de la même façon que les cultures. Elles sont dessinées en ligne vert 362 de 0,15 mm, avec un trait P00235 de 0,35 mm, épais de 0,45 mm, centré perpendiculairement à 1 mm de l'origine, puis tous les 2 mm. Une haie de moins de 2 mm sur la carte (100 m au 1:50 000) n'est pas représentée. Les haies passent sous la zone bâtie (SPO_052), les forêts et l'eau du Plan IGN.

#### Tuiles des cultures et des haies

Le RPG et la BD HAIE n'existent pas en tuiles vectorielles sur la Géoplateforme. Le site les sert donc lui-même en deux fichiers [PMTiles](https://docs.protomaps.com/pmtiles/), `tiles/rpg.pmtiles` et `tiles/haies.pmtiles`, posés dans le bucket à côté du site. Un fichier PMTiles se lit par requêtes HTTP partielles (`Range`) : il n'y a pas de serveur de tuiles, le site reste entièrement statique. Les tuiles (niveaux 11 à 14) ne gardent que les attributs utiles (codes de culture et de groupe pour le RPG, aucun pour les haies), avec des géométries simplifiées pour chaque niveau, sans interstice entre parcelles voisines. Le chargement est bien plus léger qu'en WFS.

Au démarrage, le site lit l'en-tête de chaque fichier. S'il est absent (développement local, bucket pas encore garni) ou illisible, cultures et haies sont lues sur le WFS de la Géoplateforme (`RPG.LATEST:parcelles_graphiques`, `HAIES.BOCAGES:haie`), par dalles de 4 km et pages de 5 000 objets : même rendu, chargement plus lent.

Les fichiers sont fabriqués par le workflow [`agri-tiles.yml`](.github/workflows/agri-tiles.yml), à lancer à la main (*Actions* → *Build agri tiles* → *Run workflow*) quand un nouveau millésime paraît (le RPG une fois par an) :

1. le script [`scripts/agri-tiles.py`](scripts/agri-tiles.py) liste les téléchargements de la Géoplateforme et garde la dernière édition GeoPackage de chaque zone (régions et départements d'outre-mer pour le RPG, France métropolitaine pour la BD HAIE) ;
2. chaque archive est téléchargée, décompressée et convertie en FlatGeobuf WGS 84 avec les seuls attributs utiles (`ogr2ogr`), puis effacée, une zone après l'autre ;
3. [tippecanoe](https://github.com/felt/tippecanoe) 2.79 découpe le tout, sans supprimer d'objet (`--no-tile-size-limit`, `--no-feature-limit`) et sans simplifier les sommets partagés par deux parcelles (`--no-simplification-of-shared-nodes`) ;
4. les fichiers sont copiés dans le bucket, sous `tiles/`, le cache Edge Services est purgé, puis le workflow vérifie que le site répond bien aux requêtes partielles (code 206 et en-tête `PMTiles`) ; il échoue sinon.

Options du lancement : `only` (`rpg` ou `haies`, pour un seul jeu), `zones` (ex. `R75`, pour un essai sur une région), `upload` (décoché : les fichiers sont gardés trois jours en artefact du workflow, sans toucher au bucket). En local : `python3 scripts/agri-tiles.py public/tiles --zones R75`, ou `--from-files rpg=a.gpkg haies=b.gpkg` à partir de GeoPackage déjà téléchargés (outils requis : `curl`, `7z`, GDAL, tippecanoe). Le dossier `public/tiles/` est ignoré par Git.

Obstacles verticaux (§ 2.2.2 : ouvrages de 46 m ou plus) : les points du Plan IGN n'ont pas de hauteur ; la liste des obstacles à la navigation aérienne du SIA (AIP France, ENR 5.4 : plus de 50 m hors agglomération, 100 m en agglomération, hors zones de dégagement des aérodromes) fournit position, nature, hauteur et altitude du sommet. Chaque obstacle prend le symbole du catalogue (éolienne P00300, obstacle vertical P00008 pour les autres : le symbole « pylône » P00292 est réservé aux pylônes des lignes électriques, et ceux du SIA sont surtout des pylônes de télécommunication), écrit en bleu 072 avec son nom, l'altitude de son sommet et sa hauteur entre parenthèses, en mètres. Les obstacles sont représentés jusqu'au 1:250 000 et écrits jusqu'au 1:110 000. Des obstacles à moins de 5 mm l'un de l'autre sur la carte forment un symbole multiple (P00301, P00101) placé sur le plus haut ; des obstacles de même nature à moins de 10 mm partagent une écriture au pluriel. Un point du Plan IGN qui correspond à un obstacle du SIA (à moins de 120 m, éolienne avec éolienne) n'est pas dessiné : pas de doublon. La liste est mise à jour automatiquement : le SIA publie un nouveau fichier à chaque cycle AIRAC (28 jours, un jeudi), et la mise en ligne du site, relancée chaque jeudi matin, télécharge celui du cycle en vigueur (voir [Déploiement](#déploiement)). Le fichier `public/dtm50/obstacles-sia.json` du dépôt sert de repli ; il se régénère à la main avec `python3 scripts/sia-obstacles.py ObstaclesDataZone1MFRANCE_AAAAMMJJ.xlsx` (fichier téléchargé depuis la page ENR 5.4 de l'eAIP) ou `python3 scripts/sia-obstacles.py --fetch`. La date du cycle est citée dans les sources de la carte, comme l'exige la licence du SIA.

Aucune clé d'API n'est nécessaire. L'interface propose un mode plein écran, des panneaux latéraux flottants et un thème clair ou sombre.

### Dessin et édition vectorielle

- **Outils** : point, ligne, polygone, cercle, étiquette libre, gomme.
- **Aimantation** (*snapping*) sur les sommets et segments existants (icône aimant ou touche `S`).
- **Édition des sommets** : déplacement, insertion au milieu d'un segment, suppression par `Alt + clic`.
- **Sélection multiple** (`Ctrl` / `Cmd` ou `Maj` + clic), déplacement et rotation de groupe avec poignées de transformation.
- **Style par objet** : trait (épaisseur, continu / tirets / pointillés, couleur, opacité), remplissage, symbole des points, étiquettes multilignes (police, graisse, italique, halo, boîte de fond, contour).
- **Copie de style** d'une entité vers une ou plusieurs autres.
- **Liste des entités** : visibilité, zoom sur l'objet, renommage, suppression, ordre d'empilement par glisser-déposer ou flèches.
- **Historique** Annuler / Rétablir.

### Coordonnées, projections et carroyage

- Coordonnées du curseur en **WGS84** (degrés décimaux et DMS) et en **MGRS** dans la barre d'état.
- Carroyage de mise en page **MGRS**, **UTM** ou **WGS84** : pas automatique ou imposé (100 m à 100 km), couleur, opacité, style de trait, halo, étiquettes de bordure, police et taille. Le gabarit *Carte militaire* le passe en noir, opaque et sans halo, comme le veut l'habillage DTM50 (réglages modifiables ensuite).
- En carroyage MGRS / UTM, la vue est reprojetée dans le **fuseau UTM** de la feuille (`EPSG:326xx` / `EPSG:327xx`), pour un quadrillage parfaitement orthogonal. Les géométries sont alors réexprimées dans ce fuseau (les cercles gardent leur rayon au sol) ; l'historique conserve un format de référence en `EPSG:3857`.

### Mise en page

- Formats **ISO A4, A3, A2, A1, A0**, portrait ou paysage, avec des marges et une typographie adaptées à chaque format.
- **Échelle** `1/N` : valeurs prédéfinies (1:10 000 à 1:100 000) ou saisie libre.
- **Emprise** centrée dans l'espace libre entre les panneaux, ou **fixée** sur des coordonnées géographiques (on peut alors zoomer et se déplacer librement sans la perdre).
- **Habillage standard** : flèche du Nord (3 styles), légende automatique (libellés modifiables, ordre, masquage, filtrage sur l'emprise), cartouche (émetteur, titre, mentions, échelle graphique), hirondelles de coupe.
- **Anti-collision** des étiquettes et **mise à l'échelle des entités** : l'aperçu montre les épaisseurs et corps de texte tels qu'ils seront imprimés.
- **Loupe 1:1** : extrait réel de 5 × 5 cm du PDF final, déplaçable sur la feuille.

### Carte topographique militaire

Le gabarit **Carte militaire** reproduit la présentation des cartes topographiques AMS / NGA (séries V7xx, L7xxx) et des cartes OTAN. Les échelles sont alors limitées au **1:50 000** et au **1:100 000**, le diagramme de déclinaison remplace la flèche du Nord et le quadrillage passe en noir.

#### Habillage de la feuille

| Zone | Contenu |
| --- | --- |
| **Bandeau supérieur** | Pays ou région (nom de série), « CARTE TOPOGRAPHIQUE » et échelle à gauche ; nom de la feuille au centre ; édition, série et numéro de feuille à droite. |
| **Mention de protection** | Aucune pour « NON PROTÉGÉ » (valeur par défaut). Une mention de diffusion restreinte s'inscrit en bas à droite ; une classification (confidentiel et au-delà) en haut à droite et en bas à droite, en brun-rouge comme le prévoit la DTM50. |
| **Cadre** | Filet noir, coordonnées géographiques des quatre angles, graduations à la minute qui chevauchent le filet et valeurs toutes les 5′ (10′ au 1:100 000), étiquettes du quadrillage UTM façon NGA (deux chiffres principaux, valeur complète `⁴24 000m E.` sur la première ligne), longueur d'une seconde de latitude et de longitude sur les quatre côtés. |
| **Légende** | Note de publication (mois et année, producteur, producteur des données), date des informations, légende des objets dessinés. |
| **Échelles** | Échelles graphiques en kilomètres, miles terrestres et milles nautiques (talon subdivisé), note de vérification de l'échelle d'impression, unité des altitudes puis équidistance des courbes. |
| **Notes géodésiques** | Ellipsoïde, système géodésique, projection, carroyage, référence altimétrique. |
| **Déclinaison** | Diagramme NG / Nq / Nm (modèle **WMM 2025**) avec arcs, valeurs en degrés et en millièmes OTAN, convergence des méridiens, variation annuelle, règles de conversion gisement ↔ azimut magnétique. Les angles trop faibles sont exagérés et signalés comme tels. |
| **Référence de carroyage** | Encadré façon NGA : exemple de carré de 1 000 m, identification des carrés de 100 000 m et de leurs limites (notation `⁵³00`), désignation de zone, mode opératoire de lecture à 100 m (ou 10 m) avec exemples. |
| **Guide des pentes** | Abaque de 5 % (2,9°) à 15 % (8,5°) sur 6 courbes (écarts AB entre deux courbes et AC entre deux courbes maîtresses), calculé d'après l'équidistance et l'échelle, avec le rappel du système géodésique (WGS 84) en dessous. |
| **Guide des altitudes** | Teintes haut / moyen / bas avec leur index à gauche (altitudes des limites), points cotés, hydrographie principale, quadrillage de 10 km, calculés à partir d'un modèle numérique de terrain. Relief de moins de 100 m : ni teintes ni index. |
| **Schéma des limites** | Frontières, régions et départements (ou équivalents) issus d'OpenStreetMap, avec le nom de chaque zone inscrit en son centre l'hydrographie principale (grands cours d'eau, plans d'eau étendus, trait de côte) et la note de non-garantie des limites en dessous. |
| **Assemblage** | Les 8 feuilles adjacentes autour de la feuille courante (cerclée d'un trait épais), avec frontières et hydrographie principale. |
| **Notes** | Avertissements libres et sources. |

L'habillage suit le catalogue d'annotation de la norme DGIWG 252-3 (DTM50) pour ses textes, leurs corps (annexe A : nom de feuille en 24 pt, bandeaux en 16 pt, titres de blocs en 9 pt…) et leur placement, en français. La bande inférieure des feuilles MTM mesure environ 10,5 cm pour les accueillir. Il est composé dans une linéale étroite (Roboto Condensed, licence SIL OFL), proche de la Zurich Condensed prescrite, incorporée au PDF.

Chaque élément peut être désactivé. Quand la largeur manque (petits formats), les blocs les moins prioritaires sont retirés automatiquement et les notes passent sous la légende.

#### Coupure MGCP Topographic Map (MTM)

Avec l'option **Caler sur la coupure MTM** (active par défaut), la feuille suit exactement le découpage défini par la spécification DGIWG DTM50 :

- une feuille **1:50 000** couvre **15′ en latitude**, et une largeur en longitude qui dépend de la latitude :

  | Latitude | 0°–36° | 36°–44° | 44°–50° | 50°–61° | 61°–67° | 67°–72° |
  | --- | --- | --- | --- | --- | --- | --- |
  | Largeur | 15′ | 18′ | 20′ | 22′30″ | 30′ | 36′ |

- une feuille **1:100 000** regroupe quatre feuilles 1:50 000 ;
- le numéro `CCRR` donne la colonne et la rangée de la feuille 1:100 000. Les quarts au 1:50 000 sont numérotés `-1` à `-4` dans le sens horaire à partir du nord-est (ou `I` à `IV`, notation AMS) ;
- l'**origine de la série** (coin sud-ouest de la feuille `1010`) est paramétrable. La valeur par défaut (6° O / 41° N) est arbitraire : pour retrouver les numéros d'une série existante, saisissez son origine officielle.

En mode coupure, le format papier est calculé d'après la feuille, les feuilles adjacentes sont déterminées automatiquement et les coupures voisines sont tracées autour de la feuille dans l'aperçu. Changer d'échelle recadre sur la feuille 1:50 000 ou 1:100 000 qui contient le point d'ancrage, emprise fixée comprise.

Chaque feuille MTM est affichée dans une **projection de Mercator transverse centrée sur son propre méridien**. Le cadre géographique reste droit (nord en haut) et c'est le quadrillage UTM qui apparaît légèrement incliné de la convergence des méridiens, comme sur les cartes NGA.

#### Données d'habillage

Le guide des altitudes et le schéma des limites s'appuient sur des données téléchargées à la demande :

- elles se **mettent à jour** quand la feuille bouge : un indicateur « Actualisation » s'affiche pendant le chargement, puis l'encart est recalculé dès que la carte s'arrête ;
- l'affichage est **progressif** : le guide des altitudes (~1 s) n'attend pas les limites ; les tracés des limites apparaissent dès leur réception, puis les noms des zones ;
- altitudes et limites ont chacune leur **cache** : un déplacement de la feuille ne recharge que ce qui manque ;
- en cas d'échec (serveur saturé), un **nouvel essai automatique** a lieu après 15 s, 30 s, 60 s puis 120 s ;
- à l'export, ces données sont chargées **dès le début**, en parallèle du fond de carte, et attendues jusqu'à 40 s au total : passé ce délai, le PDF contient ce qui est arrivé (le guide des altitudes seul, par exemple).

### Export PDF

- Dimensions exactes du papier (format ISO, ou format calculé d'une coupure MTM), à **150, 200 ou 300 DPI**.
- Nom de fichier explicite : titre, feuille, échelle, date, heure et résolution (ex. `carte-camp_MTM-2221-1_1-50000_2026-12-02_165712_300dpi.pdf`).
- **Tuiles vectorielles fiabilisées** : chaque tuile vectorielle (Plan IGN, simili DTM50) est relancée jusqu'à trois fois (délai de 10 s par essai) en cas d'erreur réseau, de 429 ou de 5xx. À l'export, une tuile toujours indisponible laisse une zone blanche au lieu d'être remplacée par une tuile d'un autre niveau (traits épaissis, détails manquants), et l'alerte de fin d'export indique combien de tuiles manquent.
- **Fond adapté à l'échelle** : le fond est chargé au niveau où un pixel mesure environ 0,28 mm sur le papier (comme à l'écran), si bien que textes et symboles gardent leur taille de lecture. Le Plan IGN vectoriel et le simili DTM50 sont ensuite dessinés directement à la résolution d'export (textes nets) ; les fonds en images (orthophotos, OSM, Plan IGN v2) sont agrandis et restent limités par leur résolution d'origine.
- Toutes les tuiles d'un bloc sont attendues avant sa capture (abandon seulement après 30 s sans aucune tuile reçue, 3 min au plus) : pas de mélange de niveaux de zoom dans le PDF.
- Fond de carte rendu **par blocs** (2 048 px sur mobile, 3 400 px sinon) puis compressés en JPEG, et PDF assemblé dans un **Web Worker** : les grands formats (jusqu'à A0) ne saturent pas la mémoire, et l'export peut être annulé.
- **Vectoriel** pour tout le reste : objets dessinés, carroyage, cartouche, légende et habillage militaire. Les textes sont sélectionnables.
- **Aperçu fidèle** : l'habillage militaire est calculé une seule fois sous forme de primitives en millimètres, puis peint à l'identique à l'écran et dans le PDF.

---

## Services externes

| Service | Usage | Remarques |
| --- | --- | --- |
| [Géoplateforme IGN](https://geoservices.ign.fr/) | Plan IGN (vectoriel et v2), simili DTM50, orthophotographies, cultures et haies du simili DTM50 (RPG, BD HAIE) | TMS vectoriel, WMTS et WFS publics, sans clé. Le RPG et la BD HAIE sont servis par le site en PMTiles, fabriqués depuis le [service de téléchargement](https://data.geopf.fr/telechargement/capabilities) ; le WFS sert de repli. |
| [Service de l'Information Aéronautique](https://www.sia.aviation-civile.gouv.fr/) (SIA) | Obstacles verticaux du simili DTM50 | Fichier des obstacles de l'eAIP (ENR 5.4), téléchargé au déploiement et servi avec le site : le navigateur n'interroge pas le SIA. Licence ouverte du SIA : source et date de mise à jour citées. |
| [OpenStreetMap](https://www.openstreetmap.org/copyright) | Fond OSM | Données © contributeurs OpenStreetMap (ODbL). |
| [Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (AWS Open Data) | Guide des altitudes | Tuiles d'altitude au format *Terrarium*. |
| API Overpass ([overpass-api.de](https://overpass-api.de/) et miroirs) | Schéma des limites et noms des zones | Serveurs publics parfois saturés : quatre serveurs sont mis en concurrence (un nouveau toutes les 4 s tant qu'aucun n'a répondu), le plus rapide est réinterrogé en premier, puis de nouveaux essais sont faits automatiquement. Seuls les tronçons de limites situés dans la zone sont demandés. |
| Modèle WMM 2025 (paquet [`geomagnetism`](https://www.npmjs.com/package/geomagnetism)) | Déclinaison magnétique | Calcul local, sans appel réseau. |

Les attributions des fonds de carte figurent dans l'interface et sur les PDF exportés.

---

## Limites connues

- **Pas de sauvegarde** des dessins (ni import / export de fichiers vectoriels) : tout est perdu au rechargement.
- **Origine des séries MTM** : la valeur par défaut est arbitraire ; les numéros de feuille ne correspondent à une série réelle qu'avec l'origine officielle de cette série.
- **Disponibilité d'Overpass** : si les serveurs restent indisponibles, l'encart des limites l'indique. Un PDF exporté à ce moment-là contiendra ce message : attendez que les limites s'affichent dans l'aperçu avant d'exporter.
- **Simili DTM50** : rendu vérifié sur des tuiles réelles du Plan IGN et sur des feuilles exportées ; écarts connus au catalogue :
  - pas de légende des symboles DTM50 dans la marge (seule la légende des objets dessinés), pas de glossaire des abréviations ;
  - haies : pas d'éclaircissement des haies parallèles trop proches (SPO_065) ; une haie qui entre dans une zone bâtie y est masquée, pas supprimée en entier ;
  - cultures : le RPG ne couvre que les parcelles déclarées à la PAC, et ne dit ni l'irrigation permanente (PO_7005) ni les terrasses ; une parcelle est écrite d'après sa propre surface, sans la fusionner d'abord avec ses voisines ;
  - pas de déplacement des symboles (une croix d'église peut chevaucher une rue) ni des cotes (une cote qui gêne une écriture est effacée) ;
  - cotes des courbes posées le long de la courbe, sans la règle « tête vers l'amont » ;
  - symbole des rues repris de la figure 1 du catalogue, faute de l'annexe A ; règles détaillées par objet (annexes A et J) non vérifiées ;
  - un nom de cours d'eau ou une cote dont l'emplacement retenu est occupé par une autre écriture n'est pas reporté ailleurs avant 150 mm (120 mm pour les cotes) ;
  - noms de lieux : pas de position de repli (en bas à droite, en haut à gauche…) quand la position préférée est occupée (figure 21) , pas de lettres espacées pour l'habitat dispersé (§ 3.6.3 : rien ne le signale dans les données de l'IGN) ;
  - obstacles : la liste du SIA ne couvre ni les abords des aérodromes ni les ouvrages de 46 à 50 m, et la règle de non-regroupement près des aérodromes n'est pas appliquée.
- **Polices PDF** : l'habillage militaire est composé en Roboto Condensed, incorporée au PDF. Les autres textes (étiquettes, gabarit standard) utilisent les polices standard du PDF (Helvetica, Times, Courier), sans police embarquée : Inter et Arial sont rendues en Helvetica, Georgia en Times, Courier New en Courier, et les caractères hors du jeu Windows-1252 sont remplacés.

---

## Raccourcis clavier

| Touche | Action |
| --- | --- |
| `H` | Main (navigation) |
| `V` | Sélection |
| `P` / `L` / `G` / `C` | Point / Ligne / Polygone / Cercle |
| `T` | Étiquette libre |
| `E` | Gomme |
| `S` | Aimantation |
| `Alt` + clic | Supprimer un sommet (outil Sélection) |
| `Suppr` / `Retour arrière` | Supprimer la sélection |
| `Ctrl` + `Z` | Annuler |
| `Ctrl` + `Y` ou `Ctrl` + `Maj` + `Z` | Rétablir |
| `Échap` | Annuler l'action en cours, revenir à la navigation |
| `?` | Aide des raccourcis |

Sur macOS, `Cmd` remplace `Ctrl`.

---

## Développement

### Prérequis et commandes

Node.js 22 (version utilisée par le déploiement) et npm.

```bash
npm install      # installe les dépendances
npm run dev      # serveur de développement Vite
npm run build    # vérifie les types (tsc) puis génère dist/
npm run preview  # sert le build de production
```

`npm run build` est la seule vérification automatique du projet : il n'y a ni tests automatisés ni linter séparé.

Le script `scripts/sia-obstacles.py` (obstacles du SIA) demande Python 3 et le paquet `openpyxl`.

### Stack technique

- **TypeScript** strict (`noUnusedLocals`, `noUnusedParameters`, `verbatimModuleSyntax`) et **Vite**.
- **OpenLayers** : carte, interactions, rendu vectoriel et reprojection des fonds ; **ol-mapbox-style** pour le style du Plan IGN en tuiles vectorielles.
- **proj4** (projections UTM et Mercator transverses locales), **mgrs** (carroyage militaire), **@turf/turf** (géométrie), **geomagnetism** (déclinaison WMM).
- **jsPDF** : assemblage des PDF dans un module Worker.
- Charte graphique autonome : jetons CSS (`src/theme.css`) et pictogrammes SVG en masque CSS (`src/icons.css`), sans framework d'interface.

### Organisation du code

```
src/
├── main.ts                       Contrôleur principal : carte, outils, sélection, raccourcis
├── types.ts                      Types partagés (outils, styles, configuration de mise en page)
├── theme.css · icons.css · style.css
├── map/
│   ├── basemaps.ts               Fonds de carte (Plan IGN vectoriel, simili DTM50, tuiles images), attributions
│   ├── dtm50/                    Symbologie simili DTM50
│   │   ├── palette.ts            Couleurs, unités papier (mm, pt), facteur des symboles selon l'échelle
│   │   ├── pictos.ts             Motifs (annexe I) et pictogrammes (annexe H)
│   │   ├── style.ts              Fonction de style : symboles, écritures, placement des noms
│   │   ├── buildings.ts          Analyse des tuiles : bâtiments, rues, ponts
│   │   ├── obstacles.ts          Obstacles du SIA : chargement, doublons avec le Plan IGN
│   │   └── obstacles-style.ts    Obstacles : symboles, regroupements, écritures
│   ├── projection.ts             Fuseaux UTM, Mercator transverses locales, conversions
│   ├── styles.ts                 Styles OpenLayers des entités
│   ├── geometry-utils.ts         Calculs géométriques
│   └── transform-gizmo.ts        Poignées de déplacement et de rotation
├── layout/
│   ├── print-layout-controller.ts  Mise en page : feuille, emprise, panneau, aperçu, loupe
│   ├── paper-math.ts             Formats, marges, échelle, emprise terrain
│   ├── grid-engine.ts            Carroyage MGRS / UTM / WGS84
│   ├── carto-furniture.ts        Flèche du Nord, légende, cartouche (gabarit standard)
│   ├── military-marginalia.ts    Habillage militaire (primitives en mm, peinture Canvas)
│   ├── margin-fonts.ts           Police étroite de l'habillage (aperçu et PDF)
│   ├── mtm-index.ts              Découpage MGCP Topographic Map (DTM50)
│   └── margin-data.ts            Altitudes (Terrain Tiles) et limites (Overpass), caches
├── export/
│   ├── pdf-exporter.ts           Préparation de l'export (thread principal)
│   ├── pdf-worker.ts             Assemblage jsPDF (Web Worker)
│   ├── pdf-marginalia.ts         Peinture vectorielle de l'habillage militaire
│   └── pdf-types.ts              Contrat de données thread principal ↔ worker
└── state/
    └── history.ts                Historique Annuler / Rétablir

public/dtm50/                     Motifs du catalogue (patterns/) et obstacles du SIA (obstacles-sia.json)
scripts/sia-obstacles.py          Conversion (et téléchargement) du fichier d'obstacles du SIA
```

### Principes d'architecture

- **Une seule géométrie de feuille.** `paper-math.ts` calcule les dimensions du papier, les marges (homogènes ou asymétriques en gabarit militaire) et le cadre utile. L'aperçu et l'export en dépendent tous les deux, ce qui garantit qu'ils coïncident.
- **Habillage en primitives.** `military-marginalia.ts` produit une liste de traits, aplats et textes en millimètres, peinte par Canvas 2D à l'écran et par jsPDF (`pdf-marginalia.ts`) à l'export.
- **Projection active.** Selon le carroyage et le gabarit : Web Mercator, fuseau UTM, ou Mercator transverse centrée sur le méridien d'une feuille MTM. Toutes les projections enregistrées disposent de conversions directes entre elles.
- **Données externes asynchrones.** `margin-data.ts` charge et met en cache altitudes et limites. Relief et limites sont chargés séparément et affichés au fur et à mesure ; l'export les attend dans un délai borné.

---

## Déploiement

Chaque modification de la branche `main` déclenche le workflow GitHub Actions [`deploy.yml`](.github/workflows/deploy.yml), qui tourne aussi chaque jeudi à 5 h 23 UTC (début des cycles AIRAC) et peut être lancé à la main (*Run workflow*) :

1. téléchargement du fichier d'obstacles du SIA du cycle en vigueur et conversion (`scripts/sia-obstacles.py --fetch`) ; en cas d'échec, le fichier du dépôt est gardé et un avertissement apparaît dans le journal ;
2. installation des dépendances (`npm ci`) et build (`npm run build`) ;
3. synchronisation du dossier `dist/` vers un bucket Scaleway Object Storage avec `rclone`, sauf le préfixe `tiles/` (tuiles des cultures et des haies, fabriquées à part : voir [Tuiles des cultures et des haies](#tuiles-des-cultures-et-des-haies)) ;
4. purge complète du cache **Edge Services** (si configuré), pour que la nouvelle version soit servie immédiatement.

Secrets GitHub nécessaires :

| Secret | Contenu |
| --- | --- |
| `SCW_ENDPOINT` | Point d'accès S3 Scaleway (ex. `https://s3.fr-par.scw.cloud`) |
| `SCW_ACCESS_KEY_ID` | Clé d'accès API Scaleway |
| `SCW_SECRET_ACCESS_KEY` | Clé secrète API Scaleway |
| `SCW_BUCKET` | Nom du bucket qui héberge le site |
| `SCW_EDGE_PIPELINE_ID` | *(optionnel)* ID du pipeline Edge Services à purger après chaque déploiement |
| `SCW_EDGE_SECRET_KEY` | *(optionnel)* Clé secrète API avec la permission `EdgeServicesFullAccess` ; à défaut, `SCW_SECRET_ACCESS_KEY` est utilisée |

Sans purge automatique, ou si l'ancienne version reste affichée, faites un rechargement forcé (`Ctrl` + `Maj` + `R`) ou purgez le cache Edge Services dans la console Scaleway. Les fichiers JS et CSS changent de nom à chaque build : seul `index.html` peut rester en cache.

---

## Licence

Distribué sous licence [MIT](LICENSE) — © 2026 Maredius.
