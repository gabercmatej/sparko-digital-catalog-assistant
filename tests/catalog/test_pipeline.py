"""End-to-end pipeline tests on a synthetic PDF (tests/catalog/synth.py).

Covers X4 (seeded defects never verified), X5 (evidence on verified fields),
X6 (typed promotions), X7 (byte-identical reruns, per-page resume), CLI exit
codes, the vision refusal gate and reviewer overrides surviving a rerun.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, HERE)
sys.path.insert(0, ROOT)

import synth  # noqa: E402
from scripts.catalog.extract import tokens, vision  # noqa: E402


def cli(*args, env=None):
    e = dict(os.environ, PYTHONIOENCODING="utf-8")
    e.pop("SPARKO_PAID_API", None)
    if env:
        e.update(env)
    return subprocess.run([sys.executable, "-m", "scripts.catalog.extract", *args, "--quiet"]
                          if args and args[0] != "review" else
                          [sys.executable, "-m", "scripts.catalog.extract", *args],
                          cwd=ROOT, env=e, capture_output=True, text=True, encoding="utf-8")


def jl(path):
    with open(path, encoding="utf-8") as f:
        return [json.loads(l) for l in f if l.strip()]


def sha(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def by_name(records):
    out = {}
    for r in records:
        n = r["fields"].get("name", {}).get("value")
        out.setdefault(n, []).append(r)
    return out


class PipelineTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.pdf = os.path.join(cls.tmp, "syn.pdf")
        synth.build(cls.pdf)
        cls.out = os.path.join(cls.tmp, "full")
        p = cli(cls.pdf, "--out", cls.out, "--catalog-id", "syn")
        assert p.returncode == 0, p.stderr
        cls.records = jl(os.path.join(cls.out, "records.jsonl"))
        cls.names = by_name(cls.records)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    # ---------------------------------------------------------------- X4
    def test_clean_page_verifies(self):
        for n in ("JABOLKA GALA", "MLEKO ALPSKO", "SIR GAUDA"):
            self.assertEqual(self.names[n][0]["state"], "verified", n)
        self.assertEqual(self.names["JABOLKA GALA"][0]["fields"]["regularPriceCents"]["value"], 199)
        self.assertEqual(self.names["SIR GAUDA"][0]["fields"]["loyaltyRequired"]["value"], "spar_plus")

    def test_seeded_defects_not_verified(self):
        kruh = self.names["KRUH BELI"][0]
        self.assertEqual(kruh["state"], "needs_review")
        self.assertEqual(kruh["stateReason"], "regular_not_above_price")
        kava = self.names["KAVA MLETA"][0]
        self.assertEqual(kava["state"], "needs_review")
        self.assertEqual(kava["stateReason"], "loyalty_unclear")
        self.assertIsNone(kava["fields"]["loyaltyRequired"]["value"])
        jog = self.names["JOGURT SADNI"][0]
        self.assertNotEqual(jog["state"], "verified")
        # lone prices (D2, and the second D3 price) have no name: never verified
        for r in self.names.get(None, []):
            if r["kind"] == "priced_offer":
                self.assertNotEqual(r["state"], "verified")
        prices = sorted(r["fields"]["priceCents"]["value"] for r in self.records if r["source"]["pdfPageIndex"] == 1)
        for p in (229, 59, 79):  # nothing printed is dropped
            self.assertIn(p, prices)

    # ---------------------------------------------------------------- X5
    def test_verified_fields_carry_evidence(self):
        n = 0
        for r in self.records:
            if r["state"] != "verified":
                continue
            for k, f in r["fields"].items():
                if f["value"] is None:
                    self.assertEqual(f["evidence"], [], k)
                    continue
                self.assertTrue(f["evidence"], f"{r['source']['groupId']} {k}")
                for e in f["evidence"]:
                    self.assertEqual(len(e["bbox"]), 4)
                    self.assertTrue(e["text"])
                    self.assertIn(e["method"], ("native_text", "derived", "reviewer"))
                n += 1
        self.assertGreater(n, 10)

    def test_page_size_shape(self):
        # L3 ingest contract (REQUESTS 2026-12-07): source.pageSize = {width, height} in PDF points
        for r in self.records:
            ps = r["source"]["pageSize"]
            self.assertEqual(sorted(ps), ["height", "width"])
            self.assertGreater(ps["width"], 0)
            self.assertGreater(ps["height"], 0)

    # ---------------------------------------------------------------- X6
    def test_typed_promotions(self):
        sadje = self.names["SADJE MIX"][0]
        self.assertEqual(sadje["kind"], "from_price")
        self.assertEqual(sadje["fields"]["priceCents"]["value"], 599)
        stegno = self.names["SVINJSKO STEGNO"][0]
        self.assertNotEqual(stegno["fields"]["loyaltyRequired"]["value"], "coupon")
        self.assertNotIn("coupon", {r["kind"] for r in self.records})

    # ---------------------------------------------------------------- X7
    def test_rerun_byte_identical(self):
        out2 = os.path.join(self.tmp, "again")
        self.assertEqual(cli(self.pdf, "--out", out2, "--catalog-id", "syn").returncode, 0)
        self.assertEqual(sha(os.path.join(self.out, "records.jsonl")), sha(os.path.join(out2, "records.jsonl")))
        a = json.load(open(os.path.join(self.out, "run.json"), encoding="utf-8"))
        b = json.load(open(os.path.join(out2, "run.json"), encoding="utf-8"))
        self.assertEqual(a["recordsSha256"], b["recordsSha256"])
        self.assertTrue(a["complete"])

    def test_page_resume_matches_full_run(self):
        out = os.path.join(self.tmp, "resume")
        self.assertEqual(cli(self.pdf, "--out", out, "--catalog-id", "syn", "--pages", "1").returncode, 0)
        part = json.load(open(os.path.join(out, "run.json"), encoding="utf-8"))
        self.assertEqual(part["pagesSelected"], [0])  # --pages is 1-based
        self.assertEqual(cli(self.pdf, "--out", out, "--catalog-id", "syn", "--resume").returncode, 0)
        run = json.load(open(os.path.join(out, "run.json"), encoding="utf-8"))
        self.assertTrue(run["complete"])
        self.assertEqual(run["pagesSelected"], [0, 1])
        self.assertEqual(run["pagesResumed"], [0])  # page 0 reused, not re-extracted
        self.assertEqual(sha(os.path.join(self.out, "records.jsonl")), sha(os.path.join(out, "records.jsonl")))

    # ---------------------------------------------------------------- overrides
    def test_override_survives_rerun(self):
        out = os.path.join(self.tmp, "ov")
        shutil.copytree(self.out, out)
        kruh = by_name(jl(os.path.join(out, "records.jsonl")))["KRUH BELI"][0]
        ov = os.path.join(self.tmp, "ov.jsonl")
        with open(ov, "w", encoding="utf-8") as f:
            f.write(json.dumps({"pdfSha256": kruh["source"]["pdfSha256"], "groupId": kruh["source"]["groupId"],
                                "field": "state", "value": "rejected", "by": "t", "at": "2026-12-07"}) + "\n")
        p = cli("review", out, "--apply", ov, "--by", "t")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(cli(self.pdf, "--out", out, "--catalog-id", "syn").returncode, 0)
        kruh2 = by_name(jl(os.path.join(out, "records.jsonl")))["KRUH BELI"][0]
        self.assertEqual(kruh2["state"], "rejected")
        self.assertEqual(json.load(open(os.path.join(out, "run.json"), encoding="utf-8"))["overridesApplied"], 1)

    # ---------------------------------------------------------------- CLI / vision
    def test_exit_codes(self):
        self.assertEqual(cli(os.path.join(self.tmp, "missing.pdf"), "--out", os.path.join(self.tmp, "x")).returncode, 2)
        o = os.path.join(self.tmp, "v")
        self.assertEqual(cli(self.pdf, "--out", o, "--vision", "on").returncode, 2)
        self.assertEqual(cli(self.pdf, "--out", o, "--vision", "on", "--budget-usd", "1",
                             env={"SPARKO_PAID_API": "1"}).returncode, 2)
        self.assertFalse(os.path.exists(os.path.join(o, "records.jsonl")))


class VisionGateTest(unittest.TestCase):
    def test_check_mode(self):
        vision.check_mode("off", None, env={})
        vision.check_mode("cache-only", None, env={})
        for env, budget in (({}, "5"), ({"SPARKO_PAID_API": "1"}, None), ({"SPARKO_PAID_API": "1"}, "0"),
                            ({"SPARKO_PAID_API": "1"}, "x"), ({"SPARKO_PAID_API": "1"}, "5")):
            with self.assertRaises(vision.VisionRefused):
                vision.check_mode("on", budget, env=env)
        with self.assertRaises(vision.VisionRefused):
            vision.check_mode("bogus", None, env={})

    def test_lookup_off_never_reads(self):
        v = vision.Vision("off", cache_dir=HERE)
        self.assertIsNone(v.lookup("abc"))
        self.assertEqual(v.summary()["usd"], 0.0)


class TokenRegexTest(unittest.TestCase):
    def test_coupon_negation(self):
        self.assertTrue(tokens._COUPON.search("ni možno uveljavljati kuponov"))
        self.assertTrue(tokens._COUPON_NEG.search("ni možno uveljavljati kuponov"))
        self.assertFalse(tokens._COUPON_NEG.search("s kuponom -25 %"))

    def test_points_badge(self):
        self.assertTrue(tokens._POINTS.match("10 točk"))
        self.assertFalse(tokens._POINTS.match("10 točk za nakup nad 20 €"))


if __name__ == "__main__":
    unittest.main()
