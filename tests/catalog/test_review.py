import csv
import importlib.util
import json
import os
import shutil
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
FIX = os.path.join(HERE, "fixtures", "review")
_spec = importlib.util.spec_from_file_location(
    "review_under_test", os.path.join(HERE, "..", "..", "scripts", "catalog", "extract", "review.py"))
review = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(review)
SHA = "a" * 64


def jl(path):
    with open(path, encoding="utf-8") as f:
        return [json.loads(l) for l in f if l.strip()]


class ReviewTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.run = os.path.join(self.tmp, "run")
        os.makedirs(os.path.join(self.run, "review"))
        shutil.copy(os.path.join(FIX, "records.jsonl"), self.run)
        shutil.copy(os.path.join(FIX, "run.json"), self.run)
        shutil.copy(os.path.join(FIX, "queue.jsonl"), os.path.join(self.run, "review"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write_ov(self, rows):
        p = os.path.join(self.tmp, "ov.jsonl")
        with open(p, "w", encoding="utf-8", newline="\n") as f:
            for r in rows:
                f.write(json.dumps(r) + "\n")
        return p

    def ov(self, gid, field, value, **kw):
        return {"pdfSha256": SHA, "groupId": gid, "field": field, "value": value,
                "by": "ana", "at": "2026-12-08", "note": None, **kw}

    def test_export(self):
        p = os.path.join(self.tmp, "r.csv")
        self.assertEqual(review.export_csv(self.run, p), 2)
        with open(p, "rb") as f:
            self.assertTrue(f.read(3) == b"\xef\xbb\xbf")
        with open(p, encoding="utf-8-sig", newline="") as f:
            rows = list(csv.DictReader(f))
        self.assertEqual(list(rows[0].keys()), review.CSV_COLUMNS)
        self.assertEqual([r["groupId"] for r in rows], ["p000-g02", "p001-g01"])
        self.assertEqual(rows[0]["question"], "Which price belongs to the milk?")
        self.assertEqual(rows[0]["stateReason"], "price_association_ambiguous")
        self.assertIn("vision_required", rows[1]["question"])
        self.assertEqual(rows[0]["failed_checks"], "price_grammar;unit_price")
        self.assertEqual(rows[0]["priceCents"], "")
        self.assertEqual(rows[1]["priceCents"], "249")
        self.assertEqual(rows[1]["name"], "Mleko 1 l")

    def test_csv_to_overrides(self):
        p = os.path.join(self.tmp, "r.csv")
        review.export_csv(self.run, p)
        with open(p, encoding="utf-8-sig", newline="") as f:
            rows = list(csv.DictReader(f))
        rows[0].update(override_field="priceCents", override_value="1,99", decision="verified", note="ok")
        # row 1 blank -> skipped
        with open(p, "w", encoding="utf-8-sig", newline="") as f:
            w = csv.DictWriter(f, fieldnames=review.CSV_COLUMNS)
            w.writeheader()
            w.writerows(rows)
        ovs = review.csv_to_overrides(p, "ana", "2026-12-08")
        self.assertEqual(len(ovs), 2)
        self.assertEqual(ovs[0]["field"], "priceCents")
        self.assertEqual(ovs[0]["value"], 199)
        self.assertEqual(ovs[1]["field"], "state")
        self.assertEqual(ovs[1]["value"], "verified")
        self.assertEqual(ovs[0]["by"], "ana")
        self.assertEqual(ovs[0]["note"], "ok")
        self.assertEqual(review.parse_cents("1.99"), 199)
        self.assertEqual(review.parse_cents("199"), 199)

    def test_apply_evidence_and_state(self):
        p = self.write_ov([self.ov("p000-g02", "priceCents", 199), self.ov("p000-g02", "state", "verified", note="n")])
        s = review.apply_overrides(self.run, p, "ana")
        self.assertEqual(s["errors"], [])
        rec = {r["source"]["groupId"]: r for r in jl(os.path.join(self.run, "records.jsonl"))}["p000-g02"]
        pf = rec["fields"]["priceCents"]
        self.assertEqual(pf["value"], 199)
        self.assertEqual(pf["evidence"], [{"bbox": None, "text": "199", "method": "reviewer"}])
        self.assertEqual(pf["agreement"], "none")
        self.assertNotIn("confidence", pf)  # omitted, never null (zod .optional())
        self.assertEqual(rec["state"], "verified")
        self.assertEqual(rec["stateReason"], "reviewer_verified")
        self.assertEqual(rec["review"]["by"], "ana")

    def test_field_edit_alone_stays_needs_review(self):
        review.apply_overrides(self.run, self.write_ov([self.ov("p001-g01", "priceCents", 250)]), "ana")
        rec = {r["source"]["groupId"]: r for r in jl(os.path.join(self.run, "records.jsonl"))}["p001-g01"]
        self.assertEqual(rec["state"], "needs_review")
        self.assertEqual(rec["stateReason"], "vision_required")

    def test_rejections(self):
        p = self.write_ov([
            self.ov("nope", "priceCents", 1),
            self.ov("p000-g02", "priceCents", 1, pdfSha256="b" * 64),
            self.ov("p000-g02", "bogus", 1),
            self.ov("p000-g02", "priceCents", "abc"),
            self.ov("p000-g02", "state", "maybe"),
        ])
        s = review.apply_overrides(self.run, p, "ana")
        self.assertEqual(len(s["errors"]), 5)
        self.assertEqual(s["applied"], 0)
        self.assertIn("unknown groupId", s["errors"][0]["error"])
        self.assertEqual(review._read_jsonl(os.path.join(self.run, "overrides.jsonl")), [])

    def test_idempotent(self):
        p = self.write_ov([self.ov("p000-g02", "priceCents", 199), self.ov("p000-g02", "state", "verified")])
        files = ["records.jsonl", "overrides.jsonl", "run.json", os.path.join("review", "queue.jsonl")]
        review.apply_overrides(self.run, p, "ana")
        first = {f: open(os.path.join(self.run, f), "rb").read() for f in files}
        review.apply_overrides(self.run, p, "ana")
        for f in files:
            self.assertEqual(open(os.path.join(self.run, f), "rb").read(), first[f], f)

    def test_dedupe_last_wins(self):
        # across files the later decision wins; within one file a duplicate is an error
        review.apply_overrides(self.run, self.write_ov([self.ov("p000-g02", "priceCents", 100)]), "ana")
        review.apply_overrides(self.run, self.write_ov([self.ov("p000-g02", "priceCents", 150)]), "ana")
        o = jl(os.path.join(self.run, "overrides.jsonl"))
        self.assertEqual(len(o), 1)
        self.assertEqual(o[0]["value"], 150)

    def test_queue_and_counts(self):
        p = self.write_ov([self.ov("p000-g02", "priceCents", 199), self.ov("p000-g02", "state", "verified"),
                           self.ov("p001-g01", "state", "rejected")])
        self.assertEqual(review.apply_overrides(self.run, p, "ana")["errors"], [])
        self.assertEqual(jl(os.path.join(self.run, "review", "queue.jsonl")), [])
        with open(os.path.join(self.run, "run.json"), encoding="utf-8") as f:
            run = json.load(f)
        c = run["counts"]
        self.assertEqual((c["verified"], c["needs_review"], c["rejected"]), (2, 0, 2))
        self.assertEqual(c["byStateReason"]["reviewer_verified"], 1)
        self.assertEqual(c["byStateReason"]["reviewer_rejected"], 1)
        self.assertEqual(c["byKind"], {"priced_offer": 4})
        self.assertTrue(run["complete"])

    def test_queue_keeps_remaining(self):
        review.apply_overrides(self.run, self.write_ov([self.ov("p000-g02", "priceCents", 199),
                                                        self.ov("p000-g02", "state", "verified")]), "ana")
        q = jl(os.path.join(self.run, "review", "queue.jsonl"))
        self.assertEqual([r["source"]["groupId"] for r in q], ["p001-g01"])
        self.assertIn("question", q[0])

    def test_cli(self):
        csvp = os.path.join(self.tmp, "r.csv")
        self.assertEqual(review.main([self.run, "--export", csvp]), 0)
        self.assertEqual(review.main([os.path.join(self.tmp, "missing"), "--export", csvp]), 2)
        out = os.path.join(self.tmp, "o.jsonl")
        self.assertEqual(review.main([self.run, "--from-csv", csvp, "--by", "ana", "--at", "2026-12-08", "--out", out]), 0)
        self.assertEqual(review.main([self.run, "--apply", out]), 2)  # --by is required
        self.assertEqual(review.main([self.run, "--from-csv", csvp, "--out", out]), 2)
        self.assertEqual(review.main([self.run, "--apply", out, "--by", "ana"]), 0)
        self.assertEqual(review.main([self.run, "--apply", os.path.join(self.tmp, "nofile"), "--by", "ana"]), 2)
        bad = self.write_ov([self.ov("p000-g02", "state", "verified")])  # price still missing
        self.assertEqual(review.main([self.run, "--apply", bad, "--by", "ana"]), 2)

    # ------------------------------------------------------------ M2 (review round 2)
    def records(self):
        return {r["source"]["groupId"]: r for r in jl(os.path.join(self.run, "records.jsonl"))}

    def test_m2_formula_cells_neutralised_and_restored(self):
        rp = os.path.join(self.run, "records.jsonl")
        recs = jl(rp)
        recs[1]["fields"]["name"]["value"] = '=HYPERLINK("http://x","y")'
        with open(rp, "w", encoding="utf-8", newline="\n") as f:
            f.writelines(json.dumps(r) + "\n" for r in recs)
        p = os.path.join(self.tmp, "r.csv")
        review.export_csv(self.run, p)
        with open(p, encoding="utf-8-sig", newline="") as f:
            rows = list(csv.DictReader(f))
        self.assertEqual(rows[0]["name"], "'=HYPERLINK(\"http://x\",\"y\")")
        for r in rows:
            for c in r.values():
                self.assertFalse(c.startswith(("=", "+", "-", "@", "\t", "\r")), c)
        rows[0].update(override_field="name", override_value="'-Mleko", decision="")
        with open(p, "w", encoding="utf-8-sig", newline="") as f:
            w = csv.DictWriter(f, fieldnames=review.CSV_COLUMNS)
            w.writeheader()
            w.writerows(rows)
        ovs = review.csv_to_overrides(p, "ana")
        self.assertEqual(ovs[0]["value"], "-Mleko")  # prefix stripped on import
        self.assertRegex(ovs[0]["at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d")

    def test_m2_by_required_and_at_recorded(self):
        o = self.ov("p001-g01", "priceCents", 250)
        del o["by"], o["at"]
        p = self.write_ov([o])
        with self.assertRaises(ValueError):
            review.apply_overrides(self.run, p)
        with self.assertRaises(ValueError):
            review.csv_to_overrides(os.path.join(self.tmp, "x.csv"), "")
        self.assertEqual(review.apply_overrides(self.run, p, "bo")["errors"], [])
        saved = jl(os.path.join(self.run, "overrides.jsonl"))[0]
        self.assertEqual(saved["by"], "bo")
        self.assertRegex(saved["at"], r"^\d{4}-\d\d-\d\dT")
        s = review.apply_overrides(self.run, self.write_ov([self.ov("p001-g01", "priceCents", 1, at="yesterday")]), "bo")
        self.assertIn("ISO", s["errors"][0]["error"])

    def test_m2_duplicate_key_in_one_file_is_error(self):
        p = self.write_ov([self.ov("p000-g02", "priceCents", 100), self.ov("p000-g02", "priceCents", 150)])
        s = review.apply_overrides(self.run, p, "ana")
        self.assertEqual(s["applied"], 0)
        self.assertIn("duplicate", s["errors"][0]["error"])
        self.assertEqual(review._read_jsonl(os.path.join(self.run, "overrides.jsonl")), [])

    def test_m2_all_or_nothing(self):
        files = ["records.jsonl", "run.json", os.path.join("review", "queue.jsonl")]
        before = {f: open(os.path.join(self.run, f), "rb").read() for f in files}
        p = self.write_ov([self.ov("p001-g01", "state", "rejected"), self.ov("nope", "priceCents", 1)])
        s = review.apply_overrides(self.run, p, "ana")
        self.assertEqual((s["applied"], len(s["errors"])), (0, 1))
        for f in files:
            self.assertEqual(open(os.path.join(self.run, f), "rb").read(), before[f], f)
        self.assertFalse(os.path.exists(os.path.join(self.run, "overrides.jsonl")))

    def test_m2_verified_override_revalidated(self):
        # price missing: a bare `verified` is refused; with a corrected price it is accepted
        s = review.apply_overrides(self.run, self.write_ov([self.ov("p000-g02", "state", "verified")]), "ana")
        self.assertEqual(s["applied"], 0)
        self.assertIn("price_present", s["errors"][0]["error"])
        self.assertEqual(self.records()["p000-g02"]["state"], "needs_review")
        # value contradiction: regular price below the price is refused
        p = self.write_ov([self.ov("p001-g01", "regularPriceCents", 100), self.ov("p001-g01", "state", "verified")])
        s = review.apply_overrides(self.run, p, "ana")
        self.assertIn("regular_above_price", s["errors"][0]["error"])
        # unit price inconsistent with price / pack: refused unless corrected values are supplied
        base = [self.ov("p001-g01", "packQuantity", 1), self.ov("p001-g01", "packUnit", "l"),
                self.ov("p001-g01", "unitPriceUnit", "l")]
        s = review.apply_overrides(self.run, self.write_ov(
            base + [self.ov("p001-g01", "unitPriceCents", 400), self.ov("p001-g01", "state", "verified")]), "ana")
        self.assertIn("unit_price_consistent", s["errors"][0]["error"])
        s = review.apply_overrides(self.run, self.write_ov(
            base + [self.ov("p001-g01", "unitPriceCents", 249), self.ov("p001-g01", "state", "verified")]), "ana")
        self.assertEqual(s["errors"], [])
        self.assertEqual(self.records()["p001-g01"]["state"], "verified")
        # (p001-g01 was needs_review for vision_required: a judgement the reviewer resolves)
        # a non_offer (e.g. an orphan price-like token) cannot be verified, only rejected
        rec = {"kind": "non_offer", "fields": {}, "source": {}}
        self.assertTrue(any(b.startswith("is_offer") for b in review._hard_failures(rec)))


if __name__ == "__main__":
    unittest.main()
