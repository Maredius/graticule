#!/usr/bin/env python3
"""Population des communes (INSEE) pour le classement des noms de villes du simili DTM50.

Usage :
    python3 scripts/communes-population.py [sortie.json]
    python3 scripts/communes-population.py --from communes.json [sortie.json]

Le catalogue de représentation DTM50 (§ 3.6.1.1) classe les zones bâties en cinq rangs
d'importance d'après leur population. Les noms de lieux du Plan IGN n'ont pas de population :
ce fichier la donne, avec le centre de chaque commune pour lever les homonymies.

Source : API Découpage administratif (https://geo.api.gouv.fr), populations municipales de
l'INSEE. `--from` lit une réponse déjà téléchargée de cette API au lieu de l'interroger.

Sortie (par défaut public/dtm50/communes-population.json) :
    {"source": "...", "date": "AAAA-MM-JJ", "fields": [...], "data": [[nom, lon, lat, population]]}
"""

import datetime
import json
import sys
import urllib.request
from pathlib import Path

API_URL = "https://geo.api.gouv.fr/communes?fields=nom,code,population,centre&format=json"
DEFAULT_OUT = Path(__file__).resolve().parent.parent / "public" / "dtm50" / "communes-population.json"
# Garde-fou : une réponse tronquée ne doit pas remplacer le fichier.
MIN_COMMUNES = 30_000


def fetch() -> list:
    req = urllib.request.Request(API_URL, headers={"User-Agent": "graticule-communes/1.0"})
    with urllib.request.urlopen(req, timeout=120) as res:
        return json.load(res)


def convert(communes: list) -> dict:
    rows = []
    for c in communes:
        name = (c.get("nom") or "").strip()
        pop = c.get("population")
        centre = (c.get("centre") or {}).get("coordinates")
        if not name or not isinstance(pop, int) or not centre or len(centre) < 2:
            continue
        rows.append([name, round(float(centre[0]), 4), round(float(centre[1]), 4), pop])
    if len(rows) < MIN_COMMUNES:
        raise SystemExit(f"Seulement {len(rows)} communes avec population et centre : fichier non écrit.")
    rows.sort(key=lambda r: (r[0], r[1], r[2]))
    return {
        "source": "INSEE, populations municipales (geo.api.gouv.fr)",
        "date": datetime.date.today().isoformat(),
        "fields": ["nom", "lon", "lat", "population"],
        "data": rows,
    }


def main(argv: list) -> None:
    args = list(argv)
    source = None
    if args[:1] == ["--from"]:
        if len(args) < 2:
            raise SystemExit(__doc__)
        source = Path(args[1])
        args = args[2:]
    out = Path(args[0]) if args else DEFAULT_OUT
    communes = json.loads(source.read_text(encoding="utf-8")) if source else fetch()
    result = convert(communes)
    out.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    classes = [0] * 5
    for _, _, _, pop in result["data"]:
        classes[0 if pop > 500_000 else 1 if pop >= 100_000 else 2 if pop >= 25_000 else 3 if pop >= 5_000 else 4] += 1
    print(f"{len(result['data'])} communes écrites dans {out}")
    print("Rangs 1 à 5 :", ", ".join(str(n) for n in classes))


if __name__ == "__main__":
    main(sys.argv[1:])
