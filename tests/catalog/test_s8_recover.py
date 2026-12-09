"""S8 recovery (scripts/catalog/images/recover.py): decision keying by productId + sha256, refusal on sha mismatch,
idempotent apply, placeholder lock-in, review validity, ceilings. Everything runs on temp dirs and tiny synthetic
images; no PDFs, no network, no model calls, and the real catalog / decisions.jsonl / public/ are never touched."""
import json
import pathlib
import tempfile
import unittest
from unittest import mock

from PIL import Image

from scripts.catalog.images import recover as RC

B = RC.B
PID = "p-100"


def img(color=(200, 30, 30, 255), size=(40, 30), pad=5):
    """RGBA image with a transparent border, so trim() has something to remove."""
    im = Image.new("RGBA", (size[0] + 2 * pad, size[1] + 2 * pad), (0, 0, 0, 0))
    im.paste(Image.new("RGBA", size, color), (pad, pad))
    return im


def master_sha(im):
    return RC.sha(RC.normalized_master(im))


def rv(by, verdict="pass", *defects):
    return {"by": by, "verdict": verdict, "defects": list(defects), "note": ""}


def restore(pid, digest, method="xrefs", quality="acceptable_source", ceiling="acceptable_source", reviews=None,
            producer="prod", **extra):
    return {"productId": pid, "decision": "restore", "producer": producer, "recipe": {"method": method, **extra},
            "masterSha256": digest, "quality": quality, "ceiling": ceiling,
            "reviews": [rv("r1"), rv("r2")] if reviews is None else reviews}


def placeholder(pid):
    return {"productId": pid, "decision": "placeholder", "producer": "prod", "reason": "no clean source", "reviews": []}


def product(pid, quality="needs_review"):
    return {"id": pid, "name": pid, "image": {"src": f"/products/v2/{pid}/320.webp", "width": 320, "height": 320,
                                              "quality": quality, "provenance": "s7", "sourceCrop": [0, 0, 1, 1]}}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)
        self.v3 = self.root / "v3"
        self.v2 = self.root / "v2"
        self.manifest = self.root / "manifest.json"
        self.real_catalog = self.root / "real-catalog.json"
        self.real_catalog.write_text('{"products":[]}', encoding="utf-8")
        for p in (mock.patch.object(RC, "OUT_DIR", self.v3), mock.patch.object(B, "OUT_DIR", self.v2),
                  mock.patch.object(B, "MANIFEST", self.manifest), mock.patch.object(B, "CATALOG", self.real_catalog),
                  mock.patch.object(RC, "DECISIONS", self.root / "none.jsonl"),
                  mock.patch.object(RC.S, "load_specs", return_value={})):
            p.start()
            self.addCleanup(p.stop)

    def write_log(self, *recs, name="decisions.jsonl"):
        f = self.root / name
        f.write_text("".join(json.dumps(r) + "\n" for r in recs), encoding="utf-8")
        return f

    def write_catalog(self, *prods, name="catalog.json"):
        f = self.root / name
        RC_write = __import__("scripts.catalog.images.apply", fromlist=["_write"])._write
        RC_write(f, {"products": list(prods)})
        return f

    def add_v3(self, pid, digest, sizes=(160, 320)):
        d = RC._asset_dir(pid, digest)
        d.mkdir(parents=True, exist_ok=True)
        for s in sizes:
            (d / f"{s}.webp").write_bytes(b"x")
        return d

    def image_of(self, catalog, pid=PID):
        return next(p for p in json.loads(catalog.read_text(encoding="utf-8"))["products"] if p["id"] == pid)["image"]


class Keying(Base):
    def test_latest_line_per_product_wins(self):
        f = self.write_log(placeholder("a"), restore("b", "1" * 64), restore("a", "2" * 64))
        d = RC.load_decisions(f)
        self.assertEqual(set(d), {"a", "b"})
        self.assertEqual(d["a"]["decision"], "restore")
        self.assertEqual(d["a"]["masterSha256"], "2" * 64)

    def test_missing_file_and_blank_lines(self):
        self.assertEqual(RC.load_decisions(self.root / "nope.jsonl"), {})
        f = self.root / "d.jsonl"
        f.write_text("\n" + json.dumps(placeholder("a")) + "\n\n", encoding="utf-8")
        self.assertEqual(list(RC.load_decisions(f)), ["a"])

    def test_asset_dir_is_bound_to_sha(self):
        a, b = "a" * 64, "b" * 64
        self.assertEqual(RC._asset_dir(PID, a), self.v3 / PID / a[:12])
        self.assertNotEqual(RC._asset_dir(PID, a), RC._asset_dir(PID, b))

    def test_apply_uses_exact_sha_dir(self):
        a, b = master_sha(img()), master_sha(img((10, 200, 10, 255)))
        self.add_v3(PID, b, sizes=(160, 320, 640))        # assets exist only for the OTHER sha
        cat = self.write_catalog(product(PID))
        log = self.write_log(restore(PID, a))
        with self.assertRaises(FileNotFoundError):
            RC.cmd_apply(log, cat)                          # sha a has no asset dir: never falls back to sha b
        self.add_v3(PID, a)
        RC.cmd_apply(log, cat)
        im = self.image_of(cat)
        self.assertEqual(im["src"], f"/products/v3/{PID}/{a[:12]}/320.webp")
        self.assertTrue(all(f"/{a[:12]}/" in v["src"] for v in im["variants"]))
        self.assertEqual([v["width"] for v in im["variants"]], [160, 320])
        self.assertEqual(im["quality"], "acceptable_source")
        self.assertEqual(im["provenance"], "s7")
        self.assertNotIn("sourceCrop", im)

    def test_new_decision_for_new_sha_changes_asset_dir(self):
        a, b = master_sha(img()), master_sha(img((10, 200, 10, 255)))
        self.add_v3(PID, a)
        self.add_v3(PID, b)
        cat = self.write_catalog(product(PID))
        log = self.write_log(restore(PID, a), restore(PID, b))
        RC.cmd_apply(log, cat)
        self.assertIn(f"/{b[:12]}/", self.image_of(cat)["src"])


class Refusal(Base):
    def test_apply_refuses_v2_sha_mismatch_and_writes_nothing(self):
        im_old, im_new = img(), img((10, 10, 250, 255))
        cat = self.write_catalog(product(PID), product("p-200"))
        before = cat.read_bytes()
        log = self.write_log(restore(PID, master_sha(im_old), method="v2", file="x"))
        with mock.patch.object(RC, "_v2_master", return_value=(pathlib.Path("x.webp"), RC.normalized_master(im_new))):
            with self.assertRaises(SystemExit) as cm:
                RC.cmd_apply(log, cat)
        self.assertIn("refused", str(cm.exception))
        self.assertIn("v2 asset changed since review", str(cm.exception))
        self.assertEqual(cat.read_bytes(), before)

    def test_apply_v2_matching_sha_only_changes_quality(self):
        im = img()
        cat = self.write_catalog(product(PID))
        log = self.write_log(restore(PID, master_sha(im), method="v2", file="x"))
        with mock.patch.object(RC, "_v2_master", return_value=(pathlib.Path("x.webp"), RC.normalized_master(im))):
            RC.cmd_apply(log, cat)
        after = self.image_of(cat)
        exp = dict(product(PID)["image"], quality="acceptable_source")
        self.assertEqual(after, exp)

    def test_one_bad_decision_blocks_all(self):
        good = master_sha(img())
        self.add_v3("p-good", good)
        cat = self.write_catalog(product("p-good"), product(PID))
        before = cat.read_bytes()
        log = self.write_log(restore("p-good", good), restore(PID, "f" * 64, reviews=[rv("r1")]))
        with self.assertRaises(SystemExit) as cm:
            RC.cmd_apply(log, cat)
        self.assertIn(PID, str(cm.exception))
        self.assertEqual(cat.read_bytes(), before)

    def test_dry_run_writes_nothing(self):
        d = master_sha(img())
        self.add_v3(PID, d)
        cat = self.write_catalog(product(PID))
        before = cat.read_bytes()
        out = RC.cmd_apply(self.write_log(restore(PID, d)), cat, dry=True)
        self.assertIn("(dry)", out)
        self.assertEqual(cat.read_bytes(), before)

    def test_build_reports_sha_mismatch_and_writes_nothing(self):
        recorded = master_sha(img())
        log = self.write_log(restore(PID, recorded))
        with mock.patch.object(RC, "render", return_value=img((1, 2, 3, 255))):
            out = RC.cmd_build(log)
        self.assertIn("sha mismatch 1", out)
        self.assertIn("verified 0", out)
        self.assertIn("files written 0", out)
        self.assertFalse(self.v3.exists())

    def test_build_writes_on_match_and_never_overwrites(self):
        im = img(size=(200, 150))
        d = master_sha(im)
        log = self.write_log(restore(PID, d))
        with mock.patch.object(RC, "render", return_value=im):
            out = RC.cmd_build(log)
            self.assertIn("verified 1, sha mismatch 0", out)
            files = sorted((self.v3 / PID / d[:12]).glob("*.webp"))
            self.assertTrue(files)
            self.assertIn(f"files written {len(files)}", out)
            stamp = {f: f.read_bytes() for f in files}
            self.assertIn("files written 0", RC.cmd_build(log))
        self.assertEqual({f: f.read_bytes() for f in files}, stamp)

    def test_build_check_mode_and_v2_write_nothing(self):
        im = img()
        d = master_sha(im)
        with mock.patch.object(RC, "render", return_value=im):
            self.assertIn("verified 1", RC.cmd_build(self.write_log(restore(PID, d)), check=True))
            self.assertIn("verified 1", RC.cmd_build(self.write_log(restore(PID, d, method="v2", file="x"))))
        self.assertFalse(self.v3.exists())

    def test_build_skips_placeholders(self):
        with mock.patch.object(RC, "render", side_effect=AssertionError("must not render")):
            self.assertIn("verified 0, sha mismatch 0", RC.cmd_build(self.write_log(placeholder(PID))))

    def test_build_empty_render_is_mismatch(self):
        with mock.patch.object(RC, "render", return_value=Image.new("RGBA", (10, 10), (0, 0, 0, 0))):
            self.assertIn("sha mismatch 1", RC.cmd_build(self.write_log(restore(PID, "a" * 64))))


class Idempotent(Base):
    def test_apply_twice_is_byte_identical(self):
        d = master_sha(img())
        self.add_v3(PID, d)
        cat = self.write_catalog(product(PID), product("p-200", "acceptable_source"), product("p-300"))
        log = self.write_log(restore(PID, d), placeholder("p-200"))
        RC.cmd_apply(log, cat)
        first = cat.read_bytes()
        RC.cmd_apply(log, cat)
        self.assertEqual(cat.read_bytes(), first)
        # and from a pristine copy gives the same bytes
        cat2 = self.write_catalog(product(PID), product("p-200", "acceptable_source"), product("p-300"), name="c2.json")
        RC.cmd_apply(log, cat2)
        self.assertEqual(cat2.read_bytes(), first)

    def test_undecided_products_untouched(self):
        d = master_sha(img())
        self.add_v3(PID, d)
        cat = self.write_catalog(product(PID), product("p-300"))
        RC.cmd_apply(self.write_log(restore(PID, d)), cat)
        self.assertEqual(self.image_of(cat, "p-300"), product("p-300")["image"])

    def test_real_catalog_never_touched(self):
        d = master_sha(img())
        self.add_v3(PID, d)
        before = self.real_catalog.read_bytes()
        RC.cmd_apply(self.write_log(restore(PID, d)), self.write_catalog(product(PID)))
        self.assertEqual(self.real_catalog.read_bytes(), before)


class PlaceholderLock(Base):
    def test_placeholder_forces_needs_review_and_keeps_src(self):
        cat = self.write_catalog(product(PID, "acceptable_source"))
        log = self.write_log(placeholder(PID))
        RC.cmd_apply(log, cat)
        im = self.image_of(cat)
        self.assertEqual(im["quality"], "needs_review")
        self.assertEqual(im["src"], product(PID)["image"]["src"])
        RC.cmd_apply(log, cat)                               # again, same result
        self.assertEqual(self.image_of(cat)["quality"], "needs_review")

    def test_already_acceptable_input_is_demoted_again(self):
        cat = self.write_catalog(product(PID, "verified_clean"))
        RC.cmd_apply(self.write_log(placeholder(PID)), cat)
        self.assertEqual(self.image_of(cat)["quality"], "needs_review")

    def test_only_a_new_restore_line_upgrades(self):
        d = master_sha(img())
        self.add_v3(PID, d)
        cat = self.write_catalog(product(PID, "acceptable_source"))
        log = self.root / "decisions.jsonl"
        log.write_text(json.dumps(placeholder(PID)) + "\n", encoding="utf-8")
        RC.cmd_apply(log, cat)
        self.assertEqual(self.image_of(cat)["quality"], "needs_review")
        with log.open("a", encoding="utf-8") as h:
            h.write(json.dumps(restore(PID, d)) + "\n")
        RC.cmd_apply(log, cat)
        self.assertEqual(self.image_of(cat)["quality"], "acceptable_source")
        self.assertIn(d[:12], self.image_of(cat)["src"])

    def test_invalid_new_restore_line_refused_not_upgraded(self):
        cat = self.write_catalog(product(PID))
        before = cat.read_bytes()
        log = self.write_log(placeholder(PID), restore(PID, "a" * 64, reviews=[rv("r1")]))
        with self.assertRaises(SystemExit):
            RC.cmd_apply(log, cat)
        self.assertEqual(cat.read_bytes(), before)


class ValidRestore(Base):
    def test_ok(self):
        self.assertIsNone(RC.valid_restore(restore(PID, "a" * 64)))
        self.assertIsNone(RC.valid_restore(restore(PID, "a" * 64, quality="verified_clean", ceiling="verified_clean")))

    def test_needs_two_independent_passes(self):
        self.assertIn("(< 2)", RC.valid_restore(restore(PID, "a", reviews=[rv("r1")])))
        self.assertIn("(< 2)", RC.valid_restore(restore(PID, "a", reviews=[rv("r1"), rv("r1")])))   # same reviewer twice
        self.assertIn("(< 2)", RC.valid_restore(restore(PID, "a", reviews=[])))

    def test_producer_self_review(self):
        r = restore(PID, "a", reviews=[rv("prod"), rv("r1"), rv("r2")])
        self.assertIn("producer", RC.valid_restore(r))

    def test_any_failing_review_blocks(self):
        r = restore(PID, "a", reviews=[rv("r1"), rv("r2"), rv("r3", "fail", "coloured_background")])
        self.assertIn("did not pass", RC.valid_restore(r))

    def test_unsafe_defect_blocks_even_on_pass(self):
        for d in sorted(RC.UNSAFE):
            r = restore(PID, "a", reviews=[rv("r1", "pass", d), rv("r2")])
            self.assertIn("unsafe", RC.valid_restore(r), d)

    def test_cosmetic_defect_on_pass_allowed(self):
        self.assertIsNone(RC.valid_restore(restore(PID, "a", reviews=[rv("r1", "pass", "coloured_background"), rv("r2")])))

    def test_quality_above_ceiling(self):
        r = restore(PID, "a", quality="verified_clean", ceiling="acceptable_source")
        self.assertIn("above ceiling", RC.valid_restore(r))
        r = restore(PID, "a", quality="needs_review")
        self.assertIn("above ceiling", RC.valid_restore(r))
        r = restore(PID, "a")
        del r["ceiling"]
        self.assertIsNone(RC.valid_restore(r))
        r["quality"] = "verified_clean"
        self.assertIn("above ceiling", RC.valid_restore(r))


class Ceiling(Base):
    def test_xrefs_with_smask_or_keywhite_clean(self):
        self.assertEqual(RC.ceiling({"method": "xrefs", "smask": True}, [], None), "verified_clean")
        self.assertEqual(RC.ceiling({"method": "xrefs", "keywhite": True}, [], None), "verified_clean")

    def test_xrefs_plain_is_acceptable(self):
        self.assertEqual(RC.ceiling({"method": "xrefs", "smask": False, "keywhite": False}, [], None), "acceptable_source")

    def test_bad_checks_cap_everything(self):
        for c in (["edge_contact:top"], ["empty"], ["low_res"], ["low_res", "edge_contact:left/right"]):
            self.assertEqual(RC.ceiling({"method": "xrefs", "smask": True}, c, None), "acceptable_source", c)
        self.assertEqual(RC.ceiling({"method": "v2"}, ["low_res"], {"kind": "cutout"}), "acceptable_source")

    def test_v2_cutout_whitebg_without_hard_flags(self):
        for kind in ("cutout", "whitebg"):
            self.assertEqual(RC.ceiling({"method": "v2"}, [], {"kind": kind, "flags": ["something_soft"]}), "verified_clean")
            self.assertEqual(RC.ceiling({"method": "v2"}, [], {"kind": kind}), "verified_clean")

    def test_v2_with_hard_flag_or_other_kind_or_no_manifest(self):
        for f in sorted(B.HARD_FLAGS):
            self.assertEqual(RC.ceiling({"method": "v2"}, [], {"kind": "cutout", "flags": [f]}), "acceptable_source", f)
        self.assertEqual(RC.ceiling({"method": "v2"}, [], {"kind": "photo"}), "acceptable_source")
        self.assertEqual(RC.ceiling({"method": "v2"}, [], None), "acceptable_source")

    def test_crop_and_s6_never_clean(self):
        for m in ("crop", "s6"):
            self.assertEqual(RC.ceiling({"method": m, "smask": True, "keywhite": True}, [], {"kind": "cutout"}), "acceptable_source")


class Record(Base):
    def setUp(self):
        super().setUp()
        self.cands = self.root / "cands"
        (self.cands / PID).mkdir(parents=True)
        self.im = img()
        self.im.save(self.cands / PID / "d1.png")
        meta = {"catalogId": "cat1", "candidates": [{"key": "d1", "pid": PID, "method": "xrefs", "draws": [1], "xref": 9,
                                                      "smask": True, "keywhite": False, "size": [40, 30], "checks": []}]}
        (self.cands / PID / "cands.json").write_text(json.dumps(meta), encoding="utf-8")
        self.cat = self.write_catalog(product(PID, "acceptable_source"), name="rec-catalog.json")
        self.real_catalog.write_bytes(self.cat.read_bytes())    # _catalog() reads B.CATALOG (patched to a temp file)
        self.out = self.root / "out.jsonl"

    def run_record(self, proposal, reviews):
        pf = self.root / "prop.jsonl"
        pf.write_text(json.dumps(proposal) + "\n", encoding="utf-8")
        rf = self.root / "rev.jsonl"
        rf.write_text("".join(json.dumps(r) + "\n" for r in reviews), encoding="utf-8")
        RC.cmd_record(str(pf), [str(rf)], str(self.cands), str(self.out))
        return json.loads(self.out.read_text(encoding="utf-8").splitlines()[-1])

    def review(self, by, verdict="pass", defects=()):
        return {"productId": PID, "candidate": "d1", "by": by, "verdict": verdict, "defects": list(defects), "note": ""}

    def proposal(self, **kw):
        return {"productId": PID, "decision": "restore", "candidate": "d1", "reason": "r", "producer": "prod", **kw}

    def test_well_reviewed_restore_is_bound_to_pixels(self):
        rec = self.run_record(self.proposal(), [self.review("r1"), self.review("r2")])
        self.assertEqual(rec["decision"], "restore")
        self.assertEqual(rec["masterSha256"], master_sha(self.im))
        self.assertEqual(rec["quality"], "verified_clean")
        self.assertEqual(rec["ceiling"], "verified_clean")
        self.assertEqual(rec["before"], {"src": product(PID)["image"]["src"], "quality": "acceptable_source"})
        self.assertNotIn("size", rec["recipe"])
        self.assertIsNone(RC.valid_restore(rec))

    def test_cosmetic_defect_downgrades_to_acceptable(self):
        rec = self.run_record(self.proposal(), [self.review("r1", "pass", ["coloured_background"]), self.review("r2")])
        self.assertEqual((rec["decision"], rec["quality"]), ("restore", "acceptable_source"))

    def test_under_reviewed_becomes_placeholder_with_proposed_quality(self):
        rec = self.run_record(self.proposal(), [self.review("r1")])
        self.assertEqual(rec["decision"], "placeholder")
        self.assertNotIn("quality", rec)
        self.assertEqual(rec["proposedQuality"], "verified_clean")
        self.assertIn("not confirmed", rec["reason"])
        self.assertIn("(< 2)", rec["reason"])

    def test_producer_review_and_failing_review_become_placeholder(self):
        rec = self.run_record(self.proposal(), [self.review("prod"), self.review("r1"), self.review("r2")])
        self.assertEqual(rec["decision"], "placeholder")
        rec = self.run_record(self.proposal(), [self.review("r1"), self.review("r2"), self.review("r3", "fail", ["cut_off"])])
        self.assertEqual(rec["decision"], "placeholder")

    def test_reviews_for_other_candidate_ignored(self):
        other = dict(self.review("r2"), candidate="d2")
        rec = self.run_record(self.proposal(), [self.review("r1"), other])
        self.assertEqual(rec["decision"], "placeholder")

    def test_requested_quality_above_ceiling_is_clamped(self):
        (self.cands / PID / "cands.json").write_text(json.dumps({"catalogId": "c", "candidates": [
            {"key": "d1", "method": "crop", "box": [0, 0, 1, 1], "clean": True, "checks": []}]}), encoding="utf-8")
        rec = self.run_record(self.proposal(quality="verified_clean"), [self.review("r1"), self.review("r2")])
        self.assertEqual((rec["decision"], rec["quality"], rec["ceiling"]), ("restore", "acceptable_source", "acceptable_source"))

    def test_appends_and_placeholder_proposal_has_no_sha(self):
        self.out.write_text("{\"productId\":\"old\",\"decision\":\"placeholder\"}\n", encoding="utf-8")
        rec = self.run_record(self.proposal(decision="placeholder"), [self.review("r1")])
        self.assertEqual(rec["decision"], "placeholder")
        self.assertNotIn("masterSha256", rec)
        self.assertEqual(len(self.out.read_text(encoding="utf-8").splitlines()), 2)


class Sha(unittest.TestCase):
    def test_pixel_identity(self):
        self.assertEqual(RC.sha(img()), RC.sha(img().copy()))
        self.assertNotEqual(RC.sha(img()), RC.sha(img((201, 30, 30, 255))))
        self.assertIsNone(RC.normalized_master(Image.new("RGBA", (4, 4), (0, 0, 0, 0))))


if __name__ == "__main__":
    unittest.main()
