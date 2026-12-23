"""Mise à jour planifiée des tuiles : `python3 -m unittest discover -s tests -p '*_test.py'`."""

import contextlib
import datetime
import gzip
import importlib.util
import io
import json
import re
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import tiles_refresh as tr  # noqa: E402
from tileset_dates import description  # noqa: E402

spec = importlib.util.spec_from_file_location("agri_tiles", ROOT / "scripts/agri-tiles.py")
agri = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agri)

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
        for name in ("plan-ign", "plan-ign-bati", "bdtopo", "maritime", "hta"):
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
        # Même âge que le Plan IGN, dont il est tiré : le site ne lit que la date de ce dernier.
        max_age["plan-ign-bati"] = max_age["plan-ign"]
        self.assertEqual(max_age.keys(), tr.REFRESH_DAYS.keys())
        for name, days in tr.REFRESH_DAYS.items():
            # Quatre semaines de marge : un échec est repris la semaine suivante.
            self.assertLessEqual(days + 28, max_age[name], name)


def rpg_entry(zone, date):
    return f"RPG_4-0__GPKG_LAMB93_{zone}_{date}"


class MixedEditions(unittest.TestCase):
    """Régions du RPG à des éditions différentes : la date du fichier est celle de la plus en retard."""

    LATE = [rpg_entry("R75", "2026-01-01"), rpg_entry("R84", "2026-01-01"), rpg_entry("R94", "2025-01-01")]
    COMPLETE = [*LATE[:2], rpg_entry("R94", "2026-01-01")]

    def build(self, entries, *options):
        """Date écrite par la fabrication, téléchargements et tippecanoe simulés."""
        written = {}

        def tile(name, inputs, out, tmp, source):
            written["source"] = source
            out.write_bytes(b"")

        with tempfile.TemporaryDirectory() as d, contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.object(sys, "argv", ["x", d, "--work-dir", f"{d}/w", "--only", "rpg", *options]))
            stack.enter_context(mock.patch.object(agri, "latest_entries", lambda _: entries))
            stack.enter_context(mock.patch.object(agri, "prepare_zone", lambda name, entry, work, out: out.touch()))
            stack.enter_context(mock.patch.object(agri, "tile", tile))
            stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            agri.main()
        return written["source"]

    def refresh(self, served, entries):
        desc = {"source": served, "generated": days_ago(7)}
        return due("rpg", desc, lambda name: agri.oldest_edition(name, entries))

    def test_file_dated_by_its_oldest_zone(self):
        self.assertEqual(self.build(self.LATE), "2025-01-01")
        self.assertEqual(self.build(self.COMPLETE), "2026-01-01")
        self.assertEqual(self.build(self.LATE, "--zones", "R75,R84"), "2026-01-01")

    def test_late_zone_is_picked_up_once(self):
        served = self.build(self.LATE)
        self.assertIsNone(self.refresh(served, self.LATE), "pas de fabrication en boucle")
        self.assertIn("2026-01-01 parue", self.refresh(served, self.COMPLETE))
        self.assertIsNone(self.refresh(self.build(self.COMPLETE), self.COMPLETE))


class Unreadable(unittest.TestCase):
    def due_sets(self, names, served):
        def read(name):
            if isinstance(served[name], Exception):
                raise served[name]
            return served[name]

        with contextlib.redirect_stderr(io.StringIO()):
            return tr.due_sets(names, TODAY, read, no_feed)

    def test_one_unreadable_file_does_not_stop_the_others(self):
        served = {"hta": tr.Unreadable("panne"), "bdtopo": None, "maritime": (1, {"generated": days_ago(1)})}
        self.assertEqual(self.due_sets(["hta", "bdtopo", "maritime"], served), (["bdtopo"], ["hta"]))

    def test_buildings_alone_are_enough(self):
        served = {"plan-ign": (1, {"generated": days_ago(1)}), "plan-ign-bati": None}
        self.assertEqual(self.due_sets(["plan-ign", "plan-ign-bati"], served), (["plan-ign-bati"], []))

    def run_main(self, *argv):
        out = io.StringIO()
        failing = mock.patch.object(tr, "read_range", side_effect=OSError("panne"))
        with failing, mock.patch.object(tr.time, "sleep"), mock.patch.object(sys, "argv", ["x", *argv]):
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                return tr.main(), out.getvalue()

    def test_exit_codes(self):
        code, out = self.run_main("due", "hta", "bdtopo")
        self.assertEqual((code, json.loads(out)), (tr.UNREADABLE_EXIT, []))
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "hta.pmtiles").write_bytes(pmtiles({"generated": days_ago(0)}))
            self.assertEqual(self.run_main("check", d)[0], 1, "pas de dépôt sans comparaison")


def pmtiles(desc):
    meta = gzip.compress(json.dumps({"description": json.dumps(desc)}).encode())
    header = bytearray(tr.HEADER_BYTES)
    header[:8] = b"PMTiles\x03"
    header[24:40] = struct.pack("<QQ", tr.HEADER_BYTES, len(meta))
    header[97] = 2
    return bytes(header) + meta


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
        raw = pmtiles(json.loads(description("2025-01-01", {"épave": 2})))
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "x.pmtiles"
            path.write_bytes(raw)
            size, desc = tr.read_file(path)
        self.assertEqual(size, len(raw))
        self.assertEqual((desc["source"], desc["counts"]), ("2025-01-01", {"épave": 2}))
        with self.assertRaises(ValueError):
            tr.parse_header(b"<html>" + bytes(200))


class Held(unittest.TestCase):
    def test_restored_file_is_skipped_and_reported(self):
        served = {"hta": (1, {"generated": "2000-01-01"}), "bdtopo": (1, {"generated": "2000-01-01"})}
        out, err = io.StringIO(), io.StringIO()
        argv = ["tiles_refresh.py", "due", "--held", "bdtopo", "hta", "bdtopo"]
        with mock.patch.object(sys, "argv", argv), mock.patch.object(tr.due_sets, "__defaults__", (served.get, no_feed)):
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = tr.main()
        self.assertEqual((json.loads(out.getvalue()), code), (["hta"], tr.UNREADABLE_EXIT))
        self.assertIn("bdtopo : ancienne version", err.getvalue())


if __name__ == "__main__":
    unittest.main()
