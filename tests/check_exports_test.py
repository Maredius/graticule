"""Contrôle des exports de référence : `python3 -m unittest discover -s tests -p '*_test.py'`."""

import copy
import json
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import check_exports as ce  # noqa: E402

SHEETS = json.loads(ce.REFERENCE.read_text())["sheets"]
NUMBER = "2221-3"
EXPECTED = SHEETS[NUMBER]
SOURCES = "Plan IGN, tuiles vectorielles, 12/2026 ; BD TOPO, 12/2026 ; RPG, ASP, 01/2025 ; BD HAIE, 03/2024) ; Shom (épaves, mouillages, balisage, 12/2026 ; x) ; Agence ORE (réseau HTA, 12/2025) ; ministère (prix des carburants : stations-service, 12/2026)"
PDF = {
    "pages": 1,
    "size_mm": [570.0, 780.0],
    "words": EXPECTED["words"],
    "ink": EXPECTED["ink"],
    "text": " ".join([NUMBER, "1:50,000", *EXPECTED["names"], SOURCES]),
}
TIF = {"scales": [49994.5, 49998.1], "offsets_mm": [0.02, -0.29, -0.02, 0.02], "cells": EXPECTED["cells"]}


class Problems(unittest.TestCase):
    def found(self, pdf={}, tif={}):
        return ce.problems({**PDF, **pdf}, {**TIF, **tif}, EXPECTED, NUMBER)

    def test_reference(self):
        self.assertEqual(self.found(), [])

    def test_pdf(self):
        self.assertIn("780", self.found(pdf={"size_mm": [570.0, 750.0]})[0])
        self.assertIn(EXPECTED["names"][0], self.found(pdf={"text": PDF["text"].replace(EXPECTED["names"][0], "")})[0])
        self.assertIn("mots", self.found(pdf={"words": PDF["words"] // 2})[0])
        # Source citée sans date : fichier de tuiles sans date, ou date perdue.
        self.assertIn("RPG", self.found(pdf={"text": PDF["text"].replace("RPG, ASP, 01/2025", "RPG, ASP")})[0])

    def test_geotiff(self):
        self.assertIn("échelle", self.found(tif={"scales": [50_070.0, 50_000.0]})[0])
        self.assertIn("décalés", self.found(tif={"offsets_mm": [2.0, -0.3, 2.0, 0.0]})[0])

    def test_missing_layer_or_zone(self):
        cells = copy.deepcopy(EXPECTED["cells"])
        for c in cells:
            c["végétation"] *= 0.7
        self.assertIn("végétation", self.found(tif={"cells": cells})[0])
        cells = copy.deepcopy(EXPECTED["cells"])
        cells[7] = dict.fromkeys(ce.FAMILIES, 0.0)
        self.assertTrue(all("(B2)" in p for p in self.found(tif={"cells": cells})))


class Sheets(unittest.TestCase):
    def test_boxes(self):
        for got, want in ((ce.sheet_box("2221-3"), (2, 46.5, 2 + 1 / 3, 46.75)), (ce.sheet_box("1625-1"), (-2 + 1 / 3, 48.75, -2 + 2 / 3, 49))):
            for a, b in zip(got, want):
                self.assertAlmostEqual(a, b)

    def test_reference_sheets(self):
        for number, sheet in SHEETS.items():
            west, south, east, north = ce.sheet_box(number)
            lon, lat = sheet["center"]
            self.assertAlmostEqual(lon, (west + east) / 2, 3)
            self.assertAlmostEqual(lat, (south + north) / 2, 3)
            self.assertEqual(len(sheet["cells"]), ce.GRID**2)

    def test_start_view(self):
        """`reference-exports.ts` cale la feuille en remplaçant la vue de départ du site."""
        source = re.sub(r"\s", "", (ROOT / "src/main.ts").read_text())
        self.assertEqual(source.count("center:fromLonLat([2.2137,46.6033]),zoom:6,"), 1)


if __name__ == "__main__":
    unittest.main()
