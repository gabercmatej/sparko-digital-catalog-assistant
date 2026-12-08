"""S7 image pipeline: quality-state mapping, review consensus, normalization geometry (no files written)."""
import unittest

from PIL import Image

from scripts.catalog.images import apply as A
from scripts.catalog.images import normalize as N
from scripts.catalog.images import reviews as R


def rev(reviewer, ok, *defects):
    return {"reviewer": reviewer, "pass": ok, "defects": list(defects)}


class Consensus(unittest.TestCase):
    def test_single_reviewer_is_unreviewed(self):
        self.assertEqual(R.consensus([rev("a", True)])["verdict"], "unreviewed")

    def test_pass_needs_all_reviewers(self):
        self.assertEqual(R.consensus([rev("a", True), rev("b", True)])["verdict"], "pass")
        c = R.consensus([rev("a", True), rev("b", False, "cut_off")])
        self.assertEqual(c["verdict"], "fail")
        self.assertEqual(c["defects"], ["cut_off"])
        self.assertEqual(c["agreed"], [])


class FinalQuality(unittest.TestCase):
    def q(self, kind, revs, sizes=(160, 320)):
        return A.final_quality({"kind": kind, "sizes": list(sizes)}, R.consensus(revs) if revs else None)

    def test_clean_only_for_reviewed_cutouts(self):
        ok = [rev("a", True), rev("b", True)]
        self.assertEqual(self.q("cutout", ok), "verified_clean")
        self.assertEqual(self.q("whitebg", ok), "verified_clean")
        self.assertEqual(self.q("photo", ok), "acceptable_source")
        self.assertEqual(self.q("render", ok), "acceptable_source")

    def test_builder_hard_flag_caps_clean(self):
        ok = [rev("a", True), rev("b", True)]
        for f in sorted(A.B.HARD_FLAGS - A.REVIEW_FLAGS):
            got = A.final_quality({"kind": "cutout", "sizes": [160, 320], "flags": [f]}, R.consensus(ok))
            self.assertEqual(got, "acceptable_source", f)

    def test_region_render_and_far_from_offer_need_review(self):
        ok = [rev("a", True), rev("b", True)]
        for kind in ("cutout", "photo"):
            for f in sorted(A.REVIEW_FLAGS):
                got = A.final_quality({"kind": kind, "sizes": [160, 320], "flags": ["low_res", f]}, R.consensus(ok))
                self.assertEqual(got, "needs_review", (kind, f))

    def test_unsafe_defect_from_one_reviewer_blocks(self):
        for d in sorted(A.UNSAFE):
            self.assertEqual(self.q("cutout", [rev("a", True), rev("b", False, d)]), "needs_review", d)

    def test_cosmetic_defect_is_acceptable_not_clean(self):
        self.assertEqual(self.q("cutout", [rev("a", True), rev("b", False, "coloured_background")]), "acceptable_source")

    def test_unreviewed_and_missing(self):
        self.assertEqual(self.q("cutout", None), "needs_review")
        self.assertEqual(self.q("cutout", [rev("a", True)]), "needs_review")
        self.assertEqual(self.q("cutout", [rev("a", True), rev("b", True)], sizes=()), "missing")


class Normalize(unittest.TestCase):
    def test_fit_square_centres_with_padding(self):
        content = Image.new("RGBA", (200, 100), (200, 0, 0, 255))
        out = N.fit_square(content, 320)
        self.assertEqual(out.size, (320, 320))
        x0, y0, x1, y1 = N.alpha_bbox(out)
        pad = round(320 * N.PAD)
        self.assertLessEqual(abs(x0 - pad), 1)
        self.assertLessEqual(abs((320 - x1) - pad), 1)
        self.assertLessEqual(abs((y0 + y1) / 2 - 160), 1)  # vertically centred

    def test_export_sizes_never_over_enlarge(self):
        self.assertEqual(N.export_sizes(50), [160])  # smallest size always exported
        for side in (60, 120, 200, 400):
            for s in N.export_sizes(side):
                self.assertTrue(s == N.SIZES[0] or s * (1 - 2 * N.PAD) <= side * N.MAX_UPSCALE)
        self.assertEqual(N.export_sizes(1000), list(N.SIZES))

    def test_key_white_border_keeps_interior_white(self):
        im = Image.new("RGB", (40, 40), (255, 255, 255))
        for x in range(10, 30):
            for y in range(10, 30):
                im.putpixel((x, y), (20, 20, 120))
        for x in range(17, 23):
            for y in range(17, 23):
                im.putpixel((x, y), (255, 255, 255))  # white label inside the product
        a = N.key_white_border(im).getchannel("A")
        self.assertEqual(a.getpixel((1, 1)), 0)
        self.assertEqual(a.getpixel((20, 20)), 255)


if __name__ == "__main__":
    unittest.main()
