"""1.5.0: brand anywhere in the name, soft (name-only) brands, joined/prefix segments,
size-range hints, bottom-margin descriptor lines. Synthetic input only."""
from __future__ import annotations

import unittest

from scripts.catalog.extract import parse, segment


def _l(text):
    return {"text": text, "bbox": [0, 0, 10, 10]}


class Brand(unittest.TestCase):
    def setUp(self):
        self._saved = (parse._SAFE_LEX, parse._BRAND_TAILS, parse._SOFT_LEX)
        parse._SAFE_LEX = {"rio mare": "Rio Mare", "persil": "Persil", "brda": "Brda"}
        parse._SOFT_LEX = {"spar": "SPAR"}
        parse._BRAND_TAILS = {"mare", "persil", "brda", "spar"}

    def tearDown(self):
        parse._SAFE_LEX, parse._BRAND_TAILS, parse._SOFT_LEX = self._saved

    def b(self, names, segs=()):
        r = parse._lexicon_brand([_l(t) for t in names], [(s, _l(s)) for s in segs])
        return r and r[0]

    def test_mid_name_brand(self):
        self.assertEqual(self.b(["TUNA RIO MARE V OLJU"]), "Rio Mare")

    def test_partial_word_is_not_a_brand(self):
        self.assertIsNone(self.b(["TUNA RIO MAREA V OLJU"]))

    def test_soft_brand_from_name_only(self):
        self.assertEqual(self.b(["MLEKO SPAR"]), "SPAR")
        self.assertIsNone(self.b(["MLEKO"], ["SPAR"]))

    def test_two_brands_is_ambiguous(self):
        self.assertIsNone(self.b(["PERSIL RIO MARE"]))

    def test_joined_neighbour_segments(self):
        self.assertEqual(self.b(["VINO"], ["Brda", "Bjana"]), "Brda")


class SizeHint(unittest.TestCase):
    def test_hints(self):
        for s in ("velikost 300-500 g", "teža 250 - 300 g", "kaliber 2"):
            self.assertTrue(parse._is_size_hint(s), s)

    def test_real_pack_is_not_a_hint(self):
        for s in ("500 g", "2 x 250 g", "Brda"):
            self.assertFalse(parse._is_size_hint(s), s)


if __name__ == "__main__":
    unittest.main()
