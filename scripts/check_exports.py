#!/usr/bin/env python3
"""
Contrôle des exports de référence (fichiers de `scripts/reference-exports.ts`) avec des outils
étrangers au site : pypdfium2 (moteur PDF de Chrome) pour le PDF, rasterio (GDAL) pour le GeoTIFF.

- alertes affichées par le site à la fin de l'export ;
- PDF : une page au format de la feuille, numéro, noms de villes, nombre de mots, sources datées ;
- GeoTIFF : échelle exacte au 1:50 000 et coins de la feuille à leur place (DPS DTM50 § 3.14.2) ;
- contenu : encre de chaque famille de couleurs (eau, végétation, brun, noir) dans chaque case de la
  carte, comparée à celle de la référence. Une couche ou une zone absente se voit ainsi même
  quand l'export se termine sans alerte.

Les valeurs attendues sont dans `tests/reference/exports.json`. Après un changement voulu de la
carte ou des données, `--update` les remplace : à relire avant de les valider.

Usage : python3 scripts/check_exports.py DOSSIER [--update] [feuille…]
Paquets : voir `scripts/check_exports.requirements.txt`.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

REFERENCE = Path(__file__).resolve().parent.parent / "tests/reference/exports.json"

SCALE = 50_000
# Feuille bilingue (AC DTM50 annexe B.2).
PAGE_MM = (570, 780)
GRID = 6
FAMILIES = ("eau", "végétation", "brun", "noir")
# Sources toujours citées et datées dans la marge ; une source non dessinée n'y est plus.
SOURCES = ("Plan IGN", "BD TOPO", "RPG", "BD HAIE", "épaves", "réseau HTA", "prix des carburants")

# Écarts admis avec la référence. Deux exports de la même feuille diffèrent de quelques noms, et les
# données évoluent un peu à chaque mise à jour.
PDF_TOLERANCE = 0.1
SHEET_TOLERANCE = 0.1
CELL_TOLERANCE = 0.25
# Quantité d'encre sous laquelle un écart relatif ne veut rien dire.
MIN_SHARE = 0.002
# Un pixel d'arrondi en dimensions.
SCALE_TOLERANCE = 0.0005
# Le bord sud est un parallèle, donc un arc : il déborde de 0,3 mm la ligne de ses coins.
POSITION_TOLERANCE_MM = 0.5


def measure_pdf(path: Path) -> dict:
    import pypdfium2

    pdf = pypdfium2.PdfDocument(path)
    page = pdf[0]
    text = page.get_textpage().get_text_range()
    # Rendu réel de la page : un flux abîmé s'ouvre, mais ne se dessine pas.
    image = page.render(scale=20 / 72).to_numpy()
    return {
        "pages": len(pdf),
        "size_mm": [round(x / 72 * 25.4, 1) for x in page.get_size()],
        "words": len(text.split()),
        "text": re.sub(r"\s+", " ", text),
        "ink": round(float((image[..., :3].min(axis=2) < 250).mean()), 3),
    }


def shares(rgb) -> list[dict]:
    """Encre moyenne (0 à 1) de chaque famille de couleurs dans les `GRID` × `GRID` cases.

    Moyenne d'intensités et non compte de pixels au-dessus d'un seuil : le lissage des traits fins,
    qui change avec la version de Chromium, étale l'encre sans en changer la quantité.
    """
    import numpy as np

    out = []
    for rows in np.array_split(rgb, GRID, axis=1):
        for cell in np.array_split(rows, GRID, axis=2):
            r, g, b = cell.astype(np.int16)
            inks = (
                np.minimum(g, b) - r,
                g - np.maximum(r, b),
                np.where(r >= g, r - b, 0),
                255 - np.maximum(np.maximum(r, g), b),
            )
            out.append({k: round(float(ink.clip(0).mean()) / 255, 5) for k, ink in zip(FAMILIES, inks)})
    return out


def measure_tif(path: Path, box: tuple[float, float, float, float]) -> dict:
    import numpy as np
    import rasterio
    from rasterio.warp import transform

    west, south, east, north = box
    with rasterio.open(path) as tif:
        colors = tif.colormap(1)
        palette = np.array([colors[i][:3] for i in range(256)], dtype=np.uint8)
        rgb = palette[tif.read(1)].transpose(2, 0, 1)
        dpi = float(tif.tags()["TIFFTAG_XRESOLUTION"])
        xs, ys = transform("EPSG:4326", tif.crs, [west, east, east, west], [south, south, north, north])
        return {
            # Pixel au sol / pixel sur le papier.
            "scales": [res / (25.4 / dpi / 1000) for res in tif.res],
            "offsets_mm": frame_offsets_mm(tuple(tif.bounds), list(zip(xs, ys))),
            "cells": shares(rgb),
        }


def frame_offsets_mm(bounds: tuple[float, ...], corners: list[tuple[float, float]]) -> list[float]:
    """Écart (mm papier) entre chaque bord du GeoTIFF et le bord de la feuille (coins projetés)."""
    xs, ys = [c[0] for c in corners], [c[1] for c in corners]
    edges = (min(xs), min(ys), max(xs), max(ys))
    return [round((a - b) / SCALE * 1000, 2) for a, b in zip(bounds, edges)]


def compare_shares(cells: list[dict], reference: list[dict]) -> list[str]:
    """Écarts anormaux sur la feuille entière, puis case par case."""
    out = []
    for family in FAMILIES:
        now = sum(c[family] for c in cells) / len(cells)
        before = sum(c[family] for c in reference) / len(reference)
        if abs(now - before) > max(before, MIN_SHARE) * SHEET_TOLERANCE:
            out.append(f"{family} : encre {now:.2%} au lieu de {before:.2%}")
        far = [
            f"{chr(65 + i // GRID)}{i % GRID + 1}"
            for i, (c, r) in enumerate(zip(cells, reference))
            if abs(c[family] - r[family]) > max(r[family], MIN_SHARE) * CELL_TOLERANCE
        ]
        if far:
            out.append(f"{family} : écart de plus de {CELL_TOLERANCE:.0%} dans {len(far)} case(s) sur {len(cells)} ({', '.join(far)})")
    return out


def sheet_box(number: str) -> tuple[float, float, float, float]:
    """Ouest, sud, est, nord d'une feuille au 1:50 000 entre 44° et 50° N, série de France
    métropolitaine (feuille 1010 à 6° O, 41° N). Calcul refait ici d'après la DPS § 3.14.2."""
    column, row, quarter = int(number[:2]) - 10, int(number[2:4]) - 10, int(number[5])
    width = 20 / 60
    west = -6 + column * 2 * width + (width if quarter in (1, 2) else 0)
    south = 41 + row * 0.5 + (0.25 if quarter in (1, 4) else 0)
    return west, south, west + width, south + 0.25


def problems(pdf: dict, tif: dict, expected: dict, number: str) -> list[str]:
    """Écarts entre les mesures d'une feuille et ce qui est attendu."""
    out = []
    if pdf["pages"] != 1 or any(abs(a - b) > 0.1 for a, b in zip(pdf["size_mm"], PAGE_MM)):
        out.append(f"PDF : {pdf['pages']} page(s) de {pdf['size_mm']} mm au lieu d'une de {list(PAGE_MM)} mm")
    for text in (number, "1:50,000", *expected["names"]):
        if text not in pdf["text"]:
            out.append(f"PDF : « {text} » absent")
    for source in SOURCES:
        if not re.search(rf"{source}[^;]*?, \d\d/20\d\d", pdf["text"]):
            out.append(f"PDF : source « {source} » absente de la marge ou sans date")
    for key, label in (("words", "mots"), ("ink", "surface imprimée")):
        if abs(pdf[key] - expected[key]) > expected[key] * PDF_TOLERANCE:
            out.append(f"PDF : {label}, {pdf[key]} au lieu de {expected[key]}")
    if any(abs(s / SCALE - 1) > SCALE_TOLERANCE for s in tif["scales"]):
        out.append(f"GeoTIFF : échelle 1:{tif['scales'][0]:.0f} × 1:{tif['scales'][1]:.0f} au lieu de 1:{SCALE}")
    if any(abs(o) > POSITION_TOLERANCE_MM for o in tif["offsets_mm"]):
        out.append(f"GeoTIFF : bords décalés de {tif['offsets_mm']} mm (ouest, sud, est, nord)")
    return out + [f"GeoTIFF : {p}" for p in compare_shares(tif["cells"], expected["cells"])]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("dir", type=Path)
    parser.add_argument("sheets", nargs="*")
    parser.add_argument("--update", action="store_true", help="remplacer les valeurs attendues")
    args = parser.parse_args()

    reference = json.loads(REFERENCE.read_text())
    report = json.loads((args.dir / "report.json").read_text())
    failed = False
    for number, expected in reference["sheets"].items():
        if args.sheets and number not in args.sheets:
            continue
        found = list(report.get(number, {"warnings": ["feuille non exportée"]})["warnings"])
        paths = args.dir / f"{number}.pdf", args.dir / f"{number}.tif"
        if all(p.is_file() for p in paths):
            pdf, tif = measure_pdf(paths[0]), measure_tif(paths[1], sheet_box(number))
            if args.update:
                expected |= {"words": pdf["words"], "ink": pdf["ink"], "cells": tif["cells"]}
            found += problems(pdf, tif, expected, number)
            total = {k: sum(c[k] for c in tif["cells"]) / len(tif["cells"]) for k in FAMILIES}
            print(f"{number} : {pdf['words']} mots, encre", ", ".join(f"{k} {v:.2%}" for k, v in total.items()))
        for problem in found:
            print(f"::error::{number} : {problem}")
        failed = failed or bool(found)
        if not found:
            print(f"{number} : conforme à la référence")
    if args.update and not failed:
        # Une case par ligne : la relecture montre où la carte a changé.
        text = json.dumps(reference, ensure_ascii=False, indent=2)
        REFERENCE.write_text(re.sub(r"\{\s*(\"eau\"[^}]*?)\s*\}", lambda m: "{" + re.sub(r"\s+", " ", m[1]) + "}", text) + "\n")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
