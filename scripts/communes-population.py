#!/usr/bin/env python3
"""Population des communes (INSEE) pour le classement des noms de villes du simili DTM50.

Usage :
    python3 scripts/communes-population.py [sortie.json]
    python3 scripts/communes-population.py --from communes.json decoupage.json [cog_dir] [sortie.json]

Le catalogue de représentation DTM50 (§ 3.6.1.1) classe les zones bâties en cinq rangs
d'importance d'après leur population. Les noms de lieux du Plan IGN n'ont pas de population :
ce fichier la donne, avec le centre de chaque commune pour lever les homonymies.

Sources :
- API Découpage administratif (https://geo.api.gouv.fr) : communes actuelles, population
  municipale de l'INSEE et position de la mairie (à défaut, centre de la commune) ;
- même API, types `commune-deleguee` et `commune-associee` : communes déléguées et associées
  des communes nouvelles, qui n'ont plus de population propre. Le Plan IGN écrit le nom de leur
  bourg (Caumont-l'Éventé, dans Caumont-sur-Aure).
- Code officiel géographique de l'INSEE (COG) : chefs-lieux de région et de département
  (`CHEFLIEU`), d'arrondissement (`CHEFLIEU`) et bureaux centralisateurs des cantons
  (`BURCENTRAL`). Le § 3.6.1 classe aussi les lieux habités par leur importance
  administrative (§ 3.6.1.2) : capitale de subdivision de 1er ordre (département) au 2e rang,
  de 2e ordre (arrondissement) au 3e, de 3e ordre (canton, « main town ») au 4e. La carte garde
  le plus important des deux rangs, population ou rôle administratif : un chef-lieu de canton
  de 1 500 habitants (Boussac) n'est pas écrit comme les hameaux voisins.
`--from` lit des réponses déjà téléchargées au lieu d'interroger ces sources (`cog_dir` :
dossier des fichiers `v_*.csv` du COG, facultatif).

Une commune déléguée n'a pas de population propre : celle qui est chef-lieu prend la population
de la commune nouvelle (son bourg en est le principal) et la position de sa mairie, les autres
sont au 5e rang et gardent leur propre centre (celui de la commune nouvelle à défaut).

Sortie (par défaut public/dtm50/communes-population.json) :
    {"source": "...", "date": "AAAA-MM-JJ", "fields": [...],
     "data": [[nom, lon, lat, population, nature, rang_administratif]]}
nature : 0 commune actuelle, 1 commune déléguée chef-lieu, 2 autre commune déléguée ou associée.
rang_administratif : 2 (préfecture), 3 (sous-préfecture), 4 (bureau centralisateur de canton)
ou 0 ; 0 partout si le COG est indisponible (rang d'après la population seule).
"""

import csv
import datetime
import io
import json
import sys
import urllib.request
from pathlib import Path

API_URL = "https://geo.api.gouv.fr/communes?fields=nom,code,population,centre,mairie&format=json"
DECOUPAGE_URL = "https://geo.api.gouv.fr/communes?type=commune-deleguee,commune-associee&fields=nom,code,chefLieu,type,centre&format=json"
DEFAULT_OUT = Path(__file__).resolve().parent.parent / "public" / "dtm50" / "communes-population.json"
# Code officiel géographique (millésime 2026) : fichiers et rang administratif de leur chef-lieu.
COG_URL = "https://www.insee.fr/fr/statistiques/fichier/8740222/{name}_2026.csv"
COG_FILES = (
    ("v_region", "CHEFLIEU", 2),
    ("v_departement", "CHEFLIEU", 2),
    ("v_arrondissement", "CHEFLIEU", 3),
    ("v_canton", "BURCENTRAL", 4),
)
# Garde-fou : une réponse tronquée ne doit pas remplacer le fichier.
MIN_COMMUNES = 30_000


def fetch(url: str) -> list:
    req = urllib.request.Request(url, headers={"User-Agent": "graticule-communes/1.0"})
    with urllib.request.urlopen(req, timeout=120) as res:
        return json.load(res)


def read_cog(text: str, column: str) -> set:
    """Codes de commune de la colonne `column` d'un fichier du COG."""
    reader = csv.DictReader(io.StringIO(text.lstrip("\ufeff")))
    return {row[column].strip() for row in reader if (row.get(column) or "").strip()}


def admin_ranks(load) -> dict:
    """Rang administratif (2 à 4) par code de commune ; `load(nom)` rend le texte d'un fichier."""
    ranks: dict = {}
    for name, column, rank in COG_FILES:
        try:
            codes = read_cog(load(name), column)
        except Exception as err:  # noqa: BLE001 - un fichier manquant n'empêche pas les autres
            print(f"COG {name} indisponible ({err}) : rang administratif non appliqué.", file=sys.stderr)
            continue
        for code in codes:
            ranks[code] = min(ranks.get(code, 5), rank)
    return ranks


def fetch_text(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "graticule-communes/1.0"})
    with urllib.request.urlopen(req, timeout=120) as res:
        return res.read().decode("utf-8")


def convert(communes: list, decoupage: list, admin: dict | None = None) -> dict:
    admin = admin or {}
    rows = []
    current = {}
    for c in communes:
        name = (c.get("nom") or "").strip()
        pop = c.get("population")
        # Position du bourg : la mairie principale (AC § 3.9.4.3 mesure jusqu'à la localité),
        # à défaut le centre géométrique de la commune, qui peut en être à plusieurs km.
        centre = (c.get("mairie") or {}).get("coordinates") or (c.get("centre") or {}).get("coordinates")
        if not name or not isinstance(pop, int) or not centre or len(centre) < 2:
            continue
        lon, lat = round(float(centre[0]), 4), round(float(centre[1]), 4)
        code = c.get("code")
        rank = admin.get(code, 0)
        current[code] = (lon, lat, pop, rank)
        rows.append([name, lon, lat, pop, 0, rank])
    if len(rows) < MIN_COMMUNES:
        raise SystemExit(f"Seulement {len(rows)} communes avec population et centre : fichier non écrit.")
    delegated = 0
    for c in decoupage:
        if c.get("type", "commune-deleguee") not in ("commune-deleguee", "commune-associee"):
            continue
        name = (c.get("nom") or "").strip()
        parent = current.get(c.get("chefLieu"))
        if not name or not parent:
            continue
        lon, lat, pop, rank = parent
        chief = c.get("code") == c.get("chefLieu")
        own = (c.get("centre") or {}).get("coordinates")
        if not chief and own and len(own) >= 2:
            # Pas de mairie pour une commune déléguée : son propre centre plutôt que le bourg principal
            lon, lat = round(float(own[0]), 4), round(float(own[1]), 4)
        # Le bourg de la déléguée chef-lieu est celui de la commune nouvelle : même rang.
        rows.append([name, lon, lat, pop if chief else 0, 1 if chief else 2, rank if chief else 0])
        delegated += 1
    if delegated < 1_000:
        print(f"Attention : seulement {delegated} communes déléguées ou associées.", file=sys.stderr)
    rows.sort(key=lambda r: (r[0], r[1], r[2]))
    return {
        "source": "INSEE, populations municipales et communes déléguées (geo.api.gouv.fr), chefs-lieux (COG)",
        "date": datetime.date.today().isoformat(),
        "fields": ["nom", "lon", "lat", "population", "nature", "rang_administratif"],
        "data": rows,
    }


def main(argv: list) -> None:
    args = list(argv)
    if args[:1] == ["--from"]:
        if len(args) < 3:
            raise SystemExit(__doc__)
        communes = json.loads(Path(args[1]).read_text(encoding="utf-8"))
        decoupage = json.loads(Path(args[2]).read_text(encoding="utf-8"))
        args = args[3:]
        cog_dir = Path(args.pop(0)) if args and Path(args[0]).is_dir() else None
        admin = admin_ranks(lambda name: (cog_dir / f"{name}_2026.csv").read_text(encoding="utf-8")) if cog_dir else {}
    else:
        communes = fetch(API_URL)
        try:
            decoupage = fetch(DECOUPAGE_URL)
        except Exception as err:  # noqa: BLE001 - les communes actuelles suffisent à défaut
            print(f"Communes déléguées indisponibles ({err}) : communes actuelles seules.", file=sys.stderr)
            decoupage = []
        admin = admin_ranks(lambda name: fetch_text(COG_URL.format(name=name)))
    out = Path(args[0]) if args else DEFAULT_OUT
    if admin and len(admin) < 1_000:
        print(f"Attention : seulement {len(admin)} chefs-lieux dans le COG.", file=sys.stderr)
    result = convert(communes, decoupage, admin)
    out.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    classes = [0] * 5
    for _, _, _, pop, nature, rank in result["data"]:
        if nature == 2:
            pop = 0
        by_pop = 0 if pop > 500_000 else 1 if pop >= 100_000 else 2 if pop >= 25_000 else 3 if pop >= 5_000 else 4
        classes[min(by_pop, rank - 1) if rank else by_pop] += 1
    print(f"{len(result['data'])} communes écrites dans {out}")
    print(f"{sum(1 for r in result['data'] if r[5])} chefs-lieux (rang administratif)")
    print("Rangs 1 à 5 (population et rôle administratif) :", ", ".join(str(n) for n in classes))


if __name__ == "__main__":
    main(sys.argv[1:])
