"""CLI: python -m scripts.catalog.images {build|sheets|apply|recover} ...  (see docs/catalog/images.md)."""
from __future__ import annotations

import argparse
import sys


def main(argv=None) -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(prog="python -m scripts.catalog.images")
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build", help="build versioned normalized assets + manifest for the pilot catalogs")
    b.add_argument("--catalogs", default=None)
    b.add_argument("--only", default=None, help="comma list of product ids (no manifest written)")
    b.add_argument("--dry", action="store_true", help="classify only, write nothing")
    b.add_argument("--force", action="store_true", help="overwrite existing v2 assets")
    s = sub.add_parser("sheets", help="contact sheets for visual review")
    s.add_argument("which", choices=["before", "after"])
    s.add_argument("--out", required=True)
    s.add_argument("--per-sheet", type=int, default=24)
    a = sub.add_parser("apply", help="additive migration of src/data/catalog.json from manifest + reviews")
    a.add_argument("--reviews", default=None, help="directory with after-R*.jsonl visual reviews (default handover/s7-final/images/reviews)")
    a.add_argument("--catalog", default=None, help="catalog.json to migrate (default src/data/catalog.json; e.g. a staged dataset copy)")
    a.add_argument("--revert", action="store_true", help="remove the additive fields again (restores v1 image src)")
    a.add_argument("--dry", action="store_true")
    from . import recover
    recover.add_parser(sub)
    args = ap.parse_args(argv)
    if args.cmd == "build":
        from . import build, source
        cats = tuple(args.catalogs.split(",")) if args.catalogs else source.PILOT
        only = set(args.only.split(",")) if args.only else None
        recs = build.run(cats, only=only, write=not args.dry, force=args.force)
        print(build.summary(recs))
        return 0
    if args.cmd == "sheets":
        from . import sheets
        print(sheets.make(args.which, args.out, args.per_sheet))
        return 0
    if args.cmd == "apply":
        from . import apply
        print(apply.run(args.reviews, revert=args.revert, dry=args.dry, catalog=args.catalog))
        return 0
    if args.cmd == "recover":
        print(recover.main(args))
        return 0
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
