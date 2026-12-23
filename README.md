# Graticule

**Générateur de cartes topographiques militaires DTM50 / DTM100** dans le navigateur, à partir des seules **données souveraines françaises** (IGN, Shom, INSEE, SIA). L'application produit des feuilles au **1:50 000** et au **1:100 000** sur la coupure DTM (DPS DTM50 § 3.14.2), avec la symbologie du catalogue DGIWG DTM50, le quadrillage UTM / MGRS et un habillage complet, exportées en PDF (vectoriel ou image) ou en GeoTIFF géoréférencé.

👉 **[app.graticule.fr](https://app.graticule.fr)**

> **Produit non certifié.** Les feuilles imitent le DTM50 sans validation par une autorité cartographique ni contrôle qualité des données ; les écarts connus au standard sont listés dans [Limites connues](#limites-connues). Chaque source a sa propre date (mois des données cité dans la marge de la feuille, quand il est connu) : datez et validez les données avant tout usage réel, et ne vous fiez pas à ces cartes seules pour la navigation ou la sécurité. L'interface le rappelle par un badge « Non certifié » dans l'en-tête, au-dessus du bouton d'export et dans l'aide.

L'application ne fait que cela : pas d'outils de dessin, pas d'autre fond de carte, pas de gabarit libre. Elle fonctionne **100 % côté client** (pas de serveur applicatif, pas de compte, aucune clé d'API) ; toutes les données proviennent de services publics français (voir [Sources des données](#sources-des-données)).

---

## Sommaire

- [Prise en main](#prise-en-main)
- [Fond DTM50](#fond-dtm50)
- [Feuille militaire](#feuille-militaire)
- [Export](#export)
- [Sources des données](#sources-des-données)
- [Limites connues](#limites-connues)
- [Raccourcis clavier](#raccourcis-clavier)
- [Développement](#développement)
- [Licence](#licence)

---

## Prise en main

1. Choisissez la **série** dans le panneau de droite : **DTM50** (1:50 000) ou **DTM100** (1:100 000).
2. **Déplacez la carte** : la feuille DTM qui contient le centre de l'écran se cale automatiquement ; son numéro, ses feuilles adjacentes et son nom (par défaut la commune la plus peuplée de la feuille, d'après l'INSEE) sont calculés.
3. **Fixez la feuille** (cadenas, touche `L`) pour naviguer librement sans la perdre ; `F` recadre la vue sur la feuille.
4. Complétez au besoin le **bandeau et les mentions** (titre, éditeur, édition, classification, notes) et choisissez les **éléments d'habillage**.
5. Vérifiez le rendu, choisissez le **format d'export** (PDF vectoriel par défaut, PDF image ou GeoTIFF), puis **exportez**.

---

## Fond DTM50

C'est le seul fond de l'application, à l'écran comme à l'export.

Les tuiles vectorielles du Plan IGN sont dessinées avec une symbologie reprise du catalogue de représentation DTM50 (DGIWG 252-2) : routes à bord noir et âme brun 1815 (largeur selon le nombre de voies), voies ferrées à traverses, courbes de niveau brunes (maîtresses 0,2 mm, normales 0,1 mm), hydrographie cyan, forêts vert 362 tramé avec motif d'arbres selon l'essence, bâti noir sur zone bâtie tramée, frontières, limites de région et de département du catalogue. Les écritures sont en Roboto Condensed, aux corps, graisses et styles de l'annexe D : noms de villes des rangs 1 à 3 en gras, hameaux en 8 pt, fermes et écarts isolés en 6 pt maigre (caractéristique 113), lieux-dits en maigre, cotes courantes en 8 pt ; les noms d'eau sont en italique, en bleu foncé 662 (lecture en lumière rouge), et les cotes de courbes en italique brun. Toutes les écritures et tous les symboles ponctuels, quelle que soit leur source (Plan IGN, BD TOPO, Shom, cultures), sont dessinés au-dessus des bâtiments et des routes, avec leur halo (§ 4.5) ; quand ils se gênent, ceux du Plan IGN passent d'abord. Le quadrillage UTM passe dessous et s'interrompt au halo des lettres (0,2 mm). La table de correspondance entre codes IGN et objets DTM50 est tenue à part ; le code est dans `src/map/dtm50/`.

La symbologie est calibrée pour le **1:50 000** : épaisseurs et corps sont des millimètres et des points papier, rendus avec le pixel normalisé de 0,28 mm. À l'écran, le rendu dépend de l'échelle d'affichage :

| Échelle à l'écran | Rendu |
| --- | --- |
| 1:50 000 (± 5 %) | Conforme : la carte s'affiche comme elle sera imprimée. |
| Plus grande | Loupe : la carte au 1:50 000 est agrandie (symboles et écritures grossissent, contenu figé), jusqu'à 8 fois. |
| Jusqu'au 1:75 000 | Symboles et écritures à leur taille papier, carte un peu plus chargée. |
| Au-delà du 1:75 000 | Vue d'ensemble : symboles réduits, détails (bâtiments, chemins, courbes normales…) masqués. |

À l'export, pas d'effet loupe : la feuille DTM100 (1:100 000) garde les symboles à leur taille papier en vue d'ensemble (détails masqués), ce que le panneau rappelle.

Bâtiments : au niveau de tuiles du 1:50 000, le Plan IGN ne garde que les gros bâtiments (hangars, silos, serres). Le fond lit donc la seule couche des bâtiments, et la zone bâtie, dans le niveau suivant, en dessous du 1:150 000. Il applique ensuite les règles du catalogue : hors zone bâtie, chaque bâtiment est représenté, en carré noir de 0,5 mm (environ 25 m au sol) ou à sa forme réelle s'il est plus grand ; dans la zone bâtie, seuls les bâtiments remarquables (édifices religieux avec leur croix, châteaux d'eau, châteaux, tours et moulins, monuments, gares, silos) et les très grands bâtiments sont retenus. Les levées de terre et les stèles sont aussi représentées ; les croix et calvaires, absents du catalogue, ne le sont pas. Les deux niveaux de tuiles sont dessinés dans l'ordre du catalogue : zone bâtie, surfaces (végétation, eau), bâtiments, puis routes et écritures, et enfin les pictogrammes des bâtiments (croix des églises, châteaux d'eau, tours et moulins), qui restent visibles au milieu des rues des centres anciens.

Écritures des objets linéaires : un nom de cours d'eau, de canal ou de vallée n'est répété qu'à 150 mm d'intervalle au moins (catalogue § 3.8.1 : 150 à 300 mm), sur le tronçon le plus rectiligne de la ligne simplifiée à 1 mm près (le nom suit l'allure d'une rivière sinueuse, pas ses méandres), avec deux positions de repli décalées le long de la ligne si la première est occupée ; un cartouche de numéro de route, tous les 80 mm. Les cartouches sont ceux du catalogue : rectangle pour les autoroutes (P00158), rectangle aux angles arrondis pour les nationales (P00268), cercle pour les départementales (P00160), numéro en 6 pt, élargis à l'horizontale quand le numéro n'y tient pas (LPO_011).

Noms d'eau (§ 3.8, § 3.8.3) : le Plan IGN n'écrit les noms des cours d'eau que sur de courts bouts de ligne, trop courts au 1:50 000 pour porter le nom. Le nom est donc écrit sur le tracé du réseau hydrographique, dont les tronçons de même nom sont raccordés ; un tronçon sans nom que longe l'écriture de l'IGN prend son nom, et à défaut (rivière large dessinée en surface) les bouts d'écriture de l'IGN sont raccordés. Corps de 7 pt au moins (caractéristique 58). Les lacs et étangs nommés ont leur nom dans l'eau, en capitales (caractéristique 37), ou à droite du plan d'eau s'il est trop petit pour le porter. Au dégroupage, les noms des cours d'eau de plus de 2 km dans la tuile et des plans d'eau de plus de 2 ha passent avant les hameaux (les villes et villages restent devant), les autres avant les fermes.

Points cotés (§ 2.4.4) : le Plan IGN en donne près de 400 par feuille, quand le catalogue en demande 25 à 150. Ils sont espacés d'au moins 25 mm, les plus hauts gardés d'abord (§ 2.4.4.7) ; la cote, arrondie à l'entier, est au sud-est du point (§ 3.10.1), et le point et sa cote forment un seul objet au dégroupage : une cote masquée par un nom emporte son point. Les points géodésiques sont toujours dessinés. Les blocs rocheux isolés, que le Plan IGN range avec les points cotés, prennent le symbole de rocher P00071 et leur nom en 6 pt. Les courbes maîtresses (multiples de 50 m) portent leur cote, en brun sur la courbe, par séries espacées de 120 mm (§ 3.11) ; une cote cède la place à un nom. Dans les zones bâties, les voies non classées entièrement comprises dans la zone prennent le symbole de rue (voie blanche bordée de noir), les routes classées gardent leur symbole de route (§ 2.1.1.1, figure 1).

Noms des villes et villages : leur rang (catalogue § 3.6.1.1, styles « 1st » à « 5th class » de l'annexe D) vient de la population municipale de l'INSEE : plus de 500 000 habitants (et Paris) au 1er rang, de 100 000 à 500 000 au 2e, de 25 000 à 100 000 au 3e, de 5 000 à 25 000 au 4e, moins de 5 000 au 5e. Le rôle administratif peut aussi faire monter le rang (§ 3.6.1.2) : chef-lieu de région ou de département au 2e rang, sous-préfecture au 3e, bureau centralisateur de canton au 4e ; le nom prend le plus important des deux rangs (un chef-lieu de canton de 1 200 habitants est ainsi écrit en 10 pt, et non en 8 pt comme les petits bourgs voisins). Ces chefs-lieux viennent du code officiel géographique de l'INSEE. Un nom de commune du Plan IGN prend la population de la commune de même nom dont la mairie (à défaut, le centre) est à moins de 15 km ; une commune déléguée d'une commune nouvelle (Caumont-l'Éventé dans Caumont-sur-Aure) prend la population de la commune nouvelle si elle en est le chef-lieu, sinon le 5e rang ; sans correspondance (quartier), le classement de l'IGN est gardé. Les noms administratifs « Commune de… » que l'IGN pose au milieu des communes nouvelles ne sont pas écrits : seuls les noms de bourgs le sont. Le fichier `public/dtm50/communes-population.json` est produit par `python3 scripts/communes-population.py` (API geo.api.gouv.fr et code officiel géographique de l'INSEE) ; il n'est pas dans le dépôt, et sans lui (développement local) le classement de l'IGN est gardé. Les noms des communes passent avant tous les autres noms et symboles. Placement (§ 3.6.2, figure 21) : le nom est écrit dans la zone bâtie du bourg s'il y tient, au point de l'IGN ou, à défaut, à la place la plus proche (8 mm au plus) où il tient en entier dans la zone ; sinon en haut à droite du point de l'IGN, en partie sur la zone (écart choisi : la figure 21 le place à côté du bourg). Les petites zones bâties des hameaux ne sont que dans les tuiles du niveau détaillé : elles sont lues avec les bâtiments de ce niveau. Un lieu habité sans zone bâtie (hameau, village figuré par ses bâtiments, ferme) a son nom en haut à droite du groupe de ses bâtiments (ceux du niveau de tuiles détaillé, à moins de 250 m de son point), et non sur eux. Le point d'ancrage reste dans la tuile : OpenLayers n'écrit pas un texte ancré hors de sa tuile. Ces positions sont calculées au chargement de la tuile, avant sa reprojection dans la projection de la feuille.

Sélection des noms de lieux habités : le Plan IGN en donne environ 1 630 sur une feuille du bocage limousin, un tous les 13 mm. Le catalogue ne fixe pas de quota (§ 3.1.4) ; les villes et villages sont tous gardés, et un nom de hameau ou de ferme est écarté à moins de 20 mm (gros hameaux), 25 mm (petits hameaux) ou 30 mm (fermes et écarts) d'un nom plus important ou déjà retenu ; un lieu qui a sa zone bâtie passe avant un lieu sans zone. Il en reste environ 420. Les lieux-dits non habités ne sont pas écrits à l'échelle de la feuille : le catalogue ne les veut que si le projet les demande (§ 3.15.2). Les noms écartés reviennent en zoomant au-delà du 1:40 000.

Allègement : seuls les noms d'édifices utiles au terrain sont écrits (châteaux, forts et ruines, aérodromes, écluses et barrages, gares, sites militaires, centrales, phares) ; maisons de retraite, gymnases, services administratifs ou de secours ne le sont pas, et les écoles ne sont signalées que par l'écriture de leur nature (« école », « collège », « lycée », « université »), sans leur nom. Les gendarmeries sont signalées par l'écriture descriptive « gendarmerie » (en toutes lettres, sans le nom de la brigade). Commissariats, bureaux de poste, palais de justice, piscines, campings, hippodromes et grands parcs sont de même signalés par l'écriture de leur nature (« police », « poste », « palais de justice », « piscine », « camping », « hippodrome », « parc »), sans leur nom. Les traits d'extrémité des ponts ne sont dessinés qu'aux extrémités libres d'un ouvrage d'au moins 40 m, même quand l'IGN le découpe en plusieurs tronçons ; il en va de même des têtes de tunnel (PO_2419, P00073), posées aux deux bouts des tunnels routiers et ferroviaires, ailes tournées vers la voie à l'air libre.

Motifs et pictogrammes viennent du catalogue : les motifs (forêts, broussailles, vignes, vergers, cultures, marais, sable, graviers, glaciers…) sont les tuiles de l'annexe I, extraites à leur taille réelle et recolorées avec le jeton du catalogue (`public/dtm50/patterns/`) ; les pictogrammes (éolienne, pylône, tour, château d'eau, phare, obstacle vertical, poste électrique, mine, gare, col, grotte, point géodésique…) sont redessinés en vecteur aux cotes de l'annexe H. Les marques le long des lignes suivent les règles de placement de l'annexe A (traverses tous les 6,4 mm, pylônes tous les 20 mm, croix de clôture dans les intervalles…). Les couleurs écran sont relevées sur les échantillons du catalogue. Feux, balises et amers, absents du catalogue, ont un symbole maison.

Autres objets lus dans les tuiles Plan IGN :

| Objet DTM50 | Représentation | Tuiles Plan IGN |
| --- | --- | --- |
| Gué (BH070, PO_2133) | pas de symbole, écriture « gué » en 6 pt à 0,5 mm à droite (LPO_036), jusqu'au 1:75 000 | `routier_liaison` `GUE_ROUTE`, `GUE_CHEMIN` |
| Pêcherie (BB110, PO_1686) | trait noir de 0,4 mm (L00013) et écriture « pêcherie » | `PECHERIE_LIN`, `PECHERIE_SURF` |
| Mur de soutènement | comme un mur (PO_0904) | `MUR_SOUTENEMENT` |
| Col (DB150, PO_1751) | symbole P00029 au point du nom, nom à droite | noms de relief commençant par « Col » (les tuiles du 1:50 000 ne typent pas les cols), `ORO_COL_*` aux petites échelles |
| Câble, remontée mécanique (Cableway, AT041, PO_0908) | tireté noir L00032 (0,2 mm), nature écrite le long du trait jusqu'au 1:60 000 | `CABLE`, `REMONTEE_MEC` |
| Tramway, métro, funiculaire, crémaillère (Carline, AN010, PO_1992) | trait noir de 0,15 mm, traverses de 1,5 mm tous les 3,8 mm | `TRANSPORT_URBAIN`, `FUNI_CREMAILLERE` |
| Passerelle (AQ040, PO_7024) | trait noir de 0,3 mm (L00011), « V » P00105 ouvert vers l'extérieur à chaque bout | `PONT_PASSERELLE` |
| Cheminée (AF010, PO_1063), torchère (AF070, PO_0290) | P00140, P00145 ; l'obstacle du SIA les remplace à partir de 46 m | `CHEMINEE`, `TORCHERE` |
| Source, résurgence, point d'eau (Natural Pool, BH170, PO_7077) | P00026 | `SOURCE`, `SOURCE_CAPTEE`, `RESURGENCE`, `POINT_D_EAU` |
| Cascade (BH180, PO_1597) | trait cyan de 1,5 mm (P00061) | `CASCADE` |
| Piste d'aérodrome (GB055, PO_0054, PO_0055) | aplat bleu 072 (A00002), en dur comme en herbe | `PISTE_DUR`, `PISTE_HERBE` |
| Layon (Cleared Way, EC040) | non dessiné (« NO SYMBOL » au catalogue) | `LAYON` |
| Installations (SO_0022) : déchèterie, station d'épuration, aire de repos, parc de loisirs, zoo, usine et zone industrielle (AL010), zone commerciale et marché (AG030), parc des expositions, préfecture, sous-préfecture, hôtel du département ou de région (Government Facility, PO_0720), prison (PO_0733), site archéologique (AL012), école, collège, lycée, université (Other Important Facility, PO_7222 : le fanion P00016 de PO_0478 irait sur le bâtiment scolaire, que les tuiles ne désignent pas) | contour tireté noir L00210, écriture de nature centrée, jusqu'au 1:60 000 | `bati_zai`, d'après `nature` |
| Château (Castle, AL013, PO_1601) et silo (AM020, PO_0109) | bâtiment noir (A00006) et écriture « château » ou « silo » jusqu'au 1:60 000 ; silo en point : objet localisé P00010 et « silo » (PO_0112). L'IGN ne dit pas si un château est fortifié : tous sont traités en Castle | `bati_surf` `CHATEAU_SURF`, `SILO_SURF` ; `bati_ponc` `SILO_PONC` |
| Amphithéâtre (AK164, PO_2671, PO_2673) : arènes et théâtres antiques | contour noir de 0,2 mm (L00009) sans aplat, ou carré plein P00006 s'il est plus petit, « amphithéâtre » jusqu'au 1:60 000 | `bati_surf` `ARENE_THEATRE` |
| Lieu de culte (House of Worship AL013) : église, chapelle (PO_7174, PO_7266), mosquée (PO_7176, PO_7268), synagogue (PO_7276, PO_7277) | bâtiment noir, avec la croix P00013, le croissant P00014 ou le « T » P00017 posé au milieu de son côté nord ; en point, P00075, P00076 ou P00077 (symbole sur carré plein). Les autres cultes du Plan IGN n'ont pas de religion connue : bâtiment noir ou carré P00006 (PO_7182, PO_7183). Dans un centre ancien serré, le symbole touche les bâtiments voisins et se lit mal | `bati_surf` `EGLISE_SURF`, `CHAPELLE_SURF`, `CHRETIEN_SURF`, `MOSQUEE_SURF`, `SYNAGOGUE_SURF` ; `AUTRE_CULTE_SURF`, `RELIGIEUX_QQUE` |
| Cimetière (AL030) | contour tireté L00210 et croix P00253 (PO_0209) ; « T » P00255 (PO_0211) ou croissant P00254 (PO_0210) pour les 13 cimetières que leur nom dans la BD TOPO dit israélites, juifs ou musulmans : ni la BD TOPO ni le Plan IGN n'ont d'attribut de religion, et les autres gardent la croix par choix du projet (la lecture stricte donnerait P00271, religion inconnue) | `bati_surf` `CIMETIERE*` ; liste `NAMED_CEMETERIES` de `buildings.ts` |
| Réservoir industriel (Storage Tank AM070, PO_1255) | bâtiment noir (A00006), sans écriture : le produit stocké n'est pas connu | `bati_surf` `RESERVOIR_INDUS_SURF` |
| Gendarmerie (Police Facility, PO_0732) | contour tireté L00210 seul : l'écriture « gendarmerie » vient du nom de l'IGN | `bati_zai` `Gendarmerie` |
| Station de pompage (AQ116, PO_1989) | carré plein de 0,8 mm (P00006), écriture « station de pompage », jusqu'au 1:60 000 | `bati_ponc` `STATION_DE_POMPAGE`, `USINE_ELEVATRICE` |
| Fortification (AH050, PO_0884 / PO_0889) | contour noir de 0,2 mm (L00009) et bâtiment fortifié P00108 au centre ; P00108 seul si l'emprise est plus petite que le symbole | `bati_surf` `FORTIF_SURF` |
| Piscine (Swimming Pool AK170, PO_1177) | bassin cyan à 31 % (A00007) cerné de noir 0,1 mm (L00007), sans « S » ; le centre aquatique est écrit « piscine » | `bati_surf` `NATATION_SURF` ; `bati_zai` `Piscine` |
| Police, palais de justice, poste (Police Facility PO_0732, Courthouse PO_7208, PO_7222) | contour tireté L00210, « police », « palais de justice », « poste », jusqu'au 1:60 000 | `bati_zai` `Police`, `Palais de justice`, `Poste` |
| Camping (Campsite AK060, PO_7031) | contour tireté L00210, tente P00005 au centre et « camping » | `bati_zai` `Camping` |
| Hippodrome, circuit (Racetrack AK130, PO_1167) | trait noir de 0,4 mm (L00013), « hippodrome » ou « circuit » | `bati_zai` `Hippodrome`, `Sports mécaniques` |
| Parc, jardin public (Park AK120, PO_7085) | fond vert 362 à 12 % (A00101) et contour tireté vert 362 (L00368), à partir de 1 ha ; « parc » à partir de 4 ha | `bati_zai` `Espace public Vert` |
| Mer et estran (Tidal Water BA040, PO_1711 ; Foreshore BA023, PO_1764) | mer : aplat cyan à 31 % (A00007) ; estran : même aplat sous la trame noire à 12 % (A00048), qui ne doit pas le masquer, et points noirs de 0,25 mm tous les 0,8 mm (P00047) sur la laisse de basse mer, supprimés à moins de 0,5 mm du trait de côte (SPO_047). Dans un estuaire, le chenal que l'IGN type en estran est rendu à la mer (sans trame) quand la laisse de basse mer le sépare des vasières ; ailleurs, la donnée est gardée telle quelle. Les axes des cours d'eau ne sont pas dessinés dans l'eau de marée | `hydro_surf` `ZONE_MARINE`, `ZONE_D_ESTRAN` ; `hydro_laisse` `LAISSE_BASSES_MERS` |
| Trait de côte (Land Water Boundary BA010, PO_1763) | trait cyan de 0,2 mm (L00015) | `hydro_laisse` `LAISSE_HAUTES_MERS` |
| Limite de département (2nd Order Administrative Division, PO_0182) | tirets noirs de 0,3 mm et 7 mm (L00448), deux points de 0,4 mm (P00082) dans chaque intervalle de 5,3 mm, sans bande ; jusqu'au 1:1 000 000 | `limite_lin` `LIM_DEPARTEMENT` |

Objets rares absents des tuiles : quelques objets de la BD TOPO ne passent pas dans les tuiles du Plan IGN (environ 45 000 pour toute la France), complétés par les stations-service des données publiques des prix des carburants. Ils sont servis avec le site dans un seul fichier, `tiles/bdtopo.pmtiles` (voir [Tuiles des cultures et des haies](#tuiles-des-cultures-et-des-haies)) : la carte n'envoie aucune requête WFS pour eux, et la donnée est celle de la dernière fabrication du fichier. Sans le fichier (développement local), ils sont lus sur le WFS de la Géoplateforme (`BDTOPO_V3:…`), avec les mêmes filtres, à l'emprise de la vue, par dalles de 16 km (`CQL_FILTER=BBOX(geometrie, …) AND (…)`, le service refusant `BBOX` et `CQL_FILTER` ensemble) ; si le service ne répond pas, la feuille sort sans eux. Ils sont dessinés jusqu'au 1:60 000 (grottes jusqu'au 1:75 000, conduites forcées jusqu'au 1:110 000). Une emprise que l'IGN a calculée au lieu de la relever (attribut `fictif`) n'a pas de contour : seule l'écriture est posée.

| Objet DTM50 | Représentation | BD TOPO |
| --- | --- | --- |
| Héliport (GB035, PO_0064) | contour L00210, « héliport » | `aerodrome`, nature « Héliport » |
| Pisciculture (BH051, PO_0135) | contour L00210, « pisciculture » | `zone_d_activite_ou_d_interet`, nature « Aquaculture » (hors pêcheries) |
| Élevage (installation agricole, PO_7222) | contour L00210, « élevage » | même classe, nature « Elevage » |
| Usine d'eau potable (Waterwork, PO_1281) | contour L00210, « usine d'eau » | même classe, nature « Usine de production d'eau potable » |
| Conduite forcée (BH110, PO_1955 / PO_1954) | trait cyan de 0,3 mm (L00016), tireté si enterrée, « conduite forcée » | `troncon_hydrographique`, nature « Conduit forcé » |
| Grotte, gouffre (DB029, PO_1745) | symbole P00183 | `detail_orographique`, nature « Grotte » ou « Gouffre » |
| Terril (Waste Heap AB507) | écriture « terril » (la BD TOPO n'en donne que le point) | `detail_orographique`, nature « Terril » |
| Stand de tir (Firing Range FA015, PO_0949) | contour L00210, « stand de tir » | `zone_d_activite_ou_d_interet`, nature « Stand de tir » |
| Gare de triage (Railway Yard AN060, PO_2087) | contour L00210, « gare de triage » | `equipement_de_transport`, nature « Aire de triage » |
| Port (BB009, PO_1871) | contour L00210, « port » | même classe, nature « Port » |
| Gare de marchandises, routière, maritime (Transportation Station AQ125, PO_2109) | contour L00210, « gare de marchandises », « gare routière », « gare maritime » | même classe, natures « Gare fret uniquement », « Gare routière », « Gare maritime » |
| Tour de contrôle (AQ060, PO_0019) | objet localisé P00010 (cercle de 1,25 mm et point de 0,3 mm), « tour de contrôle » | même classe, nature « Tour de contrôle aérien » |
| Station-service (Motor Vehicle Station AQ170, PO_2145) | symbole P00165 (« Y » sur carré de 0,5 mm) | même classe, nature détaillée « Station service » (234 en France), complétée par les données publiques des prix des carburants (data.economie.gouv.fr, environ 9 700 stations de plus, en point ; une station à moins de 150 m d'une station BD TOPO est la même) |
| Centrale électrique (AD010, PO_1029 ; Solar Farm AD025, PO_1067 ; Wind Farm AD060, PO_1073) | contour L00210, « centrale solaire », « parc éolien », « centrale hydroélectrique », « centrale thermique » ou « centrale électrique » | `zone_d_activite_ou_d_interet`, nature « Centrale électrique », d'après la nature détaillée |
| Tombeau (Tomb AL036, PO_0235) | symbole P00271 et « tombeau » au point intérieur (la BD TOPO ne dit pas la religion) | `zone_d_activite_ou_d_interet`, nature « Tombeau » (chapelles funéraires, ossuaires, tombes), sans les crématoriums ni les cimetières d'animaux |
| Cale de mise à l'eau (Shoreline Ramp BB082, PO_1878, PO_1884) | contour noir de 0,1 mm (L00007) ou trait noir de 0,2 mm (L00009), « cale » | `construction_surfacique`, nature « Cale » ; `construction_lineaire`, nature détaillée « Cale » |
| Sémaphore (Maritime Signal Station BB155, PO_1868) | nom et « (sémaphore) » si le nom ne le dit pas ; pas de symbole, la station étant déjà dessinée par ses bâtiments (SPO_060) | `zone_d_activite_ou_d_interet`, nature « Surveillance maritime », « Sémaphore » (73, anciens sémaphores exclus) |
| Forme de radoub, cale sèche (Dry Dock BB090, PO_1893) | trait noir de 0,2 mm (L00009), « forme de radoub » | `construction_surfacique`, nature « Cale », que son nom dit forme de radoub ou cale sèche (4) |
| Récif (Hazardous Rock BD130, PO_1696) | symbole P00095, trois traits noirs de 1,5 mm ; le nom écrit par le Plan IGN est placé à sa droite | `detail_orographique`, nature « Récif » (environ 1 400, tous nommés) |
| Épave (Wreck BD180, PO_1703) | symbole P00206, pas d'écriture ; l'amer que le Plan IGN met à sa place est retiré | `detail_hydrographique`, nature détaillée « Epave » (33) |
| Champ d'antennes (Aerial Farm AT012, PO_0253) | contour L00210, « champ d'antennes » | groupes d'au moins 3 antennes (`construction_ponctuelle`, nature « Antenne », hors antennes-relais de téléphonie) à moins de 150 m l'une de l'autre, formés par le script du fichier national (absents du repli WFS) |
| Parc de réservoirs (Tank Farm AM071, PO_1266) | contour L00210, « parc de réservoirs » | groupes d'au moins 3 réservoirs industriels (`reservoir`, nature « Réservoir industriel ») à moins de 80 m l'un de l'autre, formés par le script du fichier national (absents du repli WFS) |
| Échangeur (Road Interchange AP020, PO_2365) | pas de symbole, « échangeur » et numéro de sortie | même classe, natures détaillées « Echangeur », « Echangeur complet », « Echangeur partiel » |
| Fossé (Ditch BH030, PO_1488 / PO_1487) | trait cyan de 0,1 mm (L00108) ; tireté 2,0 / 0,5 mm (L00246) s'il est intermittent ou à sec ; pas d'écriture | `troncon_hydrographique` marqué `fosse` (environ 2 300 en France), hors buses et tronçons enterrés |
| Dépôt (Storage Depot AM010, PO_1242) | la zone « Divers industriel » du Plan IGN qui le recouvre est écrite « dépôt » au lieu de « site industriel » (le catalogue n'écrit pas le produit stocké) | `zone_d_activite_ou_d_interet`, nature « Divers industriel », natures détaillées « Entrepôt » et « Dépôt d'hydrocarbures » (environ 670) |

Le Plan IGN dessine les fossés en cours d'eau : à partir du 1:80 000 environ, les tronçons du Plan IGN qui suivent un fossé de la BD TOPO à moins de 10 m sont retirés au chargement des tuiles, pour que le fossé ne soit pas recouvert par le trait plus épais du cours d'eau. Ce croisement et l'écriture des dépôts demandent le fichier national (rien dans le repli WFS, qui dessine les fossés par-dessus les cours d'eau).

Fortifications et îlots : une fortification de moins de 62 500 m² est un point (SPO_072), au symbole P00108 seul ; les murs et bâtiments ordinaires qu'il recouvre ne sont pas dessinés. Un espace protégé réduit à un îlot, dont le pourtour est plus court qu'une unité du tireté (PO_0185, 10,4 mm), ne garde que sa bande verte.

Objets maritimes : le Shom (Service hydrographique et océanographique de la Marine) publie ceux que ni le Plan IGN ni la BD TOPO ne portent. Ils sont servis avec le site dans `tiles/maritime.pmtiles` (environ 4 800 objets, outre-mer compris) et dessinés jusqu'au 1:60 000 (épaves et mouillages jusqu'au 1:110 000). Sans le fichier, ils ne sont pas dessinés (pas de repli).

| Objet DTM50 | Représentation | Source du Shom |
| --- | --- | --- |
| Épave (Wreck BD180, PO_1703) | symbole P00206, pas d'écriture | épaves répertoriées, seulement celles qui ne sont pas toujours submergées (environ 390 sur 4 800) : brassiage nul ou négatif, ou brassiage inconnu et épave dite découvrante ou située sur l'estran ; le catalogue n'a pas de symbole pour les autres |
| Mouillage (Anchorage BB010, PO_1853, PO_1852) | ancre cyan P00266 et nom en cyan ; contour tireté cyan L00386 à partir de 62 500 m² (SPO_072) | réglementation de la navigation : zones et postes de mouillage |
| Station de signaux maritimes (BB155, PO_1868) | carré noir de 0,8 mm (P00006), nom et nature (« station de sauvetage », « marégraphe »…) | balisage et informations portuaires : stations de signaux, stations de sauvetage, garde-côtes |
| Duc-d'albe (Dolphin BB080, PO_1876), pieu (Structural Pile BD100, PO_7124) | cercle ouvert de 0,8 mm (P00103), « duc-d'albe », « pieu » | balisage |
| Plate-forme en mer (Offshore Construction BD115, PO_7102) | carré ouvert de 1,2 mm et point (P00163), « plate-forme » | balisage |
| Cultures marines (Mariculture Site BH050, PO_1689, PO_1692) | contour, « cultures marines » | réglementation de la navigation, sans les sites déjà dessinés par la BD TOPO (« pisciculture », « pêcherie ») |
| Chantier naval (Shipyard BB241, PO_1887, PO_1890) ; dock flottant (Floating Dry Dock BB199, PO_7043) | contour ou point, « chantier naval » ; trait L00009, « dock flottant » | informations portuaires |

Les symboles d'une même nature qui se toucheraient n'en font qu'un (SPO_063), et deux écritures identiques à moins de 2,5 mm deviennent une seule au pluriel (LPO_031). Roches (Hazardous Rock BD130, PO_1696) : un « bloc rocheux isolé » du Plan IGN situé en mer ou sur l'estran prend le symbole de la roche dangereuse (P00095, noir) ; à terre, il garde celui du rocher (P00071).

Cultures (annexe A du catalogue) : le Plan IGN ne contient pas les terres agricoles. Les parcelles du Registre parcellaire graphique (RPG, dernier millésime) sont affichées jusqu'au 1:110 000 (voir [Tuiles des cultures et des haies](#tuiles-des-cultures-et-des-haies)) et rattachées à un objet DTM50 par leur code de culture ou, à défaut, leur groupe de cultures :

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

Haies (Hedgerow EA020, PO_0146) : les haies de la BD HAIE de l'IGN sont affichées jusqu'au 1:110 000, chargées de la même façon que les cultures. Elles sont dessinées en ligne vert 362 de 0,15 mm, avec un trait P00235 de 0,35 mm, épais de 0,45 mm, centré perpendiculairement à 1 mm de l'origine, puis tous les 2 mm. La BD HAIE livre ses haies en tronçons courts (souvent un côté de champ) : les tronçons qui se touchent sont raccordés à la fabrication des tuiles, et seuls les bouts de moins de 0,5 mm sur la carte (25 m au 1:50 000) sont écartés. Les haies sont dessinées au-dessus des bois et des sols du Plan IGN, sous l'eau, les courbes, les bâtiments et les réseaux ; elles sont effacées dans les zones bâties du Plan IGN (SPO_052) et sur une bande couvrant le symbole des routes et chemins plus 0,25 mm de chaque côté (SPO_025, SPO_055 : une haie qui longe une voie ne déborde plus du symbole routier). Le Plan IGN verse aussi les haies de la BD TOPO dans ses zones boisées, en bandes étroites qui recouvraient celles de la BD HAIE : jusqu'au 1:110 000, une surface boisée allongée de moins de 0,5 mm de large en moyenne sur la carte (25 m au 1:50 000 ; largeur moyenne = 2 × surface / périmètre) n'est pas dessinée en forêt, la haie l'étant en Hedgerow (EA020).

Lignes électriques de distribution (Cable AT005, PO_7033) : le Plan IGN ne porte que les lignes de transport (63 kV et plus, symbole PO_2801 avec un pylône tous les 20 mm). Les lignes aériennes moyenne tension (HTA) viennent de l'open data des gestionnaires de réseau (Agence ORE, à défaut Enedis, Licence Ouverte), servies en tuiles `tiles/hta.pmtiles` ; elles sont dessinées jusqu'au 1:110 000 en trait bleu 072 de 0,25 mm avec un cercle ouvert de 0,8 mm tous les 7 mm, au-dessus de la végétation et sous les routes. Sans le fichier, elles ne sont pas dessinées (pas de repli). Comme les haies, elles sont effacées dans les zones bâties (SPO_052).

#### Tuiles des cultures et des haies

Le RPG et la BD HAIE n'existent pas en tuiles vectorielles sur la Géoplateforme. Le site les sert donc lui-même, avec les lignes HTA, les objets rares de la BD TOPO et les objets maritimes, en cinq fichiers [PMTiles](https://docs.protomaps.com/pmtiles/), `tiles/rpg.pmtiles`, `tiles/haies.pmtiles`, `tiles/hta.pmtiles`, `tiles/bdtopo.pmtiles` et `tiles/maritime.pmtiles` servis avec le site. Un fichier PMTiles se lit par requêtes HTTP partielles (`Range`) : il n'y a pas de serveur de tuiles, le site reste entièrement statique. Les tuiles (niveaux 11 à 14) ne gardent que les attributs utiles (codes de culture et de groupe pour le RPG, aucun pour les haies), avec des géométries simplifiées pour chaque niveau, sans interstice entre parcelles voisines. Le chargement est bien plus léger qu'en WFS.

Les plages déjà lues dans ces fichiers sont gardées dans le navigateur par un service worker (`public/sw.js`), rangées sous l'ETag du fichier : une zone déjà vue se rouvre sans nouveau téléchargement, et un fichier régénéré remplace l'ancien (vérifié par `tests/e2e/service-worker.e2e.ts`).

Au démarrage, le site lit l'en-tête de chaque fichier. S'il est absent (développement local) ou illisible, cultures et haies sont lues sur le WFS de la Géoplateforme (`RPG.LATEST:parcelles_graphiques`, `HAIES.BOCAGES:haie`), par dalles de 4 km et pages de 5 000 objets : même rendu, chargement plus lent. Chaque requête WFS est bornée à 30 s (lecture de la réponse comprise), avec jusqu'à quatre relances, et les requêtes en cours sont annulées quand la source est vidée.

Les fichiers sont fabriqués par le script [`scripts/agri-tiles.py`](scripts/agri-tiles.py) :

1. le script liste les téléchargements de la Géoplateforme et garde la dernière édition GeoPackage de chaque zone (régions et départements d'outre-mer pour le RPG, France métropolitaine pour la BD HAIE) ;
2. chaque archive est téléchargée, décompressée et convertie en FlatGeobuf WGS 84 avec les seuls attributs utiles (`ogr2ogr`), puis effacée, une zone après l'autre ;
3. [tippecanoe](https://github.com/felt/tippecanoe) 2.79 découpe le tout, sans supprimer d'objet (`--no-tile-size-limit`, `--no-feature-limit`) et sans simplifier les sommets partagés par deux parcelles (`--no-simplification-of-shared-nodes`).

Chaque script écrit dans les métadonnées du fichier (`description`, voir [`scripts/tileset_dates.py`](scripts/tileset_dates.py)) l'édition des données, quand elle est connue, et le jour de fabrication. Le site les lit pour dater les sources dans la marge et la note d'actualité ; un fichier dont l'édition est inconnue (RPG, haies, HTA) est cité sans date, jamais avec celle du téléchargement. Une source non dessinée faute de fichier n'est pas citée.

Les objets rares de la BD TOPO sont fabriqués à part par [`scripts/bdtopo-tiles.py`](scripts/bdtopo-tiles.py) : chaque requête de `src/map/dtm50/bdtopo.ts` est lue sur le WFS pour toute la France, par pages de 5 000 objets, puis tippecanoe en fait des tuiles des niveaux 11 à 14 sans écarter aucun objet, ni aux petits niveaux (`--drop-rate=1`) ni pour sa petite taille (`--no-tiny-polygon-reduction`). Le script y ajoute les stations-service du flux public des prix des carburants (la BD TOPO n'en recense que 234), sauf celles à moins de 150 m d'une station de la BD TOPO, les parcs de réservoirs formés en regroupant les réservoirs industriels, et les champs d'antennes formés de même avec les antennes (hors antennes-relais). Le fichier pèse environ 11 Mo (environ 55 000 objets, fabriqués en trois minutes). Un test vérifie que le script et le repli WFS gardent les mêmes filtres. Le workflow « Build agri tiles » le fabrique avec les autres jeux, ou seul avec le jeu `bdtopo`. Essai sur une emprise : `python3 scripts/bdtopo-tiles.py public/tiles --bbox 1.5,46.5,2.6,47.4`.

Les objets maritimes sont fabriqués par [`scripts/maritime-tiles.py`](scripts/maritime-tiles.py), depuis le WFS du Shom (`services.data.shom.fr/INSPIRE/wfs`) et, pour l'estran et les doublons, celui de la Géoplateforme : environ 1,2 Mo, en moins de deux minutes. Le workflow le fabrique avec les autres jeux, ou seul avec le jeu `maritime`.

Exemples : `python3 scripts/agri-tiles.py public/tiles --zones R75` (essai sur une région), ou `--from-files rpg=a.gpkg haies=b.gpkg` à partir de GeoPackage déjà téléchargés (outils requis : `curl`, `7z`, GDAL, tippecanoe). Le dossier `public/tiles/` est ignoré par Git.

Mise à jour planifiée : les workflows « Build agri tiles » (chaque dimanche) et « Build Plan IGN tiles » (chaque samedi) demandent à [`scripts/tiles_refresh.py`](scripts/tiles_refresh.py) quels fichiers refaire, d'après les dates lues dans ceux du site :

| Fichier | Refait |
| --- | --- |
| `bdtopo.pmtiles`, `maritime.pmtiles` | toutes les 4 semaines |
| `plan-ign.pmtiles`, `plan-ign-bati.pmtiles`, `hta.pmtiles` | toutes les 12 semaines |
| `rpg.pmtiles`, `haies.pmtiles` | quand une édition plus récente couvre toutes les zones, et au moins une fois par an |

Un fichier absent du site ou sans date est refait à la vérification suivante. Quand les régions du RPG n'en sont pas toutes à la même édition, le fichier porte la date de la plus ancienne, en marge de la carte comme pour ce contrôle : la région en retard est reprise dès que son édition paraît. Les deux fichiers du Plan IGN sont vérifiés, et refaits ensemble si l'un des deux est à refaire. Chaque jeu agricole, BD TOPO, HTA ou maritime est fabriqué à part : l'échec de l'un ne bloque pas les autres, et il est repris la semaine suivante. Un fichier du site illisible n'est pas refait et met le workflow en échec, sans empêcher la fabrication des autres ; s'il est vraiment abîmé, le refaire à la main avec l'option `force`. Avant le dépôt, le fichier est comparé à celui du site : s'il pèse moins de 90 % de l'ancien, ou si une catégorie d'objets de la BD TOPO ou du Shom a perdu plus de la moitié de ses objets, il n'est pas déposé et le workflow échoue. Quand la baisse est voulue, relancer le workflow à la main avec l'option `force`. GitHub suspend les workflows planifiés d'un dépôt public après 60 jours sans activité : il faut alors les réactiver dans l'onglet Actions ; à défaut, l'export finit par signaler les fichiers trop anciens.

Le Plan IGN lui-même peut aussi être servi avec le site, en deux fichiers fabriqués par [`scripts/plan-ign-tiles.py`](scripts/plan-ign-tiles.py) (France métropolitaine avec `--france` : tuiles qui touchent les régions d'ADMIN EXPRESS, niveaux 6 à 14, environ 270 000 tuiles) : `tiles/plan-ign.pmtiles`, les tuiles de l'IGN compressées en gzip (le service les envoie brutes ; environ 40 % de données en moins), et `tiles/plan-ign-bati.pmtiles`, réduit aux couches `bati_surf` et `bati_zone_surf` que la carte lit dans le niveau suivant (environ dix fois moins lourd que les tuiles complètes). Les tuiles ne sont ni décodées ni réencodées : leur contenu reste celui de l'IGN, octet pour octet. La carte lit ces fichiers en premier et passe par data.geopf.fr hors de leur emprise ou de leurs niveaux, ou s'ils manquent. Exemple sur une petite emprise : `python3 scripts/plan-ign-tiles.py public/tiles --bbox 2.0,46.5,2.34,46.75` (paquets `pmtiles` et `shapely`). Une tuile de ces fichiers illisible (lecture, décodage ou traitement en échec) est relue sur data.geopf.fr ; sur le service, chaque essai est borné à 10 s, avec trois relances, et une tuile définitivement en échec est toujours signalée comme telle (elle ne reste jamais « en chargement »).

Obstacles verticaux (§ 2.2.2 : ouvrages de 46 m ou plus) : les points du Plan IGN n'ont pas de hauteur ; la liste des obstacles à la navigation aérienne du SIA (AIP France, ENR 5.4 : plus de 50 m hors agglomération, 100 m en agglomération, hors zones de dégagement des aérodromes) fournit position, nature, hauteur et altitude du sommet. Chaque obstacle prend le symbole du catalogue (éolienne P00300, obstacle vertical P00008 pour les autres : le symbole « pylône » P00292 est réservé aux pylônes des lignes électriques, et ceux du SIA sont surtout des pylônes de télécommunication), écrit en bleu 072 avec son nom, l'altitude de son sommet et sa hauteur entre parenthèses, en mètres. Les obstacles sont représentés jusqu'au 1:250 000 et écrits jusqu'au 1:110 000. Des obstacles à moins de 5 mm l'un de l'autre sur la carte forment un symbole multiple (P00301, P00101) placé sur le plus haut ; des obstacles de même nature à moins de 10 mm partagent une écriture au pluriel. Un point du Plan IGN qui correspond à un obstacle du SIA (à moins de 120 m, éolienne avec éolienne) n'est pas dessiné : pas de doublon. Le SIA publie un nouveau fichier à chaque cycle AIRAC (28 jours, un jeudi). Le fichier `public/dtm50/obstacles-sia.json` du dépôt se régénère à la main avec `python3 scripts/sia-obstacles.py ObstaclesDataZone1MFRANCE_AAAAMMJJ.xlsx` (fichier téléchargé depuis la page ENR 5.4 de l'eAIP) ou `python3 scripts/sia-obstacles.py --fetch`. La date du cycle est citée dans les sources de la carte, comme l'exige la licence du SIA.


---

## Feuille militaire

La feuille reproduit la présentation des cartes topographiques OTAN / NGA. Le diagramme de déclinaison tient lieu de flèche du Nord et le quadrillage UTM est noir, opaque et sans halo, comme le veut l'habillage DTM50.

### Habillage de la feuille

| Zone | Contenu |
| --- | --- |
| **Bandeau supérieur** | Pays ou région (nom de série), « CARTE TOPOGRAPHIQUE » et échelle à gauche ; nom de la feuille au centre ; édition, série et numéro de feuille à droite. |
| **Mention de protection** | Aucune pour « NON PROTÉGÉ » (valeur par défaut). Une mention de diffusion restreinte s'inscrit en bas à droite ; une classification (confidentiel et au-delà) en haut à droite et en bas à droite, en brun-rouge comme le prévoit la DTM50. |
| **Cadre** | Filet noir, coordonnées géographiques des quatre angles, graduations à la minute qui chevauchent le filet et valeurs toutes les 5′ (10′ au 1:100 000), étiquettes du quadrillage UTM façon NGA (deux chiffres principaux, valeur complète `⁴24 000m E.` sur la première ligne), longueur d'une seconde de latitude et de longitude sur les quatre côtés. |
| **Légende** | Note de publication (mois et année, producteur, producteur des données), note d'actualité (« MAP INFORMATION AS OF », AC § 3.4.2.1 : années des données sources, par exemple 2024-2026, sauf saisie d'une autre date), légende complète selon la légende type de l'AC (annexe B.5) : rubriques lieux habités, routes, voies ferrées, limites, éléments culturels, lignes, obstacles verticaux, aéronautique, hydrographie, hydrographie côtière (estran, mouillage, roche, épave), végétation, relief et régions glacées, avec les termes de cette annexe et les symboles et motifs réellement dessinés sur la carte ; la longueur au sol des tiretés de la route non revêtue, du chemin et du sentier est cotée (§ 3.5.1) ; les objets que la carte désigne par une écriture n'y figurent pas (§ 3.5.1.3) ; quelques objets sans équivalent dans l'annexe sont ajoutés en fin de rubrique ou près des objets voisins (bac, voie de service, quai, balise) ; libellés en anglais puis en français (italique par défaut) ; la cote la plus haute d'exemple est la vraie cote maximale de la feuille (§ 3.5.1.4). Tous les textes sont en 6 pt, comme dans la légende type (rubriques en gras) : un libellé trop long passe à la ligne ; si la place manquait, le corps diminuerait pour toute la légende à la fois. |
| **Échelles** | Échelles graphiques en kilomètres, miles terrestres et milles nautiques (talon subdivisé), note de vérification de l'échelle d'impression, unité des altitudes puis équidistance des courbes. |
| **Notes géodésiques** | Ellipsoïde, système géodésique, projection, carroyage, référence altimétrique. |
| **Déclinaison** | Diagramme NG / Nq / Nm (modèle **WMM 2025**) avec arcs, valeurs en degrés et en millièmes OTAN, convergence des méridiens, variation annuelle, règles de conversion gisement ↔ azimut magnétique. Les angles trop faibles sont exagérés et signalés comme tels. |
| **Référence de carroyage** | Encadré façon NGA : exemple de carré de 1 000 m, identification des carrés de 100 000 m et de leurs limites (notation `⁵³00`), désignation de zone, mode opératoire de lecture à 100 m (ou 10 m) avec exemples. |
| **Guide des pentes** | Abaque de 5 % (2,9°) à 15 % (8,5°) sur 6 courbes (écarts AB entre deux courbes et AC entre deux courbes maîtresses), calculé d'après l'équidistance et l'échelle, avec le rappel du système géodésique (WGS 84) en dessous. |
| **Guide des altitudes** | Teintes haut / moyen / bas avec leur index à gauche (altitudes des limites), points cotés, hydrographie principale, quadrillage de 10 km, calculés à partir du MNT RGE ALTI® de l'IGN. Relief de moins de 100 m : ni teintes ni index. |
| **Schéma des limites** | Limite d'État (Plan IGN), régions et départements (ADMIN EXPRESS), avec le nom de chaque département inscrit en son centre, l'hydrographie principale (grands cours d'eau, plans d'eau étendus, trait de côte) et la note de non-garantie des limites en dessous. |
| **Assemblage** | Les 8 feuilles adjacentes autour de la feuille courante (cerclée d'un trait épais), avec frontières et hydrographie principale. |
| **Notes** | Avertissements libres et sources ; sur une feuille où passe le trait de côte, « NOT TO BE USED FOR SURFACE OR SUBSURFACE MARITIME NAVIGATION. » et sa traduction (AC § 3.7.2). |
| **Objectifs** | En bord de cadre (AC § 3.9) : pour chaque autoroute, route principale ou régionale et voie ferrée qui sort de la feuille, flèche dans l'axe et « NOM 12 km. » à 7 mm du filet (5 pt). La destination est la première commune d'au moins 500 habitants atteinte en suivant le réseau hors de la feuille (40 km au plus), la distance est mesurée le long du réseau ; au plus 6 objectifs par bord, voies ferrées d'abord ; deux axes voisins vers le même lieu, à des distances proches, ont une seule écriture et une flèche chacun (§ 3.9.5.2). Les notes d'équivalence glissent le long du bord pour leur laisser la place. |

L'habillage suit le catalogue d'annotation de la norme DGIWG 252-3 (DTM50) pour ses textes, leurs corps (annexe A : nom de feuille en 24 pt, bandeaux en 16 pt, titres de blocs en 9 pt…) et leur placement (feuille de style de l'annexe B). **L'anglais est obligatoire** (DPS § 3.10, AC § 2.2) : par défaut les textes sont en anglais, suivis de leur traduction française (arrangement B) ; le panneau *Bandeau & mentions* permet l'anglais seul, ou le français seul (non conforme). Les traductions sont en italique par défaut ; une case les remet en romain, comme le prévoit l'annexe A de l'AC. La marge comprend les notes standard obligatoires (AC § 3.7.1), la note « CAUTION: VERIFY RED-LIGHT READABILITY » (§ 3.8.1), la note de préparation du fichier (§ 3.1.7.3) et la boîte des codes-barres (§ 3.1.5) : REF. NO. calculé d'après la série et la feuille (DPS § 3.14.5), ED. NO. sur 3 chiffres avec son code-barres, et code-barres NSN si un NSN est saisi (Code 39, symbologie du STANAG 4329). Le tout est composé dans une linéale étroite (Roboto Condensed, licence SIL OFL), proche de la Zurich Condensed prescrite, incorporée au PDF.


Chaque élément peut être désactivé (panneau *Éléments d'habillage*).

### Coupure DTM (DPS DTM50 § 3.14.2)

La feuille suit exactement le découpage défini par la spécification DGIWG DTM50 :

- une feuille **1:50 000** couvre **15′ en latitude**, et une largeur en longitude qui dépend de la latitude :

  | Latitude | 0°–36° | 36°–44° | 44°–50° | 50°–61° | 61°–67° | 67°–72° |
  | --- | --- | --- | --- | --- | --- | --- |
  | Largeur | 15′ | 18′ | 20′ | 22′30″ | 30′ | 36′ |

- une feuille **1:100 000** regroupe quatre feuilles 1:50 000 ;
- le numéro `CCRR` donne la colonne et la rangée de la feuille 1:100 000. Les quarts au 1:50 000 sont numérotés `-1` à `-4` dans le sens horaire à partir du nord-est ;
- l'**origine de la série** (coin sud-ouest de la feuille `1010`) est paramétrable. La valeur par défaut (6° O / 41° N) est arbitraire : pour retrouver les numéros d'une série existante, saisissez son origine officielle.

Le format papier est calculé d'après la feuille, les feuilles adjacentes sont déterminées automatiquement et les coupures voisines sont tracées autour de la feuille dans l'aperçu. Changer de série recadre sur la feuille 1:50 000 ou 1:100 000 qui contient le point d'ancrage, feuille fixée comprise.

Chaque feuille DTM est affichée dans une **projection de Mercator transverse centrée sur son propre méridien**. Le cadre géographique reste droit (nord en haut) et c'est le quadrillage UTM qui apparaît légèrement incliné de la convergence des méridiens, comme sur les cartes NGA.

### Données d'habillage

Le guide des altitudes et le schéma des limites s'appuient sur des données de la Géoplateforme téléchargées à la demande :

- **altitudes** : MNT RGE ALTI® en une seule requête (WMS raster `ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES` au format BIL 32 bits), avec repli sur le service de calcul altimétrique ;
- **limites** : départements et régions d'ADMIN EXPRESS (un fichier par département servi avec le site, fabriqué par `scripts/admin-boundaries.py` ; WFS en repli), limite d'État du Plan IGN ; chaque zone est nommée par le département qui la contient ;
- **hydrographie des schémas** (limites, assemblage) : cours d'eau principaux, plans d'eau, trait de côte et frontières lus dans les tuiles vectorielles Plan IGN ; l'estran y est compté en eau.
- **objectifs** : routes et voies ferrées lues dans les mêmes tuiles Plan IGN, communes, populations et position des mairies de geo.api.gouv.fr (la distance est mesurée jusqu'au bourg, § 3.9.4.3).

Ces données se **mettent à jour** quand la feuille bouge (indicateur « Actualisation » pendant le chargement), ont chacune leur **cache**, et en cas d'échec un **nouvel essai automatique** a lieu après 15 s, 30 s, 60 s puis 120 s. À l'export, elles sont chargées **dès le début**, en parallèle du fond, et attendues jusqu'à 40 s : passé ce délai, le PDF contient ce qui est arrivé.

---

## Export

Trois formats, au choix dans « Format d'export » :

| Format | Contenu | Résolution |
| --- | --- | --- |
| **PDF vectoriel** (par défaut) | Feuille complète : fond, quadrillage et habillage en objets PDF, nets à toute échelle | Sans objet |
| **PDF image** | Feuille complète, fond en image (palette de 256 couleurs) | 150, 200 ou 300 DPI |
| **GeoTIFF** | Fond du cadre cartographique seul (ni quadrillage ni habillage), géoréférencé | 150, 200 ou 300 DPI |

- Format papier de la DPS (§ 7.2.4) : **570 × 750 mm**, agrandi seulement si la feuille ne tient pas.
- Nom de fichier explicite : série, numéro de feuille, titre, date, heure et résolution (ex. `DTM50_2221-3_Bourges_2026-12-13_165712_vectoriel.pdf`, `…_300dpi.pdf`, `…_300dpi.tif`).
- **Fond adapté à l'échelle** : chargé au niveau où un pixel mesure environ 0,28 mm sur le papier, puis dessiné directement à la résolution d'export (textes nets).
- **Tuiles fiabilisées** : chaque tuile est relancée jusqu'à trois fois (10 s par essai) en cas d'erreur réseau, de 429 ou de 5xx. Une tuile toujours indisponible laisse une zone blanche (jamais une tuile d'un autre niveau) et l'alerte de fin d'export indique combien de tuiles manquent. Elle signale aussi les données absentes de la feuille faute de fichier (lignes HTA, objets maritimes) et les fichiers trop anciens (plus de 190 jours pour le Plan IGN, la BD TOPO et le Shom, 400 pour le RPG, les haies et la HTA). Toutes les tuiles d'un bloc sont attendues avant sa capture (abandon après 30 s sans tuile reçue, 3 min au plus).
- **Vectoriel** pour le quadrillage et l'habillage dans les deux PDF, calculés une seule fois en primitives millimétriques puis peints à l'identique à l'écran et dans le PDF. Les textes sont sélectionnables.
- **PDF vectoriel** : la mosaïque raster est remplacée par des objets PDF. La feuille est dessinée en une seule image par OpenLayers, avec le même style et le même placement des écritures qu'à l'écran, mais chaque couche écrit dans un canevas « enregistreur » qui traduit les appels de dessin en opérateurs PDF : traits et aplats aux épaisseurs exactes du catalogue, toponymes en vrais textes dans la police incorporée (sélectionnables), pictogrammes retracés en vecteur, motifs du catalogue (forêts, vergers…) en motifs PDF répétés, à la taille exacte de leur cellule, dont le dessin est la tuile d'origine en pochoir 1 bit (600 DPI et plus), haies et lignes HTA effacées des zones bâties par un masque de transparence PDF. Pour rester lisible par les lecteurs mobiles, le fichier est allégé à l'écriture : tracés opaques consécutifs de même style réunis en un seul chemin, suites de remplissages par motif regroupées par motif, petites cellules de motif répétées dans une cellule d'environ 1 cm, `q`/`Q` émis seulement autour d'un découpage, sommets à moins de 0,05 mm du précédent omis. Le découpage de chaque tuile déborde de 0,13 mm sur sa voisine, au dessin identique, pour éviter une couture claire dans les lecteurs qui lissent les bords (Chrome, Android). Le fond est écrit directement dans le flux de contenu de la page (compressé), couche par couche, et non dans un objet unique : les lecteurs l'affichent au fur et à mesure, surfaces puis réseaux puis écritures. Sur la feuille 2221-3 : environ 43 s d'export et 19 Mo ; affichage complet de la page par poppler en 4,7 s à 50 DPI (1,4 s pour le PDF image). Une feuille vectorielle reste plus lente à afficher qu'une image : sur un vieux téléphone, préférer le PDF image.
- **PDF image** : fond rendu **par blocs** (2 048 px sur mobile, 3 400 px sinon), réduit à une **palette de 256 couleurs** (PNG indexé recompressé en Flate dans le PDF : traits et écritures nets, un octet par pixel ; palette exacte si le bloc a 256 couleurs ou moins), PDF assemblé dans un **Web Worker** : pas de saturation mémoire, export annulable. Feuille 2221-3 à 300 DPI : environ 99 s et 22 Mo.
- **GeoTIFF** : fond du cadre cartographique, rendu par blocs comme le PDF image puis réduit à une palette de 256 couleurs commune à toute l'image. Fichier **COG** (Cloud Optimized GeoTIFF) : tuiles de 512 px compressées en Deflate, aperçus réduits de moitié en moitié, répertoires en tête ; il s'ouvre vite dans QGIS, ArcGIS, GDAL ou une application de terrain. Géoréférencement GeoTIFF dans la projection de la feuille (Mercator transverse WGS 84 centrée sur la feuille, facteur 0,9996) et résolution d'impression enregistrée (taille papier exacte). Compression dans un Web Worker. Feuille 2221-3 à 300 DPI : environ 80 s et 25 Mo (6 041 × 6 566 px, 4,23 m par pixel). L'image entière est gardée en mémoire (environ 120 Mo à 300 DPI) : sur téléphone, préférer 150 ou 200 DPI. L'ECW, format propriétaire dont l'encodeur est sous licence, n'est pas proposé.

---

## Sources des données

| Source | Usage | Accès |
| --- | --- | --- |
| [IGN — Géoplateforme](https://geoservices.ign.fr/) : Plan IGN | Fond DTM50, limite d'État, hydrographie des schémas | Tuiles vectorielles TMS publiques, sans clé ; copie PMTiles servie avec le site sur l'emprise fabriquée |
| IGN — RPG (ASP) et BD HAIE | Cultures et haies du fond DTM50 | PMTiles servis avec le site (fabriqués depuis le [service de téléchargement](https://data.geopf.fr/telechargement/capabilities)), WFS de la Géoplateforme en repli |
| Agence ORE / Enedis — réseau aérien HTA | Lignes électriques de distribution | PMTiles servis avec le site (fabriqués depuis l'export GeoJSON de l'open data, Licence Ouverte) |
| IGN — BD TOPO | Objets rares absents des tuiles (héliports, piscicultures, conduites forcées, grottes, gares de triage, échangeurs, tours de contrôle, stations-service, ports…) | `tiles/bdtopo.pmtiles` fabriqué depuis le WFS de la Géoplateforme ; repli sur le WFS, filtré à l'emprise de la vue |
| [Shom](https://diffusion.shom.fr/) | Épaves, mouillages, stations de signaux, ducs-d'albe, plates-formes, cultures marines, ports | `tiles/maritime.pmtiles` fabriqué depuis le WFS du Shom ; pas de repli. Épaves sous licence CC BY-SA, le reste sous Licence Ouverte 2.0 : le fichier entier est diffusé sous CC BY-SA. Ne pas utiliser pour la navigation |
| Ministère de l'Économie — prix des carburants | Stations-service absentes de la BD TOPO | ajoutées à `tiles/bdtopo.pmtiles` à sa fabrication (flux instantané, Licence Ouverte) ; pas de repli |
| IGN — RGE ALTI® | Guide des altitudes | WMS raster (BIL) et service de calcul altimétrique de la Géoplateforme |
| IGN — ADMIN EXPRESS | Schéma des limites et noms des zones | Fichiers par département servis avec le site (mêmes sommets ; limites de région tirées des contours des départements), WFS de la Géoplateforme en repli |
| INSEE via [geo.api.gouv.fr](https://geo.api.gouv.fr/) et [code officiel géographique](https://www.insee.fr/fr/information/2560452) | Rang des noms de villes (population, chefs-lieux), nom par défaut de la feuille | Fichier `communes-population.json` produit par script |
| [Service de l'Information Aéronautique](https://www.sia.aviation-civile.gouv.fr/) (SIA) | Obstacles verticaux | Fichier de l'eAIP (ENR 5.4) converti et servi avec le site |
| Modèle WMM 2025 (paquet [`geomagnetism`](https://www.npmjs.com/package/geomagnetism)) | Déclinaison magnétique | Calcul local, sans appel réseau |

Les attributions figurent dans l'interface et sur les PDF exportés.

---

## Limites connues

- **Pas de sauvegarde** : seuls le thème clair / sombre est mémorisé ; les réglages de la feuille sont perdus au rechargement.
- **Origine des séries DTM** : la valeur par défaut est arbitraire ; les numéros de feuille ne correspondent à une série réelle qu'avec l'origine officielle de cette série.
- **DTM100** : la feuille au 1:100 000 utilise la symbologie DTM50 en vue d'ensemble (symboles à la taille papier, détails masqués), pas une symbologie DTM100 propre.
- **Dates des sources** : pour le Plan IGN, la BD TOPO et le Shom, c'est le jour de l'extraction, pas celui du relevé sur le terrain ; hors métropole, le Plan IGN est lu en direct alors que la mention porte la date de la copie du site. La date de la HTA est celle de sa dernière fiche publiée (décembre 2025) : cette fiche n'est plus mise à jour, une édition plus récente ne s'y verrait pas.
- **Écritures** : deux exports de la même feuille peuvent différer de quelques noms, l'arbitrage entre écritures qui se gênent dépendant de l'ordre d'arrivée des tuiles.
- **Services de la Géoplateforme** : si un service reste indisponible, l'encart concerné l'indique ; attendez que les données s'affichent dans l'aperçu avant d'exporter.
- **Fond DTM50** : écarts connus au catalogue :
  - glossaire standard des termes génériques français (AC § 3.6.1), non filtré d'après les noms présents sur la feuille ; la légende est la même sur toutes les feuilles (rubriques côtières, sans objet sur la plupart des feuilles, omises) ; les noms de lieux-dits sont écrits, alors que le catalogue (§ 3.15.2) les réserve aux instructions de projet ;
  - haies : pas d'éclaircissement des haies parallèles trop proches (SPO_065) ; une haie qui entre dans une zone bâtie y est masquée, pas supprimée en entier ;
  - cultures : le RPG ne couvre que les parcelles déclarées à la PAC, et ne dit ni l'irrigation permanente (PO_7005) ni les terrasses ; une parcelle est écrite d'après sa propre surface, sans la fusionner d'abord avec ses voisines ;
  - pas de déplacement des symboles (une croix d'église peut chevaucher une rue) ni des cotes (une cote qui gêne une écriture est effacée) ;
  - cotes des courbes posées le long de la courbe, sans la règle « tête vers l'amont » ;
  - symbole des rues repris de la figure 1 du catalogue ; règles détaillées par objet (annexes A et J) vérifiées pour une partie des objets seulement ;
  - symboles non orientés faute de donnée : col (le long de la route), grotte (vers l'amont), source (queue vers l'aval), cascade (en travers du cours d'eau) ; un col dont le nom ne commence pas par « Col » (pas, port, brèche…) n'a que son nom ;
  - câbles et remontées mécaniques : le Plan IGN ne donne pas leur hauteur, tous sont dessinés en câbles de moins de 46 m (PO_0908), jamais avec le trait bleu L00006 réservé aux obstacles ; les pylônes de 46 m et plus recensés par le SIA gardent leur symbole d'obstacle ;
  - sources : la permanence n'est pas dans les tuiles, toutes sont dessinées en point d'eau permanent ; tramways et métros sont tous dessinés en Carline, les voies posées sur la chaussée (PO_1994) n'étant pas distinguées ;
  - limites administratives : celles des arrondissements, cantons et communes (PO_0183) ne sont pas dessinées ; une limite qui suit une route ou un cours d'eau garde tout son tireté (SPO_018 demande un élément sur trois) ;
  - objets rares de la BD TOPO : la BD TOPO ne recense qu'environ 150 tours de contrôle pour la France ; les stations-service venues des prix des carburants sont placées à l'adresse déclarée par l'exploitant (position arrondie, jusqu'à une centaine de mètres d'écart) et n'existent pas dans le repli WFS ; et les terrils n'y sont qu'en point (pas d'emprise) ; les écritures et symboles de ces objets passent après ceux du Plan IGN quand ils se gênent (dans un grand site industriel, « site industriel » l'emporte sur « parc de réservoirs » ; les pylônes d'un émetteur masquent « champ d'antennes » ; un nom de village masque un tombeau voisin) ; une emprise découpée par les tuiles reçoit une écriture par morceau (hippodromes, grands sites) ; les escarpements (Steep Terrain Face, PO_1752, en ligne) ne sont pas dessinés : la BD TOPO n'en donne que 292 points ;
  - couverture : environ 30 objets du catalogue qui existent en France n'ont pas de source ouverte (aires de trafic, gares de triage, bornes frontières…), et des objets que le Plan IGN ne distingue pas sont dessinés en bâtiment ordinaire (hangars d'aviation, élévateurs à grain écrits « silo ») ou en moulin à vent (moulins à eau)  ; les dépôts de véhicules et de matériels militaires de la BD TOPO ne sont pas retenus comme dépôts (garages de bus, enceintes militaires) ; les centres de tri de la BD TOPO sont postaux, pas des sites de recyclage (AB010), et ne sont pas retenus ; les bassins des stations d'épuration par lagunage sont dessinés en plans d'eau (pas de bassin de décantation AC030 distinct) ; bornes frontières, tours de refroidissement, grues et emprises de parcs éoliens n'ont pas de source ;
  - objets maritimes : les épaves toujours submergées, les obstructions et les bouées ne sont pas dessinées ; les roches sont celles de la BD TOPO et du Plan IGN, sans les sondes du Shom ; le catalogue ne cote ni l'ancre P00266 ni le tireté L00386, dont les dimensions sont relevées sur ses échantillons ; le Shom ne décrit que quelques chantiers navals ; ces données ne remplacent pas une carte marine ;
  - un nom de cours d'eau dont l'emplacement retenu et ses deux replis sont occupés par d'autres écritures n'est pas reporté ailleurs avant 150 mm, et rien ne garantit l'écart maximal de 300 mm ; une cote de courbe gênée n'est pas reportée avant 120 mm ;
  - points cotés : espacement de 25 mm et préférence aux plus hauts, sans choix des sommets nommés, carrefours ou confluents (§ 2.4.4.7) ni densité selon le relief ; la cote la plus haute de la feuille n'est pas mise en valeur sur la carte (§ 2.4.4.3) ;
  - noms de lieux : pas de position de repli quand la position préférée est occupée (figure 21), pas de lettres espacées pour l'habitat dispersé (§ 3.6.3) ; dans un bocage aux hameaux serrés, les noms des rivières et étangs importants passent avant les hameaux, contre l'ordre du § 3.1.4 ;
  - objectifs (AC § 3.9) : mis au point sur des tuiles de synthèse, les valeurs réelles de la symbologie Plan IGN aux niveaux 10–11 restent à vérifier ; destination choisie d'après la population, pas d'après l'importance routière ; pas d'objectifs pour les chemins ni les routes locales ;
  - obstacles : la liste du SIA ne couvre ni les abords des aérodromes ni les ouvrages de 46 à 50 m, et la règle de non-regroupement près des aérodromes n'est pas appliquée.

---

## Raccourcis clavier

| Touche | Action |
| --- | --- |
| `L` | Fixer / libérer la feuille sur le terrain |
| `F` | Cadrer la vue sur la feuille |
| `?` | Aide |

---

## Développement

### Prérequis et commandes

Node.js 22 et npm.

```bash
npm install      # installe les dépendances
npm run dev      # serveur de développement Vite
npm run build    # vérifie les types (tsc) puis génère dist/
npm run check:bundle  # après le build : taille des scripts livrés (budget, en gzip)
npm run preview  # sert le build de production
npm test         # tests unitaires (node:test) : coupure, projections, papier, quadrillage, Code 39, tuiles, WFS
npm run test:e2e # build puis test de bout en bout (Playwright, réseau simulé)
```

`npm run build` vérifie les types ; `npm test` lance les tests de `tests/` (Node 22 lit le TypeScript directement). Les valeurs attendues viennent de références externes (proj4, arcs de l'ellipsoïde WGS 84, DPS et AC DTM50, norme Code 39), pas du code testé. `python3 -m unittest discover -s tests -p '*_test.py'` teste la mise à jour planifiée des tuiles, le retour arrière et le contrôle des exports de référence. `npm run test:e2e` construit le site, le sert avec `vite preview` et le pilote dans Chromium : chargement, changement de série et déplacement de la feuille, export PDF (570 × 750 mm, 780 mm en bilingue), tuiles indisponibles et annulation ; aucune requête ne sort vers la Géoplateforme (`PW_CHROMIUM_PATH` pour un Chromium local). Il n'y a pas de linter séparé. Sur chaque PR, le workflow `.github/workflows/check.yml` lance build, tests unitaires et test de bout en bout, puis `npm audit --omit=dev --audit-level=high` (failles élevées des dépendances du site) ; l'audit tourne aussi chaque lundi. La mise en ligne (`deploy.yml`) appelle le même workflow, sans l'audit : rien n'est publié si les types, le build, le budget de taille ou un test échouent.

Les scripts `scripts/sia-obstacles.py` (obstacles du SIA, paquet `openpyxl`), `scripts/communes-population.py` (populations INSEE) et `scripts/agri-tiles.py` (tuiles RPG, BD HAIE et HTA), `scripts/bdtopo-tiles.py` (objets rares de la BD TOPO) et `scripts/maritime-tiles.py` (objets maritimes du Shom) demandent Python 3.

### Stack technique

- **TypeScript** strict (`noUnusedLocals`, `noUnusedParameters`, `verbatimModuleSyntax`) et **Vite**.
- **OpenLayers** : carte, rendu des tuiles vectorielles et reprojection ; **pmtiles** pour les tuiles des cultures, des haies, des lignes HTA et la copie du Plan IGN ; **fflate** pour la compression des fonds en palette.
- **proj4** (projections UTM et Mercator transverses locales), **mgrs** (quadrillage militaire), **geomagnetism** (déclinaison WMM).
- **jsPDF** : assemblage des PDF dans un module Worker.
- Charte graphique autonome : jetons CSS (`src/theme.css`) et pictogrammes SVG en masque CSS (`src/icons.css`), sans framework d'interface.

### Organisation du code

```
src/
├── main.ts                       Carte DTM50, barre d'état, raccourcis, démarrage
├── types.ts                      Configuration de la feuille (série, quadrillage, habillage)
├── theme.css · icons.css · style.css
├── map/
│   ├── basemaps.ts               Fond DTM50 (tuiles Plan IGN), attributions
│   ├── tile-loader.ts            Chargement d'une tuile : copie du site, relances, repli, échec
│   ├── mgrs.ts                   Import commun du paquet mgrs (navigateur et tests)
│   ├── fetch-timeout.ts          Délais et annulation des requêtes (tuiles, WFS)
│   ├── dtm50/                    Symbologie DTM50
│   │   ├── palette.ts            Couleurs, unités papier (mm, pt), facteur des symboles selon l'échelle
│   │   ├── pictos.ts             Motifs (annexe I) et pictogrammes (annexe H)
│   │   ├── style.ts              Fonction de style : symboles, écritures, placement des noms
│   │   ├── labels.ts             Placement au chargement : noms de lieux, noms d'eau, tri des cotes
│   │   ├── buildings.ts          Analyse des tuiles : bâtiments, rues, ponts
│   │   ├── communes.ts           Populations et chefs-lieux INSEE : rang des noms, nom par défaut de la feuille
│   │   ├── crops.ts · hedges.ts  Cultures (RPG) et haies (BD HAIE)
│   │   ├── power-lines.ts        Lignes électriques HTA (Agence ORE)
│   │   ├── bdtopo.ts             Objets rares de la BD TOPO (PMTiles, repli WFS filtré)
│   │   ├── maritime.ts           Objets maritimes du Shom (PMTiles)
│   │   ├── bdtopo-overlay.ts     Plan IGN corrigé d'après la BD TOPO : fossés, dépôts, épaves, récifs
│   │   ├── tidal.ts              Estran, chenaux et roches dans l'eau de marée
│   │   ├── bua-mask.ts           Effacement des haies et lignes HTA en zone bâtie et le long des voies
│   │   ├── measure.ts            Longueurs et largeurs sur la carte
│   │   ├── agri-tiles.ts · wfs.ts  Chargement PMTiles et WFS (repli, filtres CQL)
│   │   ├── plan-ign-tiles.ts      Copie PMTiles du Plan IGN, lue avant data.geopf.fr
│   │   ├── obstacles.ts          Obstacles du SIA : chargement, doublons avec le Plan IGN
│   │   └── obstacles-style.ts    Obstacles : symboles, regroupements, écritures
│   ├── projection.ts             Fuseaux UTM, Mercator transverses locales, conversions
│   ├── color.ts                  Conversions de couleurs
│   └── geometry-utils.ts         Distances et coordonnées du curseur
├── layout/
│   ├── print-layout-controller.ts  Feuille : calage DTM, panneau, aperçu, export
│   ├── paper-math.ts             Papier, cadre utile, échelle, emprise terrain
│   ├── sheet-mask.ts             Masque hors feuille et repères de coupe
│   ├── grid-engine.ts            Quadrillage UTM / MGRS
│   ├── military-marginalia.ts    Habillage (primitives en mm, peinture Canvas)
│   ├── margin-fonts.ts           Police étroite de l'habillage (aperçu et PDF)
│   ├── sheet-index.ts            Coupure DTM (DPS § 3.14.2)
│   ├── dtm-frame.ts              Cadre utile d'une feuille (mm) dans sa Mercator transverse locale
│   ├── objectives.ts             Objectifs routiers et ferroviaires en bord de cadre
│   ├── barcode39.ts              Codes-barres Code 39 (ED. NO., NSN)
│   └── margin-data.ts            Altitudes (RGE ALTI), limites (ADMIN EXPRESS servi par le site), réseau, caches
└── export/
    ├── pdf-exporter.ts           Préparation de l'export (thread principal)
    ├── pdf-worker.ts             Assemblage jsPDF (Web Worker)
    ├── palette-png.ts            Réduction à 256 couleurs et PNG indexé du fond
    ├── pdf-marginalia.ts         Peinture vectorielle de l'habillage
    ├── vector-recorder.ts        Canevas enregistreur : appels Canvas 2D → opérateurs PDF (fond vectoriel)
    ├── vector-export.ts          Rendu de la feuille entière dans les canevas enregistreurs
    ├── pdf-vector-body.ts        Fond vectoriel dans la page jsPDF (motifs, masques, opacités, écritures)
    ├── pdf-types.ts              Contrat de données thread principal ↔ worker
    ├── geotiff.ts                Écriture du GeoTIFF (COG en palette, clés de géoréférencement)
    └── geotiff-worker.ts         Compression du GeoTIFF (Web Worker)

public/dtm50/                     Motifs du catalogue (patterns/) et obstacles du SIA (obstacles-sia.json)
tests/                            Tests unitaires (npm test) ; tests/e2e/ : bout en bout (npm run test:e2e)
public/sw.js                      Cache local des tuiles PMTiles (service worker)
scripts/                          Obstacles du SIA, populations INSEE, limites ADMIN EXPRESS, tuiles RPG / BD HAIE / HTA / Plan IGN,
                                  versions gardées (versions.py), exports de référence
```

### Retour arrière et alertes

Chaque mise en ligne garde la version qu'elle remplace, dans le même bucket, sous `tiles/versions/` ([`scripts/versions.py`](scripts/versions.py)) : les 10 dernières versions du site, 3 versions des petits fichiers de tuiles (BD TOPO, Shom, HTA) et une seule des gros (Plan IGN, RPG, haies). Le volume stocké double donc environ, avec 11,4 Go de plus.

| Pour | Onglet Actions, « Run workflow » |
| --- | --- |
| Voir les versions gardées | « Restore tiles », jeu `liste` : tableau dans le résumé de l'exécution |
| Revenir à la version précédente du site | « Deploy Graticule to Scaleway », version `precedente` (ou une version de la liste) |
| Revenir à la version précédente d'un fichier de tuiles | « Restore tiles », jeu voulu (`plan-ign` remet ses deux fichiers ensemble) |

Après un retour arrière, la mise à jour planifiée est suspendue, sinon elle remettrait la version écartée : le workflow planifié échoue avec un message qui le rappelle. Pour le site, elle reprend à la prochaine fusion dans `main` ou à un lancement sans version ; pour les tuiles, au prochain lancement à la main de « Build agri tiles » ou « Build Plan IGN tiles ». Le fichier de tuiles écarté est gardé à son tour : relancer « Restore tiles » défait l'opération.

**Exports de référence.** Après chaque mise en ligne du site ou des tuiles, et chaque lundi, le workflow « Reference exports » ouvre le site en ligne, exporte en PDF vectoriel et en GeoTIFF deux feuilles réelles (2221-3 pour le bocage, 1625-3 pour le littoral), puis les contrôle avec des outils étrangers au site (pypdfium2, rasterio) : aucune alerte d'export, format de la feuille, noms de villes, sources datées en marge, échelle au 1:50 000 et coins de la feuille à moins de 0,5 mm, et quantité d'encre bleue, verte, brune et noire dans 36 cases de la carte (une moyenne, peu sensible au lissage des traits, qui change d'une version de Chromium à l'autre). Un écart de plus de 10 % sur la feuille, ou de 25 % dans une case, avec les valeurs de `tests/reference/exports.json` fait échouer le contrôle. Quand la carte change exprès, relancer le workflow avec l'option `update` et proposer en PR le fichier `exports.json` de son artefact. Ce contrôle voit une couche absente, une zone vide ou une feuille mal placée ; il ne juge ni l'exactitude de chaque objet ni la conformité complète au catalogue.

**Alertes.** Quand un de ces workflows échoue, « Alert » ouvre un ticket « Échec : … » (étiquette `alerte`) avec le lien de l'exécution, le complète aux échecs suivants et le ferme au premier succès.

En local : `node scripts/reference-exports.ts DOSSIER`, puis `python3 scripts/check_exports.py DOSSIER` (paquets : `scripts/check_exports.requirements.txt`).

### Principes d'architecture

- **Une seule géométrie de feuille.** `paper-math.ts` calcule le papier, les marges et le cadre utile d'après la coupure DTM ; l'aperçu et l'export en dépendent tous les deux.
- **Habillage en primitives.** `military-marginalia.ts` produit une liste de traits, aplats et textes en millimètres, peinte par Canvas 2D à l'écran et par jsPDF (`pdf-marginalia.ts`) à l'export.
- **Projection de la feuille.** Chaque feuille DTM est affichée dans une Mercator transverse centrée sur son méridien ; le quadrillage UTM y est tracé avec sa convergence. L'échelle nominale s'applique aux mètres du quadrillage (10 km mesurent exactement 20 cm au 1:50 000), et non aux distances mesurées sur la sphère par OpenLayers.
- **Fond vectoriel sans second moteur de rendu.** L'export vectoriel ne réécrit pas la symbologie : il remplace seulement le contexte Canvas 2D des couches OpenLayers (rendu des tuiles en mode `vector`). Ce branchement passe par une méthode interne d'OpenLayers (`useContainer` des moteurs de couche) : les versions d'OpenLayers et de jsPDF (dont le fond utilise aussi des fonctions internes, vérifiées par `tests/jspdf-contract.test.ts`) sont figées dans `package.json`, et le test de bout en bout vérifie que le fond sort bien dans le flux de la page.
- **Données externes asynchrones.** `margin-data.ts` charge et met en cache altitudes et limites, affichées au fur et à mesure ; l'export les attend dans un délai borné.

---

## Licence

Distribué sous licence [MIT](LICENSE) — © 2026 Maredius. Les données gardent la licence de leur producteur (voir [Sources des données](#sources-des-données)) ; `tiles/maritime.pmtiles`, qui contient les épaves du Shom, est sous CC BY-SA.
