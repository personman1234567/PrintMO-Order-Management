# Order Ingestion and Shared Kanban Workflow

## Use This When

- You are changing order enrollment, shared board rendering, stage transitions, card drag/drop, or detail opening.
- You need to understand how Legacy Redis and Shopify-board data reach the same renderer without sharing mutation authority.

## Skip This When

- You are changing supplier aggregation or submission → read [Blanks batching](blanks-batching.md).
- You are changing Electron transport → read [IPC and storage](../architecture/ipc-and-storage.md).
- You are changing Shopify production ownership or D1/R2 → read [Shopify-primary data plane](../architecture/shopify-primary-data-plane.md).

## Section Map

- [Order Enrollment](#order-enrollment)
- [Shared Board Render and Mutation Flow](#shared-board-render-and-mutation-flow)
- [Stage and View Semantics](#stage-and-view-semantics)
- [Card and Detail Interactions](#card-and-detail-interactions)
- [Manual Target Dates](#manual-target-dates)
- [Common Failure Modes & Recovery](#common-failure-modes--recovery)

## Order Enrollment

```mermaid
sequenceDiagram
    autonumber
    participant Commerce as Shopify / Etsy
    participant Worker
    participant Canonical as Shopify metafield
    participant D1 as D1 projections / Etsy production
    participant Legacy as Legacy adapter / Redis

    Commerce->>Worker: verified source read or paid event
    Worker->>D1: deduplicate and update source-isolated projection
    alt Shopify order
        Worker->>Canonical: create production metafield when absent
    else explicitly enrolled Etsy order
        Worker->>D1: create revisioned provider production state
    end
    opt LEGACY_INGEST_ENABLED=1 before cutover
        Worker->>Legacy: forward isolated legacy enrollment
    end
```

Candidate enrollment and legacy fallback ingestion may coexist before cutover, but their reads and mutations remain isolated. Automatic Etsy enrollment remains off during the synthetic/manual pilot.

## Shared Board Render and Mutation Flow

The desktop and embedded clients reuse the board renderer through different adapters:

```mermaid
flowchart LR
    Legacy["Legacy Redis view"] --> LegacyAdapter["legacy window.api adapter"]
    Candidate["Unified Shopify/provider page"] --> CandidateAdapter["source-aware web-shim adapter"]
    LegacyAdapter --> Renderer["shared renderBoard / openDetail"]
    CandidateAdapter --> Renderer
    Renderer --> LegacyMutation["legacy mutation route"]
    Renderer --> CandidateMutation["canonical production mutation"]
```

- Legacy mode maps legacy queue objects into the renderer and persists through authenticated `/legacy/` routes.
- Candidate mode maps bounded Shopify and enrolled-provider DTOs into the renderer and persists through the same versioned production endpoint surface. Shopify writes remain canonical in its app metafield; Etsy pilot writes remain canonical in provider-owned D1 state.
- Cards and detail headers carry an always-visible source text badge. Etsy also uses an orange rail; synthetic fixtures add a separate `TEST` badge, so color is never the only source signal.
- Supplier batching remains Shopify-only. The adapter rejects an S&S submission containing an Etsy order, and Etsy pilot artwork upload remains disabled until a provider-safe asset contract exists.
- Source selection is a view/adapter choice, not a copy or dual-write operation.
- Candidate queue loads are generation-guarded. Within affected columns, unchanged cards retain their DOM and loaded previews; version-only acknowledgments do not recreate cards. Reused cards open the latest DTO by provider and immutable order identity.
- Slow private assets hydrate after commerce/production cards are usable.

The embedded candidate List uses the same cached board snapshot; an explicit
`?printmo_list_preview=0` keeps Board as the rollback layout. Legacy remains
Board. Its controller reads `getOrderManagerBoardSnapshot()` and existing
board/accounting events, with a read-only supplier getter from the batch cache.
Browsing does not fetch queue/detail or write production state. Opening a row
resolves its latest immutable identity and uses the existing shared detail path,
including that path's normal on-demand hydration.

The pure `order-board-model.js` shares quantities, printable progress and
Pipeline triage. Search covers order number, customer and bundle only. Additional
filters combine with AND; stage counts reflect search/additional filters before
stage selection. In-memory query, sort and filters survive Board/List, Draft
Orders and detail. Closing detail restores focus/scroll; when the order leaves
results, the nearest surviving row receives focus and the list announces it.

The eight-column desktop table has sticky headings; below 1200px, stacked rows
retain the same facts inside the list's vertical scroller. Counts remain individual
bundle members, material milestones do not imply artwork approval or release,
and supplier delivery does not imply received or allocated garments. Missing
financial/receiving data stays unknown. List selection uses explicit reviewed
workflow actions; see the
[staged list-view plan](../future-plans/order-dashboard-list-view-plan.md).

Individual candidate cards and rows expose **Actions**, also available by
right-click on noninteractive surfaces. The shared menu offers **Copy** (source
order number, operational customer name, complete canonical line items, shipping
address and email), reviewed production-stage moves, **Prints** and **Blanks**
status submenus, **Set/Edit target date…**, **Edit shop instructions…**, eligible printed-count editing, and confirmed **Remove from
board** for eligible Etsy orders only. Material branches show the current state;
radio options share Detail's exact choices and `OrderBoardModel.materialPatch`.
The current choice is a no-op. A different choice saves through `api.updateReady`
using the clicked order's immutable provider/order identity and the existing
serialized revision/idempotency path, which repaints cards and lists. Pending
saves block duplicate commands; failures retain the saved state and show retry
guidance. Read-only/history/fulfilled orders cannot change materials. Blanks
choices retain Detail's canonical-stage effects; no supplier order is placed.
Removal archives the Etsy production record without deleting or fulfilling its
source order. Shopify/PrintMO orders and unknown sources cannot be removed by this
action; the shared adapter and Worker enforce the same restriction. Existing
archived history is preserved. No Undo is promised. Copy uses already-loaded
canonical facts, preserves per-line variants/services, and treats fresh nulls as
unavailable rather than falling back to stale contact data. No menu-open fetch or
new protected-data access occurs. Links, images, editable controls and selected
text retain native menus; keyboard and mobile use the same visible Actions.

Date and shop-instruction shortcuts open the clicked order through the normal
detail path and await its existing canonical hydration promise once. They enter
the current date editor or notes editor (the existing notes dialog on mobile),
preserving drafts, cancel/save behavior and target-date conflict handling.
`OrderDetailEditors` selects the section's current workspace after mobile
relocation. Closed/replaced detail, source/view changes, failed hydration and
read-only orders cannot enter an editor through a delayed shortcut. Opening the
menu or entering an editor never saves a value.

The shared menu uses monochrome primary-action icons, an order/customer/source
header, and quiet dividers around the material pair. Material labels and exact
saved values are separate; In hand alone uses green text. At narrow phone widths
values wrap below their own label. An expanded parent has a neutral background,
keyboard focus uses a blue ring, and saved material selection retains a check
independently of hover. Keyboard and reduced-motion navigation stays immediate;
pointer transitions retain 125ms entry and 80ms exit. Child menus have a bounded
inner scroll surface while their outer hover bridge remains intact. Incidental
pointer movement cannot hide a keyboard-focused child, and deliberate branch
changes keep focus on a visible control.

Material saves set `data-order-action-saving` while pending, so the shared
dashboard feedback is suppressed in favor of one order-specific saving/result
announcement. Saving feedback remains visible until settlement. Failures preserve
the saved material state and report the target order; no extra mutation is made.

The card accessibility **Move back** and **Move forward** buttons are mobile-only (through 900px).
Desktop keeps reviewed Actions/keyboard movement and drag/drop; other Back
navigation and the forward control retain their behavior.

Candidate moves are optimistic and atomic:

1. Derive the complete destination stage.
2. Snapshot local status fields.
3. Repaint immediately.
4. Send one canonical production patch with expected revision and idempotency.
5. On one `VERSION_CONFLICT`, adopt current state and retry at most once when still needed.
6. On terminal failure, restore the snapshot and show a non-blocking error.

Overlapping moves layer the latest local intent over server-confirmed production
state. Older acknowledgments cannot pull a card out of its newer destination;
failure restores the latest confirmed state. Bundle persistence settles every
member before reporting failure, retaining acknowledged member changes. Existing
canonical version checks, serialization and conflict reconciliation remain in use.

Production and Ordered drops skip supplier-accounting lookups because those
destinations cannot require batch-membership correction. Moves back to Pipeline,
Build Order or In S&S Cart retain the accounting lookup and correction choice.
Local visual updates reuse cached accounting; queue refreshes and explicit
receiving/batch operations remain responsible for hydrating supplier records.

Background queue paints defer while dragging, checking a batch or saving a move,
then refresh once the interaction settles. Local moves still paint immediately.
Loading feedback appears only after a short delay, without changing card size or
material-status colors. Desktop drops use one interruptible 180ms translation;
save acknowledgment does not replay an entrance. Reduced motion is immediate.

Accepted desktop drops retain the drag copy and temporary target slot until the
optimistic board paint, including while a required batch lookup/review is pending.
The original card stays visually hidden in that interval. Only the explicit move
paint completes the handoff and runs the layout adjustment; loading/status DOM
mutations cannot trigger it early. Cancellation or a pre-paint error clears the
handoff through the drop completion event. This avoids revealing the origin and
then replaying a second move when accounting finishes.

Resting candidate cards use `will-change: auto`. Landing animations cancel their
finished transform effects so text returns to normal rendering instead of staying
on a retained movement layer; the temporary drag copy keeps its own transform hint.

## Stage and View Semantics

Candidate stages are:

- `received`
- `to_order`
- `blanks_cart`
- `blanks_ordered`
- `print`
- `completed`

`blanks_cart` and `blanks_ordered` are distinct canonical stages. **In S&S Cart** and **Ordered** tabs filter those stages; selecting a tab alone is read-only. A confirmed supplier submission enters `blanks_cart`; an operator later marks it `blanks_ordered`. After confirmation, the client repaints both `to_order` and `blanks_cart` immediately and opens **In S&S Cart**. Adapter-side batch metadata must not preempt the renderer's source/destination-column calculation.

The deployed correction adds compact Prints and Blanks status
menus to Order Detail on the candidate board.
Prints offers Not recorded, On saved sheet, Ordered and In hand; Blanks offers Not
recorded, In S&S cart, Ordered and In hand. Choosing a different state saves through
the existing revision/idempotency path; the current choice is a no-op. Physical
materials can be In hand without an Ordered flag, including shelf blanks. Prints
In hand means physical transfers, not artwork approval. The additive JSON field
`printsOnSavedSheet` records awaiting-purchase preparation and is retired by Ordered
or In hand; reversing Ordered does not revive it. Blanks cart reuses the canonical
stage. Not recorded clears manual tracking only, preserving supplier references,
receiving/allocation facts and their warnings. No SQL migration or backfill applies.

Candidate cards and desktop/mobile list rows display these same exact material
states through `OrderBoardModel.materialForOrder`; Detail shares its options and
precedence. Green card icons mean In hand only. Saved-sheet-only changes repaint
retained cards from the cached board snapshot. Both materials remain visible in
mobile Supplies even when receiving accounting is available; receiving warnings
and quantities stay independent of the manually recorded milestone.

The Shopify board keeps commerce fulfillment separate from PrintMO production state. Ready to Print has two internal views: **To Print** renders canonical `print` orders and **Printed** renders canonical `completed` orders. Completed but unfulfilled work remains in Printed for customer handoff. Exact Shopify `FULFILLED` or an archived order’s `closedAt` removes an order from every active dashboard section without rewriting its production stage. The preserved order appears in the lazy-loaded, view-only **Previous Orders** desktop menu or **History** mobile menu; the list contains no asset summaries, and complete detail/artwork loads only after an order is opened.

Shopify archive, cancellation, and fulfillment are source-driven rather than operator production actions. When an authoritative summary reports `closedAt`, `cancelledAt`, or exact `FULFILLED`, the Worker keeps the D1 projection and production history but marks the projection inactive. Production edits, batch reconciliation, and clearing a PrintMO archive cannot reactivate it while Shopify continues to report any of those conditions. A fulfillment reversal restores the preserved stage when the order is otherwise active; cancelled orders remain outside this first history view.

The production panel’s **Printable pieces** editor saves per-line-item `printEligibility` overrides (Automatic, Include, Exclude). Defaults follow supplier-SKU garment detection; overrides do not affect supplier purchasing or commerce quantities. The Worker validates current line IDs and computes the cap from current quantities, including paginated lines. Selecting eligibility never marks pieces printed. Excluding already-counted pieces requires reducing progress first.

The Shopify/provider production header shows **garments left** across all To Print orders, independently of the selected production tab. `renderer.js → syncProductionWorkloadUi` sums each order’s printable pieces remaining. The total follows pending print progress and restores the confirmed count if the save fails. An order leaving To Print removes its remaining pieces. Bundled members, explicitly included customer-supplied garments and orders waiting on supplies contribute; completed or fulfilled orders do not. Printable eligibility remains separate from supplier-purchasing and transfer-print quantities. Initial loading, load errors or explicitly incomplete line data show an unavailable total rather than zero.

Clicking the total opens `production-workload.js`'s garment-type popover. It reads `getOrderManagerProductionWorkload()` and listens for workload and board updates. Categories reuse `OrderGarmentSummary.garmentType`; sizes/colors and pocket tees combine under their garment type, while unknown eligible items remain Other / unclassified. Rows show full quantities by garment type. Print progress is recorded at order level, while the header shows the overall remaining count. Selecting a type filters whole production cards locally; **Show all** restores the queue, while the header continues to show the whole queue's quantity. Native top-layer placement has a fixed-position fallback; both support keyboard dismissal/focus recovery, viewport containment, reduced motion and interruption of the 180ms open/110ms close transitions.

**Plan production** opens the optional `production-planner.js` workbench. `production-planner-model.js` groups the same full printable quantities by garment type, style/color, size, or recorded print-placement combination. Receiving accounting supplies ready/pending/unknown blanks quantities; explicit readiness is a fallback, and print readiness stays separate. Unknown placement and material facts remain visible. Browsing uses cached board data; opening may hydrate existing receiving accounting.

**Today’s run** is one shared shop-scoped set of provider/order identities, stored in D1 rather than per-order production metadata. Authenticated `GET/PATCH /order-manager/v1/production-run` uses expected revision, actor-scoped idempotency, and add/remove/clear deltas. Concurrent add/remove can rebase once; clearing requires the latest revision. Only enrolled active To Print orders can be added. Selection checkboxes and bulk controls exist only inside the planner; closing without saving changes nothing. With no active queued run members and no local filter, the board reserves no additional space. Saved members leaving To Print stop contributing without a stage write. Refresh is bounded to twenty seconds while visible and also occurs on focus. A run never gates ordering, printing, fulfillment, artwork or target dates.

**Print today’s run** in the planner refreshes the shared membership and opens a read-only checklist preview. It always includes all current To Print members in the saved run, independent of planner search, material, grouping, or board delivery filters. Missing/out-of-queue members are counted as excluded. Complete garment quantities and a successful run read are required. `production-run-checklist.js` produces a script-free document with provider/order identity, garment/color/size quantities, recorded placements, available item instructions and production notes, material status, target dates, and a Chicago generation timestamp/run revision. The mobile preview presents garment rows as readable blocks; printed output uses a compact table with repeating headings and paper checkboxes. Print uses the browser/device print options, including Save as PDF where supported. Changed run/order information disables printing until the preview is reopened. The checklist is a snapshot, contains no private artwork export or approval claim, and paper checks never mutate production state.

Saving the nonzero printable piece total as `printedCount` from a `print` order sends `printed_count` and `stage: completed` in one versioned production patch. Lowering a completed order below its printable piece total sends `stage: print` in the same patch. The selected Ready to Print tab remains stable; count badges and an accessible status notice communicate the move.

Legacy status values remain compatibility data for the Legacy Redis view only.

### Order Source Filtering

The board's **Filter & sort** menu includes **Source** with All sources, PrintMO,
and Etsy. This setting narrows every board column and its order counts. Pipeline
triage and production delivery filters still apply within their own columns.
The existing List and mobile Source controls share the selection for the current
visit. Using a reset or clear control in those filter surfaces restores All
sources. Mobile commits the choice on Apply.

### Delivery Filtering

The production grid exposes a **Delivery** select for All delivery, Local pickup,
Shipping, and Other / unknown. It applies to the currently selected To Print or
Printed tab, filters individual orders before bundle grouping, and updates both
tab counts. It does not filter Pipeline or Supplies, alter order state, fetch
detail, or reduce the full To Print garment-workload metric. It combines with the
existing production-planning filter. Empty results identify the delivery filter;
All delivery restores the grid. Filter state survives tab switches in memory.

`OrderBoardModel.deliveryKind` reads the complete normalized delivery method from
the board snapshot. Only exact `pickup` and `shipping` kinds enter those filters.
Incomplete, absent, mixed, local-delivery, pickup-point and other methods remain
under All delivery or Other / unknown; addresses and titles never infer a method.
Shopify `NONE` fulfillment methods describe non-physical items and are neutral
when physical methods are present: `PICK_UP` plus `NONE` is pickup, and `SHIPPING`
plus `NONE` is shipping. Pickup plus shipping remains mixed; incomplete or denied
fulfillment data remains unknown. An order containing only `NONE` stays no-delivery.
Etsy orders always classify as shipping by shop policy, independently of shipment
status. This policy applies during receipt normalization and board/detail reads,
including previously cached receipts; it does not mark an order shipped.
Delivery changes invalidate retained cards so a refreshed order enters or leaves
the filtered grid correctly.

List Filters includes the same Delivery choices. On mobile, Print exposes a
direct Delivery select, including Printed; the general Filters sheet includes it
for every work area. Mobile search and other filters stay independent per work
area, while Source is shared. Counts reflect the selected filters. No saved order, purchase, production
stage, fulfillment or delivery method is changed by browsing.

## Card and Detail Interactions

- `renderer.js → renderBoard` owns shared card rendering.
- `renderer.js → openDetail` opens the shared detail overlay.
- `renderer.js → splitOrderAssets` normalizes legacy/manual/Designer Studio asset containers.
- Candidate summary cards use bounded board DTOs and never fetch rich detail during initial board load.
- Candidate rich detail is fetched on demand.
- Provider identity uses `_orderKey`/`orderKey`; combined customer/order display names remain presentation text only.
- Candidate source switching preserves the last usable board if the requested source fails.
- The shared detail's current limitations and the reliability-first redesign path are documented in [Order Detail Digital Traveler Redesign](../future-plans/order-detail-digital-traveler-redesign-plan.md). Do not infer complete production eligibility from the current four readiness flags.

### Manual Target Dates

Implementation status: target-date editing and dashboard presentation are deployed.
The compact Rush/date presentation was verified in release `1791818752348`
(Pages `c124dd33`) on 2026-10-12; that presentation update required no Worker change.

The Overview **Finish by** section shows a Sunday–Saturday week. The arrows
move seven days without changing the selection. Select a day or open the month
heading to pick a date directly. The order board preview shows the proposed
label. **Save date** applies the selection, **Cancel** restores the saved date,
and **Clear date** removes a saved deadline. Browsing and choosing never write.
The day ends in `America/Chicago`. The date is an internal deadline with no customer promise.
No date is assigned by default. History displays the saved date without editing.

Draft detail offers the same optional finish-by day before purchase, saved with
an expected preparation revision through `/drafts/:id/target-date`. Dated draft
tiles show the saved day. Conversion transfers it after normal paid-order
enrollment; a date already set on the purchased order, including a recorded
operator clear, takes precedence. A pending transfer is visible in draft detail
and recovered by the existing paid-order/webhook/scheduled reconciliation.
Artwork preparation and leaving the draft never require a target date.

Cards display a compact read-only schedule line beneath the header, ahead of
artwork: neutral `Due Sep 16`, amber `Due today · Sep 15` / `Due tomorrow · Sep 16`,
or red `Overdue · Sep 12`. Completed and history orders keep a neutral Target date.
List uses its existing Due / Age area, including collapsed phone rows. Ordinary
orders without dates have no Board schedule line; Rush without a date shows
`No date set`. Bundle cards show the earliest active member's date, falling back
to neutral dates when no active dated member exists.
Dates in a different year include that year. Text and accessible full-date labels
carry the meaning independently of color. Normal board refreshes update urgency
even when the order itself did not change.

Rush is a separate read-only commerce signal, not inferred from date, order age,
shipping method, price or free-form notes. The official Shopify `Rush order fee`
product was verified on 2026-10-12 (product 10345936519416, variants with SKUs
PM-RUSH-20 / PM-RUSH-25 / PM-RUSH-30). The existing queue carries SKU and title,
so recognition requires no extra fetch or Worker change. A positive-quantity
line with a verified SKU or exact official title qualifies. Historical custom
lines without a SKU qualify only for exact normalized titles `Rush fee`,
`Rush production fee`, or `Rush order`. Other ad hoc names are not guessed.
Removed/refunded zero-quantity lines do not qualify. The shared classifier feeds
Board and List; List offers Rush only within its collapsed filters and an
optional Rush first sort. Bundle cards show Includes rush when any member qualifies.

Saving uses the canonical production update chain. The card changes after the
server confirms the save; failures retain the old badge and the chosen editor
date. A concurrent change to this same field is shown for explicit review before
replacement; unrelated revision changes can reconcile once. Saving while switching
orders updates only the originating order and never moves focus into another order.

Verification: Phase 2 covers valid/invalid dates, leap days, Chicago midnight and
DST, set/clear, revision conflicts, idempotency, unrelated saves, and board refresh
persistence. Browser fixtures cover editor actions, failure recovery, history,
and desktop/mobile geometry.

## Common Failure Modes & Recovery

| Symptom | Cause | Recovery |
|---|---|---|
| Archived, unfulfilled Shopify orders reappear | A projection omitted Shopify `closedAt`. | Refresh the source-derived projection; retain the order and production history. Closed orders belong in Previous Orders. |
| Candidate card reverts after a move | Canonical write failed or concurrent revision advanced | Preserve optimistic rollback and bounded conflict reconciliation; inspect structured error details. |
| Legacy card reverts | Legacy adapter mutation failed | Confirm authenticated legacy transport and stable order identity; do not add direct Redis IPC. |
| Shopify board appears empty after failure | Failed bootstrap was treated as authoritative empty data | Preserve previous board and surface `BOARD_NOT_INITIALIZED`. |
| One malformed legacy asset blanks the board | Asset container was assumed to be an array | Preserve `splitOrderAssets` normalization and run regression verification. |
| Detail click throws before opening | Shared renderer assumed an optional surface-specific control exists | Keep optional controls guarded and run Phase 2 verification. |
