"""Fix-round (1.1.0) behaviours on small synthetic PDFs (tests/catalog/synth.py).

F1 validity with provenance: conflicting cover/footer windows, page-range footer rule.
F2 publication-level loyalty programme: marked-only, all-items, none, undetermined,
   in-tile holder statement.
F3 an unassigned price-like token in an offer's region blocks auto-verification.
"""
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import synth  # noqa: E402
from test_pipeline import by_name, cli, jl  # noqa: E402


def run(pdf, out):
    p = cli(pdf, "--out", out, "--catalog-id", "fx")
    assert p.returncode == 0, p.stderr
    return by_name(jl(os.path.join(out, "records.jsonl")))


def val(rec, key):
    return (rec["fields"].get(key) or {}).get("value")


def ev(rec, key):
    return (rec["fields"].get(key) or {}).get("evidence") or []


class FixRoundTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def _pdf(self, name):
        return os.path.join(self.tmp, name)

    # ---------------------------------------------------------------- F1
    def test_validity_conflict_goes_to_review(self):
        pdf = self._pdf("conflict.pdf")
        synth.build_validity_conflict(pdf)
        r = run(pdf, self._pdf("conflict"))["JABOLKA GALA"][0]
        self.assertEqual(r["state"], "needs_review")
        self.assertEqual(r["stateReason"], "validity_conflict")
        self.assertIsNone(val(r, "validTo"))
        self.assertEqual(ev(r, "validTo"), [])

    def test_page_range_footer_rule(self):
        pdf = self._pdf("rule.pdf")
        synth.build_page_rule(pdf)
        names = run(pdf, self._pdf("rule"))
        first = names["JABOLKA GALA"][0]
        self.assertEqual(first["state"], "verified")
        self.assertEqual(val(first, "validTo"), "2026-12-08")
        self.assertEqual(val(first, "validitySource"), "catalog")
        for n in ("MLEKO ALPSKO", "SIR GAUDA"):
            r = names[n][0]
            self.assertEqual(r["state"], "verified", n)
            self.assertEqual(val(r, "validTo"), "2026-12-06", n)
            self.assertEqual(val(r, "validitySource"), "page_rule", n)
            texts = [e["text"] for e in ev(r, "validTo")]
            self.assertTrue(any("straneh 2-3" in t for t in texts), texts)

    # ---------------------------------------------------------------- F2
    def test_loyalty_programmes(self):
        pdfs = synth.build_loyalty(self._pdf("loy.pdf"))
        res = [run(p, self._pdf(f"loy{i}")) for i, p in enumerate(pdfs)]
        # marked-only: unmarked tile is 'none' with derived evidence, marked tile spar_plus
        m = res[0]["MLEKO ALPSKO"][0]
        self.assertEqual((m["state"], val(m, "loyaltyRequired")), ("verified", "none"))
        self.assertIn("derived", [e["method"] for e in ev(m, "loyaltyRequired")])
        self.assertEqual(val(res[0]["SIR GAUDA"][0], "loyaltyRequired"), "spar_plus")
        # all-items rule: every tile needs the card, evidence is the printed rule
        a = res[1]["MLEKO ALPSKO"][0]
        self.assertEqual((a["state"], val(a, "loyaltyRequired")), ("verified", "spar_plus"))
        self.assertTrue(any("Vse cene" in e["text"] for e in ev(a, "loyaltyRequired")))
        # no programme printed: none
        n = res[2]["MLEKO ALPSKO"][0]
        self.assertEqual((n["state"], val(n, "loyaltyRequired")), ("verified", "none"))
        # SPAR plus printed but no rule: unmarked tile is undetermined, never guessed
        u = res[3]["MLEKO ALPSKO"][0]
        self.assertEqual((u["state"], u["stateReason"]), ("needs_review", "loyalty_undetermined"))
        self.assertIsNone(val(u, "loyaltyRequired"))
        self.assertEqual(val(res[3]["SIR GAUDA"][0], "loyaltyRequired"), "spar_plus")
        # in-tile holder statement attaches to its tile
        h = res[4]["MLEKO ALPSKO"][0]
        self.assertEqual((h["state"], val(h, "loyaltyRequired")), ("verified", "spar_plus"))
        self.assertTrue(any("imetnike" in e["text"] for e in ev(h, "loyaltyRequired")))

    # ---------------------------------------------------------------- F3
    def test_unassigned_price_token_blocks_verification(self):
        pdf = self._pdf("stray.pdf")
        synth.build_unassigned(pdf)
        names = run(pdf, self._pdf("stray"))
        r = names["JABOLKA GALA"][0]
        self.assertEqual((r["state"], r["stateReason"]), ("needs_review", "price_unassigned"))
        self.assertEqual(names["MLEKO ALPSKO"][0]["state"], "verified")


if __name__ == "__main__":
    unittest.main()
