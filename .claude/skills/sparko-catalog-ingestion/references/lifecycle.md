# Editions, catalog lifecycle, saved products

## Dates

- **Time zone.** "Today" is the Europe/Ljubljana calendar date.
- **Printed dates are never rewritten.** Offer windows are the dates printed in the leaflet (`validFrom`, `validTo`), plus per-page exceptions. When the extracted dates conflict with the printed ones, the record goes to review; it is never auto-fixed.

## Catalog states

The states are computed by `src/lib/catalogLifecycle.ts`, in `catalogLifecycles(catalogs, today, {retained, reissues})`.

| State | Rule |
|---|---|
| `upcoming` | today < first valid day |
| `active` | inside the window and not superseded |
| `superseded` | An explicit reissue (`reissues[newId] = oldId`) has replaced it, or a newer edition of the same series and store scope is already valid |
| `expired` | Past its last day, but still in the retention list (`src/config/catalogRetention.ts`). It is shown as an archive and is never priced as current. |
| `archived` | Past its last day and not retained (historical data only) |

**Store-specific editions.** Editions such as DESPAR Koper, MEGA SPAR or INTERSPAR form their own series (`seriesOf(id)`), with their own `storeScope`. A store edition never supersedes the national leaflet, or the other way round.

**Page exceptions.** Pages with their own window (`pageExceptions`) are evaluated per page.

**Retention.** The pilot keeps the 4 current catalogs in `CATALOG_RETENTION`. Ingest respects it, and `--retire <catalogId>` retires one explicitly.

## Saved products

**Identity survives expiry.** A saved product keeps its id and identity after its offer expires. The id is never re-minted, and ids of a published version must keep resolving: retire them, never delete them.

**Re-resolving a saved product.** `reresolveSaved` and `isGenuineMatch` re-resolve a saved product only against a genuine match. All of these must hold:

- the same `identityKey`;
- the same brand and descriptor after normalisation;
- when both sides state a quantity, the same quantity in g or ml.

**No substitution.** A different variant or a different pack size is never offered as "the same product".

**Ingest matching.** Ingest uses the same rule. An `exact` identity match merges. A `probable` match (same family, other variant or pack) stays a separate product and is listed on the review page as an alternative.
