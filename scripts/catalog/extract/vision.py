"""S5 vision interface: crop-hash cache + a DISABLED provider.

Modes
  off         (default) records that need vision become needs_review / vision_required
  cache-only  read answers from <cacheDir>/<cropSha256>.json if present; never calls out
  on          refused unless SPARKO_PAID_API=1 AND a numeric --budget-usd > 0 are given.
              Even then no provider is configured in this build, so the run aborts
              (exit 2) before any page is processed. No network code exists here.

A cached answer is only used as a second method: it can confirm a native value
(agreement "both") or fill a vision-only field, which is never auto-verified.
"""
from __future__ import annotations

import json
import os

MODES = ("off", "cache-only", "on")


class VisionRefused(Exception):
    pass


def check_mode(mode, budget_usd, env=None):
    env = os.environ if env is None else env
    if mode not in MODES:
        raise VisionRefused(f"unknown vision mode {mode!r}")
    if mode != "on":
        return
    if env.get("SPARKO_PAID_API") != "1":
        raise VisionRefused("--vision on requires SPARKO_PAID_API=1")
    try:
        b = float(budget_usd)
    except (TypeError, ValueError):
        raise VisionRefused("--vision on requires a numeric --budget-usd") from None
    if not b > 0:
        raise VisionRefused("--vision on requires --budget-usd > 0")
    raise VisionRefused("no vision provider is configured in this build (provider disabled)")


class Vision:
    def __init__(self, mode="off", cache_dir=None):
        self.mode = mode
        self.cache_dir = cache_dir
        self.calls = 0
        self.cache_hits = 0
        self.usd = 0.0

    def lookup(self, crop_hash):
        """Return a cached answer dict or None. Never calls a provider."""
        if self.mode == "off" or not crop_hash or not self.cache_dir:
            return None
        p = os.path.join(self.cache_dir, crop_hash + ".json")
        if not os.path.isfile(p):
            return None
        try:
            with open(p, encoding="utf-8") as fh:
                ans = json.load(fh)
        except (OSError, ValueError):
            return None
        if not isinstance(ans, dict):
            return None
        self.cache_hits += 1
        return ans

    def summary(self):
        return {"mode": self.mode, "calls": self.calls, "cacheHits": self.cache_hits, "usd": self.usd}
