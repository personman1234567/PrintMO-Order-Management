# UI Containers, Displays & Views Reference

## Use This When
- You are adding, modifying, or auditing any UI component, Kanban card tile, modal overlay, or display container in `index.html`, `renderer.js`, or `order-manager-web/`.
- You need to determine what data fields are rendered in a specific UI container and where those fields originate from in either the legacy Redis queue or the Shopify candidate adapter.
- You are adding new fields, badges, or buttons to collapsed order cards or detail overlays.

## Skip This When
- You are editing backend IPC handlers or main-process logic → read [IPC and storage](../architecture/ipc-and-storage.md).
- You are looking for current S&S API contracts → read [External APIs](../architecture/external-apis.md).

## Living Documentation Rule
> **MANDATORY MAINTENANCE CONTRACT**: Any time the UI layout, card tile structure, container contents, or modal fields change in the codebase, this document **MUST** be updated concurrently to match the live implementation.

## Section Map
- [Global Application Layout & Top-Level Containers](#global-application-layout--top-level-containers)
- [Collapsed Order Card Tile Specification](#collapsed-order-card-tile-specification)
- [Complete Modal Overlays & Display Inventory](#complete-modal-overlays--display-inventory)
- [Data Field Source & Pipeline Mapping Table](#data-field-source--pipeline-mapping-table)
- [Common Failure Modes & Recovery](#common-failure-modes--recovery)

---

## Global Application Layout & Top-Level Containers

The primary user interface is built as a three-column grid layout (`.container`) in desktop view, adapting to a tabbed navigation bar (`#mobile-tab-bar`) in constrained/mobile/Shopify Admin iframe views. The embedded web app normally uses the **Shopify board** only. Legacy Redis remains an isolated debug fallback at `?printmo_debug_legacy=1`; it receives the original queue shape, while Shopify maps the Worker board DTO into the renderer shape without reading or mutating Redis.

On the **Shopify board at desktop widths above 900px**, the middle panel becomes the tabbed **Supplies** workspace: `Build Order`, `In S&S Cart`, and `Ordered`. The existing `#blanks-section` is moved into that panel only for this candidate desktop presentation; the right panel then gives `#print-section` its full height. Legacy Redis and the mobile layout preserve the original placement. The diagram below is that retained Legacy/mobile base layout.

```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                                 PRINTMO ORDER MANAGER                                 │
├──────────────────────────┬───────────────────────────┬─────────────────────────────────┤
│ PANEL 1: ORDER PIPELINE  │ PANEL 2: CREATE BLANKS    │ PANEL 3: PRODUCTION FULFILLMENT │
│ (.panel.pipeline)        │ (.panel.create)           │ (.panel.fulfillment)            │
│                          │                           │ ┌─────────────────────────────┐ │
│ ┌──────────────────────┐ │ ┌───────────────────────┐ │ │ SUB-SECTION: BLANKS ORDERED   │ │
│ │ Header & Order Count │ │ │ Drag Drop Zone        │ │ │ (#blanks-section / #col-blanks)│ │
│ └──────────────────────┘ │ │ (#col-toOrder)        │ │ └─────────────────────────────┘ │
│ ┌──────────────────────┐ │ └───────────────────────┘ │ ┌─────────────────────────────┐ │
│ │ Ingested Cards Grid  │ │ ┌───────────────────────┐ │ │ SUB-SECTION: READY TO PRINT   │ │
│ │ (#col-received)      │ │ │ Picked Cards Container  │ │ │ (#print-section / #col-print) │ │
│ └──────────────────────┘ │ │ (#picked-cards)       │ │ └─────────────────────────────┘ │
│                          │ └───────────────────────┘ │                                 │
│                          │ ┌───────────────────────┐ │                                 │
│                          │ │ Batch Summary Drawer  │ │                                 │
│                          │ │ (.summary)            │ │                                 │
│                          │ └───────────────────────┘ │                                 │
└──────────────────────────┴───────────────────────────┴─────────────────────────────────┘
```

### Top-Level Containers

| Container Name | DOM Selector | Primary Responsibilities | Children / Sub-Containers |
|---|---|---|---|
| **Main Grid Shell** | `.container` | Outer responsive grid wrapper establishing 3 primary workspace columns. | `.panel.pipeline`, `.panel.create`, `.panel.fulfillment` |
| **Order Pipeline Column** | `.panel.pipeline` | Houses incoming unpaid/paid customer orders awaiting batch assignment. | Header count (`#pipeline-count`), Bundle controls, Cards container (`#col-received`). |
| **Draft Orders workspace** | `#drafts-view`, `#draft-orders-workspace` | Drawer destination alongside Orders, with its own lazy draft browse and protected artwork editor. | Shared workspace navigation and existing draft APIs; draft commerce remains separate from production. |
| **Create Blanks / Supplies Panel** | `.panel.create` | Legacy: interactive staging area for aggregating orders into S&S/SanMar batch orders. Shopify desktop: tabbed Supplies workspace. | Legacy/Build: drag target (`#col-toOrder`), picked cards grid (`#picked-cards`), batch summary (`.summary`). Shopify desktop also hosts the existing Blanks section (`#col-blanks`) for `In S&S Cart` and `Ordered`. |
| **Production & Fulfillment** | `.panel.fulfillment` | Legacy: split column managing active production states. Shopify desktop: full-height Ready to Print workspace. | Legacy: Blanks (`#col-blanks`) and Ready to Print (`#col-print`). Shopify desktop: Ready to Print (`#print-section` / `#col-print`) with **To Print** (`print`) and **Printed** (`completed`) tabs over one filtered card grid. |
| **Mobile Tab Bar** | `#mobile-tab-bar` | Bottom navigation bar active in mobile/Shopify Admin viewports (`<1400px`). | Navigation buttons (`Pipeline`, `Blanks Cart`, `Blanks Ordered`, `Ready To Print`). |

---

The candidate Production grid has a compact **Delivery** toolbar
(`#production-delivery-controls`, `#production-delivery-filter`) above its cards.
All delivery, Local pickup, Shipping and Other / unknown apply only to this grid,
including the Printed tab. Tab counts reflect delivery filtering; the garment
workload remains the entire To Print queue. List Filters also exposes Delivery.
Mobile Print uses `.mw-delivery`, and each mobile area's Filters sheet retains
its own delivery selection. Unknown methods are never inferred from an address.

## Collapsed Order Card Tile Specification

The embedded Shopify/provider board uses `order-card-presentation.js` and
`order-card-presentation.css` for recognition-first individual cards: a full
customer name (up to two lines), order/source/age, then a reserved media frame.
Desktop frames are 138px high and phone frames are 152px high, independent of
loading, available, unavailable or failed image state. Images remain uncropped;
outermost pixel strips extend into unused edges for mismatched image proportions,
softened with a 12px blur behind the sharp image. The canvas backing reuses the
loaded image without pixel readback, encoding or additional asset requests, and
repaints when the image or frame dimensions change.
When the preview is unavailable or failed, `order-garment-summary.js` groups the
existing line items by garment/style/color (combining sizes). A known garment
uses the owner's garment vectors from `Assets/garments/garment-icons.svg` in a
fixed color-family palette, with the
original product/color label and a plain additional-combinations count. It does
not fetch product swatches or require new Shopify scopes. Unknown products keep
the approved generic mark; unknown colors use neutral gray. Print-location marks
require an explicit group link or a single unambiguous garment group. No missing
assignment is inferred across mixed products. Garment, print and other counts
remain labeled below the frame. This presentation does
not infer artwork approval or production readiness. Known additional mockup
manifests expose a preview-count label; opening the card retains the existing
detail gallery. Shopify desktop Build Order uses compact rows with stable garment counts and a style summary. A single style may show its color count; mixed orders show the number of styles. Return moves an individual staged order to Order Pipeline through the existing reviewed move rules. The rest of the row remains a drag surface and opens detail on click. Selecting a staged order opens Items & financials with expandable product groups, recorded variant quantities, and the full order ledger. Shopify product IDs distinguish styles when available. Older items without IDs can use their recorded product titles. In S&S Cart shares a toolbar between its Cards/Garments controls and garment estimate.

The supplied icon set covers T-shirts, pocket T-shirts, long sleeves, crewneck
sweatshirts, hoodies, polos and hats. Hats use the supplied Front/Side pair;
unprovided categories retain their prior fallback. The sprite preserves the
owner's path geometry, themes its gray fills, and crops only the T-shirt back's
export margins. Dark garments use contrasting seam colors. One cached,
content-versioned sprite serves every card, without per-order catalog requests.

Print markers distinguish breast, chest, full front, back tag, half back and full
back. They are schematic location/type indicators, not production dimensions.
Recorded left/right sleeves use wearer orientation. Unspecified sleeve sides are
named in the existing caption rather than assigned to an arm. Caption labels
also expose the placement type without relying on rectangle size or color alone.

When no mockup exists, Order Detail expands the same vectors for every garment/color group; an actual mockup always takes precedence. The `Print placements` disclosure below the preview links print lines to selected garments and a location, or records included/custom printing without a separate print line. Controls stay out of collapsed cards. Assignments persist in canonical `printPlacements`; manual links override automatic links for the same print item. Unknown or removed print lines never invent a placement. Conflicting edits retain the newer saved assignment and require review rather than automatic overwrite.

Garment and print counts retain the original material icons, green only for
`In hand`, with the exact Detail material state beneath each quantity. Blanks
shows `Not recorded`, `In S&S cart`, `Ordered`, or `In hand`; prints shows
`Not recorded`, `On saved sheet`, `Ordered`, or `In hand`. Cards, desktop List,
mobile work-area rows and Detail share `OrderBoardModel.materialForOrder` and
`MATERIAL_OPTIONS`. Physical availability takes precedence over Ordered, then
saved-sheet preparation or the canonical blanks-cart stage. Intermediate card
labels are amber; unrecorded states are neutral. Both materials remain visible
on mobile Supplies rows alongside any receiving quantities. Receiving/allocation
warnings remain independent. Saved-sheet changes invalidate retained board
cards, including reversals; no detail fetch is needed to show these states.
Legacy Redis retains its original presentation. Material states never establish
artwork approval or production release.

Loading uses the full-color approved mark with a separate SVG scan bar clipped
over the list rows. An unclassified order with no preview uses a smaller muted
static mark and `No preview available`. Failed lookups or image reads use
`Preview could not load`, with no scan bar; failure is never evidence of absent
artwork. Manual lookup results settle per order, including overlapping queue
pages and detail refreshes, and do not reset a confirmed empty state on polling.
Bulk requests respect the Worker's 250-order cap; omitted results are failures.
Late manual responses reconcile against the current order snapshot so they
cannot replace newer Designer previews with an old empty DTO. The real preview
selectors exclude the decorative SVG image when attaching signed image URLs.

Production cards retain receiving status and show the
printed-garment fraction plus a progress track. Preview arrival fades once;
only visible loading frames animate their small print-sheet mark, pausing in a
hidden document and respecting reduced motion. Polling does not animate card
entrances or financial values. The shared renderer's per-asset updater calls
`refreshPreview` after private-ticket hydration, preserving the reserved frame.

Source labels and supplier/receiving statuses are plain metadata, without pill
backgrounds. The production header stays white as part of the single card.
The redundant prints-pending warning is omitted on the candidate board; material
readiness remains visible beside its quantities. Candidate cards expose a card-wide right-click/keyboard menu, including artwork; only mobile retains the visible **Actions** control. The menu provides a Copy submenu, reviewed production moves, **Prints** and **Blanks** status submenus, eligible printed-count editing, and confirmed **Remove from board**. Material branches display the current label; each submenu checks the saved choice with `menuitemradio`. Arrow keys navigate all choices, and mobile uses the existing Back/single-panel pattern. Selecting another state saves directly through the shared readiness adapter and refreshes the overview without opening Detail. The existing detail removal remains available. Candidate removal archives PrintMO state without deleting the source order; Legacy deletion is excluded and no Undo is promised.

The shared Actions menu has an order/customer/source header, aligned 16px outline
icons on primary commands and dividers around the material controls. Exact saved
material values sit beside their labels, wrapping beneath at narrow phone widths.
Neutral expanded-parent styling, a keyboard-only blue focus ring and persistent
radio checks distinguish navigation from saved state. A bounded
`.order-action-scroll` child preserves access in short viewports without removing
the outer hover bridge. Slow material saves use a single order-specific status
message through `data-order-action-saving`; generic dashboard save feedback stays
suppressed for that action.

An **Order Card** (`.pipeline-card`, `.card`) is the fundamental visual unit displayed in Kanban columns *before* a user clicks to open the Order Detail overlay.

```
┌──────────────────────────────────────────────┐
│  #1001 (Order Name)         [ 2h ago ] (Pill)│ ─── Header Bar (.card-header)
├──────────────────────────────────────────────┤
│  Customer Name (John Doe)                    │
│  [ Mockup Artwork Thumbnail Preview ]        │ ─── Body Container (.card-body)
│  📦 12 Items   🖨️ 24 Prints                  │
├──────────────────────────────────────────────┤
│  Total Items: 12        [ 75% Complete ]     │ ─── Footer Bar (.card-footer)
└──────────────────────────────────────────────┘
```

### Card Elements & Data Sources

Shopify candidate cards with nonempty customer item instructions display a neutral `Item instructions` indicator in the existing status area. Instruction text stays inside order detail. Legacy and Etsy cards do not gain this indicator.

| Visual Component | DOM Class / Element | Information Displayed | Data Source & Logic |
|---|---|---|---|
| **Header Bar** | `.card-header` | Order identifier & time-ago pill. | Background color reflects status enum or bundle state (`.bundle-card`, `.status-yellow`). |
| **Order Name / ID** | `.card-header h3` / `.cust-name` | Shopify Order Name (e.g., `#1001`) or Bundle Label (e.g., `1001-1003`). | Source: `order.name` (or `order.bundle` if grouped). |
| **Time-Ago Pill** | `.time-ago-pill` | Relative elapsed time since creation (e.g., `15m ago`, `2d ago`). | Source: Computed dynamically from ISO-8601 timestamp string `order.created_at`. |
| **Delete Trigger** | `.delete-btn` | Circle trash icon button (`×`). | Source: Calls `window.api.deleteOrder(orderName)`. Hidden when in bundle mode. |
| **Customer Title** | `.cust-name` | Full customer name or custom customer label. | Source: `order.customer` or `order.shipping_address.name` (editable via Name Modal). |
| **Mockup Slot** | `.mockup-slot` | Product artwork thumbnail preview image on Pipeline, In S&S Cart/Ordered, and Ready to Print cards. Ready to Print reserves the slot from first paint and shows loading, available, or unavailable state without changing card height. Its accounting badges mount in a separate status region so they cannot create extra grid rows or displace progress. | Source: first manual R2 mockup, otherwise the first private Designer Studio mockup resolved progressively after first paint. |
| **Garment Count** | `.counts .count-items` | Garment icon + total apparel piece count. | Source: Calculated by summing `item.qty` for all line items in `order.items`. |
| **Print Count** | `.counts .count-prints` | Printer icon + total print impressions needed. | Source: Calculated by inspecting `order.items[].prints` or print location tags. |
| **Footer Bar** | `.card-footer` | Item count summary or production progress. | Displays item total; on `Ready To Print` cards (`.print-card`), displays percentage complete progress bar (`75%`). |
| **Target date / Rush** | `.order-schedule` beneath the card header; `.target-date-badge` and `.order-rush-marker` | Optional internal finish-by day with the actual date retained, plus explicit rush-service priority. List keeps the date in Due / Age and Rush beside identity. | `production.targetDate` and positive-quantity rush-service commerce lines; completed/history dates stay neutral. See [Manual target dates](../workflows/order-ingestion-kanban.md#manual-target-dates) for source and save boundaries. |
| **Prints pending blocker** | `.blanks-prints-pending` within the Ready to Print card status region | Shows `Prints pending · do not press` when a Ready to Print order lacks ready prints. | `printsStatus` from canonical production readiness; the Worker also rejects printed-count increases until prints are ready. |

The **Receive Batches** dialog (`#blanks-receive-overlay`) has shipment search by S&S order number, invoice number, Print-MO PO and tracking number; an outside-purchase form with explicit customer-order selection; a shipment-reference form; a one-action full-box check-in; per-line receiving controls; shared-SKU allocation confirmation; and a newly-complete review/move panel. Outside-purchase creation links an existing supplier purchase and never submits another S&S order. The Move action checks current payment and stage before moving each newly complete card.

---

## Complete Modal Overlays & Display Inventory

Below is the complete inventory of all 10 modal overlays and secondary screens embedded in `index.html`.

### 1. Order Detail Workbench (`#detail-overlay`, `#detail-card`)

At Shopify/provider phone widths (up to 900px), `mobile-order-detail.js` composes
the existing live sections as a light blue job sheet. Only Back/order identity
and Order, Production, Fulfillment, More navigation remain fixed outside the
single `#detail-content` scroller. Order opens with customer, authoritative total,
payment, explicit delivery method and fulfillment status, then the existing
combined proof and verified item context. The preview counter reveals the same
thumbnail chooser; enlargement retains the canonical combined image. Two actual
commercial rows open first, with their instructions and an in-place expansion
for the complete ledger. Charges and payment are disclosed below, with Shopify
discounts identified as included rather than deducted again. Unknown facts remain
unknown. Production retains readiness/progress, design files, instructions,
stock, garment cost and the prior workflow overview. More exposes Customer,
Activity and existing authorized actions. The controller relocates live nodes
with return anchors, restoring their original positions on close, source change
or desktop resize; desktop and Legacy layouts retain the original composition.

The Shopify/provider selected mockup reuses the board's approved shirt/list mark
and clipped scan-bar animation while fetching detail or loading the image.
Confirmed absence and failed previews use distinct static states. Loading motion
pauses offscreen, in hidden documents, and for reduced motion. Full-size opening
is available only after the selected real image has loaded; late events from a
previous selection cannot replace the current preview.

For Shopify details, selected-file item instructions appear in the design inspector and the complete grouped instructions remain available in the All item instructions disclosure below artwork; they also appear once beneath their associated garment group in Items & financials. Legacy presentation retains the existing section placement. Empty instructions create no section or placeholder. Each entry uses the optional customer item name, product/color, and size quantities; multiline text wraps naturally without an internal scroller. These instructions are distinct from the whole-order customer checkout note and editable internal production notes.

The shared renderer reads `_designer_item_instructions` from Shopify custom attributes and deduplicates identical text within `group_id`. Display consolidation preserves separate Designer garment groups even for identical SKUs and variants. Conflicting instruction text is retained with its corresponding sizes; missing group IDs keep line-item association. Zero-current-quantity rows do not contribute instructions. Both initial and canonical-detail rendering use the same helper, and customer content is inserted as plain text. The implementation is code-verified; mobile visual acceptance remains owner-tested.
- **Purpose**: Responsive order workbench for production decisions and Shopify commerce inspection. Desktop uses a modal split canvas; mobile uses a drill-in screen beneath the persistent workflow navigation.
- **Displayed Data & Topology**:
  - **Desktop Header Bar** (`#detail-header`, `#detail-header-bar`): Order identifier (`#detail-order-id`), customer name (`#detail-header-customer`), financial and fulfillment badges (`#badge-financial`, `#badge-fulfillment`), received timestamp (`#detail-timestamp`), item and total summaries, readiness summary, and the canonical close control (`#detail-close`). Shopify desktop details keep the overall garment estimate (`#detail-header-garment-cost`) visible across tabs; selecting it opens/focuses cost details in Items. Mobile keeps that disclosure under Production. Saved captures, partial known totals, unavailable/loading values, and changed capture quantities are distinguished from the commerce total.
  - **Always-visible Production Pane (~39% desktop)** (`#detail-left-pane`):
    - **Order Artwork** (`#detail-mockups-strip`): At desktop Shopify-board widths, the selected preview (`#detail-mockup-feature`, `#detail-mockup-main`) derives its frame from the image's intrinsic aspect ratio and caps it to the production pane or a bounded working height. This preserves square, 16:9, and uncommon horizontal artwork without cropping or a misleading empty stage; the image-led frame is followed by a horizontal thumbnail track (`#detail-mockups-track`) and source-aware item context (`#detail-mockup-context`). The context aggregates every garment-size quantity in the selected artwork's product-and-color scope, so a mockup linked to one size represents the other sizes of that same garment color too; unlinked manual artwork is explicitly labeled as order-level rather than assigned to a garment. Upload and paste controls remain available. Selecting a thumbnail updates the large preview; the large preview opens the asset viewer.
    - **Production Progress** (`#detail-production-card`): Progress bar and printed-piece count, immediately responsive `+1 Print`, custom quantity, and visible save feedback. Rapid increments keep one mutation in flight and coalesce to the latest desired count. The custom dialog validates an absolute printed total, provides stepper and `Mark all printed` actions, and reaching the garment total atomically persists the count with canonical `completed` stage.
    - **Materials** (`#ready-controls`, `#material-status-tracking`): Candidate details use compact Prints/Blanks state menus with immediate revision-safe saves and Undo. Physical In hand is independent of Ordered; saved-sheet preparation is separate from artwork approval and supplier history. Legacy retains its existing controls. The current polish separates the Materials heading from Printing progress, uses 184px/44px triggers, Material Symbols SVG chevron/current check, and a focus-contained native top-layer menu with collision bounds and menu-first Escape; no status semantics change.
    - **Customer & Shop Instructions** (`#detail-notes-wrapper`): Customer name, compact instructions preview, inline desktop editor, and the expanded notes viewer. This production-critical context remains visible while other tabs change.
  - **Tabbed Workspace (~61% desktop)** (`#detail-right-pane`):
    - **Accessible Tabs** (`#detail-tabs-header`): Action Blue active line, click navigation, arrow-key navigation, and synchronized `tab`/`tabpanel` ARIA state.
      1. `Overview` (`#tab-overview`, default): On the Shopify board, incoming garments, the shop target date and active attention reasons. The panel groups this order’s garments by verified S&S box with warehouse, tracking, ETA, size counts and thumbnails from artwork linked to those lines. Open the purchase summary for all boxes on a shared purchase. Unresolved items stay separate. Carrier delivery and confirmed check-in are distinct counts. The header retains the order facts. The legacy view retains its workflow summary.
      2. `Items & financials` (`#tab-items`): Presentation-consolidated line items lead the workspace, with explicit garment/print counts and compact per-variant receipt statuses. On the Shopify board, a garment row shows its linked mockup beside the description or below the quantity on phones. Grouped lines must share the same artwork. Ambiguous and unlinked rows stay text-only. Receive garments reveals existing inline quantity editors and Receive Batch/Batches; Hide receiving conceals editors without implicitly saving or discarding typed input. Save/Enter and immediate stepper commits retain batch authority and feedback. Commerce totals follow the table, then a closed garment-cost disclosure with source, exclusions, saved/current distinction, retries, and breakdown. Tultex 202 stock (`#shelf-allocation`) sits below the main item section as a closed disclosure with a compact variant table; review/cancel/lock messages remain visible. Reservation, physical pull/return, supplier availability, and stock authority remain distinct. Production's Manage blanks opens/focuses this disclosure. Desktop table headings are sticky in the existing outer scroll owner; mobile uses the existing grouped-row arrangement.
      3. `Production` (`#tab-production`): On Shopify orders the shared **Artwork note** appears first and the read-only **Customer checkout note** follows. Both wrap and preserve line breaks. Empty notes take no space. **Add artwork note** and **Edit** open an inline editor. Save an empty note to clear it. The byline uses the last note edit, with You or Your partner when the embedded account is identifiable. A conflicting update stays visible above the local draft for review. **For print** lists the actual placements with thumbnails. The inspector keeps the full filename, preview, download, dark background, garment assignments, relevant item instructions and reassignment warnings. The file menu moves files to **References** and restores them. Multiple files can share one placement. A new upload never automatically reclassifies an earlier file. The existing mockup rail remains independent. Add design or file drop stages SVG, PNG, JPG, and WebP files (50 MB each) for explicit batch placement review and Upload designs. Uploads run sequentially; failed or interrupted files remain staged and already saved filenames are identified. Retry skips acknowledged saved files. Only manually uploaded files offer confirmed Remove under More file actions. History is read-only. A compact blank summary links to Items via Manage blanks, while Stage, Bundle, Revision, and update time live in the collapsed Production details disclosure. The desktop tab pane and mobile detail-content remain the vertical scroll owners; the file list/inspector has no nested vertical scroller.
      4. `Fulfillment` (`#tab-logistics`): Shipping address and tracking.
      5. `Customer & order` (`#tab-customer`): Customer contact, addresses/order context, protected-data fallback states, and commerce metadata.
      6. `Activity & exceptions` (`#tab-activity`): Current production-attention reasons, Shopify order activity, and PrintMO production history.
  - **Mobile adaptation**: `#detail-content` is the sole vertical scroll owner and resets to its top whenever a detail opens. The global Orders, Blanks, Print, and Storage command surface remains visible above Detail; the Detail header exposes a labeled `Back` control. Back preserves the originating workflow stage, board scroll position, and card focus, while selecting a global stage closes Detail before navigating. The covered board is inert, but the global command surface remains interactive and participates in keyboard focus containment. The right workspace pane is ordered before the artwork/production rail so the default Overview, recorded attention, and navigation recommendation appear immediately; all artwork, notes, readiness, and production controls remain available below. Tabs scroll horizontally and remain sticky within the workbench, readiness milestones become full-width sequence rows rather than compressed side-by-side labels, design groups collapse to one column, and safe-area padding is honored. Detail actions and secondary controls enforce the 44px target at mobile widths regardless of pointer emulation.
  - **Surface-specific file access**: The desktop detail retains the legacy aggregate `#detail-files-btn` and attachments modal. The Shopify web detail intentionally omits that button because mockups and design files render inline. Shared renderer code treats `#detail-files-btn` as optional.

- **Current reliability and semantic boundaries**:
  - Shopify Items/detail visual finish uses a shared pale-blue financial header with larger amounts, pale-blue table headings, descriptive columns wider than SKU, a compact right-aligned commerce summary, and a tinted `.garment-cost-detail-body` inside the existing disclosure. Cost, stock, and tax summaries share drawn chevrons; the tax count is plain text. These are presentation changes within existing allocation and cost semantics; the header retains full-width composition at intermediate desktop sizes.
  - Overview shows the optional **Finish by** date with weekly navigation, a direct date picker on the month heading, an order board preview, Save date, Clear date, and Cancel. History is read-only. The card badge uses the saved production field and Chicago calendar-day boundaries; it is independent of Shopify shipping/fulfillment promises.
  - Overview reads the receiving index by immutable order identity. Check S&S refreshes carrier information independently of physical receiving. Link S&S order and Review & check in open the existing apparel batch workflow. Only an explicit full material confirmation can trigger the [receipt-based move to To Print](../workflows/blanks-batching.md#saved-material-purchase-batches).
  - The readiness summary is deliberately scoped to `Materials marked ready`. It reflects only the two Blanks and two Prints Ordered/Ready sequences and does not claim approved artwork, an ordered/received gang sheet, quantity reconciliation, quality acceptance, or formal work release.
  - Canonical detail hydration adopts the canonical revision, printed count, and all four readiness flags into the local control model before repainting production controls and save baselines.
  - Inline desktop note drafts are keyed by provider-aware immutable order identity. Close, backdrop, and the editor's first Escape preserve that order's draft; explicit Cancel discards it; save clears it. Opening another order never exposes or saves the previous order's draft.
  - Shopify/Etsy candidate customer names are visibly source-managed and do not expose the legacy name-edit mutation. Legacy writable records retain the existing editor.
  - Dialog wrapping excludes hidden, inert, negative-tabindex, and zero-geometry controls; the inline notes editor owns its first Escape. Closed detail content leaves layout, the clipped Upload input transfers visible focus to its label, and programmatic tab scrolling respects reduced motion.
  - These repairs are source- and automated-contract verified. Authenticated keyboard, screen-reader, populated-detail, and mobile geometry acceptance remains tracked in the linked Digital Traveler plan.

### 2. Batch Order Summary Drawer (`.summary`)
- **Purpose**: Displays pre-submission totals for blank apparel orders staged in `#col-toOrder`.
- **Displayed Data**: Picked order count, line item quantity total (`#cart-total`), summary list (`#summary-list`), and action buttons: `Clear` (`#clear-picked`) and `Submit To S&S` / `Submit To SanMar` (`#order-submit`).

### 3. File Attachments Modal (`#files-overlay`, `#files-modal`)
- **Purpose**: Upload, view, or remove file attachments (PDFs, artwork proofs, vectors, raster images) associated with an order.
- **Displayed Data**: Interactive drag-and-drop zone (`#file-drop`), file list grid with thumbnail previews (`#file-list`), and control buttons (`#files-remove-btn`, `#files-delete-btn`, `#files-cancel-btn`).

### 4. Production Notes Editor Modal (`#notes-overlay`, `#notes-modal`)
- **Purpose**: Multi-line text editor for modifying order-level shop instructions.
- **Displayed Data**: Textarea element (`#notes-input`) pre-populated with `order.notes`, an inline Saving/failure status that preserves input and offers retry, and `Confirm` / `Cancel` buttons.

### 5. Customer Name Editor Modal (`#name-overlay`, `#name-modal`)
- **Purpose**: Inline editor for changing displayed order/customer names.
- **Displayed Data**: Text input (`#name-input`) pre-populated with `order.customer`, and `Confirm` / `Cancel` buttons.

### 6. Print Progress Input Modal (`#progress-overlay`, `#progress-modal`)
- **Purpose**: Modal prompt for manually setting the exact completed item count.
- **Displayed Data**: Numeric input field (`#progress-input`) with `min="0"` bound to `order.total_items`, and `Confirm` / `Cancel` buttons.

### 7. Full-Screen Notes Viewer Modal (`#view-notes-overlay`, `#view-notes-modal`)
- **Purpose**: Read-only, expanded view for lengthy order notes or customer instructions.
- **Displayed Data**: Pre-wrapped text paragraph (`#view-notes-text`) displaying full un-truncated notes content.

### 8. High-Resolution Asset Viewer Lightbox (`#asset-viewer`)
- **Purpose**: Full-screen modal overlay for zooming and inspecting high-resolution artwork files and mockups.
- **Displayed Data**: Centered image element (`#asset-viewer-img`) with close button (`#asset-viewer-close`).

### 9. Bundle Manager Overlays (`#bundle-overlay`, `#bundle-name-overlay`)
- **Purpose**: Grouping multiple orders into a single consolidated production bundle.
- **Displayed Data**:
  - `#bundle-name-modal`: Text input (`#bundle-name-input`) for entering a bundle name.
  - `#bundle-modal`: Title header (`#bundle-title`), grid container displaying child cards (`#bundle-cards`), and `Destroy Bundle` button (`#bundle-destroy`).

### 10. Full-Screen Column Overlays (`#blanks-overlay`, `#print-overlay`, `#blanks-section.fullscreen`, `#print-section.fullscreen`)
- **Purpose**: Expands `Blanks Ordered` or `Ready to Print` columns into a dedicated 5-column full-screen view for shop-floor display monitors.
- **Displayed Data**: Scaled 5-column grid layout of active cards with full-screen toggle buttons (`#blanks-fullscreen-btn`, `#print-fullscreen-btn`).

---

## Data Field Source & Pipeline Mapping Table

This table maps the established renderer contract to its visual destinations. In Legacy Redis mode these fields come from `shopifyOrdersQueue`; in Shopify board mode `order-manager-web/web-shim.js` derives the commerce fields from Shopify/D1 DTOs and the writable production fields from the canonical Shopify metafield.

| Data Field (JSON Schema) | Type | UI Destination & Element ID | Rendered Transformation / Format |
|---|---|---|---|
| `order.name` | String | Card Header, `#detail-order-id` | Displayed directly (e.g. `#1002`). |
| `order.customer` | String | Card `.cust-name`, `#detail-cust-name` | Displayed as customer name header. |
| `order.created_at` | String (ISO) | Card `.time-ago-pill`, `#detail-timestamp` | Converted to relative time string (e.g. `4h ago`) or formatted date. |
| `order.status` | String (Enum) | Column placement (`#col-received`, `#col-blanks`, `#col-print`) | Determines card's column container and color status class. |
| `order.items` | Array | Card `.counts`, `#detail-items` tbody, `#summary-list` | Iterated to render table rows (`Qty`, `Title`, `Variant`, `Price`) and sum garment counts. |
| `order.items[].qty` | Number | Card `.count-items`, `#detail-items td:nth-child(1)` | Summed for total items; displayed per line item. |
| `order.items[].price` | Number/String | `#detail-items td:nth-child(4)` | Formatted as currency `$XX.XX`. |
| `order.total_price` | Number/String | `#detail-total` | Formatted as currency `$XX.XX` total. |
| `order.total_discounts` | Number/String | `#detail-discount` | Formatted as currency `$XX.XX` discount. |
| `order.notes` | String | `#detail-notes`, `#notes-input`, `#view-notes-text` | Rendered as text; defaults to `No special instructions` if empty. |
| `order.printed_count` | Number | `#progress-bar`, `#progress-text`, Card Footer progress | Calculates percentage: `(printed_count / total_items) * 100%`. |
| `order.files` | Array (Base64) | `#file-list`, `#detail-design-panel` | Rendered as clickable image thumbnails or PDF icon placeholders. |
| `order.mockup` | String (Base64) | Card `.mockup-slot`, `#detail-mockups-track` | Rendered inside `<img>` tag as base64 data URL. |
| `order.bundle` | String/Boolean | Card `.bundle-card`, `#bundle-title` | Alters card styling to blue bundle style and displays bundle name. |

## Common Failure Modes & Recovery

| Failure | Cause | Recovery |
|---|---|---|
| Documented selector does not exist | UI inventory drifted after a refactor | Update this reference in the same task and run `npm run docs:check`. |
| Candidate-only styling changes Legacy Redis | Source scoping was removed | Restore `body[data-order-source="shopify"]` or equivalent candidate scope. |
| Shopify desktop shows multiple Supplies bodies or a wide single card | A final dashboard layout rule overrode the tab visibility or two-column grid | Keep explicit candidate-scoped inactive-body hiding and `repeat(2, minmax(0, 1fr))` queue grids in the final desktop layer. |
| Card field is fetched through rich detail during board load | Summary/detail boundary was ignored | Add the bounded field to the proper summary contract or defer it until detail opens. |
| Mobile content is clipped | Fixed shell has no explicit inner scroll owner | Preserve the routed mobile detail scroll contract. |
