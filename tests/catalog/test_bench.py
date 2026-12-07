import hashlib
import importlib.util
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
FX = os.path.join(HERE, "fixtures", "bench")
spec = importlib.util.spec_from_file_location("bench", os.path.join(ROOT, "scripts", "catalog", "extract", "bench.py"))
bench = importlib.util.module_from_spec(spec)
sys.modules["bench"] = bench
spec.loader.exec_module(bench)

GOLD = os.path.join(FX, "gold.json")
RUN = {"spar-4926": os.path.join(FX, "run")}


def run(cls=None):
    return bench.run_bench(GOLD, RUN, cls)


class BenchTests(unittest.TestCase):
    def test_numbers(self):
        rep, _ = run()
        m = rep["splits"]["all"]
        self.assertEqual(m["goldOffers"], 5)
        self.assertEqual(m["recall"]["text"], "4/5 (80.0%)")
        self.assertEqual(m["autoVerifiedShare"]["text"], "3/5 (60.0%)")
        self.assertEqual(m["fieldAccuracyAmongVerified"]["priceCents"]["text"], "2/3 (66.7%)")
        self.assertEqual(m["fieldAccuracyAmongVerified"]["pack"]["text"], "3/3 (100.0%)")
        self.assertEqual(m["needsReviewReasons"], {"vision_required": 1})

    def test_price_center_and_iou_matching(self):
        rep, _ = run()
        t = rep["splits"]["all"]["matchTiers"]
        self.assertEqual(t["iou"], 1)  # offer d via groupBbox
        self.assertEqual(t["priceCenter"], 3)  # a, b, e

    def test_one_to_one(self):
        rep, dis = run()
        m = rep["splits"]["all"]
        # decoy g04 also has a price center inside gold a but loses to the closer g01
        keys = [i["key"] for i in m["verifiedWithoutGold"]["items"]]
        self.assertEqual(keys, ["spar-4926:3:p003-g04"])
        self.assertEqual([i["key"] for i in m["needsReviewWithoutGold"]["items"]], ["spar-4926:3:p003-g07"])

    def test_rejected_reported_separately(self):
        rep, _ = run()
        m = rep["splits"]["all"]
        self.assertEqual(m["matchedToRejected"]["items"], ["spar-4926:3:offer-c"])
        self.assertEqual(m["recall"]["n"], 4)  # c not counted

    def test_wrong_price(self):
        rep, dis = run()
        w = rep["splits"]["all"]["wrongPricesAmongVerified"]
        self.assertEqual(w["count"], 1)
        self.assertEqual(w["items"][0]["goldPriceCents"], 100)
        self.assertEqual(w["items"][0]["recordPriceCents"], 120)
        self.assertIn("spar-4926:3:offer-b:priceCents", [d["key"] for d in dis])

    def test_split_determinism(self):
        for cid, p in (("spar-4926", 3), ("spar-4926", 4), ("specialitete-2026", 0)):
            h = int(hashlib.sha1(f"{cid}:{p}".encode()).hexdigest(), 16)
            exp = "check" if h % 3 == 0 else "tune"
            self.assertEqual(bench.page_split(cid, p), exp)
            self.assertEqual(bench.page_split(cid, p), exp)
        rep, _ = run()
        s = rep["splits"]
        self.assertEqual(s["tune"]["goldOffers"] + s["check"]["goldOffers"], s["all"]["goldOffers"])

    def test_classification_merge(self):
        with open(os.path.join(FX, "classifications.json"), encoding="utf-8") as f:
            cls = json.load(f)
        rep, dis = run(cls)
        by = {d["key"]: d for d in dis}
        self.assertEqual(by["spar-4926:3:offer-b:priceCents"]["class"], "extractor_error")
        self.assertEqual(by["spar-4926:3:offer-c:missed"]["class"], "gold_error")
        c = rep["splits"]["all"]["disagreementsByClass"]
        self.assertEqual(c["extractor_error"], 1)
        self.assertEqual(c["gold_error"], 1)
        self.assertGreaterEqual(c["unclassified"], 1)
        self.assertEqual(sum(c.values()), len(dis))

    def test_cli_outputs_deterministic(self):
        with tempfile.TemporaryDirectory() as d:
            outs = []
            for i in range(2):
                o, g = os.path.join(d, f"o{i}.json"), os.path.join(d, f"d{i}.jsonl")
                bench.main(["--gold", GOLD, "--run", "spar-4926=" + RUN["spar-4926"], "--out", o, "--disagreements", g])
                with open(o, "rb") as f1, open(g, "rb") as f2:
                    outs.append((f1.read(), f2.read()))
            self.assertEqual(outs[0], outs[1])


if __name__ == "__main__":
    unittest.main()
