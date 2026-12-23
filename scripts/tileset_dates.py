"""Dates d'un fichier PMTiles, écrites dans le champ `description` de ses métadonnées.

Le site les lit (`src/map/dtm50/data-sources.ts`) pour dater les sources dans la marge de la
feuille et prévenir quand un fichier est trop ancien :

    {"source": "2025-01-01", "generated": "2026-12-23"}

- `source` : édition (millésime) des données, si elle est connue ;
- `generated` : jour de fabrication, qui est aussi celui de l'extraction pour les services
  en continu (Plan IGN, BD TOPO, Shom).
"""

import datetime
import json
import re


def description(source: str | None = None) -> str:
    out = {"generated": datetime.datetime.now(datetime.timezone.utc).date().isoformat()}
    if source and (m := re.match(r"\d{4}-\d{2}-\d{2}", source)):
        out = {"source": m.group(0), **out}
    return json.dumps(out)
