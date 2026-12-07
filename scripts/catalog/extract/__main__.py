"""CLI entry point.

  python -m scripts.catalog.extract <pdf> --out <dir> [--catalog-id ID] [--pages 1-8]
                                    [--resume] [--vision off|cache-only|on] [--budget-usd N]
  python -m scripts.catalog.extract review <dir> [--export review.csv | --apply overrides.jsonl]

Exit codes: 0 completed (even with review items), 2 input error, 3 internal error.
"""
from __future__ import annotations

import argparse
import sys
import traceback


def _extract(argv):
    from .run import InputError, run
    from .vision import VisionRefused

    p = argparse.ArgumentParser(prog="python -m scripts.catalog.extract")
    p.add_argument("pdf")
    p.add_argument("--out", required=True)
    p.add_argument("--catalog-id")
    p.add_argument("--pages")
    p.add_argument("--resume", action="store_true")
    p.add_argument("--vision", default="off", choices=["off", "cache-only", "on"])
    p.add_argument("--budget-usd")
    p.add_argument("--quiet", action="store_true")
    try:
        a = p.parse_args(argv)
    except SystemExit as e:
        return 2 if e.code else 0
    log = None if a.quiet else (lambda m: print(m, file=sys.stderr, flush=True))
    try:
        rep = run(a.pdf, a.out, catalog_id=a.catalog_id, pages=a.pages, resume=a.resume,
                  vision_mode=a.vision, budget_usd=a.budget_usd, log=log)
    except (InputError, VisionRefused) as exc:
        print(f"input error: {exc}", file=sys.stderr)
        return 2
    except Exception:  # noqa: BLE001
        traceback.print_exc()
        return 3
    c = rep["counts"]
    print(f"{rep['catalogId']}: pages {rep['pagesProcessed']}/{rep['pages']} groups {c['groups']} "
          f"verified {c['verified']} needs_review {c['needs_review']} rejected {c['rejected']}")
    return 0


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] == "review":
        from .review import main as review_main
        try:
            return review_main(argv[1:])
        except Exception:  # noqa: BLE001
            traceback.print_exc()
            return 3
    return _extract(argv)


if __name__ == "__main__":
    sys.exit(main())
