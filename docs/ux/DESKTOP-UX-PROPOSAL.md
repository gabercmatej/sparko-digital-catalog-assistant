# SPARko desktop UX proposal (brainstorm + architecture preparation)

Status: draft for the product owner, engineers and Agencija 101. Docs only: no source was changed and nothing was prototyped.
Branch `sprint7/final-ux`, based on `fdc4aaf`. Final Figma designs from Agencija 101 and SPAR are pending, so this is
direction and groundwork, not a design.

Legend used throughout:

- **[V]** verified from code (file:line given). Line numbers refer to this branch.
- **[J]** design judgement. It needs user testing and must not be read as a finding. No analytics or user research was
  available for this document, and none is invented here.
- **[U]** not verified (could not be checked without running the app or real devices).

All paths are under `src/` unless stated otherwise.

---

## 1. Current desktop UX problems (with code evidence)

### 1.1 What the app is today [V]

The app is one mobile layout with no desktop mode. `components/shell/AppShell.module.css` makes the shell `position: fixed`
and full-viewport, and `app/globals.css:92,103` (html/body `overflow: hidden`) hands all scrolling to inner areas. The
shell is a column: `Header`, `<main>`, `BottomNav` (`components/shell/AppShell.tsx:186-191`). Navigation on desktop is
therefore the phone bottom bar plus a slide-in drawer (`components/sidebar/Sidebar.tsx`).

There is exactly one device-class switch in the layout system: the `--gutter` token.

```css
/* app/globals.css:71-73 */
--content-max: 680px;
--gutter: max(var(--pad-x), calc((100% - var(--content-max)) / 2));
```

Everything that wants to be "the column" pads itself by `--gutter`. Everything else picks its own number. That is the
root cause of the inconsistent widths below.

### 1.2 Evidence per reported problem

| Reported problem | Code evidence | Effective result |
|---|---|---|
| Whitespace on both sides of the chat | `--gutter` (globals.css:73) applied by `Chat.module.css:22` (thread), `Composer.module.css:3`, `Welcome.module.css:16` | Chat column is 680 px wide. At 1280 the side gutters are 300 px each, at 1440 380 px, at 1920 620 px. |
| Chat is a small part of the screen | Same column, plus bubbles capped at `max-width: min(78%, 480px)` (`Chat.module.css:57`) and rich cards at `min(100%, 440px)` (`Chat.module.css:80`, `Welcome.module.css:55`, `RecipeCard.module.css:5`, `DiscountTimeline.module.css:7`) | Assistant content is 440 px, i.e. 34 % of a 1280 viewport, 23 % of 1920. |
| Product carousel stretches across the viewport | `ProductCarousel.module.css:8-15`: the track is full shell width (`.scroll` has no max-width) and only its *padding* is `var(--gutter)`; `scroll-padding-inline` likewise. Cards are `--rail-card-w: 94px` (globals.css:36) | The first card aligns with the 680 column, then 94 px cards run to the right edge of the window and are clipped there. At 1920 about 12 cards are visible, far outside the column the eye is on. The "more" fade and chevron (`ProductCarousel.module.css:28-56`) sit at the viewport edge, not the column edge. |
| Header / chat / carousel / nav inconsistent | See table 1.3 | Four different effective widths on one screen. |
| Desktop space not used intelligently | No `min-width` media query exists for the shell at all. The only width queries in layout code are 370/360/350/400/480/560 and one container query at 700 (see 1.4) | Spare width is simply padding. Moj katalog, the leaflet viewer and Domov are never visible together with the chat. |

### 1.3 Why widths are inconsistent [V]

Each surface sizes itself with a different rule:

| Surface | Rule | Width at 1440 |
|---|---|---|
| Header | grid padded by `calc(var(--gutter) - 10px)` (`Header.module.css:7`) | 680 + 20 = 700 (icons sit 10 px outside the column) |
| Chat thread, composer | `--gutter` / `--gutter - 8px` (`Chat.module.css:22`, `Composer.module.css:3`) | 680 / 696 |
| Assistant cards, welcome | hard caps 440 px | 440 |
| User bubble | `min(78%, 480px)` | up to 480 |
| Product carousel track | full shell width, padding-only alignment | 1440 (scrolls), first card at x = 380 |
| Bottom navigation | `padding-inline: max(0px, (100% - var(--app-max)) / 2)`, `--app-max: 520px` (`BottomNav.module.css:7`, globals.css:64) | 520 |
| Product bottom sheet | `max-width: var(--app-max)` (`collection/ProductSheet.module.css:18`) | 520 |
| Home | `.column { max-width: var(--content-max); padding: 0 var(--pad-x) }` (`HomeView.module.css:26`) | 680 outer, 632 inner |
| Moj katalog list + tabs | `--gutter` (`CollectionView.module.css:29`), rail bleeds with `margin: 0 calc(-1 * var(--gutter))` (`:231`) | 680, rail full width like the chat carousel |
| Leaflet viewer | catalog bar `--gutter` (`LeafletView.module.css:19`), page viewer fills the shell (`PageViewer.module.css:5-11`) | bar 680, viewer full width |
| Sidebar drawer | `width: 85%; max-width: 340px` (`Sidebar.module.css:29-30`) | 340 |

Two token systems (`--content-max: 680` and `--app-max: 520`) were introduced for different jobs and never reconciled; the
nav bar being 160 px narrower than the header above it is the clearest symptom. Both are phone-era values pushed up to
desktop without a desktop decision.

### 1.4 Breakpoints in use [V]

`globals.css`: 370 (tokens, :76), 480 and 360 (rail card width, :275/:281). Components: `HomeView.module.css` 400, 350,
and a container query `@container home (min-width: 700px)` (:299, labelled "Desktop" in a comment but it also matches
portrait tablets, because the container is the shell width), `CollectionView.module.css:295` 560 (3-column recommendation
grid), `Welcome.module.css:103` 370, `CatalogCarousel.module.css:287` container 480, `StoreMapCard.module.css:303`.
The widest breakpoints are 720 (`StoreMapCard.module.css:300`, demo card) and 768 (`LoginView.module.css:353`, login page only); nothing in the app shell, chat, Home or Moj katalog reacts above 700 px, and there is no `lg`/`xl` concept. The viewport meta does not block zoom
(`app/layout.tsx:18-24`, no `maximumScale`), so browser zoom already works. [V]

### 1.5 Other desktop-relevant facts [V]

- The sidebar is a modal dialog (`Sidebar.tsx:107`, `role="dialog" aria-modal`), so history, settings and the Moj katalog
  link need a click + focus trap on a 1920 px screen.
- The main landmarks are `<header>`, `<main id="main">`, `<nav aria-label="Glavna navigacija">`; there is no `<aside>`.
  The shell is the only scroll owner, so a multi-pane layout must define scroll ownership per pane (see section 4).
- Moj katalog replaces the header with its own `PageHeader` (`AppShell.tsx:49,186`, `ownsHeader` on `/moj-katalog`).
  A persistent panel must not depend on that route-specific header.
- The Moj katalog tab in the nav is also "active" for `/letak` (`BottomNav.tsx:11`): catalog viewer and saved list are
  already treated as one area on mobile.

---

## 2. Three proposed layout concepts

Wireframes show a ~1440 px window. `[ ]` = scroll area. Widths are in section 3.

### Concept A: three-column shopping workspace

```
+------------------------------------------------------------------------------+
| (logo)  SPARko                                         [search]   [profile]  |  <- one shell header, full width
+---------------+----------------------------------------+---------------------+
| LEFT  260     | CENTRE  (flex)                         | RIGHT  360          |
| Domov         |  [ thread, column <= 720 ]             | Moj katalog (12)    |
| Katalogi      |                                        |  [ saved rows    ]  |
|  - SPAR 49/26 |  Sparko: Tu so ponudbe za ...          |  [ qty, price    ]  |
|  - INTERSPAR  |  [ card ][ card ][ card ] -> (in col.) |  [ ...           ]  |
|  - ...        |                                        |  Skupaj  41,20 EUR  |
| Kategorije    |                                        |  Prihranek  6,10    |
| Popusti       |  [ composer ........................ ] |  [Deli] [Izprazni]  |
| Priporocila*  |                                        |                     |
| (collapsible) |                                        |  (collapsible)      |
+---------------+----------------------------------------+---------------------+
 * "Priporocila zate": opt-in, default off, appears only when enabled
```

Catalog viewer opens in the centre (replacing the chat view temporarily, with a back-to-chat control) while left and
right stay put.

### Concept B: wide chat plus contextual Moj katalog sidebar

```
+------------------------------------------------------------------------------+
| (logo)   Domov | Sparko | Moj katalog | Letak                  [profile]     |  <- top navigation
+--------------------------------------------------------+---------------------+
|  CHAT (flex, content column <= 760, centred in pane)   | MOJ KATALOG  340    |
|                                                        | [ saved rows     ]  |
|  [ welcome / thread ]                                  | Skupaj  41,20 EUR   |
|  [ product carousel, clipped to the pane ]             |                     |
|  [ composer ........................... ]              |  (hide button)      |
+--------------------------------------------------------+---------------------+
 On /letak the left pane is the page viewer; on /moj-katalog the right panel hides (the page is the list).
```

Two panes only. Navigation stays route-based (links), exactly like today but as a top bar.

### Concept C: navigation rail plus adaptive context pane

```
+------+-------------------------------------+-------------------------------------+
| RAIL | CHAT  (flex, ~ 45 %)                | CONTEXT PANE (flex, ~ 55 %)         |
| 72   |                                     |  tabs:  Moj katalog | Letak | Izdelek|
| home |  [ thread ]                         |                                     |
| chat |  ...                                |  default: Moj katalog + totals      |
| list |  "oglej si stran 4"  ------------>  |  after a chat reference / click:    |
| tag  |                                     |  catalog page 4 with the product    |
| gear |  [ composer .................... ]  |  highlighted, or product detail     |
+------+-------------------------------------+-------------------------------------+
 Rail = existing sidebar items as icons (expand to 220 on hover/pin). Domov is a rail destination (full-width page).
```

The right pane changes with what the user is doing: it follows chat references (product, catalog page) and falls back to
the saved list. [J] This is the "adaptive workspace" variant folded together with "sidebar navigation + dynamic contextual
panel".

Why these three: A is the product owner's brief. B is the cheapest credible alternative (reuses routes). C is the most
ambitious alternative and is the one that addresses "browse catalogs, talk to SPARko, manage saved products without
switching pages" with the least permanent chrome. Not chosen: a pure tabbed single-pane desktop (does not use the space)
and a full dashboard of widgets (conflicts with the pending Figma, too much redesign).

---

## 3. Advantages and disadvantages of each concept

### 3.1 Per-viewport column widths (CSS px, default panel state) [J]

Assumes the desktop gate from section 4 (>= 1200 px, fine pointer). Shell max width 1680 px, centred. Chat reading column
capped at 680-760 px (see 3.3).

| Viewport | Current | A (left / centre / right) | B (chat / right) | C (rail / chat / context) |
|---|---|---|---|---|
| 1280 | gutters 300 + col 680 + 300 | left collapsed to a 72 rail by default: 72 / 888 / 320 (expanded: 240 / 720 / 320) | 940 / 340 | 72 / 540 / 668 |
| 1440 | gutters 380 + 680 + 380 | 260 / 820 / 360 | 1100 / 340 (chat text column 760, 170 px each side) | 72 / 640 / 728 |
| 1920 | gutters 620 + 680 + 620 | shell capped 1680, 120 margins: 280 / 1000 / 400 (chat text column 760) | 1340 / 340 within the 1680 shell | 72 / 760 / 848 |
| 1366 (laptop) | gutters 343 | 72 / 974 / 320 | 1026 / 340 | 72 / 580 / 714 |
| 1024-1199 | as today | unchanged (below gate) | unchanged | unchanged |

Chat share of the window, approx: current 53 % / 47 % / 35 %; A 69 % / 57 % / 52 %; B 73 % / 76 % / 70 % (text column
inside is capped, so the *usable* share is lower); C 42 % / 44 % / 40 % but with the second pane doing useful work.

### 3.2 Concept A: three-column workspace

Advantages
- Directly answers the brief: browse (left), talk (centre), manage list (right), no route change for the common loop.
- Everything the user may want is visible at once on a wide screen; strongest "desktop feels intentional" signal.
- Right panel is always-live totals, which is a clear value proposition for a shopping assistant.
- Left panel is a natural home for Domov content, catalogs, categories, discounts, and later "Priporocila zate".

Disadvantages
- Most chrome. At 1280 the chat is only comfortable if the left panel is collapsed, so the headline layout is in practice
  two columns plus a rail on common laptops (1280/1366). [J]
- Three scroll regions plus the leaflet viewer: more focus and scroll-ownership complexity, more tests.
- The catalog viewer needs a full-width image area (leaflet pages are large). Squeezing it into the centre column at
  720-820 px is cramped at 1280 unless the right panel auto-collapses while the viewer is open. [J]
- Domov today is a self-contained page (`HomeView`, container query `home`); folding it into a left panel means
  re-composing its content, not just moving it.
- Highest risk of colliding with the pending Figma (it presupposes a sidebar information architecture).

### 3.3 Concept B: wide chat + contextual Moj katalog sidebar

Advantages
- Smallest change: keeps the three existing routes, existing `PageHeader`/`CollectionView` logic and URL model
  (`/letak?katalog=&stran=&izdelek=` is already shareable state, `LeafletView.tsx:317,354`).
- Two panes are comfortable down to 1200-1280 px. Easiest to reason about for focus order and zoom.
- The right panel can be removed from `/moj-katalog` (no duplicate list on the page that is the list).
- Lowest risk against an unknown Figma: top navigation + one optional panel survives most visual directions.

Disadvantages
- Catalog browsing and chat still compete for the one main pane: reading a leaflet page means leaving the chat route.
  "No switching pages" is only half met (saved products yes, catalogs no). [J]
- Domov, catalogs and categories stay one click away, not ambient.
- At 1920 the chat pane is wide; with a 760 text column that leaves large side margins again unless the carousel and
  welcome use the extra width (see 3.5).

### 3.4 Concept C: rail + adaptive context pane

Advantages
- Best use of a wide screen for the actual task: the chat is the conversation, the second pane shows the *thing being
  discussed* (catalog page, product, saved list). Avoids permanent empty panels.
- Only one persistent navigation element (the 72 px rail), so it works at 1280.
- The context pane can host a leaflet viewer at a usable size (650-850 px) while the chat stays visible, which neither
  A nor B gives at 1280.
- The pane content is an obvious extension point for personalization and the store locator (new tab, no layout change).

Disadvantages
- Behavioural complexity: rules for when the pane changes, when it stays, and how the user pins it. Risk of surprising
  content swaps (an accessibility and trust concern). [J]
- Needs a small "context" state model (what the pane shows) that does not exist (section 6).
- Chat column is only 540-640 px at 1280-1440. That is fine for reading (bubbles are already <= 480 px) but narrower than
  today's 680 px, which may read as "chat got smaller" to the product owner. [J]
- Least predictable against the Figma; most to rework if the agency chooses a classic left-nav layout.
- Hardest to test and to explain to SPAR staff.

### 3.5 Cross-cutting assessment

| Criterion | A | B | C |
|---|---|---|---|
| Browse catalogs + chat + saved without page switch | Yes (centre swaps for viewer) | Saved only | Yes (pane) |
| Works at 1280 without compromise | Needs collapsed left rail | Yes | Yes |
| Smaller laptops 1024-1199 | Below gate, current layout | Below gate | Below gate |
| Reading line length (text 15 px, target 55-80 chars ~ 560-760 px) | Cap centre text column 720-760 | Cap 760 | 540-760, naturally bounded |
| Landmarks | header, nav, 2x aside, main | header, nav, main, 1 aside | rail nav, main (chat), aside/complementary pane |
| Focus order (DOM order = visual order, left to right) | nav, chat, list, with skip links | chat, list | rail, chat, pane |
| Keyboard | pane toggles need shortcuts or buttons | simple | pane switching must be keyboardable and announced |
| Product-card layout | cards in left/right panels become rows; centre keeps carousel | carousel clipped to the pane | carousel in chat, rows in pane |
| Performance | 3 live regions re-render on the store (see 3.6) | 2 | 2, plus the leaflet viewer lazily loaded |
| Mobile/tablet impact | none if gated | none | none |
| Figma risk | high | low | medium-high |

Accessibility notes common to all [V = current state, J = proposal]:
- Zoom/reflow (WCAG 1.4.10, 320 CSS px at 400 %): satisfied by construction because the desktop layout is gated by
  `min-width`. At 200 % browser zoom a 1920 window is 960 CSS px, 150 % on 1920 is 1280, 125 % on 1440 is 1152, so the
  user falls into today's single-column layout automatically. [J] The consequence is that a 125 % user on a 1440 laptop does
  *not* get the workspace, which is a deliberate trade-off (3 panes do not survive 1152 px). Use a gate at 1200 and
  accept it, or test 1100 with a collapsible panel. [U, needs device testing]
- Below the gate nothing changes, so this proposal introduces no new reflow risk on phones or tablets. [V by absence of change]
- Panels must be collapsible, labelled landmarks (`aria-label` "Moj katalog", "Katalogi"), with focus moved predictably when
  they open, `aria-expanded` on the toggle, and `prefers-reduced-motion` honoured (the project already does this,
  globals.css:263).
- Live updates in the right panel should announce through the existing `Toasts` live region (`role="status"`,
  `Toasts.tsx:9`) and not through a second chatty live region. [J]
- Product carousel: today the chevron is `tabIndex={-1}` (`ProductCarousel.tsx:42`) and cards are reachable by Tab inside a
  `role="list"`. Desktop should add a visible previous/next pair and keep native scroll. [J]

### 3.6 Performance [V/J]

Store updates re-render every `useStore()` subscriber (`lib/store/store.ts:352`: whole-store snapshot, no selector).
Adding a right panel means one more subscriber re-rendering on every message append (conversations live in the same store),
so panels should select `saved` into a memoised key as `CollectionView` already does (`CollectionView.tsx:95`). [V pattern, J risk]
The leaflet viewer is image-heavy; render it only when opened. No numbers measured; nothing here is a benchmark.

---

## 4. Recommended responsive architecture

### 4.1 Recommendation (honest) [J]

Build **Concept B's shell with Concept C's context-pane mechanism, introduced in stages**:

1. Stage 1 (low risk, high visible value): desktop gate, shell grid, one top navigation, chat/Home/Moj katalog sized by one
   container token, **constrained carousel**, optional right Moj katalog panel (Concept B).
2. Stage 2 (after Figma): turn the right panel into a context pane that can also host the leaflet viewer and product detail
   (Concept C), and make the left rail/panel (Concept A's left side) the home for catalogs, categories and personalization.

Reasons: B fixes the five reported problems with the least structural change and no mobile/tablet risk; the context-pane
idea is what actually removes page switching at 1280, which A achieves only by crowding. A as specified is the most
complete picture of the brief, but at 1280/1366 (a very common laptop class, [U: no usage data here]) it degrades to
two columns plus a rail, so its extra panel pays off mainly on 1440+ screens.

Where the evidence is weak: (a) there is no usage data on desktop share, common window sizes, or whether users want saved
products visible while chatting; (b) the "browse catalogs without leaving chat" benefit is an assumption to test; (c) the
Figma may choose a different navigation model, so Stage 2 should wait for it; (d) behaviour of tablets with keyboards
(iPad landscape 1180-1366) at the gate is not verified [U].

### 4.2 Breakpoint and gate

```css
/* desktop workspace: the only place new behaviour starts */
@media (min-width: 1200px) and (hover: hover) and (pointer: fine) { ... }
```

- Starts at **1200 CSS px** with a precise pointer. [J: value to confirm on devices]
- Tablets (iPad portrait 768-834, landscape 1024-1194; Android tablets) have coarse pointers, so they keep today's
  layout even at 1200+. A 1366 px iPad Pro with a trackpad may report `pointer: fine`; confirm on a device [U] and, if so,
  decide explicitly whether it counts as desktop (the brief says tablet is not to be altered without approval).
- 1024-1199 desktop windows keep the current mobile/tablet layout in Stage 1; a mid layout (rail + chat + collapsible
  panel) would be proposed only with product-owner approval.
- Phones: widths below 1200 never match. No existing rule below the gate is edited, so every current media/container query
  (370/400/480/560/700) keeps working unchanged. Guarantee: all new CSS lives in new files/blocks under the gate, and
  existing selectors are not modified. A before/after screenshot diff at 360, 390, 768, 820 and 1024 px is the acceptance
  test (section 9).

Existing gotcha: the Home "Desktop" container query at 700 (`HomeView.module.css:299`) already triggers on a portrait iPad.
It must be left as is for tablet; the new gate must not reuse the word "desktop" for that block.

### 4.3 Shell and container strategy

- Introduce one token set under the gate and nowhere else: `--shell-max` (1680), `--rail-w`, `--panel-w`, `--chat-col`
  (680-760). Keep `--content-max`/`--app-max` untouched for mobile. [J]
- The root shell stays `position: fixed; overflow: hidden` (AppShell.module.css), so the document never scrolls. Under the
  gate it becomes a CSS grid (`rail | main | aside`). Each pane gets its own `overflow-y: auto` and `overscroll-behavior:
  contain` (same recipe as `.page-scroll`, globals.css:240). Pane scrollbars are visible on desktop (mobile hides them).
- Re-point `--gutter` under the gate: define it relative to the *pane*, not the viewport, e.g. `--gutter: max(var(--pad-x),
  calc((100cqw - var(--chat-col)) / 2))` on a container-type inline-size pane. Because chat, composer, welcome,
  carousel, Moj katalog list and leaflet bar already read `--gutter`, one redefinition aligns header, chat, composer and
  carousel *without editing those components*. This is the main leverage point. [V that they read it; J on the approach]
- Carousel: clip the track to the pane (`max-width` on `.trackWrap`, fade/chevron anchored to it) and allow the larger card
  token (`--mini-card-w` 136, already defined) instead of the phone-sized `--rail-card-w: 94`. [J]
- Rich cards: the 440 px hard caps (section 1.3) should become a single `--rich-max` token under the gate (about 560-620),
  so cards and bubbles align. [J]
- Bottom nav and bottom sheet: hidden/replaced under the gate (top or rail navigation; product sheet becomes a centred
  dialog or the context pane). Below the gate they are untouched.
- Header: one shell-level header at desktop; the `PageHeader` variant for Moj katalog is not rendered under the gate
  because the panel/page already carries the title. [J]

### 4.4 What stays mobile (guaranteed unchanged) [V by construction, to be confirmed by screenshot diff]

Bottom navigation, drawer sidebar (it becomes the rail's expanded state only under the gate), bottom sheets, `Header` and
`PageHeader`, welcome screen, composer, mini-card sizes below 480, all tokens in `:root`, the container queries and the 370/
400/480/560/700 media queries. No change to routes, data, store or API. Tablet is untouched in Stage 1.

---

## 5. How personalization, catalog browsing and Moj katalog could coexist

Treat the three as **sources of content for two slots** rather than three more panels. [J]

- Slot "navigation/browse" (left rail or left panel in A, rail + home page in B/C): Domov, available catalogs (the same list
  `CatalogPicker` uses), categories (`CategorySheet`'s data), current discounts, and **"Priporocila zate"** as one more
  section that is rendered only when the user has opted in (default off, so the default desktop layout has no empty
  slot or placeholder). Its internals are being built separately; the layout only needs a section slot and a feature flag
  (`lib/features.ts` exists) check.
- Slot "context" (right pane): Moj katalog is the default tenant. Catalog page viewer and product detail are alternates
  in Concept C. Saved totals stay visible in a footer of the pane regardless of tenant.
- Personalization output surfaces first in the chat (as today) and as a list in the left panel; it never replaces the saved
  list. If personalization adds "suggested for you" cards, they should reuse `ProductMiniCard` so they get "save" for free.
- Catalog browsing: in B it is a route (`/letak`) with the saved panel docked; in A it takes over the centre; in C it takes
  over the pane. In all three the "save" interaction is the same button (`ProductActions`) and the saved panel reflects it
  at once (section 6.3).
- A store locator (also being built separately) fits as another context-pane tenant in C and a left-panel entry in A; in B
  it stays a chat card. Layout needs only a stable pane API.

Rules that keep coexistence readable: one panel open per side at 1200-1365; a pinned right panel persists across routes
(because the shell is in `app/(app)/layout.tsx`, [V]); personalization is never the first thing in the right panel.

---

## 6. Suggested component structure

### 6.1 Saved-product state today [V]

- Single module-level store in `lib/store/store.ts`, a plain object plus a `Set` of listeners, exposed through
  `useSyncExternalStore` (`useStore`, :343-353). No React context or provider is needed to read it.
- `saved` is `SavedItem[]` = `{ productId, offerId, savedAt }` (`lib/types.ts:304`). **There is no quantity.** Totals assume
  one purchasable unit per product (`lib/savings.ts:1-10`, `collectionTotals`).
- Mutations: `saveProduct`, `removeProduct`, `toggleProduct` (:210-240) call `set()` which persists to `localStorage` and
  emits (:64-78). Persistence key is per account scope (`lib/store/persistence.ts`, `STORAGE_VERSION = 1`, :48).
- Cross-tab: a `storage` event handler reloads state (`store.ts:105-115`). No server storage of saved items; the chat API
  receives `savedProductIds` per request from the client (`app/api/chat/v2/handler.ts:71,100`).
- Consumers today: chat cards (`ProductActions`, `ProductMiniCard`), leaflet (`LeafletView`, `PageViewer`),
  `CollectionView`, `BottomNav`/`Sidebar` badges. All call the same store functions, so chat, viewer and list already agree.
- `AppShell` lives in `app/(app)/layout.tsx` and persists across navigation (`AppShell.tsx` header comment), and
  `hydrate(scope)` runs once there.
- Totals: `CollectionView.tsx:95` memoises `collectionTotals` from a joined id key; `CollectionSummary` renders it.
  The priced basket engine with quantities (`linePrice`, `basketTotals`, `lib/pricing/index.ts:98,114`) exists but is used
  only by the V2 chat tools (`priceBasket.ts`, `findRecipes.ts`), not by Moj katalog.

### 6.2 What the right panel needs for live updates [V gap analysis]

1. **Nothing for "live" itself.** Any component mounted anywhere under `AppShell` that calls `useStore()` re-renders
   immediately when chat, the leaflet viewer or Moj katalog calls `saveProduct`/`removeProduct`, in the same tab; other tabs
   follow through the `storage` event. This is the key reassuring finding: the panel is a new view on existing state.
2. **Extract `CollectionView`'s list + `CollectionSummary` into a reusable `SavedPanel`** (or a `SavedList` plus
   `SavedTotals`). Reuse `SavedRow`, `CollectionSummary`, `ListMenu`, `ProductSheet` content. Keep `CollectionView` as the
   mobile page.
3. **Quantities are not there.** If the panel is to show quantities, `SavedItem` needs a `packs` field, a store action
   (`setPackCount`), a persistence bump (`STORAGE_VERSION` 1 to 2 with a migration in `persistence.ts:175`), and
   `collectionTotals` must move to `linePrice`/`basketTotals`. That also changes mobile Moj katalog numbers and the
   `savedProductIds` contract with the chat API, so it is a product decision and a separate work item. Stage 1 should show the
   panel with today's one-unit semantics ("verified totals" = the existing `collectionTotals` rules, including the
   exclusion of expired offers and the `excludedCount` note). [J]
4. **Selector discipline:** `useStore()` returns the whole state, and conversations are in it. The panel should subscribe
   with a selector wrapper over `useSyncExternalStore` (or a memoised key as at `CollectionView.tsx:95`) so streaming chat
   messages do not re-render the list. A small `useSaved()` hook is enough; no new library.
5. **Highlight/toast behaviour:** `highlight` and toasts live in the same store (`StoreState`); the panel can scroll the
   new row into view by consuming `highlight` once (same nonce pattern as `PageViewer`).
6. **Context state (Concept C only)** does not exist: a tiny `useWorkspace()` store (`paneMode`, `panelOpen` per side,
   `pinned`) kept in `sessionStorage`/`localStorage` per account, separate from the saved store.

### 6.3 New versus reused

New (desktop only, loaded under the gate):
- `shell/DesktopShell` (grid, pane scroll owners, landmarks, skip links)
- `shell/DesktopNav` (top bar for B, rail for A/C) reading the same item list as `BottomNav`'s `ITEMS`
- `workspace/SavedPanel` (wrapper over extracted list + totals, collapse control)
- `workspace/useWorkspace` (panel state; C adds pane mode)
- C only: `workspace/ContextPane` (tabs, lazy leaflet host)
- A only: `workspace/BrowsePanel` (Domov content, catalogs, categories, discounts, personalization slot)

Reused as is: `ChatView`, `Composer`, `Welcome`, `MessageItem`, `ProductMiniCard`, `ProductActions`, `SavedRow`,
`CollectionSummary`, `CatalogPicker`, `PageViewer`/`LeafletView`, `Toasts`, and the whole store.

Needs a small refactor: `AppShell` (render `DesktopShell` vs. mobile shell by a client media query; to avoid hydration
mismatch use CSS-only switching for layout and mount-time `matchMedia` only for the panels' content), `CollectionView`
(extract list and summary), `LeafletView` (accept a "embedded" prop; today it reads `useSearchParams` and `router.replace`,
`LeafletView.tsx:199,317`, so embedding in a pane without a route needs a props/state variant).

### 6.4 State flow

```
chat / viewer / list  --saveProduct()-->  store.ts (saved[], persisted)  --useSyncExternalStore-->  SavedPanel, badges, rows
                                              |                                                    (selector hook, memoised)
                                              +--> localStorage (per account) --storage event--> other tabs
useWorkspace (panel/pane UI state, not business data)  -->  DesktopShell layout only
```

---

## 7. Estimated implementation complexity

Relative sizes only (S small, M medium, L large, XL very large). No day counts are claimed; they depend on the Figma and
on test scope.

| Item | A | B | C |
|---|---|---|---|
| Desktop gate + shell grid + pane scrolling | M | M | M |
| Re-pointing `--gutter` / unified width tokens | S | S | S |
| Carousel/rich-card width fixes | S | S | S |
| Right Saved panel (no quantities) | M | M | M |
| Left browse panel (Domov content refactor) | L | not needed | S (rail only) |
| Context pane + embeddable leaflet viewer | L (centre takeover) | not needed (route) | L |
| Workspace state + persistence of panel state | M | S | M |
| Quantities in saved items (optional, all) | M-L | M-L | M-L |
| Accessibility pass (landmarks, focus, keyboard, zoom) | L | M | L |
| Visual regression for mobile/tablet guarantee | M | M | M |
| **Overall** | **XL** | **M** | **L** |

Main risks:
- A: three-way scroll/focus complexity, the Domov refactor, 1280 laptops still cramped, highest Figma divergence risk.
- B: stays "two pages" for browsing; may feel like an incremental change to the product owner.
- C: pane-switching rules and trust (unexpected content changes), embedding `LeafletView` without routes, test matrix.
- All: hydration mismatches if the desktop shell is chosen by JS (use CSS switching); `position: fixed` + `overflow: hidden`
  root means any pane forgetting `min-height: 0` breaks scrolling; the iOS keyboard logic in `AppShell.tsx:109-155` must
  be left intact below the gate; accidental edits to shared CSS leaking into mobile (mitigated by gating plus screenshot diff).

---

## 8. Questions and recommendations for Agencija 101

1. Navigation model on desktop: persistent left sidebar, top bar, or rail? Which destinations are primary (Domov, Sparko,
   Moj katalog, Letak) and where do account/settings/history live (today in the drawer)?
2. Is Moj katalog allowed to be a persistent side panel on desktop, and what is its priority against the chat?
3. Maximum width and typographic scale for the chat column on desktop. Should assistant cards and bubbles share one width?
   (Today 440 vs 480 vs 680.)
4. Product card at desktop: carousel with arrows, grid, or both depending on context? Desired card size (today 94 px rail).
5. Catalog viewer on desktop: full page, docked beside the chat, or overlay? Is page-by-page viewing or a two-page spread
   (print-like) intended?
6. Should totals show per-list quantities? If so the interaction (stepper, unit) needs design; today it is one unit per item.
7. Where does "Priporocila zate" (opt-in, default off) live, and what does the off-state look like (nothing, or a prompt
   to enable)? Same question for the store locator.
8. Behaviour at 1024-1199 and for tablets: keep as today, or define a mid layout?
9. Behaviour at 125-200 % zoom: confirm that falling back to the single-column layout at about 1200 CSS px is acceptable.
10. Motion and density: how much panel animation is wanted (project honours `prefers-reduced-motion`)?
11. Accessibility targets: confirm WCAG 2.2 AA, minimum target sizes on desktop (project uses 44 px taps), and colour
    contrast tokens (`--c-focus`, ink scale).
12. Brand: logo placement and header content when a persistent side panel exists; keep the SPAR retail identity cues.

Recommendation for the agency: deliver desktop frames at 1280, 1440 and 1920 plus one 1100-1199 frame and one zoomed
(~1000 px effective) frame, with panel open/collapsed states and an empty/loading/error state for the saved panel.

---

## 9. Recommended next steps after receiving approved Figma designs

1. Compare the Figma navigation model with sections 2 and 4; confirm or change the Stage 1 / Stage 2 split with the
   product owner. Decide quantity semantics (6.2 item 3) and the gate value (1200) on real devices.
2. Capture baseline screenshots of every route at 360, 390, 768, 820, 1024 and the current desktop sizes (the mobile
   non-regression reference), and record keyboard/focus behaviour of the drawer and bottom nav.
3. Add the gate and tokens, `DesktopShell`, pane scroll owners, and the pane-relative `--gutter` behind a feature flag
   (`lib/features.ts` pattern) so it ships dark and can be switched per account for testing.
4. Fix carousel and rich-card widths under the gate (small, high-visibility win); screenshot-diff mobile.
5. Extract `SavedPanel` from `CollectionView`; add the selector hook; verify live updates from chat, viewer and list in one
   tab and across two tabs.
6. Build navigation (rail or top bar per Figma) and collapse behaviour; add landmarks, skip links, `aria-expanded`, focus
   management; test keyboard-only, screen reader smoke test, and zoom at 125/150/200 %.
7. Only then, if approved: left browse panel / context pane, embeddable leaflet viewer, personalization and store-locator
   slots.
8. Run moderated desktop sessions with the first build to test the [J] items above (is saved-list-visible useful, does
   panel swapping confuse, is 1200 the right gate); decide Stage 2 from observations, not from this document.
9. Release behind the flag to internal reviewers first, then widen; keep a one-step rollback (flag off returns the
   current layout).

---

### Verification summary

Verified from code: layout tokens and widths (section 1), breakpoints list, store design and persistence, absence of
quantities, V2 pricing engine location, landmarks, viewport zoom setting, route-based catalog state.
Design judgement needing user testing: every panel width, the 1200 gate, the recommended staging, the usefulness of a
persistent saved list, and adaptive pane behaviour.
Not verified: behaviour on real tablets with pointing devices, actual browser zoom rendering, performance numbers, desktop
share of users, rendered screenshots (the app was not run, per task constraints).

---

## Coordinator review (architecture)

- **Recommendation accepted**: Concept B shell first, context pane (Concept C) only after approved Figma. Concept A is kept as a
  1440+ option, not the default, because it degrades at 1280/1366.
- **Correction applied** in 1.4: breakpoints at 720 and 768 exist, but only in a demo card and the login page.
- **Risks to settle before any implementation**: (1) the `--gutter` redefinition with container units must be proven in a
  spike, because an element cannot query its own container and `--gutter` is consumed at several nesting depths; (2) the
  `pointer: fine` gate must be tested on an iPad with a trackpad and on touchscreen laptops; (3) at 200 % zoom a 1920 px
  window is 960 CSS px and falls back to the current layout, which is the desired reflow behaviour but must be stated to
  the agency; (4) quantities in Moj katalog are a product decision that changes mobile totals, so they are out of scope
  for a desktop-only stage.
- **Status**: proposal only. Nothing here is implemented or verified in a browser.
