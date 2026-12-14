# Web & Shopify Admin Porting Workflow

## Use This When
- You are modifying files under `order-manager-web/` or `order-manager-proxy/`.
- You are updating web-shim handlers, browser local storage fallbacks, or Cloudflare Worker proxies.
- You are optimizing CSS layout for Shopify Admin embedded viewports or mobile devices.

## Skip This When
- You are working on Electron native IPC handlers in `main.js` → read [IPC and storage](../architecture/ipc-and-storage.md).
- You are troubleshooting desktop Electron Builder packages → read [Developer setup and build](../runbooks/dev-setup-and-build.md).

## Section Map
- [1. Web Port Architecture Overview](#1-web-port-architecture-overview)
- [2. IPC Shim & Storage Abstraction](#2-ipc-shim--storage-abstraction)
- [3. Cloudflare Worker Proxy Integration](#3-cloudflare-worker-proxy-integration)
- [4. Viewport & CSS Decoupling](#4-viewport--css-decoupling)
- [Common Failure Modes & Recovery](#common-failure-modes--recovery)

---

## 1. Web Port Architecture Overview

The web port (`order-manager-web/`) enables running the entire PrintMO Kanban workspace directly inside standard web browsers or embedded within the Shopify Admin interface.

```mermaid
flowchart LR
    Browser[Web Browser / Shopify Admin Iframe] -->|Loads| IndexHTML[order-manager-web/index.html]
    IndexHTML --> WebShim[web-shim.js]
    WebShim --> StorageBrowser[storage-browser.js]
    StorageBrowser -->|Shopify bearer token + HTTPS| CFWorker[order-manager-proxy/worker.js]
    CFWorker --> Shopify[Shopify GraphQL + production metafield]
    CFWorker --> D1[(D1 board projection)]
    CFWorker --> R2[(Private R2)]
    CFWorker -. legacy view only .-> RenderAdapter[Render adapter]
    RenderAdapter -. legacy view only .-> RedisCloud[(Redis Cloud)]
```

---

## 2. IPC Shim & Storage Abstraction

1. `web-shim.js`: Checks if `window.api` is defined. If undefined (running in browser environment), it injects a polyfill exposing `window.api` methods.
2. `storage-browser.js`: Implements the underlying storage and data handling for `web-shim.js`, using browser `localStorage` or making HTTP calls to `order-manager-proxy/worker.js`.

---

## 3. Cloudflare Worker Proxy Integration

- **File**: `order-manager-proxy/worker.js`
- **Deployment**: Deployed as a Cloudflare Worker.
- **Responsibilities**:
  - Enforces allowed origins plus Shopify App Bridge bearer-token signature, shop, audience, expiry, and partner-user validation.
  - Owns Shopify Admin GraphQL access, compare-digest production mutations, D1 projections/app records, webhook deduplication, reconciliation, and stable DTO assembly.
  - Requires authenticated short-lived tickets for private R2 bytes.
  - Sends only validated aggregate garment lines to the stateless S&S gateway.
  - Keeps Render/Redis calls behind explicitly named legacy or migration routes during acceptance.
  - Handled via `scripts/prepare-cloudflare-pages-upload.sh`.

The prepared Cloudflare Pages artifact injects the public Shopify client ID, hashes its asset URLs, and records a release marker in the output HTML. Root `renderer.js` is copied into the artifact only; preparation must never rewrite the tracked `order-manager-web/renderer.js` fallback. Source HTML intentionally contains a placeholder and must be packaged before publishing. For production, set `SHOPIFY_API_KEY` for the deploy command to the public client ID verified against the deployed Worker and `order-manager-proxy/shopify.app.toml`. A local `.env` can contain a different Shopify app's public ID.

For Pages publishing, `npm run prepare:cloudflare` only creates a local artifact. Use `npm run repo -- deploy cloudflare -- --production` for the live site or `npm run repo -- deploy cloudflare -- --preview <branch>` for a preview. The deployment command verifies the marker from its target before reporting success.

Pages deployments replace the entire web artifact. Before publishing from an isolated checkout, compare its HTML loaders and runtime assets with the current production release and preserve already-shipped features, including uncommitted work from another chat. Starting from Git HEAD alone can silently remove a newer deployed feature; a valid release marker verifies delivery, not feature preservation.

### Source-switched operational board

#### Studio activity

Studio activity replaces the Storage Browser presentation
without changing its `storage` navigation destination or the board's data owner.
`storage-browser.js`, `studio-activity-model.js` and `studio-activity.css` provide a
picture-first, newest-first feed with All, Mockups, Uploads and AI filters. The
initial period is seven local calendar days; custom dates and all-AI history remain
available from the compact range control. UTC storage folders are enumerated over
the corresponding local-date bounds. Search includes the loaded period's complete
file metadata, including exact references, and retains a matched export's files.

Only a shared explicit design reference, workspace and identity group preview
files into one export. Same-customer/date, same-product and visual similarity are
not associations. Mockups lead their related print artwork and mobile derivatives;
legacy files without a workspace remain separate. JSON sidecars enrich AI images
without becoming additional feed entries. File details preserve exact references,
copying and customer/product fields beneath the image. Temporary blob URLs are
explicitly labeled as temporary. Existing shared dialog focus/isolation is reused;
mobile detail retains global work-area navigation and the feed's scroll position.

Direct checkout exports are live as of 2026-11-18. Order Manager migration
`0020_studio_checkout_activity.sql` was applied before Worker
`150b4610-18bf-407f-a34e-58252b277418` and Pages release `1795029424038`.
The Worker update preserved its 31 existing bindings. Pages readback matched
all 133 staged files, including the existing placement editor.

After direct checkout saves its required SVGs and garment proof, the adapter
records its ready timestamp on the existing draft projection. Studio Activity → Mockups uses that timestamp and the
original private asset IDs. Each workspace has one entry with a proof cover and
downloadable artwork by side. Shopify purchase status and matching order asset
manifests let the same entry show Purchased and its order reference.

Unpaid entries remain visible for the Order Manager Worker's `RETAIN_PREVIEW_HOURS`
window, defaulting to 24 hours. The live value is 336 hours (14 days), matching
the existing cart-preview setting. Set any custom value on both Workers.
Age alone never makes a private draft object safe to delete. Shopify can finish an
already-started checkout after a draft update, and promoted order assets can
reference the same object. This implementation expires feed visibility and keeps
the original artwork available for late purchases. It does not enable physical
purge or backfill historical drafts.

An unpaid live front-and-back Studio checkout created a ready gallery record.
Private-storage readback matched the checksums for both SVGs, the 1072×576
combined proof, and the 512×512 mobile preview. The live gallery rejected an
unauthenticated request. Signed-in dashboard display and live paid conversion
remain separate acceptance checks.

Uploads use `/order-manager/storage/uploads` and its opaque-reference image route.
`studio-activity.mjs` relays through the existing `PREPARED_ORDER_SERVICE` and
server-only `PREPARED_ORDER_ADMIN_TOKEN` to the Designer's staff-authenticated
`/api/admin/studio-uploads` routes. Account originals remain governed by customer
library visibility; hidden/deleted records are excluded and rechecked on read.
New manual artwork outside the authenticated library save path is captured after
intake sanitation in the existing private customer storage. Its separate
`studio-activity/uploads/` namespace has 14-day visibility and scheduled cleanup.
The browser receives opaque references, never upload storage or account-owner keys.

This feed describes retained creations, not unique visitors, a complete event log,
or purchases. Guest originals from before capture was enabled cannot be recovered.
Saved uploads use original creation time; repeated reuse is not a new file. Source
failures remain visible alongside successfully loaded images instead of presenting
an authoritative empty result. Refresh, source filtering, lazy images and related
file selection do not read the order queue or mutate orders.

Deployment state (2026-11-16): Pages release `1794841750346`, Designer Worker
`c0b1385d-0957-4e13-ae66-cc9e9d94d896`, and Order Manager Worker
`d7b5d2a3-43bc-4bc6-9b30-4f6100d20d91` are live. Signed-in Shopify browser
checks confirmed retained AI images, grouped exports and account originals.
Worker bindings/settings and unrelated Pages/editor assets were preserved.
The Designer capture client is still pending Shopify identity verification;
new guest-original coverage does not begin until that theme client is published.
Synthetic mobile checks do not establish physical Shopify phone acceptance.
For a fresh rollout, deploy the Designer Worker and relay before enabling the
theme capture client and activity interface. The relay uses `redirect: 'manual'`:
[Workers does not implement the Fetch standard's `error` redirect mode](https://developers.cloudflare.com/workers/runtime-apis/request/).
Run `node --test scripts/studio-activity.test.js scripts/studio-activity.browser.test.cjs
order-manager-proxy/studio-activity.test.mjs` (installed Playwright via `NODE_PATH`),
the owning Designer capture/route/cleanup tests, Phase 1/2, docs and Pages packaging.

#### Studio Usage

Creations remains Studio activity's default. Usage extends the existing embedded
workspace with an overview, Projects & accounts, Problems and period comparison.
`studio-usage.js`, `studio-usage.css` and `studio-usage-model.js` retain rectangular
2px controls, text tabs, quiet report rules and complete mobile/desktop layouts.
Preserve the existing app navigation and Shopify Admin's own menu.

The authenticated GET `/order-manager/studio-usage` accepts UTC ISO `after` and
exclusive `before` bounds derived from the browser's local calendar dates, plus
optional `compareAfter`/`compareBefore`. It delegates to
`order-manager-proxy/studio-usage.mjs`, querying `pm_designer_telemetry` with the
server-only read token `STUDIO_ANALYTICS_TOKEN`. Reports span at most 31 local
calendar days within 90-day telemetry retention. Comparisons require equal-length,
non-overlapping local periods. Successful reports normally have a 60-second server
cache; an unavailable ledger result shortens caching to five seconds.

Any single selected local day uses hourly bars, including historical days; longer
periods use daily bars. Local midnight bounds support 23/25-hour DST days, and
repeated hour labels include zone suffixes. The toolbar names the browser's local
time zone. The report's generated-at snapshot marks the current partial hour/day
and leaves future buckets blank. A zero current count still receives the
in-progress note. Count tables provide the same hourly/daily data by disclosure.

Activity counts are sampling-weighted production events marked external. Studio
opens can include reloads; Uploads accepted counts local file intake, including
repeated uploads, before placement confirmation. AI images generated is separate.
Design actions use text-addition and garment-selection events plus successful
committed artwork placements. Text is never an upload. Placement sources separate
local, AI and saved artwork; accepted uploads or reuse events do not establish a
committed placement. Missing frontend placement coverage is null (shown as an em
dash), and partial/unavailable coverage remains explicit. Marked internal/test
traffic is excluded; unmarked staff activity can remain.

`studio-usage-outcomes.mjs` obtains distinct project/account records from the
Designer's staff-only `/api/admin/studio-usage` route through the existing
`PREPARED_ORDER_SERVICE` and server-only `PREPARED_ORDER_ADMIN_TOKEN`. Save and
reopen coverage start separately: unavailable history yields null rather than zero,
and partial history excludes dates before its coverage start. Projects saved and
reopened are distinct-project counts within the period and can overlap; created
projects use existing project records. Recent activity lists up to 20 projects,
excluding deleted projects from previews. Project rows reuse the private lazy-image
loader and existing detail/return behavior. The staff-authenticated GET
`/order-manager/studio-usage/projects/:ref/thumbnail` relays bounded private bytes
using an opaque project reference; browser output never exposes owner/storage keys.
Ledger failure keeps the telemetry report usable with explicit unavailable status.

Accounts after a save prompt separately count new accounts, existing accounts
signed in, accounts with a saved project and unresolved account type. New/existing
counts use the sign-in-return date; saved accounts use the successful-save date.
These are separate date-scoped counts, not a conversion funnel. Initial guest or
signed-in state events can include reloads and do not identify new account creation.
Active editing time, cross-visit identity and revenue attribution are not measured.

Problems covers existing AI failures, rejected uploads, preview failures,
save/restore failures and cart failures. Cart starts, successful handoffs,
failures, categorical reasons and the failure chart cover cart flow only; direct
checkout is excluded. Retries may repeat and comparison traffic mix is not matched.
Recorded-event estimates and ledger records do not establish unique people, paid
orders, conversion rates or proof that a change caused a difference.

Usage does not enumerate Creations folders or eagerly read gallery media. Entering
Usage or leaving Studio aborts active gallery listing and queued reads. Returning
to Creations completes an interrupted load with completed listing caches. The
explicit Open creations for these dates action uses the selected range. Gallery
progress must not rebuild Usage controls, restart its report or trigger telemetry
queries. Loading/error/retry feedback and previous-successful-load messaging retain
the report's limits in context. Stored creations and event totals remain separate.

Deployment verified 2026-11-17: production Pages release `1794950312023`
(`0c4bd7df`) serves all 133 artifact assets with matching SHA-256 values; 125
unrelated assets and the placement editor are unchanged. Order Manager Worker
`d5eede5b-3514-47d9-a9eb-03f20d35b4f1` and Designer Worker
`0b29c7ba-882b-41c5-a708-d97eb95afa1e` preserve their 31 and 58 bindings/configuration,
respectively; Designer migration `0008` is applied. Live Designer Studio Release 2
theme `163682582776` serves `designer-entry.DmHqiZof.js`. All 17 referenced assets
return 200; the entry and task-changed chunks match the build bytes. Shared CDN
assets do not have a blanket byte-parity claim. Designer Testing 2's canonical
publish was also verified.

Save history starts `2026-11-17T21:05:14.712Z`; reopen/frontend history starts
`2026-11-17T21:17:08.646Z`. Placement and auth-state Analytics summary events are
independently cutoff-filtered (rounded up to whole-second timestamp precision);
legacy metrics retain their full-period scope. Final measurement wording separates
telemetry estimates from project/account stored records without changing layout.

The live public mobile check observed initial guest state, accepted-file intake
and committed placement, with telemetry POST 200 and no browser errors. Its test
segment was excluded from business metrics and guest capture was stubbed to avoid
retained-file pollution. SELECT-only live D1 plus the exact deployed producer run
locally with actual aggregate Analytics returned 200/ready, validating SQL and the
new DTO. Remote staff-authenticated report/thumbnail endpoint acceptance remains
unverified. Automatic approval review denied a separate live-configuration
credential read; no retrieval retry was made.

#### Mobile order actions

At widths through 900px, mobile-order-actions.js and its scoped stylesheet own
the touch presenter while order-actions.js retains command eligibility and
mutations. The full-width modal sheet uses visual viewport dimensions, a fixed
customer header and one scrolling body. Stage, Blanks and Prints are first;
checked choices replace the body in place. Material saves retain feedback and
return to the overview; stage changes suspend the sheet for the existing review
and resume it afterward. Target/instructions/count use existing hydrated detail
editors, Copy retains field completeness checks, and removal remains Etsy-only.
Ordinary refresh, scrolling and mobile viewport changes keep the sheet open.
Source/work-area changes or crossing to desktop close it. Desktop context menus
and hover flyouts keep their own presenter.

#### Startup and refresh

The Shopify board starts with an immediate content-area walking PrintMO indicator,
not provisional zero counts or an uninitialized board. `order-load-state.js` owns
shell readiness, first usable snapshot, queue completion and refresh feedback. The
current shell and first useful snapshot reveal the workspace without waiting for
private artwork. Remaining pages show Loading more orders; totals and whole-queue
supplier actions stay unavailable until enumeration completes. Genuine empty
states require a successful completed read. Reduced motion uses the still mascot;
a failed opening replaces animation with contextual help and Try again.

Orders has a visible desktop Refresh control beside Menu; the mobile work-area
header retains its existing Refresh control. Both use the same fresh-data path.
Refresh retains loaded content, scroll, focus, selections and edit buffers,
coalesces repeated clicks, and shows completion or retained-data failure feedback.
A move/check in flight queues refresh until it settles. A local repaint cannot
finish first-page enumeration; an acknowledged local update interrupting a later
read restarts it without allowing the obsolete response to report completion.
Routine polling never reopens the startup cover. Source changes release owned
queue gates, preserving the isolated Legacy controls.

#### Browse Templates

Open **Menu → Browse Templates** on desktop or **More → Browse Templates** on mobile. The workspace uses the private **Designer Testing 2** catalog. Choose the featured collection, banner heading and Shopify Files image, collection order, and featured designs. Save draft changes, preview at desktop or phone width, publish, or restore the previous published menu. Scheduled banners use Central Time and one active date window. Their labels use the banner heading or featured collection plus the start date. If a campaign should use a collection’s built-in title and artwork, enable the heading and image overrides and leave those fields blank. The default menu returns when the window ends.

Publishing uses the authenticated Order Manager Worker and its private Template Pilot binding. The Template Pilot keeps menu versions and checks the existing shopper release for available placements.

### Storefront setup workspace

**Live November 12, 2026:** Menu → Storefronts (desktop), More → Storefronts (phone). Manage storefront opens a compact task home: Appearance, Products, Reports and Contact & notes. Reports opens its generator directly. There are no decorative branding-status badges. **Save appearance updates that owner's existing Shopify branding independently of products.** Existing product edits save in place; Add product creates an unpublished product under the same branding. Add storefront creates draft branding/unpublished collection and opens this same interface. Earlier saved work remains available.

The [management continuation](../future-plans/storefront-setup-workspace-plan.md#current-continuation-state) owns exact capabilities, API/persistence/retry contracts, tests and release evidence. [Management](../../../order-manager-proxy/storefront-management.mjs) binds real partner/collection identity; the original setup/execution services supply catalog reads, unfinished product work, READY staged uploads and draft creation. Migration 0018 adds registry/source links/receipts separately from orders. App Bridge auth, expected-version checks, scoped leases and idempotent partial recovery protect saves. The controller/CSS remain lazy and Shopify-source-only. The mobile editor uses one scroll body and a separate compact save row above app navigation; the shell owns safe-area spacing.

Current shop access is enabled; future installations use Enable Shopify access for optional product/metaobject/definition/file scopes. Source variants, prices, owner links and files are revalidated before writes. Existing ACTIVE appearance/products change only on their explicit Save action; product status is preserved. New products start as drafts and new-store branding and collections start unpublished. Report sending, bills and payments use their existing workflows. Contact notes never hold bank/tax credentials.

Dallas live API and actual embedded Appearance save/restoration passed. New Dallas merchandise stayed DRAFT, reused original branding, preserved SKU and could be edited in place. Registered owners and newly created source links feed reporting; historical Dallas still reconciles. Physical-phone, shipping/inventory and new-owner launch acceptance remain separate. Run `npm run test:storefront-management`; use setup checks when changing its reused product tools.

#### Storefront launch

After deployment, **Manage storefront → Launch** records the approved layout for the exact storefront. Choose the approved standard grid or enter the expected rows in order. Review the launch merchandise and confirm approval, production readiness, and authorization already on record. **Publish** reads Shopify again and returns any specific gaps. It verifies the approved Shopify branding, products, and collection on Online Store. If publication stops partway through, review the reported Shopify state and retry from Launch.

A public storefront stays **Published, verification pending** until the operator records desktop and mobile, variant selection, cart, checkout, and shipping checks. This also applies when the owner publishes in Shopify Admin for recovery. Use the same launch checks for quiet launches. The [Print-MO launch checklist](<G:/My Drive/Print-MO/Brain/runbooks/partner-storefront-launch.md#before-you-publish>) owns the operator workflow.

Publish uses the app's optional Shopify publication access. Configure the app release with the optional scope before the owner grants it through Shopify Admin. Existing human Shopify access is unaffected.

#### Storefront Reports workspace

Date range includes All time in addition to month presets and Custom dates. All time uses the captured server cutoff and full available order history, requires existing read_all_orders access and resolves the covered dates from Shopify. It retains bounded reads and rejects incomplete enumeration. No scope, payment or sending change is introduced.

The live screen starts with owner/date controls. Calculation details are collapsed below Generate; no generic intro, source badge or permanent blue explainer displaces the task. Small owner lists stay visible without a search field; larger lists can expand for search and batch selection. Actual errors, Needs review and export omissions remain contextual. Standalone sample previews remain explicitly synthetic.

Real Shopify reporting is deployed to production Pages release `1794442287907` and Worker version `cb526dac-ea90-4d73-9cd1-97bcef244e69` (November 11, 2026). Open Menu → Storefront Reports without a URL switch. Reports is Shopify-source-only; Legacy rejects it. The loader fetches scoped CSS/controller only on entry, then PDF libraries/fonts on generation/preview. Leaving releases generation/viewer resources and retains small selection preferences and the production filter.

The authenticated `GET /order-manager/v1/storefront-reports/owners` and `POST /order-manager/v1/storefront-reports/generate` use `storefront-reports.mjs`, the approved server-only profile and dedicated query-only Shopify reads. They do not call board/detail projection refresh or R2 imports. One generation per shop, coalescing, bounded pagination and API-cost reservation protect normal operations. No sends, bills, payments, financial archive or financial localStorage are connected.

Dr. Dallas is the configured pilot. Orders from the November 16 activation use approved versioned garment-plus-print fulfillment prices. Earlier Dallas orders retain their previous deductions. Explicit product links and price evidence establish scope; two discontinued historical variants have source-backed rates limited to the original report period. Unresolved rates/refund reversal/affected source drift yield Needs review and null money, not zero. Reports are current-restated placed-order cohorts; tax/shipping and previous payments are excluded, so earnings are not an amount due. Unknown lines outside linked-owner orders are count-only coverage warnings; ambiguity within a linked-owner order requires review.

Preview and download share identical PDF bytes. Long reports paginate; the redesigned two-page reference does not cap actual reports. The standalone `storefront-reports-preview.html` without `window.api` remains synthetic; live API failure never falls back to samples. The pilot logo/name uses the approved supplied fallback because the backend lacks `read_metaobjects`. Pages public app identity now matches the actual Order Manager backend; no permission change was made.

The authenticated published API reconciled the historical Dallas cohort and a zero-activity period. Published UI verification generated the historical PDF from that exact verified API snapshot, with operational board traffic intercepted; actual PDF text and rendered pages were checked. Focused tests cover service/router/cents/DST/pagination, incomplete data, UI failures and cleanup, exact exports, fonts/logos, lazy navigation and desktop/393px layout. Native Shopify-device acceptance remains open. Worker publication preserved the freshly downloaded production baseline outside two report blocks, verified reverse-patch hashes and all 30 binding fingerprints; Pages packaging excluded unrelated backend work.

See [continuation and delivery steps](../future-plans/storefront-reports-workspace-plan.md#current-continuation-state). Owning checks: `npm run test:storefront-reports`, registered Pages packaging, Phase 2 and documentation validation.

##### Add another storefront owner to reporting

**Verified November 12, 2026:** Dallas remains the only real owner. The reporting reader now accepts validated explicit registered owners with independent branding. Storefronts → Manage storefront adopts a verified existing partner/collection; Add storefront creates that relationship and registers it. Arbitrary Shopify discovery alone does not enroll it. No per-owner formula/layout/code edit is needed for ordinary newly created merchandise.

1. Create or manage the storefront in Storefronts. Verify its public name/logo and actual partner/collection. Their Shopify `custom.partner_reference` must agree.
2. Add merchandise through Products → Add product: choose the actual normal catalog garment/variants, retail prices and prepared images. Creation writes explicit `custom.partner_reference`, `custom.partner_collection`, `printmo_setup.source_product` and variant source references; D1 carries catalog product links into reporting. Existing products need those explicit owner links plus a verified catalog source. Opening an explicitly sourced product imports its mapping; older unmapped merchandise may still need technical assistance. Never infer ownership from SKU/title alone.
3. Configure the owner-approved garment-plus-print fulfillment prices and a print selection for each merchandise product. Retain effective-dated versions and validate exact SKU/structured-option correspondence and source prices. Do not copy Dallas's dated historical rates to another owner or rename supplier SKUs. Unresolved price/refund inputs remain Needs review.
4. Use the owner's Reports tab to select the owner, then choose dates and generate locally. Hand-reconcile a known order and a genuine no-activity period, inspect the PDF/branding, and verify Dallas stays separate. A valid empty period is zero; incomplete data is not zero. There is no sending or payment action.
5. Before a separately authorized public launch, verify stock, shipping, layout/cart and publication readiness. Registration/report availability is not launch approval or a payable balance. If a mapping is wrong, stop using that report and correct the exact source/owner link; preserve other owners and recorded work. Do not disable or revert all storefronts.

The server merges registered identities/source links with the approved pilot profile, rejecting duplicate/conflicting identities and catalog mappings. Shop isolation and independent-owner branding/zero tests are part of `npm run test:storefront-management`. Actual future-owner order/PDF acceptance is still required when a second real owner is added. Partners send branding/artwork assets to staff; they do not send sales calculations, and banking/tax setup remains outside this workflow.

#### Prepared Orders preparation screen

Recipient inline colors were deployed on 2026-10-30 after separate authorization for the shared Worker update. The additive `/public/:id/colors?item=:itemId&snapshotId=:snapshotId` read and explicit `configurations` request field require `PREPARED_RECIPIENT_COLORS_ENABLED=true`; omitted intent retains the existing quote contract. Options resolve only published editable items, preserve non-color/non-size configuration, honor hidden colors, and use canonical Shopify swatches/availability. Quotes and checkout validate the chosen reference variant against that product/configuration. Supplied flat mockups remain on the help path. `prepared-colors.test.mjs` covers the new contract and old-client/disabled behavior. The website flag defaults off; only unpublished Designer Testing 2 received the enabled UI. The deployed Worker version is `6da5920c-9a12-44f7-aeb2-4cc02359c361`; its previous version is `28373cd3-4a2b-492d-92b8-47cee3a7b47e`. Actual options/quote reads and the test-theme Navy proof/quantity transition passed; no cart, checkout, or publication write was exercised.

Copy testing link is a separate action inside Link options and the saved-order menu. It preserves the same prepared-order ID and explicitly adds the current Designer Testing 2 theme parameter. Normal copies remain clean; the testing choice is never persisted on the publication or as the default. Clipboard fallback displays the actual selected URL.

Complete published recipient presentation now opens without Shopify product reads; incomplete legacy data retains bounded deduplicated fallback. Fresh quotes use `prepared-price-products.mjs` to batch snapshot-member variants and current product/configuration metadata, without catalog media or all-color variant pagination. Current print prices are still resolved and checkout validates afresh. Only simultaneous identical quote requests coalesce; no completed-price cache can bypass current pricing or revocation checks.

The quantity dialog uses a full-width responsive size grid, garment/color context,
a live total and a separate action footer. One body scroller keeps the header and
actions reachable inside keyboard-reduced Shopify Admin viewports. Unoffered saved
sizes have an associated warning row. Close/Escape discards staged edits; Apply
uses native whole-number validation, and Let customer choose clears all counts.

Sizes & quantities is optional on each garment. Staff may prefill known counts or
leave them for the customer. Counts are bounded whole numbers, saved independently
of Designer project data, and hydrate for both editable and supplied-mockup items.
Replacement garments retain counts for explicit review; new colors/alternatives
start without counts. Unoffered saved sizes must be cleared before applying the
admin quantity form, and remain recoverable in recipient size controls. Publishing
review shows each item's counts. Customers can change prefills without modifying
the staff snapshot.

The public bearer `/size-guides` read resolves only products in the validated,
unexpired published snapshot, with one optional batched Shopify metadata request
and a five-minute cache. Approved current structured measurements take precedence
over the existing size-chart Page reference. Internal source/reviewer metadata is
not published. Denied optional access or missing charts returns no guide and never
blocks recipient boot, quotes or checkout. This does not broaden Shopify scopes or
create new chart data; the recipient sanitizes legacy Page markup before display.

Add/Change garment opens the dedicated finder: desktop keeps results and selected
garment/colors side by side, while mobile has an explicit Back to results path.
Mobile filters are a separate view with staged changes and Show garments; they
never stack their controls above the result list. Search debounces 300ms, Enter
can submit immediately, old responses cannot replace newer searches, and pending
color selections survive browsing/filter changes. Multiple product/color options
are added together through the existing configuration/artwork-preservation path.
Color-only changes still use the existing direct picker. No Studio engine runs
inside either picker.

Status, garment type, brand and color-family facets combine with AND between
facets and OR within each facet. Search covers names, brands, styles and offered
colors; code-like searches also query native Shopify SKU matches. Filters cover
the complete eligible catalog rather than a loaded result page. The compact
catalog index lives in private R2 with request-coalesced memory caching; after
five minutes an authenticated read can serve the snapshot while refreshing in
the background. Refresh catalog explicitly waits for fresh Shopify metadata.
Selected garment details and publish/checkout still validate current Shopify data.
Native base-color taxonomy references take precedence; denied optional metadata
access uses previously cached references, then named/hex family fallbacks.
Unmapped colors remain browsable, missing images never exclude products, and
color-family matching means an offered variant, not an inventory guarantee.

The saved-preparation list opens by default and has Current / Archived / All
views, server-side customer/order/garment search, global recent/name sorting,
25-row pagination, saved thumbnails and per-row customer-link state. R2 summary
metadata drives browsing; older records hydrate their summary on read. Visible
private thumbnails load lazily with three concurrent reads; no editor, mockup
generation or per-row Shopify catalog calls run for this list. Link badges
reflect the locally acknowledged publication and expiry; Copy/Preview validates
the current upstream link before using the canonical website URL. Do not label
a copied link as sent or infer that an order has been purchased.

Archive / Restore are separate private management metadata, so they never change
the design revision or disable a customer link. Rename changes the preparation
title and requires publishing to update customer-facing content. Bulk operations
apply only to explicitly selected listed records and report partial failures.
Deletion requires confirmation, shares the publisher lease, and revokes the link
before writing a deletion tombstone with compare-etag protection. A failed revoke
retains the preparation; a concurrent edit blocks deletion. Tombstones prevent
stale saves from restoring deleted work. This is list/lifecycle removal, not an
asset-retention purge: original assets and immutable published/checkout snapshots
remain available to internal production recovery; deleted preparations and their
admin asset URLs cannot be reopened. Purchased Shopify orders are never deleted.
The browser preserves list search, view and scroll when returning from an order.

Opening a saved preparation shows the local animated robot and a live loading
message until the record resolves. The image has a separate animation-free SVG
selected by `prefers-reduced-motion`; failures clear the loading overlay and
restore the saved-order controls. There is no minimum display delay.

Customer-link publishing now connects the private preparation screen to the
existing Designer Prepared Orders lifecycle. Authenticated publish/update/revoke
actions reuse its expiry, revocation and owned asset URLs; the existing Studio
and ordinary Share Link flows remain unchanged. The generated link opens the
existing website at `/pages/designer-studio?preparedOrder=<id>`, using its
`SharedLinkLandingModal` recipient review. The earlier Pages customer page is
now only a compatibility redirect; do not build a separate recipient UI.
The prepared-order Designer assets are promoted to the live storefront. Generated
and refreshed URLs contain only the preparedOrder ID, with no preview_theme_id.
The old preview environment variable is explicitly empty because keep_vars would
otherwise retain it, and URL construction ignores even a stale preview value.
Both refreshed admin links and old Pages redirects use the normal website URL.
Customers review mockups/configuration, choose sizes and quantities, confirm any
omitted garments and continue to a Shopify draft checkout. No invoice email is
sent. `write_draft_orders` is required and checked before issuing a link.

The website also offers Add to cart when every selected garment and print add-on
is purchasable through the Online Store. Quote responses include `cartHandle` for
garments and print variants so the browser can check exact public availability
and prices. Unlisted status alone is never a reason to suppress cart. Both
purchase actions export the current customer-edited design; cart uses the
existing Designer persistent export uploads and grouping properties, while
draft checkout uses Order Manager's production attachments. Editable previews
rehydrate all designed sides on initial load; manual mockups remain per-item.

Prepared raster transport release (2026-11-11; shared backend and test theme): public
resolve advertises `prepared-raster-refs-v1`. Supported direct-checkout clients
send the canonical current SVG composition with opaque original-image references.
Only PNG/JPEG/WebP project sources in that link's immutable published snapshot
qualify; garment-choice transfers may reuse those sources across snapshot items.
The server checks target membership, stored MIME/signature and SHA-256 before
creating draft commerce. It reads no customer URLs. Source images remain unchanged;
current crop, layer order, calibrated size, rotation and flips remain in the SVG.
Vectors retain the existing sanitized inline path, and cart remains inline.

Admin image bytes do not enter the recipient's 24 MiB request or 12 MiB submitted
artwork-side budgets. New customer artwork retains those budgets and the existing
20 MiB source-upload limit. Prepared originals retain their staff upload limit;
server-expanded production output is separately capped at 32 MiB per side and
64 MiB total. Expansion is checked incrementally before extra source reads, and
production attachments use chunked Blob assembly rather than whole-file SVG
encoding copies. These processing caps are not an unlimited-file exemption.
No migration or link republish is needed; release the backend before the website.

Backend version `90a93398-b7fe-4e45-a965-46958eb7a852` was deployed with
`--keep-vars`; readback matched all 30 previous bindings and values. Rollback
version is `ff3f288e-046b-471d-88f7-6577a6a3381d`. The owner's requested
`./push.ps1` deployed Designer Testing 2 (`163707977976`) with entry
`designer-entry.9eQPsFGu.js`. Remote entry, exporter and chunk-snippet hashes
matched the local build, and the build contract passed. Live read-only probes
confirmed the structured missing-link diagnostic and anonymous staff rejection.
The published theme was not pushed; no checkout, payment or order mutation was
used for release verification.

Size errors identify artwork/upload size rather than garment quantity. Public
errors carry the same request reference as `prepared_order_request_failed` Worker
logs. Diagnostics contain stage, code, byte limits, aggregate/per-side byte counts
and numeric item indexes. Small optional client size headers are labelled
client-reported and never grant authorization. Never log artwork, text, filenames,
asset hashes, customer details or bearer URLs. The browser preserves the reference
and logs the numerical request breakdown. Price retry appears for quote failures
and `PRICE_CHANGED`, not unrelated checkout/export failures. Owning regression
coverage is `prepared-artwork-transport.test.mjs`, recipient/link tests, and the
website prepared-artwork/export/checkout tests. Local mocks do not prove hosted
Worker memory behavior, actual Shopify checkout, or completed payment acceptance.
The isolated editor adds live drag selection, a touch-sized rotation handle and
horizontal-only centering; Front/Back/Left/Right are views, with print classes
kept separate and legacy chest-view coordinates rebased when reopened.

Prepared garment selection reads Shopify native option-value swatches (solid
colors and image textures), falling back to Designer-configured swatches and
finally a named unknown-swatch choice. Missing swatches never prevent selection.
The public recipient bridge also carries native swatches into workspace colors,
with exact saved-item/Designer swatches as fallback instead of inventing gray.
Previously published alternative definitions recover their saved exact swatches
without querying inactive product availability. Refreshing an existing customer
link picks up the presentation repair; no republish or new link is required.
The current color has a direct picker beside Add another color; color-only
changes retain other non-size options such as fit, and adding colors permits
multiple selections without replacing the original garment. Swatches also
appear on the order's garment list. A color change keeps supplied mockups as
references and marks the garment as needing a new mockup rather than recoloring
a flat customer image.

Artwork reuse and garment/color changes retain source physical calibration.
A single serialized, on-demand preview iframe uses the same isolated placement
editor in `previewOnly` mode, rebases that calibration to the target garment,
classifies the resulting prints and saves a fresh proof without opening the
interactive editor or full Studio. Fit adjustments are flagged for review.
Unlisted/no-image products use a labeled placement reference. Failed previews
offer retry and never discard the editable project. Existing missing proofs can
be refreshed with Generate mockup. Old/stale preview results are rejected by
order, item and project signature. Private artwork blobs are shared within the
open order and released when leaving it; previews are never loaded on board
startup. `prepared-preview-renderer.mjs` reuses that iframe within the open order
but unmounts each completed canvas. It acknowledges each preview response and
checks source, origin and session before accepting it. Calibration and manifest
data stay warm, while raster upload bytes are reused for display rather than
downloaded again (SVG still uses the server-sanitized bytes). Preview capture uses
a cancellable task and synchronous Konva draw, not animation-frame callbacks
that hidden embedded frames may stop receiving. Asset reads, product reads and
saving start together; explicit image/initialization failures return immediately.
Publishing waits for queued previews and the final autosave so it cannot
publish half of an artwork/color update.

The server reloads legitimate Active/Unlisted variants and canonical Designer
print classes, honors saved class overrides, supports explicit manual printing
or no-print configuration, and reads actual Shopify variant prices. Missing
images, mockups or Studio projects do not prevent manual-item purchasing. Private
notes never enter public review; the optional customer message is explicit.
Checkout accepts quantities for prepared variants only, rechecks link lifecycle
and prices, preserves group/batch metadata, and reuses a session/selection-keyed
checkout on retry. Uncertain mutation responses recover by a deterministic tag.
An already-open Shopify checkout survives later link revision or revocation.

Publishing loads each distinct product once per request (up to three concurrently), reuses
those same reads for the recipient template, and copies at most two images at a
time. The private link mapping records acknowledged content-addressed assets
scoped to that specific public link ID. Unchanged files are reused without
reading or uploading their bytes; revoking/expiring a link never permits reuse
of its asset URLs in a replacement link. Failed active-link updates retain
acknowledged copies for retry and preserve the last published customer version.

Normal publishing skips an unchanged saved revision after checking that the
link is still active. The UI labels that state **Link up to date** and keeps
**Refresh products and prices** under Link options. That explicit refresh still
revalidates Shopify data, but skips writing another public revision when content
is identical. Purchase-time price and variant checks remain unchanged.

Staff publishing can request `Accept: application/x-ndjson` to receive actual
checking/products/assets/publishing progress and a final result or typed error.
The stream stays below existing staff authentication; JSON clients retain their
contract. `ctx.waitUntil` tracks publication if the client disconnects. The web
reader treats an interrupted stream as an uncertain result, never a success;
retry checks the same saved link. No polling or artificial percentage is used.

The website receives complete workspace variants/configuration, selected
color, artwork URLs, rotation, dimensions and canvas calibration. The website
uses that server-resolved catalog instead of requiring public product visibility.
Boot must select the saved workspace ID; unconfigured prepared items bypass the
editor-only configuration exit. Supplied mockups are per item, have no editable
project, and cannot enter the editor by button or Escape. Editable items use the
existing edit/return path, retaining quantities and the complete order.

The website requests server quotes after design changes. Checkout validates the
quote, variants and geometry; current artwork is exported through Studio's
calibrated SVG/text exporter and attached to matching draft garment lines.
SVG blob URLs must be expanded to source text before vector export. Shopify
applies eligible discounts at checkout; review does not promise the separate
storefront-cart bulk discount calculation.

#### Prepared direct-checkout bulk pricing — deployed 2026-11-09

Owner-approved coordinated release: Worker `ff3f288e-046b-471d-88f7-6577a6a3381d`
is active at 100% and live theme `163682582776` serves
`designer-entry.Bcy4nloc.js`. The deployed Worker exactly matches the verified
bundle (SHA-256 `07ab08b000f41709253ffb48d6abaca92ba9c560bb22efa751a775039b224cde`);
all 30 bindings and the compatibility date are unchanged. The public entry
bytes match the local build and the Designer mounts in the published-theme browser.
No draft/order creation, payment or actual Prepared checkout acceptance was exercised
by this release verification. Immediate Worker rollback is
`ed419c52-15ce-400a-8c08-49a9ca89c2d2`; the prior theme loader is retained locally.
This supersedes the preceding automatic-discount delegation for this paired release.


Deployment and acceptance verified 2026-11-11: user explicitly approved the shared Order Manager Worker deployment; version `4c224a4f-ddd6-45f6-9ac7-ed075199ace1` was deployed with existing variables/bindings preserved. Rollback version is `90a93398-b7fe-4e45-a965-46958eb7a852`. Root `./push` enabled Studio checkout only on unpublished Designer Testing 2 (`163707977976`), entry `designer-entry.Qql9sc0L.js`. The live production theme was not pushed. A real unpaid Studio checkout reached Shopify with 12 eligible garments: 71.64 USD garment + 24.00 USD printing - 4.78 USD bulk savings = 90.86 USD, matching Review. A live service quote with a duplicated background-removal identity returned one full-price 2.00 USD service, the same 4.78 USD discount and net 92.86 USD. The test draft had its outlined front SVG, garment proof and optional recognition preview associated to the correct garment line; no payment or fulfillment was performed. The newly created unpaid test draft was deleted after verification. Frontend focused tests:29; Prepared/Studio backend tests:118; existing proxy/Phase1/Phase2, typecheck, generated build and docs checks passed. Mobile and other theme builds retain their existing purchase path.

Pricing-confirmation update deployed 2026-11-11: shared Worker `bf30a6cd-68ff-4338-97e8-6acc44ca09c8` preserves existing bindings and the already-deployed Storefront Reports changes; immediate rollback is `cb526dac-ea90-4d73-9cd1-97bcef244e69`. Root `./push` deployed `designer-entry.BWKsMvLS.js` only to Designer Testing 2. The deployed zero-quantity-to-12-garment flow immediately showed 71.64 USD with a visible confirming state and disabled checkout, then confirmed 3.58 USD bulk savings and 68.06 USD net before enabling checkout. The same three-product quote measured 3.69 seconds versus the earlier 14.3-second observation. A live print/service quote confirmed 12 eligible garments, 5% / 4.78 USD savings and one deduplicated full-price 2.00 USD artwork service, totaling 92.86 USD. No new Shopify draft or purchase was created for this update. Compact layout checked at 1920x911 and 1366x768. Frontend pricing tests passed (23); the backend run passed 120 assertions/tests, but its separate quantity-browser process hung after passing its assertions and was stopped during cleanup. Required syntax, Phase 1/2, Worker dry run, type/build contract and documentation checks passed.

Studio price checks reuse the lean `prepared-price-products.mjs` commerce reader for only the selected size variants and current canonical product configuration, including explicit availability. Initial validation and quote enrichment share one request-local read; checkout reads again and recalculates the same Prepared bulk policy. Full all-color catalog/media pagination is not part of Studio price confirmation. No cached quote can authorize changed prices, eligibility, print configuration or artwork-service charges.

Ordinary Studio direct checkout has a source-verified adapter in
`studio-checkout.mjs`; the deployment and test-theme acceptance above were recorded
separately from local verification. It reuses `recipientQuote`,
`completePreparedCheckout`, `calculatePreparedBulk`, and production asset
transfer. The existing Prepared public and staff routes keep their authority.

`POST /order-manager/v1/studio-checkout/quote` accepts bounded garment items
with a selected variant GID, per-size quantities, a design revision and geometry,
calibration, and instructions. Product IDs, configuration, print classes, prices,
availability, and collection eligibility come from Shopify. The response includes
an opaque UUID, snapshot and quote hashes, current item and service prices, USD
gross/discount/net totals, and a 30-minute expiry. Private R2 snapshots bind the
normalized design and quantities; they are separate from staff preparations.

`POST /order-manager/v1/studio-checkout/{id}/checkout` accepts only the two
hashes, a UUID session, per-item/side exported SVGs, and optional proof/front
previews. It reloads current commerce and configuration, rejects stale prices or
changed design/quantity/service payloads, and uses the shared lease/recovery path.
Required production SVG uploads must finish and associate to every matching
garment line before returning the verified Shopify checkout URL. A failed upload
resumes the same draft on retry. Image, text, and explicit no-print designs use
the existing descriptor and export validators. Checkout SVGs embed their sources;
customer URLs cannot establish private artwork membership.

Both Studio actions require the exact print-mo.com or www.print-mo.com HTTPS
Origin, bounded request bodies, and per-IP action limits. Only the artwork-service
key `background-removal` is allowed: the requested variant GID must currently
have SKU `PM-ART-BG-REMOVE`, active status and explicit availability. The server
deduplicates by asset identity, service key and variant, uses quantity one, and
charges current Shopify price. Service lines never establish garment eligibility
or inherit garment-batch discounts, even if their product belongs to the bulk
collection. Service instructions and item/side references remain line attributes.
Snapshot hashes and private storage keys confer no staff access. Expired snapshots
cannot start checkout; existing issued Shopify checkout URLs follow Shopify state.

`prepared-order-discounts.mjs` owns policy `prepared-bulk-v1`. Actual membership
in Shopify collection `482306556152` determines the eligible garment count;
12/24/48/72 garments select 5/10/15/20 percent (100+ remains 20 percent). Only
those garment lines and the print lines built from their validated snapshot
batches receive percentage discounts. Excluded items and their printing stay
full price. Browser flags, titles and print quantities cannot establish eligibility.

Quantity-aware quotes call Shopify's non-persisting `draftOrderCalculate` and
return gross, discount and net USD merchandise subtotals. The same server-verified
base-price overrides and line discounts are used for draft creation. Automatic
discounts and pre-applied promotion codes are disabled on these drafts. New
ordinary Studio checkouts allow shoppers to enter eligible codes in Shopify.
Staff-prepared checkouts and the isolated merchandise proof keep code entry disabled.
Shipping and tax remain checkout calculations. Direct checkout does not merge the
storefront cart, and ordinary Add to cart/Designer discounts are unchanged.

Quote/coalescing/checkout identities bind quantities, current commerce and policy.
Creation and recovery must verify Shopify's subtotal/discount against the reviewed
quote before handing off a URL. Interrupted post-create verification resumes the
known draft instead of creating another one. Policy changes do not invalidate
already-issued Shopify checkout URLs.

Future releases must coordinate the website recipient and shared Order Manager Worker; a theme-only
release cannot supply the new server calculation, and older clients must reload
after the coordinated release. No Pages/editor or Designer backend release is
needed. No live discount configuration, migration or app subscription is required.

Owner acceptance after deployment: open a test Prepared Order containing an
eligible garment with front/back printing; compare 11 versus 12, 23 versus 24,
47 versus 48, 71 versus 72, and 99 versus 100 garments. Open the price breakdown
and Continue to checkout. Merchandise subtotals/discounts must match, excluded
items must remain full price, codes must be unavailable, and back/edit/retry must
retain correct quantities. Stop before payment. Opening checkout creates an
unpaid draft; already-open old checkout URLs must not be used as acceptance evidence.

Recipient repair released to testing 2026-10-27: Worker
`6da41ac2-13f3-48da-a8b3-3d6f5ca050a7`, Pages `e9320be1` (release
`1793116292601`), Designer Testing 2 entry `designer-entry.CcePrnOM.js`.
The live browser smoke used one unlisted garment with a supplied mockup and one
editable SVG garment. Both reached Shopify checkout with their print charges;
edit/return preserved quantities. No payment was made. The test drafts were
deleted and the temporary links revoked. The published storefront theme has
not been promoted. Full typecheck still reports the existing unrelated missing
`customerNames.js` declaration in the website test tree; builds/contracts and
focused recipient and checkout tests pass.

An immutable private snapshot retains original artwork and placement metadata.
Original PNG/SVG artwork and raster mockups are attached through the established
draft-artwork service before the checkout URL is returned, so its existing paid
conversion preserves line associations. JPEG/WebP source artwork is retained as
a reference rather than mislabeled as a print-ready PNG. Shared files are copied
once per role/location and associated with all selected garment lines. Public
review/checkout are bearer-link operations; creation and administration remain
behind existing staff authentication. The lifecycle token is a Worker secret.
`prepared-commerce-pricing.mjs` is generated from canonical Designer modules by
`node scripts/build-placement-editor.js`; rebuild it before Worker releases.

Customer-link integration released 2026-10-26: Worker
`62b254ed-9127-4979-a82f-2df481e0e72f`, Pages `e5ca3925`, release
`1793072225776`. Production release marker verified. The lifecycle connection
uses the `PREPARED_ORDER_SERVICE` service binding and a server-only staff secret.
The app's additional `write_draft_orders` permission was approved. One live
unlisted garment without imagery reached Shopify checkout with its chest-print
charge; no payment or email was sent, and the test draft was deleted.
Production/grouping attributes use private underscore-prefixed Shopify fields;
the renderer recognizes these for prepared items while preserving Studio fields.
Refreshing a link rechecks Shopify prices and creates a distinct immutable
snapshot when prices change; opening a saved order rechecks lifecycle status.

Workbench and placement correction released 2026-10-26: Worker
`5a5b72d9-f3d4-46b0-bbfe-70f69a3b8fdb`, Pages `d2769552`, release
`1793067454930`. Canonical release and new editor/workbench assets verified.
Isolated desktop/phone checks covered exact sizing, corner resize, undo,
classification override persistence and viewport-contained save controls.

Garment-workflow correction released 2026-10-26: Worker
`f4545a05-24e9-48a4-a728-6c25db166cee`, Pages `c0def5c4`, release
`1793059150923`. Fixes the catalog adapter and introduces the garment-centered
autosaving screen below. Canonical release and updated assets verified; native
Shopify tab testing was unavailable because Computer Use could not verify the
browser URL. Focused service and local DOM workflow checks passed alongside
Phase 1/2 app contracts. Owner interactive acceptance remains pending.

Released 2026-10-26: Worker `c9c23b68-d034-432d-a03c-808273f97784` and production
Pages deployment `784310a3`, release marker `1793057827596`. The canonical live
marker, editor assets and unauthenticated API rejection were verified. Before
release, all 51 existing frontend assets were accounted for and the live Worker
matched the pre-feature Git checkpoint after bundle normalization. Existing
Worker variables were preserved with `--keep-vars`; no migration, scope or app
configuration release was needed. Actual Shopify phone-app paste, keyboard and
interaction acceptance remains owner-tested. This release prepares artwork and
configurations; customer purchase links and checkout were added in the later integration above.

Prepared Orders is a separate destination in the desktop workspace drawer and
phone More area. It opens directly to garment selection and optional mockups;
order names and recipients are optional inline fields; notes use a disclosure. The preparation controller and
placement editor load only when opened. Shopify Admin sign-in and the existing
partner-user authorization gate both the screen's first read and every API.

`prepared-orders.js` is the small navigation loader;
`prepared-orders-workspace.js` and `prepared-orders.css` own the screen.
`web-shim.js` calls `/order-manager/v1/prepared-order-drafts` through the existing
ID-token adapter. The Worker delegates to `prepared-order-drafts.mjs` only after
authentication. Catalog reads include Active and Unlisted products and paginate
all selected product variants. Product images and artwork are optional. These
app preparation records remain private app records. Customer checkout creates a
Shopify Draft Order internally; that commerce handoff is separate from the saved
preparation and does not enroll unpaid work into production.

The garment-centered workspace separates assembly from staff review and link
sharing. Assembly keeps garment/color selection, artwork or supplied mockup
choices, and a visible printing summary together; no-print and manual print
locations remain available without imagery or a Studio project. Manual location
controls reveal classifications only for checked sides and validate unanswered
classes before applying. A persistent Review customer order action opens all
items, customer-facing instructions/message, and existing link actions; publishing
requires printing choices, not images. Order details and internal notes use
compact dialogs rather than expanding above the garment work. Supplied-image
controls stay per-item, with separate order reference images and assignments.
Phone layouts retain the selected garment in a horizontal selector and keep the
review/publish footer inside the available app height. It autosaves through serialized, revision-aware
requests; a lost acknowledgment retries the same mutation before saving newer
edits. Catalog/product calls unwrap the shared GraphQL response envelope and
show recoverable errors. The picker supports pagination, thumbnails and several
colors at once. Garment/color changes and artwork reuse preserve original image
layers but reset calibration and generated proofs for placement review. Supplied
mockups can carry `itemIds` for one or more garments; older images without this
field remain order references. Changing a garment removes its supplied-mockup
assignment instead of presenting the previous garment image as current. Private
records remain backward compatible and require no database migration.

Private R2 stores app preparation JSON and content-addressed artwork under a
shop-scoped prefix. Conditional ETag saves prevent concurrent overwrite and
mutation IDs support uncertain-response retries. Only same-order uploaded asset
IDs are accepted; transient URLs and submitted prices are not persisted. Images
are bounded, privately authenticated attachments; SVG bytes are sanitized by the
shared Designer sanitizer before display. Upload/paste has a native input
fallback, and successful uploads are retained if a later step fails. No new
Shopify scopes, credentials, CORS origins or D1 migration are introduced.

The canonical focused-editor source is in the Website repository at
`designer/src/adminPlacementEditor/`. It shares Studio's Konva stage, geometry,
history, calibration migration, alpha trimming, SVG sanitizer and mockup fallback
loader, with customer telemetry disabled for this admin consumer. It supports
uploaded image layers, drag, proportional width, rotation, centering, locations,
remove and undo/redo. Existing text/full-Studio projects are not imported or
flattened. The editor receives no staff credential: a source/origin/session-
checked parent broker uploads assets and saves the selected item's project and
proof covering every designed side, labeled when multiple sides are present.
Removing the iframe ends its active rendering; leaving the
preparation workspace also releases its image URLs, DOM and product cache. A missing
proof cannot prevent project saving; no-image products use a labeled placement
reference rather than an invented garment composite. Capture waits for each
view's matching mockup and artwork, uses bounded timers even in offscreen frames,
and restores the original editor view. A failed side capture omits the optional
proof rather than saving a misleading partial image. Production artwork remains
separate from this presentation image.

The garment heading exposes **Remove garment** beside **Change garment**.
Removal confirms attached alternatives, cancels obsolete preview work and
removes image assignments while retaining uploaded files as order references.
Automatic print classification must cover every designed side before publishing
or quoting; explicit manual printing and no-print configurations retain their
chosen charges.

The focused editor fits its canvas beside a scrollable settings panel on desktop;
phone editing stacks these inside the inner frame with a persistent save footer.
Exact width/height, proportional slider and a pointer-captured corner handle use
the shared trimmed/rotated ink bounds, safe-area fit and history snapshots.
Print classification reuses Studio's `derivePrintPricingForDesign` and product
tier choices. `printClassOverrides` and derived `printSummary` are optional
private project fields; overrides change classification, not geometry. They are
admin preparation metadata. Purchase conversion validates the chosen class
against current product rules and charges its Shopify print variant.

`npm run prepare:cloudflare` builds a separate hashed editor document from the
canonical source. See `placement-editor-build` in the tool registry for checkout
location and in-memory dependency checks. WSL packaging delegates this build to
Windows Node when using Windows-installed Designer dependencies. Website theme
pushes alone do not publish this Pages artifact. Deploy the Worker and Pages
together for this feature, using the existing verified deployment tooling.

The screen and editor use the inner Shopify iframe height, explicit body scroll
owners, 44px controls and a non-scrolling save footer. The local-only
`shopify-mobile-preview.html` harness includes simulated 112px top and 84px bottom
host chrome around a 393×650 app iframe. Narrow/short iframe checks are required;
this harness is not evidence of authenticated Shopify iOS keyboard, paste or
production acceptance and is excluded from Pages packaging.

The normal header and mobile surface expose only the **Shopify board**. Both adapters remain in the codebase, but Legacy Redis is available only through the explicit `?printmo_debug_legacy=1` operational-debug URL; `web-shim.js` selects the data adapter and mutation endpoints.

Within the Board's **In S&S Cart** section, **Cards / Garments** is a local view choice, separate from the overall Board/List layout. Cards remain the first-visit default and stay mounted when hidden. Garments groups exact supplier SKUs across orders or separates them by order, with visible colors, sizes, quantities, and inline contributions. This is an expected-requirements reference, not a live supplier-cart match. Shelf claims reduce matching quantities; unresolved shelf data and manual/other items retain their needed quantities explicitly. The isolated `cart-garment-model.js` and `cart-garment-view.js/.css` consume the existing board snapshot and read-only shelf endpoint. No supplier, order, or readiness writes occur. Device storage remembers the local layout/grouping, and Legacy remains unchanged. Representative shop acceptance is tracked in the [In Cart garment view plan](../future-plans/in-cart-garment-view-plan.md).

The desktop Orders workspace exposes **Board / List** on normal Shopify app
launches. First visits default to Board; device storage restores the last layout
and sort only. Search, stage, filters, selection and phone expansion reset on
reopen. List uses the same cached orders and
shared detail screen. No special URL is needed. The explicit query parameter
`printmo_list_preview=0` hides the optional layout for rollback/debugging;
older `=1` preview links remain compatible. At viewport widths through 900px,
the Shopify/provider mobile workspace uses list-only Orders, Supplies, Print and
More navigation. It has contextual reviewed actions, inline printed quantities,
session-local search/filter/scroll state and separately stored mobile sorts;
desktop layout preferences are not overwritten. Updates stay in the current
list. Existing purchasing, receiving, planning and full detail remain available.
Acknowledged production saves and conflict reconciliation
merge by provider/order identity into the displayed snapshot immediately; older
queue revisions cannot rewind them. The previous order lookup stays available
while a new queue loads. Print progress keeps pending counts on the order and
retries an unconfirmed write with the original idempotency key. Representative
workflow acceptance remains
tracked in the staged list plan.

The desktop candidate dashboard keeps Board/List in the workspace drawer
across both layouts. Draft Orders is a peer destination in that drawer, with its
own scrollable workspace and lazy loading. `workspace-navigation.js` owns active
workspace state, desktop/phone transitions, visibility, focus, and registered
destination lifecycle guards. Draft saves and interrupted edits retain their
existing leave protection. Pipeline retains Filter & sort controls; List never
reparents board tabs or changes its stored layout to show drafts.
The List heading combines Orders, stage filters and Menu in one row; the second
row holds a bounded search field, result count, filters, sorting and receiving.
Column headings remain sticky at approximately 45px including the usable checkbox
target. Selection and detailed save feedback appear only when relevant. Search
uses cached literal matching, is limited to 120 characters and strips control
characters; it never evaluates query text as markup, code or regular expressions.
Draft search also caps the field at 120 characters and preserves the existing
server-side quoted query escaping.
Dashboard navigation uses consistent rectangular/text
controls and restrained blue selection surfaces. In S&S Cart consolidates its
existing buttons into Cart actions, with Mark cart ordered first; Ordered keeps
Receive Batches directly accessible. The contextual popover preserves the
original receiving and production-save handlers and returns Legacy controls to
their original homes. Pale Pipeline footers render garment/print counts in dark
ink. Status colors and source badges retain their existing meanings.

The Shopify shell removes the redundant app toolbar and destination label. Its
right-edge native modal Menu contains the original navigation, Board/List and
Refresh controls, overlays the board, and restores focus on close. Menu occupies
the existing Production header on desktop Board, List heading on desktop List,
and destination headers elsewhere. Phone Menu replaces the existing Sync slot;
Refresh is available inside the drawer. Candidate content fills the iframe with
8px vertical gutters and suppresses App Bridge's bottom pseudo-element spacer so
Sidekick can overlap the independently scrollable queues. Board sections share
title typography and header tracks; desktop Supplies actions occupy its header
instead of a separate Blanks row. The compact garment estimate exposes source
details on demand while keeping incomplete/unavailable states and retry visible.
Source switching restores the original Legacy controls and titles.

Dashboard motion connects tab selections through a persistent travelling underline,
slides the workspace drawer, and provides brief explicit view/disclosure transitions
alongside pointer press feedback and trigger-origin popovers. Keyboard activation
and reduced-motion interactions remain immediate. Animations do not delay handlers,
run during polling, or animate financial values. Production save feedback wraps the
existing serialized update promise and waits for canonical acknowledgment or
conflict reconciliation; mixed failures show review feedback. List workflows
keep their detailed partial/uncertain results and suppress generic save notices.


- Legacy mode retains the existing queue URLs and payloads.
- Shopify mode pages `GET /order-manager/v1/orders`, maps the stable DTO into the existing card contract, and routes drag/drop, notes, readiness, bundle, progress, archive, and batch actions to canonical endpoints.
- Operational customer names use shipping name, then billing name, then customer first/last name. This keeps email-derived customer fields from replacing the fulfillment recipient; `Name unavailable` is reserved for orders where Shopify returns none of those approved fields.
- Manual invoice mockups remain in the dedicated R2 manual-mockup manifest. Shopify board cards hydrate those manifests after the first card paint, and the order detail upload, paste, preview, and removal controls merge manual mockups with Designer Studio assets.
  The Paste button reads supported PNG/JPEG/WebP representations directly when
  browser access permits. If that API is missing or denied, an inline native
  paste field accepts clipboard image files without requiring programmatic
  clipboard permission. Text/HTML is never inserted or interpreted. Empty
  clipboard and upload failures have inline recovery feedback. Clipboard reads
  capture the originating order and discard late results after detail changes;
  uploads remain serialized and respect history/provider upload restrictions.
  This fallback cannot bypass an operating system that supplies no image bytes;
  Upload remains available for Photos/Files in that case.
- **In S&S Cart** and **Ordered** are keyboard-accessible views over the same blanks workflow. They filter on canonical `blanks_cart`/`blanks_ordered` state while keeping both counts visible. A drop into the blanks section persists the currently selected view as the destination stage; selecting a tab alone remains a read-only view change.
- A fully confirmed S&S submission always enters `blanks_cart` (**In S&S Cart**). For a partial supplier result, only orders whose complete garment set was accepted advance; orders with rejected SKUs stay in Build Order. The submission report shows accepted and rejected lines, supplier feedback, and a durable batch reference. The operator-controlled Mark Ordered action is the transition to `blanks_ordered`; later reconciliation preserves that advancement.
- Production & Fulfillment exposes **To Print** and **Printed** tabs in its top-level panel header over the canonical `print` and `completed` stages. The Shopify desktop board has no redundant Ready to Print subsection: `#col-print` is the panel's direct queue scroller, and an explicit view change resets that scroller before the newly selected queue is used. Reaching the nonzero garment total through the board saves `printed_count` and `stage: completed` atomically; lowering a completed count reverses the stage to `print`. Completed but still-unfulfilled orders remain in Printed. Exact Shopify `FULFILLED` removes an order from the active board and exposes it through Previous Orders; clearing a Print-MO archive cannot override that source state, while a Shopify fulfillment reversal restores the preserved production stage when otherwise eligible.
- Print-count validation reads SKU on the first production-state line-item page and every pagination page before applying the non-print garment cap. Order Detail receiving edits use an inline per-garment stepper; the aggregate Receive Batches modal remains available without becoming inert when it opens above Order Detail.
- Receiving-manifest correction is explicit: **Add Orders** shows eligible In S&S Cart and Ordered orders, identifies orders that will move from another batch, and calls the Worker `assign-orders` action. The Worker rejects duplicate create membership and removes an emptied accidental source batch from the active index.
- Shopify moves are optimistic and atomic: the card repaints immediately, one production-metafield mutation persists the complete resulting stage, and a failed save restores the prior card. Per-order requests are serialized; one `VERSION_CONFLICT` is reconciled and retried at most once.
- In normal operation Shopify remains selected even while navigating between app views. In explicit debug mode, a failed source switch restores the previous source and keeps its last rendered board. The Worker also rejects a false authoritative empty candidate until initial migration/reconciliation completes.
- Shopify commerce fields remain read-only. Production fields are changed through `PATCH /order-manager/v1/orders/:gid/production` with expected revision and idempotency key.
- Idempotency fallbacks generate `admin:...`, `board:...`, `detail:...`, or `batch:...` keys from timestamp plus random bytes. Never fall back to `${gid}:...`; Shopify GID slashes violate the Worker contract.
- Full detail comes from `GET /order-manager/v1/orders/:gid`; line-item connections are fully paginated.
- The Shopify Production tab keeps the shared artwork handoff separate from checkout text and Shop instructions. A board refresh can update the note in an open order. A newer handoff never silently replaces a draft. An unrelated order revision can retry once. A failed save keeps the text for retry.
- For a visible selected Studio SVG, recognized embedded raster images can be downloaded in their stored format. **Individual elements** previews and downloads separate placement groups, preserving SVG coordinates and definitions for vector content. Shape content is not classified as lettering. An embedded bitmap can already be cropped or re-encoded. The full named SVG remains available for download and dragging, including when the source cannot be separated. No additional order assets or print assignments are created.
- Full detail reattaches every linked private asset to its Shopify line before repainting the Production tab. Design downloads use the stable opaque asset ID to renew an expired one-minute read ticket at click time.
- For Shopify manual-invoice orders, the Production tab can upload SVG, PNG, JPG, or WebP designs directly into Front, Back, or Extras. The Worker stores them through the canonical private R2/D1 asset path and the detail refreshes automatically. Only assets marked as manual uploads expose a Remove action; removal retires the association without hard-deleting the private bytes.
- The order breakdown is presentation-consolidated by item title, SKU, and variant. Quantities and current totals are summed, while Shopify line IDs, batch associations, asset links, and the underlying canonical payload remain unchanged.
- Candidate enrollment accepts paid, unfulfilled, non-cancelled orders. Fulfilled or closed update replays cannot create a new active projection, and a fulfilled default-stage projection is excluded from operational board views; deliberately completed production remains visible in Printed until operator archive. If Shopify later reports `cancelledAt` for an existing projection, webhook or reconciliation refresh marks it inactive without deleting production history, and neither a later production write nor clearing PrintMO archive state can reactivate it while the source cancellation remains.
- Summary line items retain the allowlisted Designer Studio properties. Reconciliation imports matching preview/promoted objects from the `PREVIEWS` binding into checksum-verified private R2 manifests and preserves repeated line-item associations through `asset_manifest_links`. Identical bytes in one order are stored once.
- The candidate read primes one representative mockup ticket per visible order before the initial card render; all other private artwork hydrates after the board becomes usable. This fast path is capped at 1.5 seconds, after which the commerce/production cards render and six concurrent per-asset fallbacks continue independently, so image infrastructure cannot block the board. Cards begin their first paint with every promptly available Designer URL and preview visibility never depends on the 30-second board poll. Manual-mockup manifest completion reconciles only the matching card and never rebuilds a status column over an already-resolved Designer preview. The browser multiplexes and decodes those eager card images directly; no detached-image monitor or timeout serializes otherwise independent previews. The initial queue token is reused only for its immediate ticket batch (at most 30 seconds and never near JWT expiry), with one forced refresh on `401`. One authenticated batch request returns opaque-ID, one-minute signed URLs without JavaScript blob buffering. Ticketed reads are browser-private-cacheable only for the ticket lifetime, so card repainting does not re-download the same private bytes. Mobile primes only the active workflow tab; other previews are deferred until their tab is selected. The complete linked asset set is hydrated only after order detail opens. An unavailable ticket leaves a placeholder without making hidden-stage print files part of the initial mobile load.
- The earlier Shopify diagnostic list/detail endpoints remain available for targeted comparison, but they are no longer the primary candidate surface.
- Protected customer data is shown only when Shopify returns approved fields.
- The Admin order block reads and edits the same metafield. Shopify may host-collapse content over 300px; `collapsedSummary` communicates stage/progress and controls use explicit labels.

#### Current endpoint and data contract

| Endpoint | Shopify operation | Returned data | Cache / boundary |
|---|---|---|---|
| `GET /order-manager/v1/orders` | Bounded stale refresh as needed | Cursor-paged board DTO with Shopify commerce, canonical production state, and one representative private asset | D1 enumeration; maximum 50; no Redis |
| `GET /order-manager/v1/orders/:gid` | Rich order detail and line-item pagination | Shopify facts, production state, attention, and complete linked asset metadata | On demand; no Redis |
| `GET /order-manager/v1/orders/:gid/production` | `PrintMOProductionState` | Canonical stage/revision/readiness/bundle/notes/progress/batch refs | Shopify metafield plus D1 asset manifests |
| `PATCH /order-manager/v1/orders/:gid/production` | `metafieldsSet` with `compareDigest` | Committed production revision or conflict/sync-pending state | D1 idempotency/audit; no Redis |
| `POST /order-manager/v1/orders/:gid/assets` | Order existence read | Uploaded design metadata with role and placement | Authenticated multipart; private R2 checksum readback plus D1 manifest/link; no object key returned |
| `DELETE /order-manager/v1/assets/:assetId?side=...` | None | Remaining safe asset metadata | Manual-upload links only; D1 soft retirement; R2 bytes retained |
| `POST /order-manager/v1/batches/commit` | Production reads during validation/commit | Durable confirmed/partial/rejected/unknown S&S report with accepted and rejected lines plus metadata repair list | D1 state machine; stateless supplier gateway |
| `GET /order-manager/v1/batches/latest` | None | Latest authenticated redacted S&S submission report | D1 batch record; no Redis |
| `GET/POST/PATCH /order-manager/blanks-batches` | None | Private receiving index/manifests, quantity updates, and add/transfer results | Authenticated R2 compatibility store; unique order membership enforced by Worker |

The detail response is grouped under these stable UI-facing properties:

- `data.customer`: Shopify customer name/contact/locale when returned.
- `data.commerce`: display statuses, current subtotal, discount, total, payment gateways, and transaction history.
- `data.delivery`: shipping/billing addresses, checkout shipping lines, fulfillment-order delivery method, and completed fulfillments/tracking.
- `data.conversion`: customer order index, days to conversion, and first/last attributed visit.
- `data.discounts`, `data.lineItems`, and `data.timeline`: normalized order discounts, all line items, and recent Shopify order events.
- `data.note` and `data.tags`: the Shopify order note and Shopify order tags. PrintMO `production.internalNotes` is loaded separately and is never confused with the Shopify order note.

The source adapter is `order-manager-web/web-shim.js`; Shopify-first source control and diagnostic detail are in `shopify-preview.js`; canonical APIs live in `order-manager-proxy/worker.js`; the Admin block is under `order-manager-proxy/extensions/printmo-production-status/`.

**Candidate release (2026-07-24):** Worker `d245b26a-da1a-4d7a-a96b-7737595f2f16`, Pages deployment `7e52d2e2`, Shopify app version `designer-assets-idempotency-2026-07-23`, and supplier gateway commit `420ff72`. The Pages/Worker release adds guest-name projection, atomic optimistic moves with bounded conflict recovery, a selected-view-aware Ordered destination, non-blocking private preview hydration, stable-width candidate card layouts, and mobile detail scroll ownership. The Worker also carries the checksum-guarded one-time position catch-up described in the cutover runbook; it is inert after its completion checkpoint is written. Final acceptance and owner-approved cutover remain separate gates.

**Task 2 release (2026-07-25):** Worker `bbcaa359-2cc9-4115-b612-c58f950c0cf6`, Pages deployment `177d9bb7`, and supplier gateway commit `420ff72`. This release restores manual R2 mockups, persists the independent Blanks Ordered readiness flag, prioritizes fulfillment-recipient names, deploys the previously committed Redis-free S&S route, keeps newly submitted cards in In S&S Cart until the operator marks them Ordered, and restores vertical-only scrolling throughout the embedded mobile order detail. Workflow acceptance remains owner-tested.

**Order-detail recovery release (2026-07-26):** Pages deployment `8aa312c1` restores the shared detail DOM/controller contract, featured mockup selection, accessible tabs, paired ordered-to-ready production states, expanded design-file workspace, inline mutation feedback, and the single-scroll-owner mobile workbench. Worker, Shopify app, supplier gateway, and cutover state are unchanged. Workflow acceptance remains owner-tested.

**Canonical detail workbench release (2026-07-26):** Worker `1552669a-4003-4f2a-8e27-45b8480165e1` and production Pages deployment `a708cc2c` connect the shared Shopify-board detail to the on-demand canonical order endpoint while preserving bounded board first paint and Legacy Redis isolation. The canonical query uses direct Order and LineItem fields rather than customer/product relations; shared detail now renders Shopify timeline and a separate PrintMO production history, conversion, checkout shipping/delivery windows, grouped collapsible tax detail, actual shipping or local-pickup labels, and design-file-linked size metadata. SKU is a separate line-item column and internal asset metadata stays out of the normal item table. Shopify scopes, app version, supplier gateway, and cutover state are unchanged. Workflow acceptance remains owner-tested.

**Dashboard workflow-foundation release (2026-08-06):** Production Pages release `1786040513631` removes the unfinished Bundle and Fullscreen entry points from the web dashboard, flattens the Shopify desktop Production & Fulfillment queue under its top-level To Print/Printed header, resets print scroll on explicit view changes, and gives candidate cards one stable preview/status anatomy with a quiet No preview state. Mobile retains separate Print and Blanks stages, its existing one-column phone/two-column wider-iframe card geometry, and 44px print tabs. Worker, database, authentication, Shopify permissions, Electron/Legacy renderer hooks, and private-preview loading boundaries are unchanged. Automated contract acceptance passed; owner visual acceptance remains manual.

**Production-count and receiving-correction release (2026-08-06):** Worker `989a3f57-1632-4cbe-b810-8f7916693529` and production Pages deployment `f00284c1` (release marker `1786045361453`) restore first-page SKU input to the printed-count garment cap, replace ordinary order-detail receiving modal stacking with inline quantity controls, register dynamic receiving/correction dialogs in the shared focus stack, and add explicit order selection with unique cross-batch transfer. Already-received quantity follows a moved order, and an emptied accidental source batch leaves the active index. No database migration, Shopify scope/app release, authentication, or supplier-gateway change was required. Automated contract acceptance passed; owner workflow acceptance remains manual.

**S&S submission-feedback release (2026-08-21):** Worker `b78339c7-e22d-4d13-b4a8-52e7bfbaa410`, production Pages release marker `1787368100178`, and supplier gateway commit `d3a0d5a` persist, safely forward, and display normalized confirmed, partial, rejected, and unknown supplier outcomes. Rejected rows identify the affected PrintMO order, human-readable garment/variant, supplier SKU, quantities, and operator-safe supplier reason when S&S returns a SKU or indexed line error. Partial batches advance only fully accepted orders, and uncertain results warn against blind retry. `SS_TEST_ORDER=1` remained enabled. The registered local simulator exercises the mapping without external requests or state changes.

**Order Detail Phase 1 reliability release (2026-08-24):** Production Pages deployment `5650b797` (release marker `17876050863N`) isolates note drafts by provider-aware immutable order identity, repaints production controls from canonical revision/progress/readiness state, limits dialog wrapping to rendered tabbables, capability-gates commerce-source customer-name editing, scopes the four readiness flags to materials, adds recoverable notes-save feedback, and closes the bounded mobile/accessibility defects documented by the audit. Worker, database, Shopify scopes/app version, production schema, and supplier gateway are unchanged. Syntax, Phase 1, Phase 2, documentation, artifact, upload, and live-marker verification passed; authenticated keyboard, populated-detail, mobile-geometry, and owner acceptance remain pending.

**Order Detail Overview v1 release (2026-08-24):** Production Pages deployment `ca4ad26c` (release marker `17876084003N`) makes Overview the default Shopify Order Detail workspace and derives a transparent navigation recommendation, workflow snapshot, recorded-attention summary, freshness label, and order facts from existing fields. Mobile material and print recommendations scroll and focus the actual production controls below the Overview. No Worker, database, Shopify scope/app version, production-schema, supplier-gateway, or customer/order-record change was required. Focused syntax, Phase 2, documentation, artifact, upload, and canonical-host release-marker verification passed; authenticated populated-detail visual acceptance remains owner-tested.

**Order Detail print-progress reliability release (2026-08-24):** Production Pages deployment `7a803619` (release marker `17876102743N`) removes the per-request `+1 Print` lock, paints rapid increments immediately, serializes one mutation at a time, and coalesces a burst to the latest desired total. Revision-aware detail hydration cannot rewind newer or pending progress, and the redesigned validated count dialog provides explicit decrement/increment and `Mark all printed` actions. Setting the exact garment total now persists `printed_count` and `completed` atomically; lowering it returns the canonical stage to `print`. No Worker, database, Shopify scope/app version, production-schema, supplier-gateway, or customer/order-record change was required. Focused syntax, executable concurrency/completion/rollback regressions, Phase 2, documentation, responsive dialog inspection, artifact, upload, and canonical-host release-marker verification passed.

**Manual design upload release (2026-08-25):** Worker `c21ae215-b7de-484c-915f-e0ad597509a8` and production Pages deployment `f0c24982` (release marker `1787679222819`) let authenticated operators attach SVG, PNG, JPG, or WebP artwork to a Shopify order as Front, Back, or Extras. Uploads use the existing private R2/D1 manifest path with size validation, SHA-256 readback verification, safe client metadata, placement-aware rendering, and source-gated removal that leaves private bytes recoverable. No D1 migration, Shopify scope/app release, production-metafield change, supplier-gateway change, or Google Drive integration was required. Syntax, proxy tests/build, Phase 1, Phase 2, documentation, Worker dry-run/binding checks, remote migration check, production upload, fail-closed probes, release-marker verification, and live asset-content checks passed.

**Mobile board recovery release (2026-08-25; accepted after environment correction):** Production Pages deployment `590f0abe` (release marker `17876858473N`) restores validated `shop`/`host` embedded context before App Bridge loads, allows the bridge a bounded startup window, and exposes a retryable board error instead of rendering authentication or transport failure as zero orders. Dashboard empty-state logic now runs only after a successful queue response, and the renderer's mobile tab state includes Storage and switches `data-active-view` explicitly. Syntax, Phase 2, documentation, artifact preparation, fixture-card rendering, Storage routing, error recovery at 393px and 320px, production upload, and canonical-host release-marker verification passed. The owner's first native-app check reported that cards still did not work, but a later retest after updating the Shopify mobile app confirmed that the board and cards render. Preserve the historical failed attempt, but treat the outdated app version as its confounder; do not introduce a same-origin authentication relay unless an updated app reproduces an authenticated request failure with direct evidence. Worker, database, Shopify scopes/app version, production metadata, supplier gateway, and existing manual-upload behavior remain unchanged.

**Mobile Order Detail navigation release (2026-08-26):** Production Pages deployment `2d498349` (release marker `17877829113N`) turns mobile Order Detail into a drill-in screen beneath the persistent Orders, Blanks, Print, and Storage command surface. The header exposes a touch-safe **Back** action; Back restores the originating stage and card focus, while selecting a global stage closes Detail before navigating. The covered board remains inert without disabling the mobile command surface, and desktop Detail retains its modal, Escape, and focus-isolation behavior. Focused syntax, Phase 2, documentation, 320px/393px interaction and layout checks, desktop modal regression checks, artifact preparation, production upload, and canonical-host marker verification passed. Worker, database, schema, authentication, Shopify app/scopes, supplier gateway, and order records were unchanged.

**Previous Orders release (2026-09-02):** Worker `d991db45-e13d-40d5-8c3d-6f0e3f335626` and production Pages deployment `56f49cab` (release marker `1788390148290`) remove exact Shopify `FULFILLED` orders from every active dashboard section, including Printed, while preserving D1, production, audit, and private artwork state. Desktop **Previous Orders** and mobile **History** load 25 lightweight fulfilled-only rows on selection, support signed-cursor pagination and server-side order/customer search, and omit asset summaries until a view-only detail is opened. Completed but unfulfilled orders remain in Printed; cancellation and operator archive retain their separate rules; fulfillment reversal restores the preserved stage when otherwise eligible. Syntax, Phase 1, expanded Phase 2, Admin-block verification, documentation, responsive review, Pages artifact preparation, Wrangler dry-run/bindings, remote-migration check, D1 recovery bookmark, Worker/Pages deployment records, canonical marker, unauthenticated API boundary, and read-only aggregate production acceptance passed. No migration, scope change, Etsy behavior, supplier change, or real-order mutation was performed. Owner authenticated UI acceptance remains pending.

**Previous Orders navigation/detail correction (2026-09-03):** Production Pages deployment `868f08f5` (release marker `1788474708519`) makes desktop Previous Orders invoke the same lazy loader used by mobile History and mounts the shared Order Detail overlay at the app-content root instead of beneath the hidden active-orders view. History rows now open that visible shell immediately through the current enhanced detail controller; canonical commerce data and private artwork hydrate inside it on demand. This removes the inert-screen freeze without preloading list artwork or changing the view-only history boundary. Focused syntax, Phase 1/Phase 2 regression coverage, documentation validation, artifact preparation, Cloudflare deployment-record verification, and canonical release-marker verification passed. Worker, D1, Shopify scopes, Etsy behavior, and order records were unchanged.

**Previous Orders manual-mockup correction (2026-09-03):** Production Pages deployment `67c73fcb` (release marker `1788475312134`) separates permission to read existing manual Shopify mockups from permission to upload or remove artwork. Fulfilled history detail now retrieves those private order-number manifests even though the history surface remains view-only; Designer Studio and D1-backed design assets keep their existing on-demand path, and Etsy remains isolated. Focused renderer syntax, executable Phase 1/Phase 2 regression coverage, interface detector, documentation validation, artifact preparation, deployment-record verification, deployed-renderer inspection, and immutable/canonical marker verification passed. Worker, D1, Shopify scopes, Etsy behavior, and order records were unchanged.

#### Shopify access requirements and current limitation

- `read_orders` covers the base order, line items, transactions, fulfillments, conversion summary, discounts, and events for the normal Shopify order-access window.
- `Order.fulfillmentOrders` returns `FulfillmentOrder` objects, which Shopify governs through fulfillment-order scopes. This order-management read requires at least `read_merchant_managed_fulfillment_orders`; include `read_third_party_fulfillment_orders` when the app must see orders assigned to third-party fulfillment services. See Shopify's [FulfillmentOrder access-scope contract](https://shopify.dev/docs/api/admin-graphql/latest/objects/FulfillmentOrder).
- Name, address, phone, and email are separately governed protected customer fields. Request only the fields the operational UI needs through Shopify's [protected customer data process](https://shopify.dev/docs/apps/launch/protected-customer-data).
- `write_orders` is required for the app-owned production metafield.
- `read_all_orders` keeps unfinished production work accessible beyond Shopify's default order window.

The rich-detail scopes plus candidate `write_orders` and `read_all_orders` scopes are approved on the production installation. Canonical Shopify-board/Admin-block writes have been verified; final cutover remains a separate owner decision.

Changing Shopify scopes is a deployment and merchant-approval operation: update `order-manager-proxy/shopify.app.toml`, release a new Shopify app version, and approve the permission update on the production `Print-MO` installation. A Worker or Pages deploy alone does not grant Shopify scopes.

---

## 4. Viewport & CSS Decoupling

The web port must operate within constrained Shopify Admin viewports as well as mobile browser screens:

- `desktop.css`: High-density dashboard styles optimized for widescreen shop monitors.
- `mobile.css`: Responsive mobile and constrained iframe styles enforcing min 44x44px touch targets and full operational capabilities across columns.
- `dashboard-triage-enhancements.js` assigns the candidate-only `pipeline-main-card` and `production-card` contracts used by the final layout rules. A selector for either class is ineffective unless the renderer actually assigns it.
- Shopify-only repair rules are scoped under `body[data-order-source="shopify"]`; candidate acceptance must not change the Legacy Redis presentation.
- `.workflow-card-grid` is the stable queue-layout contract for the relocated Supplies and Production queues. Do not couple future layout rules to `.fulfillment .sub-section`: Shopify desktop reparents Blanks into Supplies and intentionally keeps the print queue flat under Production & Fulfillment.
- Every Shopify order tile owns a stable preview slot and `.production-card-statuses` row. Missing or unavailable artwork replaces the preview content with a quiet **No preview** state instead of removing its geometry; accounting and production badges use the shared status row so card anatomy does not vary by workflow stage.
- The web dashboard intentionally withholds the unfinished Bundle and Fullscreen entry points. The guarded shared renderer hooks and existing-bundle display contract remain compatible with Electron/Legacy surfaces, but those secondary actions must not be restored to Shopify headers without a separate interaction design and regression review.

### Shopify Embedded Mobile Interaction Contract

The mobile web surface is an application viewport inside Shopify Admin, not a
document page. Its outer shell remains fixed to the iframe viewport while the
active queue, detail view, or workflow sheet owns vertical scrolling.

Normal Shopify mobile browsing uses `mobile-order-workspace.js/.css` and
`mobile-order-model.js`, gated by `data-mobile-workspace="true"`. Work-area
navigation is owned by `workspace-navigation.js`. Card-grid and old phone-tab
presentation rules below describe the mounted fallback board used by Legacy or
the explicit `printmo_list_preview=0` rollback URL. Shared scrolling, source
isolation and full-detail contracts continue to apply to both presentations.

The Orders workspace uses `mobile-order-recognition.js` for large contained
proofs beside a compact order-age, stage and delivery rail. It omits garment and
variant text lists. Combined mockups take priority over associated front
derivatives; staff replacements retain first priority. A derivative is separate
from canonical `assets`; current line identity and design reference must agree.
The desktop/detail source is unchanged. Order age uses the source-created
`receivedAt` mapping; missing, invalid or future values remain unavailable.
The footer omits the derived blanks-cart material label only when it repeats
the cart stage, retains distinct materials and operational warnings, and shows
an internal Target only when recorded. Per-order cache rows are omitted; the
existing Refresh status reports when some displayed orders may be out of date,
without replacing active refresh/error feedback or claiming every order stale.
Unassigned files are order artwork, never evidence of a garment association.
Visible mobile rows reuse the private batch hydration path, including requests
queued while a batch is pending; they do not fetch detail per row.

The summary delivery projection uses exact Shopify fulfillment-order method
types, not addresses or shipping-title text. Missing, inaccessible or truncated
fulfillment-order data remains unknown; mixed methods are explicit and pickup
does not imply readiness. Other providers without an authoritative summary method
display **Check delivery**. The existing shared detail presentation is unchanged.

The additive Designer `_designer_front_preview_url` and Prepared `frontPreviews`
paths are optional and deadline-bounded. Asset DTO role `mobile-preview`, side
`front`, and persisted `preview_kind='mobile-front'` prevent these derivatives
from entering canonical rank-one previews, draft galleries or order detail.
Migration `0014_mobile_order_recognition.sql` must precede the updated Order
Manager Worker. The Order Manager migration, Worker and Pages were released on
2026-10-31; deployed IDs and the incomplete authenticated smoke check are recorded
in [Current Release Boundary](../architecture/shopify-primary-data-plane.md#current-release-boundary).
All Shopify/Designer changes from this task remain local and undeployed, including
the Designer preview Worker, website frontend and all themes. Deploy the Designer preview Worker capability before enabling
the corresponding theme bundle; the client skips optional uploads until that
capability is advertised. Publish the Order Manager Pages artifact after its
Worker. The separate Designer release remains pending; its local tests are not
evidence of a website deployment or production submission acceptance.
Historical orders are not backfilled; absent/failed derivatives preserve their
original proofs. Back-only and breast-only Prepared captures retain that fallback.

- Phone order and production cards are tap targets, not draggable desktop
  tiles. Native card dragging is disabled at the mobile breakpoint so it cannot
  steal taps or vertical swipes on iOS.
- Vertical gestures that start outside an active scroll owner, or reach the top
  or bottom of one, are contained inside the app instead of chaining into the
  surrounding Shopify Admin page.
- Storage Browser is the exception to the fixed workflow-screen pattern: its
  full view is top-anchored and owns vertical scrolling, while horizontal
  scrolling and scroll chaining into Shopify Admin remain disabled.
- The Storage item is part of the mobile tab state machine. Selecting it sets
  `data-active-view="storage"`; selecting any order stage restores
  `data-active-view="orders"`. Do not omit Storage from the renderer's allowed
  mobile tabs or it will silently fall back to Pipeline.
- The History item sets `data-active-view="previous"` and loads fulfilled
  Shopify rows only after selection. Its view is a top-anchored scroll owner
  like Storage, but it does not request list artwork, poll in the background,
  or expose production mutation controls in the reused order detail.
- A failed queue load is not an empty queue. The board owns explicit
  `loading`, `ready`, and `error` states; filters may show their empty result
  only in `ready`. Missing embedded context and delayed App Bridge startup must
  remain visible and retryable rather than collapsing the cards to zero.
- Pipeline cards retain a readable two-column treatment where space permits.
  Production cards use a one-column phone grid and become two columns only at
  wider embedded widths; never combine a multi-column grid with a one-third
  inherited card width.
- The mobile Print stage reuses the top-level Production header as a compact
  **Print** header with full-width, 44px **To Print** and **Printed** tabs. The
  mobile Blanks stage retains its own dedicated header and workflow controls;
  flattening the desktop print section must not merge those mobile stages.
- Mobile Order Detail is a drill-in screen beneath the persistent workflow
  command surface, not a viewport-sealing modal. Its header exposes a 44px
  **Back** action; the normal mobile Orders, Supplies, Print and More navigation
  remains directly usable. Storage and History are destinations within More.
  A global stage selection closes Detail before navigating, while Back restores
  the originating stage, board scroll position, and card focus. Keep the covered
  board inert without making `#mobile-command-surface` inert; mobile Detail uses
  `aria-modal="false"`, while desktop Detail retains modal focus isolation and
  `aria-modal="true"`.
- `#detail-content` is the explicit vertical scroll owner for the mobile detail
  drill-in screen. Its inner detail columns must remain intrinsic-height
  (`flex: 0 0 auto; height: auto; overflow: visible`) so their complete height
  contributes to that scroller. The scroll owner locks gestures to `pan-y`,
  clips horizontal overflow, and suppresses page-shell rubber-banding.
- Regression checks must include working stage-navigation taps, order/bundle
  opening, card `draggable=false`, a fixed root shell, and scroll containment at
  both `320px` and `393px` widths.

---

## Common Failure Modes & Recovery

| Symptom / Trap | Root Cause | Diagnosis & Recovery |
|---|---|---|
| CORS error in browser console when fetching orders | Missing origin headers in Cloudflare Worker proxy | Inspect `order-manager-proxy/worker.js` CORS header headers (`Access-Control-Allow-Origin`). |
| Shopify board fails while Legacy Redis works | Shopify token exchange, permission approval, D1 initialization, GraphQL response, or throttling failure | Keep production work on Legacy Redis. Inspect the structured Worker error and request ID; `BOARD_NOT_INITIALIZED` means migration/bootstrap has not established the candidate and must not be treated as an empty board. |
| Shopify detail again shows `404 - [object Object]` while the order exists | A released/installed scope regressed or another optional GraphQL field is denied; a null order is being mistaken for not found | The 2026-07-22 fulfillment-order gate is resolved in production. If it returns, inspect the structured GraphQL error path, compare released versus installed scopes, and preserve partial data rather than assuming deletion. |
| Shopify detail shows customer fields as not returned | Guest checkout or protected customer data fields are not approved for the app | Confirm the order has customer data in Shopify Admin, then review the app's protected customer data API access request. Do not broaden scopes or expose credentials in the client. |
| Shopify board shows `Name unavailable` for a guest checkout that has a recipient name | Summary projection predates the shipping/billing fallback or the approved address name was not returned | Press **Refresh Shopify** once. The forced refresh bypasses the short TTL and projects shipping → billing name without reading Redis. |
| Ordered tab cannot be selected or both tabs show the same cards | The control was styled as a tab but no `setActiveBlanksView`/filtered render contract was installed | Verify `blanks-batches.js` wires click/arrow-key activation and filters `blanks` cards by `blanksOrdered`; do not implement the tabs as status mutations. |
| A Shopify card move pauses, reports 409, then appears only after refresh | Status and readiness were split across requests, or concurrent clients advanced the revision | Use `updateBoardMove` for one stage patch. Keep optimistic repaint/rollback, per-order serialization, and the single conflict reconciliation retry. |
| Mobile detail opens but cannot scroll | The inner detail column retained `flex:1; overflow:hidden`, so `#detail-content` had no measurable overflow even though content was clipped | Keep `#detail-content` as the vertical-only scroll owner and reset its inner columns to intrinsic height with visible internal overflow. |
| Mobile detail opens but the operator cannot return to the board or use another workflow stage | Detail was positioned across the whole app viewport and the modal isolation walk made the mobile command surface inert | Keep Detail absolutely contained by `.app-content`, leave `#mobile-command-surface` above and interactive, close through the canonical Back control before global navigation, and keep only the covered board inert. Verify Back plus Orders, Blanks, Print, Storage, and History at both 320px and 393px. |
| Unsaved inline notes from one order appear when another order opens | The shared detail editor remained in editing state across `closeDetail()`, so `syncNotesContext()` intentionally preserved the stale draft after `currentDetailOrder` changed | Treat note drafts as immutable-order-scoped state. Close/backdrop/Escape must use one cancel/preserve/confirm path, and edit A → close → open B → save requires behavioral regression coverage. |
| Detail opens with readiness/progress controls older than the rich response | `mergeCanonicalDetail()` repainted commerce/assets/stage but did not adopt canonical revision, printed count, and every readiness flag into the local order object used by controls | Merge the complete canonical production control state before repaint and retain expected revision for the next mutation. Test a stale board summary followed by a newer detail response. |
| Shopify customer-name edit opens and then fails | The shared legacy entry point remained visible even though `web-shim.js → window.api.updateName` rejects commerce-source name writes | Capability-gate the action. Shopify names remain read-only; hide or disable Edit name with source-aware explanation. |
| Tab focus wrap stalls, escapes, or lands on invisible controls | The dialog focusable filter counted controls under hidden tab panels, zero-geometry descendants, or negative-tabindex roving tabs | Exclude hidden/inert ancestry, zero geometry, and `tabindex=-1` from the trap's rendered focusable set; verify wraparound with each panel active. |
| Data changes not saved in browser | `storage-browser.js` falling back to read-only state | Check browser local storage permissions and network logs. |
| Layout broken inside Shopify Admin iframe | Mobile CSS media query override missing | Verify `mobile.css` breakpoint rules and container width limits. |

#### Prepared garment alternatives

The private preparation screen offers Add alternative on proposed garments, reusing the existing finder, artwork placement/copy and supplied-mockup upload paths. Items optionally carry `alternativeForItemId`; the server rejects dangling, cyclic and nested groups. Removing a proposed garment explicitly includes its alternatives, retaining uploaded assets.

Publishing retains all configurations in an immutable private snapshot, while the public template contains only proposed garments. Optional choice metadata supplies alternative workspaces to the updated recipient. Quote and checkout selections validate group membership, replacements and explicit extras against that snapshot. Unchosen alternatives cannot enter production lines, assets, omission checks or selected-only quotes. No new public catalog access or staff permissions are introduced.

The updated storefront layout is first deployed to Designer Testing 2. Copied customer links remain clean live-domain URLs; use a separate theme preview URL for acceptance until storefront promotion. Do not send alternative-bearing test orders as customer-ready proposals before that acceptance.

### Prepared garment finder host-inset handling

On narrow embedded screens the top-layer garment finder uses the visible viewport height/top offset and Shopify App Bridge's --shopify-safe-area-inset-bottom, with the device safe-area as a fallback rather than adding both insets. Its header and action footer remain outside the internal scrolling content. This avoids placing Add garment behind Shopify Mobile's floating navigation; selecting an option alone does not apply it, and Close still dismisses the selection. The existing viewport metrics owner also tracks visualViewport scroll for keyboard-driven offsets.

The normal review footer remains in the app's flex flow and benefits from App Bridge's automatic body padding. Do not add the host inset again to every footer. Verify that body padding is present in native acceptance. Shopify documents the inset at https://shopify.dev/docs/api/app-home/latest/apis/authentication-and-data/environment-api . This is an Order Manager Pages frontend contract, not a storefront theme or Worker deployment.

### Storefront fulfillment pricing

In Storefronts → Products → Edit product, choose the printing setup under Fulfillment pricing and Save product. Use Refresh garment & print prices before saving to adopt current source prices without changing print type. New product creation requires a printing choice. The app verifies the source garment options and existing Shopify print add-ons, saves current variant fulfillment money and appends the product pricing history. Reports select the version effective when the order was placed, preserving earlier order deductions. See [pricing contract](../future-plans/storefront-reports-workspace-plan.md#fulfillment-pricing--november-16-2026). Resolve Needs pricing options against real catalog sources; do not substitute zero, supplier unit cost or a guessed price.
