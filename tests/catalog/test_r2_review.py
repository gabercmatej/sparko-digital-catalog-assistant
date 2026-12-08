"""R2 review queue (1.4.0): specific reasons per tile, the rejected sheet (H5: nothing
dropped silently) and reviewer decisions that follow their tile across re-runs (M1)."""
import csv
import json
import os
import shutil
import sys
import tempfile
import unittest

import pymupdf

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import synth  # noqa: E402
from test_pipeline import cli, jl  # noqa: E402
from scripts.catalog.extract import review  # noqa: E402

SHA = "a" * 64


def rb(path):
    with open(path, "rb") as f:
        return f.read()


def rec(gid, state="needs_review", reason="name_missing", bbox=(10, 10, 100, 100), page=0, kind="priced_offer",
        checks=None, flags=None, fields=None, **extra):
    r = {"source": {"pdfSha256": SHA, "groupId": gid, "pdfPageIndex": page, "groupBbox": list(bbox)},
         "kind": kind, "state": state, "stateReason": reason, "checks": checks or [], "flags": flags or [],
         "fields": fields or {}, "review": {"by": None, "at": None, "note": None}}
    r.update(extra)
    return r


def ov(gid, field="state", value="rejected", at="2026-12-01T10:00:00+00:00", anchor=None):
    o = {"pdfSha256": SHA, "groupId": gid, "field": field, "value": value, "by": "t", "at": at, "note": None}
    if anchor is not None:
        o["anchor"] = anchor
    return o


class ReasonsTest(unittest.TestCase):
    def test_reasons_list_every_failed_check_and_extra_flags(self):
        r = rec("p000-g01", checks=[{"rule": "name_present", "pass": False, "detail": "no name"},
                                    {"rule": "price_present", "pass": True, "detail": ""}],
                flags=["quantity_condition:2 za", "name_present:no name"])
        rs = review.review_reasons(r)
        self.assertEqual(rs, ["name_present: no name", "quantity_condition: 2 za"])

    def test_reasons_never_empty_for_unverified(self):
        self.assertEqual(review.review_reasons(rec("p000-g01", reason="loyalty_unclear")), ["loyalty_unclear"])
        self.assertEqual(review.review_reasons(rec("p000-g01", state="verified", reason=None)), [])


class RejectedSheetTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write(self, records, run=None):
        with open(os.path.join(self.tmp, "records.jsonl"), "w", encoding="utf-8") as f:
            for r in records:
                f.write(json.dumps(r) + "\n")
        if run is not None:
            with open(os.path.join(self.tmp, "run.json"), "w", encoding="utf-8") as f:
                json.dump(run, f)

    def test_every_rejected_record_and_stray_token_listed(self):
        self._write([
            rec("p000-g01", state="rejected", reason="non_offer", kind="non_offer", groupText=["Dobro je vedeti"]),
            rec("p000-g02", state="rejected", reason="non_offer", kind="non_offer", groupText=["Cena 3,49 €"]),
            rec("p001-g03", state="rejected", reason="duplicate",
                checks=[{"rule": "not_duplicate", "pass": False, "detail": "p000-g05"}]),
            rec("p001-g04", state="verified", reason=None),
            rec("p001-g05", state="needs_review"),
        ], run={"reconciliation": {"perPage": {"1": {"unaccounted": [{"text": "2,99", "bbox": [1, 2, 3, 4]}]},
                                               "0": {"unaccounted": []}}}})
        path = os.path.join(self.tmp, "review-rejected.csv")
        n = review.export_rejected_csv(self.tmp, path)
        with open(path, encoding="utf-8-sig", newline="") as f:
            rows = list(csv.DictReader(f))
        self.assertEqual(n, 4)
        self.assertEqual(list(rows[0].keys()), review.CSV_COLUMNS)
        # the price-like rejected text first, then the others, then the unattached token
        self.assertEqual([r["groupId"] for r in rows], ["p000-g02", "p000-g01", "p001-g03", ""])
        self.assertIn("price-like", rows[0]["question"])
        self.assertIn("Cena 3,49", rows[0]["question"])
        self.assertIn("p000-g05", rows[2]["question"])
        self.assertEqual(rows[3]["kind"], "unattached_price_text")
        self.assertIn("2,99", rows[3]["question"])

    def test_decision_on_unattached_row_is_refused(self):
        path = os.path.join(self.tmp, "x.csv")
        with open(path, "w", encoding="utf-8-sig", newline="") as f:
            w = csv.writer(f)
            w.writerow(review.CSV_COLUMNS)
            row = {c: "" for c in review.CSV_COLUMNS}
            row.update(pdfSha256=SHA, kind="unattached_price_text", decision="verified")
            w.writerow([row[c] for c in review.CSV_COLUMNS])
        with self.assertRaisesRegex(ValueError, "no groupId"):
            review.csv_to_overrides(path, "t")


class ResolveTest(unittest.TestCase):
    A = {"pdfPageIndex": 0, "groupBbox": [10, 10, 100, 100]}

    def test_same_tile_applies(self):
        per, rep = review.resolve_overrides([rec("p000-g01")], [ov("p000-g01", anchor=self.A)])
        self.assertEqual(list(per), ["p000-g01"])
        self.assertEqual((rep["applied"], rep["relocated"], rep["orphaned"]), (1, [], []))

    def test_renumbered_tile_relocates_by_box(self):
        recs = [rec("p000-g01", bbox=(200, 200, 300, 300)), rec("p000-g02", bbox=(11, 10, 100, 101))]
        per, rep = review.resolve_overrides(recs, [ov("p000-g01", anchor=self.A)])
        self.assertEqual(list(per), ["p000-g02"])
        self.assertEqual(rep["relocated"], [{"line": 1, "from": "p000-g01", "to": "p000-g02", "field": "state"}])

    def test_gone_tile_is_orphaned_not_misapplied(self):
        recs = [rec("p000-g01", bbox=(200, 200, 300, 300))]
        per, rep = review.resolve_overrides(recs, [ov("p000-g01", anchor=self.A)])
        self.assertEqual(per, {})
        self.assertEqual(len(rep["orphaned"]), 1)
        self.assertIn("overlaps", rep["orphaned"][0]["reason"])

    def test_other_page_or_pdf_never_matches(self):
        recs = [rec("p001-g01", page=1)]
        per, rep = review.resolve_overrides(recs, [ov("p000-g01", anchor=self.A)])
        self.assertEqual((per, len(rep["orphaned"])), ({}, 1))

    def test_ambiguous_anchor_is_orphaned(self):
        recs = [rec("p000-g05", bbox=(10, 10, 100, 100)), rec("p000-g06", bbox=(10, 10, 100, 100))]
        per, rep = review.resolve_overrides(recs, [ov("p000-g01", anchor=self.A)])
        self.assertEqual(per, {})
        self.assertIn("several", rep["orphaned"][0]["reason"])

    def test_legacy_line_without_anchor_applies_by_group_id(self):
        per, rep = review.resolve_overrides([rec("p000-g01")], [ov("p000-g01"), ov("p000-g09")])
        self.assertEqual(list(per), ["p000-g01"])
        self.assertEqual((rep["unanchored"], len(rep["orphaned"])), (1, 1))

    def test_conflict_after_relocation_latest_wins_and_is_reported(self):
        recs = [rec("p000-g02", bbox=(10, 10, 100, 100))]
        lines = [ov("p000-g01", value="verified", at="2026-12-01T10:00:00+00:00", anchor=self.A),
                 ov("p000-g02", value="rejected", at="2026-12-02T10:00:00+00:00", anchor=self.A)]
        per, rep = review.resolve_overrides(recs, lines)
        self.assertEqual([o["value"] for o in per["p000-g02"]], ["rejected"])
        self.assertEqual([o["line"] for o in rep["orphaned"]], [1])
        self.assertIn("superseded", rep["orphaned"][0]["reason"])

    def test_invalid_line_reported(self):
        per, rep = review.resolve_overrides([rec("p000-g01")], [ov("p000-g01", value="maybe")])
        self.assertEqual((per, len(rep["invalid"])), ({}, 1))


class EndToEndTest(unittest.TestCase):
    """Run, decide, re-run: the decision is anchored, follows a renumbered tile, and a
    decision whose tile is gone is reported in run.json, never silently dropped."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.pdf = os.path.join(cls.tmp, "c.pdf")
        d = pymupdf.open()
        pg = synth._new_page(d)
        pg.insert_text((40, 30), synth.VALIDITY, fontname="helv", fontsize=7)
        synth.footer(pg)
        synth.marked_tile(pg)
        d.save(cls.pdf)
        d.close()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_anchor_relocation_orphans_and_queue_reasons(self):
        out = os.path.join(self.tmp, "out")
        p = cli(self.pdf, "--out", out, "--catalog-id", "r2")
        self.assertEqual(p.returncode, 0, p.stderr)
        recs = jl(os.path.join(out, "records.jsonl"))
        tgt = next(r for r in recs if r["state"] == "verified")
        gid = tgt["source"]["groupId"]
        for q in jl(os.path.join(out, "review", "queue.jsonl")):
            self.assertTrue(q["reviewReasons"], q["source"]["groupId"])
        dec = os.path.join(self.tmp, "dec.jsonl")
        with open(dec, "w", encoding="utf-8") as f:
            f.write(json.dumps({"pdfSha256": tgt["source"]["pdfSha256"], "groupId": gid, "field": "brand",
                                "value": "Testna"}) + "\n")
        p = cli("review", out, "--apply", dec, "--by", "t", "--at", "2026-12-01T10:00:00+00:00")
        self.assertEqual(p.returncode, 0, p.stderr)
        ovs = jl(os.path.join(out, "overrides.jsonl"))
        self.assertEqual(ovs[0]["anchor"]["groupBbox"], [round(v, 1) for v in tgt["source"]["groupBbox"]])
        # simulate a re-run that numbers tiles differently, plus a decision whose tile is gone
        gone = dict(ovs[0], groupId="p000-g77", field="name", value="X",
                    anchor={"pdfPageIndex": 0, "groupBbox": [500, 700, 520, 720]})
        ovs[0]["groupId"] = "p000-g99"
        with open(os.path.join(out, "overrides.jsonl"), "w", encoding="utf-8") as f:
            for o in (ovs[0], gone):
                f.write(json.dumps(o) + "\n")
        before = rb(os.path.join(out, "overrides.jsonl"))
        p = cli(self.pdf, "--out", out, "--catalog-id", "r2")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(rb(os.path.join(out, "overrides.jsonl")), before)  # never rewritten
        run = json.loads(rb(os.path.join(out, "run.json")).decode("utf-8"))
        self.assertEqual(run["overridesApplied"], 1)
        self.assertEqual(run["overrides"]["relocated"][0]["to"], gid)
        self.assertEqual(len(run["overrides"]["orphaned"]), 1)
        r2 = next(r for r in jl(os.path.join(out, "records.jsonl")) if r["source"]["groupId"] == gid)
        self.assertEqual(r2["fields"]["brand"]["value"], "Testna")
        self.assertEqual(r2["state"], "verified")


if __name__ == "__main__":
    unittest.main()
