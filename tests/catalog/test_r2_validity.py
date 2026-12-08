"""1.4.1: catalog validity vs promotion windows on the cover (synthetic cover text only).

A weekly cover can print the catalog's own open-ended start ("43/26 PONUDBA KATALOGA VELJA
OD SREDE 21.10.2026") next to a side campaign ("Zbiranje nalepk od 6. 10. do 3. 11. 2026").
The catalog window is the one anchored by the catalog footer or by the catalog number's ISO
week; other cover windows are promotion-scoped. Without exactly one anchor it stays a conflict.
"""
from __future__ import annotations

import unittest

import pymupdf

from scripts.catalog.extract.facts import page_facts
from scripts.catalog.extract.meta import catalog_meta

FOOTER_4326 = ("Cene izdelkov v katalogu veljajo od srede 21. 10. do razprodaje akcijskih zalog "
               "oz. najkasneje do torka 27. 10. 2026")
PROMO = "Zbiranje nalepk od 6. 10. do 3. 11. 2026."


def _meta(cover_lines, footer=None):
    """cover_lines: [(text, size)] on page 0; footer: legal sentence on page 1."""
    d = pymupdf.open()
    pg = d.new_page(width=595, height=842)
    y = 40
    for text, size in cover_lines:
        pg.insert_text((40, y), text, fontname="hebo", fontsize=size)
        y += size + 30
    pg = d.new_page(width=595, height=842)
    pg.insert_text((40, 300), "JABOLKA GALA", fontname="hebo", fontsize=11)
    if footer:
        pg.insert_text((30, 830), footer, fontname="helv", fontsize=5)
    facts = [page_facts(p) for p in d]
    d.close()
    return catalog_meta(facts)


def _win(m):
    return ((m["validFrom"] or {}).get("value"), (m["validTo"] or {}).get("value"))


class CoverPromoWindow(unittest.TestCase):
    def test_open_start_with_footer_and_number_beats_promo(self):
        m = _meta([("43/26 PONUDBA KATALOGA VELJA OD SREDE 21.10.2026", 20), (PROMO, 12)], FOOTER_4326)
        self.assertEqual(m["resolution"]["status"], "ok", m["resolution"])
        self.assertEqual(_win(m), ("2026-10-21", "2026-10-27"))
        self.assertTrue(any("promotion-scoped" in n for n in m["resolution"]["notes"]))
        scopes = {s["text"].strip(): s["scope"] for s in m["statements"] if s["pdfPageIndex"] == 0}
        self.assertIn("cover_promo", scopes.values())
        # the promotion stays visible to the per-tile logic as a dated mention on the cover
        self.assertTrue(any(mn["pdfPageIndex"] == 0 and mn["dates"] == ["2026-10-06", "2026-11-03"]
                            for mn in m["dateMentions"]))

    def test_footer_anchor_alone(self):
        m = _meta([("PONUDBA KATALOGA VELJA OD SREDE 21.10.2026", 20), (PROMO, 12)], FOOTER_4326)
        self.assertEqual(m["resolution"]["status"], "ok", m["resolution"])
        self.assertEqual(_win(m), ("2026-10-21", "2026-10-27"))

    def test_catalog_number_anchor_alone_leaves_end_open(self):
        m = _meta([("43/26 PONUDBA KATALOGA VELJA OD SREDE 21.10.2026", 20), (PROMO, 12)])
        self.assertEqual(m["resolution"]["status"], "incomplete", m["resolution"])
        self.assertEqual(m["resolution"]["conflicts"], [])
        self.assertEqual(_win(m), ("2026-10-21", None))

    def test_no_anchor_stays_conflict(self):
        m = _meta([("PONUDBA KATALOGA VELJA OD SREDE 21.10.2026", 20), (PROMO, 12)])
        self.assertEqual(m["resolution"]["status"], "conflict")
        self.assertEqual(_win(m), (None, None))

    def test_number_of_another_week_stays_conflict(self):
        m = _meta([("45/26 PONUDBA KATALOGA VELJA OD SREDE 21.10.2026", 20), (PROMO, 12)])
        self.assertEqual(m["resolution"]["status"], "conflict")

    def test_two_anchored_windows_stay_conflict(self):
        # online-catalog shape: same start, two ends, both in week 48 -> truly ambiguous
        m = _meta([("48/26 OD 25. 11. DO 31. 12. 2026", 20), ("od 25. 11. do 8. 12. 2026", 12)])
        self.assertEqual(m["resolution"]["status"], "conflict")
        self.assertEqual(_win(m), (None, None))

    def test_footer_start_does_not_anchor_a_different_end(self):
        m = _meta([("PONUDBA VELJA OD 21. 10. DO 31. 10. 2026", 20), (PROMO, 12)], FOOTER_4326)
        self.assertEqual(m["resolution"]["status"], "conflict")

    def test_cover_vs_footer_end_mismatch_still_conflict(self):
        # the chosen cover window still has to agree with the footer (check not loosened)
        m = _meta([("43/26 OD 21. 10. DO 28. 10. 2026", 20), (PROMO, 12)], FOOTER_4326)
        self.assertEqual(m["resolution"]["status"], "conflict")
        self.assertTrue(any("vs footer validTo" in c for c in m["resolution"]["conflicts"]))

    def test_single_cover_window_unchanged(self):
        m = _meta([("43/26 PONUDBA KATALOGA VELJA OD SREDE 21.10.2026", 20)], FOOTER_4326)
        self.assertEqual(m["resolution"]["status"], "ok")
        self.assertEqual(m["resolution"]["notes"], [])


if __name__ == "__main__":
    unittest.main()
