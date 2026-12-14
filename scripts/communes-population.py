#!/usr/bin/env python3
"""Population des communes (INSEE) pour le classement des noms de villes du simili DTM50.

Usage :
    python3 scripts/communes-population.py [sortie.json]
    python3 scripts/communes-population.py --from communes.json decoupage.json [sortie.json]

Le catalogue de représentation DTM50 (§ 3.6.1.1) classe les zones bâties en cinq rangs
d'importance d'après leur population. Les noms de lieux du Plan IGN n'ont pas de population :
ce fichier la donne, avec le centre de chaque commune pour lever les homonymies.

Sources :
- API Découpage administratif (https://geo.api.gouv.fr) : communes actuelles, population
  municipale de l'INSEE et position de la mairie (à défaut, centre de la commune) ;
- même API, types `commune-deleguee` et `commune-associee` : communes déléguées et associées
  des communes nouvelles, qui n'ont plus de population propre. Le Plan IGN écrit le nom de leur
  bourg (Caumont-l'Éventé, dans Caumont-sur-Aure).
`--from` lit des réponses déjà téléchargées au lieu d'interroger ces sources.

Une commune déléguée n'a pas de population propre : celle qui est chef-lieu prend la population
de la commune nouvelle (son bourg en est le principal) et la position de sa mairie, les autres
sont au 5e rang et gardent leur propre centre (celui de la commune nouvelle à défaut).

Sortie (par défaut public/dtm50/communes-population.json) :
    {"source": "...", "date": "AAAA-MM-JJ", "fields": [...],
     "data": [[nom, lon, lat, population, nature]]}
nature : 0 commune actuelle, 1 commune déléguée chef-lieu, 2 autre commune déléguée ou associée.
"""

import datetime
import json
import sys
import urllib.request
from pathlib import Path

API_URL = "https://geo.api.gouv.fr/communes?fields=nom,code,population,centre,mairie&format=json"
DECOUPAGE_URL = "https://geo.api.gouv.fr/communes?type=commune-deleguee,commune-associee&fields=nom,code,chefLieu,type,centre&format=json"
DEFAULT_OUT = Path(__file__).resolve().parent.parent / "public" / "dtm50" / "communes-population.json"
# Garde-fou : une réponse tronquée ne doit pas remplacer le fichier.
MIN_COMMUNES = 30_000


def fetch(url: str) -> list:
    req = urllib.request.Request(url, headers={"User-Agent": "graticule-communes/1.0"})
    with urllib.request.urlopen(req, timeout=120) as res:
        return json.load(res)


def convert(communes: list, decoupage: list) -> dict:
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
        current[c.get("code")] = (lon, lat, pop)
        rows.append([name, lon, lat, pop, 0])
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
        lon, lat, pop = parent
        chief = c.get("code") == c.get("chefLieu")
        own = (c.get("centre") or {}).get("coordinates")
        if not chief and own and len(own) >= 2:
            # Pas de mairie pour une commune déléguée : son propre centre plutôt que le bourg principal
            lon, lat = round(float(own[0]), 4), round(float(own[1]), 4)
        rows.append([name, lon, lat, pop if chief else 0, 1 if chief else 2])
        delegated += 1
    if delegated < 1_000:
        print(f"Attention : seulement {delegated} communes déléguées ou associées.", file=sys.stderr)
    rows.sort(key=lambda r: (r[0], r[1], r[2]))
    return {
        "source": "INSEE, populations municipales et communes déléguées (geo.api.gouv.fr)",
        "date": datetime.date.today().isoformat(),
        "fields": ["nom", "lon", "lat", "population", "nature"],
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
    else:
        communes = fetch(API_URL)
        try:
            decoupage = fetch(DECOUPAGE_URL)
        except Exception as err:  # noqa: BLE001 - les communes actuelles suffisent à défaut
            print(f"Communes déléguées indisponibles ({err}) : communes actuelles seules.", file=sys.stderr)
            decoupage = []
    out = Path(args[0]) if args else DEFAULT_OUT
    result = convert(communes, decoupage)
    out.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    classes = [0] * 5
    for _, _, _, pop, nature in result["data"]:
        if nature == 2:
            pop = 0
        classes[0 if pop > 500_000 else 1 if pop >= 100_000 else 2 if pop >= 25_000 else 3 if pop >= 5_000 else 4] += 1
    print(f"{len(result['data'])} communes écrites dans {out}")
    print("Rangs 1 à 5 :", ", ".join(str(n) for n in classes))


if __name__ == "__main__":
    main(sys.argv[1:])
