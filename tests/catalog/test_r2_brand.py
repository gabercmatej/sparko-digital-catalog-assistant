"""1.4.2: brand from a known (safe) brand printed in the name or as a descriptor segment.

Synthetic lines only. The lexicon is pinned per test so the rules, not the dataset, are tested.
"""
from __future__ import annotations

import os
import unittest

from scripts.catalog.extract import parse


def _l(text):
    return {"text": text, "bbox": [0, 0, 10, 10]}


class LexiconBrand(unittest.TestCase):
    def setUp(self):
        self._saved = (parse._SAFE_LEX, parse._BRAND_TAILS)
        parse._SAFE_LEX = {"rio mare": "Rio Mare", "persil": "Persil", "nestle": "Nestlé",
                           "meso kamnik": "Meso Kamnik", "rauch": "Rauch"}
        parse._BRAND_TAILS = {k.split()[-1] for k in parse._SAFE_LEX} | {"anton", "nutella"}

    def tearDown(self):
        parse._SAFE_LEX, parse._BRAND_TAILS = self._saved

    def b(self, names, segs=()):
        r = parse._lexicon_brand([_l(t) for t in names], [(s, _l(s)) for s in segs])
        return r and r[0]

    def test_name_tail_and_head(self):
        self.assertEqual(self.b(["TUNA", "RIO MARE"]), "Rio Mare")
        self.assertEqual(self.b(["PERSIL ZA PRANJE"]), "Persil")

    def test_word_inside_name_is_not_a_brand(self):
        # 1.5.0: a whole-word brand anywhere in the name counts; a partial word never does
        self.assertEqual(self.b(["ZA PERSIL PRANJE"]), "Persil")
        self.assertIsNone(self.b(["TUNA RIO MAREA"]))

    def test_descriptor_segment_gives_dataset_spelling(self):
        self.assertEqual(self.b(["INSTANT KAVA"], ["Nestle"]), "Nestlé")
        # 1.5.0: first/last words of a short descriptor segment count
        self.assertEqual(self.b(["INSTANT KAVA"], ["Nestle original"]), "Nestlé")

    def test_two_brands_stay_empty(self):
        self.assertIsNone(self.b(["PERSIL RIO MARE"]))
        self.assertIsNone(self.b(["TUNA"], ["Persil", "Rauch"]))
        # a brand that ends the name wins over a descriptor brand
        self.assertEqual(self.b(["TUNA RIO MARE"], ["Rauch"]), "Rio Mare")

    def test_name_ending_in_other_brand_word_blocks_descriptor(self):
        self.assertIsNone(self.b(["PECENICE ANTON"], ["Meso Kamnik"]))
        self.assertEqual(self.b(["PECENICE"], ["Meso Kamnik"]), "Meso Kamnik")

    def test_unknown_stays_empty(self):
        self.assertIsNone(self.b(["SOK HAPPY DAY"], ["Pomaranca"]))


@unittest.skipUnless(os.path.exists(parse._LEXICON_PATH), "dataset not present")
class SafeLexicon(unittest.TestCase):
    def test_ambiguous_dataset_brands_are_excluded(self):
        parse._SAFE_LEX = None
        lex = parse.safe_lexicon()
        self.assertTrue(lex)
        for k in ("nutella", "milka", "perutnina ptuj", "ljubljanske mlekarne"):
            self.assertNotIn(k, lex)


if __name__ == "__main__":
    unittest.main()
