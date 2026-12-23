"""Mise à jour planifiée des tuiles : `python3 -m unittest discover -s tests -p '*_test.py'`."""

import contextlib
import datetime
import gzip
import io
import json
import re
import struct
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import tiles_refresh as tr  # noqa: E402
from tileset_dates import description  # noqa: E402

TODAY = datetime.date(2027, 9, 26)


def no_feed(name):
    raise AssertionError(f"éditions de {name} lues sans raison")


def due(name, desc, edition=no_feed):
    with contextlib.redirect_stderr(io.StringIO()):
        return tr.due_reason(name, desc, TODAY, edition)


def days_ago(n):
    return (TODAY - datetime.timedelta(days=n)).isoformat()


class Due(unittest.TestCase):
    def test_continuous_sources_by_age(self):
        for name in ("plan-ign", "bdtopo", "maritime", "hta"):
            limit = tr.REFRESH_DAYS[name]
            self.assertIsNone(due(name, {"generated": days_ago(limit - 1)}))
            self.assertIn(f"{limit} jours", due(name, {"generated": days_ago(limit)}))

    def test_missing_or_undated_file(self):
        self.assertIn("absent", due("rpg", None))
        self.assertIn("sans date", due("rpg", {}))
        self.assertIn("sans date", due("bdtopo", {"generated": "hier"}))
        self.assertIn("inconnue", due("rpg", {"generated": days_ago(1)}))

    def test_new_edition(self):
        served = {"source": "2025-01-01", "generated": days_ago(200)}
        self.assertIsNone(due("rpg", served, lambda _: "2025-01-01"))
        self.assertIn("2026-01-01 parue", due("rpg", served, lambda _: "2026-01-01"))
        self.assertIn("364 jours", due("rpg", {**served, "generated": days_ago(364)}))

    def test_unreadable_feed_does_not_stop_the_others(self):
        def broken(_):
            sys.exit("flux vide")

        self.assertIsNone(due("haies", {"source": "2024-03-15", "generated": days_ago(1)}, broken))

    def test_refreshed_before_the_export_warns(self):
        ts = (ROOT / "src/map/dtm50/data-sources.ts").read_text(encoding="utf-8")
        body = re.search(r"MAX_AGE_DAYS[^=]*= \{([^}]*)\}", ts).group(1)
        max_age = {k: int(v) for k, v in re.findall(r"'?([\w-]+)'?: (\d+)", body)}
        self.assertEqual(max_age.keys(), tr.REFRESH_DAYS.keys())
        for name, days in tr.REFRESH_DAYS.items():
            # Quatre semaines de marge : un échec est repris la semaine suivante.
            self.assertLessEqual(days + 28, max_age[name], name)


class Check(unittest.TestCase):
    def test_size(self):
        self.assertEqual(tr.problems(95, {}, 100, {}), [])
        self.assertEqual(len(tr.problems(80, {}, 100, {})), 1)

    def test_counts(self):
        served = {"counts": {"wreck": 390, "pile": 9, "station": 100}}
        self.assertEqual(tr.problems(1, {"counts": {"wreck": 380, "station": 60}}, 1, served), [])
        self.assertEqual(tr.problems(1, {"counts": {"wreck": 380}}, 1, served), ["station : 0 objets au lieu de 100"])
        self.assertEqual(tr.problems(1, {"counts": {"wreck": 1}}, 1, {}), [], "ancien fichier sans décompte")

    def test_reads_a_pmtiles_file(self):
        meta = gzip.compress(json.dumps({"description": description("2025-01-01", {"épave": 2})}).encode())
        header = bytearray(tr.HEADER_BYTES)
        header[:8] = b"PMTiles\x03"
        header[24:40] = struct.pack("<QQ", tr.HEADER_BYTES, len(meta))
        header[97] = 2
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "x.pmtiles"
            path.write_bytes(bytes(header) + meta)
            size, desc = tr.read_file(path)
        self.assertEqual(size, tr.HEADER_BYTES + len(meta))
        self.assertEqual((desc["source"], desc["counts"]), ("2025-01-01", {"épave": 2}))
        with self.assertRaises(ValueError):
            tr.parse_header(b"<html>" + bytes(200))


if __name__ == "__main__":
    unittest.main()
