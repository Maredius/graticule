#!/usr/bin/env python3
"""Convertit le fichier des obstacles du SIA (AIP France, ENR 5.4) en JSON pour le simili DTM50.

Usage :
    python3 scripts/sia-obstacles.py ObstaclesDataZone1MFRANCE_AAAAMMJJ.xlsx [sortie.json]
    python3 scripts/sia-obstacles.py --fetch [sortie.json]

`--fetch` télécharge le fichier du cycle AIRAC en vigueur (à défaut, celui du cycle précédent)
depuis le site du SIA ; c'est ce que fait la mise en ligne automatique (GitHub Actions).

Le fichier xlsx est publié à chaque cycle AIRAC (28 jours) par le Service de l'Information
Aéronautique ; il se télécharge depuis la page ENR 5.4 de l'eAIP France
(https://www.sia.aviation-civile.gouv.fr/media/dvd/eAIP_<JJ>_<MOIS>_<AAAA>/FRANCE/...).

Sortie (par défaut public/dtm50/obstacles-sia.json) :
    {"cycle": "AAAA-MM-JJ", "fields": [...], "data": [[id, lon, lat, hgt_m, zvh_m, nature, balisé]]}

Les colonnes sont reconnues d'après leur intitulé (identifiant, latitude, longitude, hauteur,
altitude du sommet, nature, balisage) ; les coordonnées en degrés-minutes-secondes et les
hauteurs en pieds sont converties.
"""

import datetime
import json
import re
import sys
import tempfile
import unicodedata
import urllib.request
from pathlib import Path

import openpyxl

FT = 0.3048

# Natures du fichier du SIA (colonne TYPE) ramenées aux familles écrites sur la carte.
KINDS = [
    ("eolienne", ("eolien", "aerogenerateur")),
    ("pylone", ("pylone",)),
    ("mat", ("mat",)),
    ("antenne", ("antenne",)),
    ("chateau_eau", ("chateau d'eau", "chateau d eau")),
    ("cheminee", ("cheminee",)),
    ("torchere", ("torchere",)),
    ("phare", ("phare",)),
    ("eglise", ("eglise", "clocher")),
    ("grue", ("grue",)),
    ("silo", ("silo",)),
    ("centrale", ("centrale",)),
    ("pile_pont", ("pile de pont",)),
    ("cable", ("cable",)),
    ("terril", ("terril",)),
    ("tour", ("tour",)),
    ("batiment", ("batiment", "immeuble")),
]


def norm(value) -> str:
    text = unicodedata.normalize("NFKD", str(value or "")).encode("ascii", "ignore").decode()
    return re.sub(r"\s+", " ", text).strip().lower()


def find_header(rows):
    for i, row in enumerate(rows[:30]):
        cells = [norm(c) for c in row]
        if any("lat" in c for c in cells) and any("long" in c for c in cells):
            return i
    raise SystemExit("Ligne d'en-tête introuvable (colonnes latitude / longitude).")


def pick(header, *needles, exclude=()):
    for j, name in enumerate(header):
        if any(n in name for n in needles) and not any(x in name for x in exclude):
            return j
    return None


def parse_coord(value, positive: str, negative: str):
    """Degrés décimaux, ou DMS (« 47°08'38.5"N », « 470838N », « 0021255E »…)."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    # Séparateurs (°, ', ", espaces) remplacés par des espaces avant tout.
    text = re.sub(r"[^0-9A-Za-z.,+-]", " ", str(value)).upper().replace(",", ".")
    sign = -1 if negative in text or text.startswith("-") else 1
    parts = re.findall(r"\d+(?:\.\d+)?", text)
    if not parts:
        return None
    if len(parts) >= 3:
        d, m, s = (float(p) for p in parts[:3])
    elif len(parts) == 1 and re.fullmatch(r"\d{6,7}(\.\d+)?", parts[0]):
        raw = parts[0]
        whole, _, frac = raw.partition(".")
        deg_len = len(whole) - 4
        d = float(whole[:deg_len])
        m = float(whole[deg_len : deg_len + 2])
        s = float(whole[deg_len + 2 :] + ("." + frac if frac else ""))
    else:
        try:
            return sign * float(parts[0] + ("." + parts[1] if len(parts) == 2 else ""))
        except ValueError:
            return None
    return sign * (d + m / 60 + s / 3600)


def parse_length(value, header_unit_ft: bool):
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        return float(value) * (FT if header_unit_ft else 1)
    text = norm(value)
    match = re.search(r"-?\d+(?:[.,]\d+)?", text)
    if not match:
        return None
    number = float(match.group(0).replace(",", "."))
    feet = "ft" in text or "pied" in text or (header_unit_ft and " m" not in text)
    return number * (FT if feet else 1)


def kind_of(nature: str, ident: str) -> str:
    text = norm(nature)
    for kind, needles in KINDS:
        if any(n in text for n in needles):
            return kind
    if ident.upper().startswith("E"):
        return "eolienne"
    return "autre"


# Un cycle AIRAC dure 28 jours ; le 26 novembre 2026 en commence un.
AIRAC_REFERENCE = datetime.date(2026, 11, 26)
MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]


def airac_cycles(today: datetime.date):
    """Cycle en vigueur puis cycle précédent."""
    current = AIRAC_REFERENCE + datetime.timedelta(days=28 * ((today - AIRAC_REFERENCE).days // 28))
    return [current, current - datetime.timedelta(days=28)]


def fetch(directory: Path) -> Path:
    for cycle in airac_cycles(datetime.date.today()):
        folder = f"eAIP_{cycle.day:02d}_{MONTHS[cycle.month - 1]}_{cycle.year}"
        name = f"ObstaclesDataZone1MFRANCE_{cycle:%Y%m%d}.xlsx"
        url = f"https://www.sia.aviation-civile.gouv.fr/media/dvd/{folder}/FRANCE/{name}"
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "Graticule"}), timeout=60) as res:
                target = directory / name
                target.write_bytes(res.read())
                print(f"Téléchargé : {url}", file=sys.stderr)
                return target
        except Exception as err:  # noqa: BLE001
            print(f"Indisponible : {url} ({err})", file=sys.stderr)
    raise SystemExit("Aucun fichier d'obstacles du SIA téléchargeable.")


def main():
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    if sys.argv[1] == "--fetch":
        src = fetch(Path(tempfile.mkdtemp()))
    else:
        src = Path(sys.argv[1])
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parent.parent / "public/dtm50/obstacles-sia.json"
    date = re.search(r"(20\d{2})(\d{2})(\d{2})", src.name)
    cycle = f"{date.group(1)}-{date.group(2)}-{date.group(3)}" if date else ""

    wb = openpyxl.load_workbook(src, read_only=True, data_only=True)
    best = None
    for ws in wb.worksheets:
        rows = [list(r) for r in ws.iter_rows(values_only=True)]
        try:
            h = find_header(rows)
        except SystemExit:
            continue
        if best is None or ws.title.lower().startswith("data") or (not best[0].lower().startswith("data") and len(rows) > len(best[1])):
            best = (ws.title, rows, h)
    if best is None:
        raise SystemExit("Aucun onglet avec des colonnes latitude / longitude.")
    title, rows, h = best
    header = [norm(c) for c in rows[h]]
    col = {
        "id": pick(header, "ident", "numero", "n°", "reference", "ref"),
        # Coordonnées décimales de préférence aux sexagésimales.
        "lat": pick(header, "latitude decimale") if pick(header, "latitude decimale") is not None else pick(header, "lat"),
        "lon": pick(header, "longitude decimale") if pick(header, "longitude decimale") is not None else pick(header, "long"),
        "unit": pick(header, "unite", "unit"),
        "hgt": pick(header, "hauteur", "height", "hgt", exclude=("altitude",)),
        "zvh": pick(header, "altitude", "alt", "sommet", "elevation", "amsl"),
        "nature": pick(header, "nature", "type", "designation"),
        "lit": pick(header, "balisage", "light", "eclairage"),
    }
    print(f"Onglet « {title} », en-tête ligne {h + 1} :", file=sys.stderr)
    for key, j in col.items():
        print(f"  {key:7s} -> {rows[h][j] if j is not None else '(absente)'}", file=sys.stderr)
    if col["lat"] is None or col["lon"] is None or (col["hgt"] is None and col["zvh"] is None):
        raise SystemExit("Colonnes indispensables manquantes.")
    hgt_ft = col["hgt"] is not None and ("ft" in header[col["hgt"]] or "pied" in header[col["hgt"]])
    zvh_ft = col["zvh"] is not None and ("ft" in header[col["zvh"]] or "pied" in header[col["zvh"]])

    data = []
    skipped = 0
    for i, row in enumerate(rows[h + 1 :]):
        get = lambda k: row[col[k]] if col[k] is not None and col[k] < len(row) else None  # noqa: E731
        lat = parse_coord(get("lat"), "N", "S")
        lon = parse_coord(get("lon"), "E", "W")
        row_ft = norm(get("unit")) in ("ft", "feet", "pieds") if col["unit"] is not None else None
        hgt = parse_length(get("hgt"), hgt_ft if row_ft is None else row_ft)
        zvh = parse_length(get("zvh"), zvh_ft if row_ft is None else row_ft)
        if lat is None or lon is None or not (-90 <= lat <= 90 and -180 <= lon <= 180) or (hgt is None and zvh is None):
            skipped += 1
            continue
        ident = str(get("id") or f"L{i + 1}").strip()
        lit_text = norm(get("lit"))
        lit = 1 if lit_text and not lit_text.startswith(("non", "no ", "sans")) and lit_text not in ("nil", "0", "-") else 0
        data.append([
            ident,
            round(lon, 5),
            round(lat, 5),
            round(hgt or 0),
            round(zvh or 0),
            kind_of(str(get("nature") or ""), ident),
            lit,
        ])
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(
        json.dumps(
            {"cycle": cycle, "fields": ["id", "lon", "lat", "hgt", "zvh", "kind", "lit"], "data": data},
            ensure_ascii=False,
            separators=(",", ":"),
        ),
        encoding="utf-8",
    )
    kinds = {}
    for d in data:
        kinds[d[5]] = kinds.get(d[5], 0) + 1
    print(f"{len(data)} obstacles écrits dans {out} ({skipped} lignes ignorées) ; natures : {kinds}", file=sys.stderr)


if __name__ == "__main__":
    main()
