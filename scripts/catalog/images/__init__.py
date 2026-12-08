"""SPARko product image pipeline (S7 final, Lead 1).

Local only, deterministic, no generative imagery. Stages:
  source.py     PDF structure -> source pixels (embedded soft-masked cutouts, embedded photos, rendered crops)
  normalize.py  canonical square canvas (transparent, centred, 10 % safe padding, aspect kept) + WebP sizes
  checks.py     automatic quality signals (edge contact, association, resolution, background)
  geometry.py   C1 geometry: visual / tap / offer / highlight boxes
  build.py      pilot build: versioned assets + manifest (never rewrites existing assets)
  sheets.py     contact sheets for visual review (before / after)
  apply.py      additive, reversible migration of src/data/catalog.json

See docs/catalog/images.md.
"""
IMAGE_PIPELINE_VERSION = "2.0.0"
ASSET_VERSION = "v2"  # public/products/v2/<productId>/<size>.webp
