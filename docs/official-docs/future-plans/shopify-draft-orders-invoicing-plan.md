# Shopify Draft Artwork Preparation

- **Status**: `[Implemented Candidate]`
- **Owner / Target Milestone**: `TJ / Draft artwork release after permissions and migration`

## Summary & Intent

Prepare mockups and PNG/SVG print files before a Shopify draft is purchased. The embedded Order Pipeline has an **Orders / Draft Orders** toggle and draft tiles for saved drafts, emailed invoices, and converted drafts. Operators select the exact garment line items (including every applicable size) and a placement for each upload. Shopify remains the quote, invoice, customer, and payment authority.

The September 30 owner decisions supersede the broader July invoicing-engine proposal: this release does not create quotes, send invoices, write draft commerce, or introduce separate credentials or customer-management permissions.

## Current Continuation State

- **Current state**: Live and enabled since 2026-09-30; focused detail released on 2026-10-01. Optional draft target-date preparation and conversion handoff deployed on 2026-10-22 with D1 migration `0013`, Worker `393595ff-a253-4cb1-a0af-6aeeb777ea84`, and Pages marker `1792691078643`. Existing Shopify release `draft-artwork-2026-09-30` includes draft create/update/delete notifications.
- **Next safe action**: Refresh the embedded Order Manager and review the deployed focused draft-detail workspace. Live artwork/payment/conversion acceptance remains separate.
- **Remaining blockers**: Live artwork upload/payment/conversion and changed/duplicate-garment acceptance remain unverified. Release blockers are cleared.
- **Owner / external actions**: Owner authorized the October 22 optional planner and draft-date implementation and deployment. Migration `0013` was applied before the Worker; dashboard variables were preserved with `--keep-vars`. No additional Shopify scopes or configuration release were required.
- **Last verified evidence**: Worker optimization deployed before Pages; production marker and draft JS/CSS hashes match the prepared bundle. Actual `DRAFT_ORDERS_ENABLED=1`, `SS_TEST_ORDER=1`, and existing integration flags verified. All 15 focused draft tests, proxy checks/build, Phase 1/2, documentation checks, and Worker dry-run passed. Synthetic browser checks cover 320px/393px and desktop layout, square/wide/slow/failed previews, four-request concurrency, stale results, retained refresh/pagination, and detail/tab continuity. No live purchase acceptance claimed.
- **Recovery evidence**: Pre-migration D1 bookmark `00004566-00000576-000050f6-6cace2ff8544d964dedc6c9a60ffd1b3`; first disabled Worker release `ab11ca21-e490-4ab1-ba44-ed8fdbdbdf2b`; deployments used `--keep-vars`. Shopify release: https://dev.shopify.com/dashboard/102036845/apps/305079713793/versions/1150423072769.

October 22 verification: 34 proxy tests, 42 targeted board/garment/planner tests,
Phase 1/2, syntax, documentation and build checks passed. Synthetic browser checks
verified draft date save/cancel/reopen, shared-run concurrency and optional empty
state, and 320–1600px containment. The production marker and eight served asset
byte comparisons passed. Date handoff/retry/CAS and preservation of existing or
cleared order dates were verified with fixtures; no live customer purchase was
performed for acceptance.

### Focused Draft Detail Workspace — Deployed (2026-10-01)

Deployed with owner authorization to Cloudflare Pages (`d91a8f69`, production marker `1790889867120`). Production marker and served draft JS/CSS hashes match the prepared bundle. Opening a draft now uses a wide native dialog with the incumbent Order Detail visual language, fixed identity header, one inner body scroller, thumbnail file list, and selected-file inspector. At 760px and below the dialog fills the embedded viewport and the list/inspector stack. Returning restores draft browsing state and originating tile focus.

Add files, drag/drop, Paste image, and keyboard image paste stage files locally before an explicit item/placement assignment and upload. Clipboard image intake defaults to Mockup; print files retain PNG/SVG validation. One batch shares one assignment, explained before submission. Pending files can survive selecting/editing a saved file and resume through Continue upload. Assignment edits use separate form state. A failed batch retains only unresolved files with their original upload IDs; confirmed earlier uploads remain visible. New intake never inherits the preceding file's item selection.

The selected inspector retains the uncropped preview while editing assignments. Removal stays behind a top-layer file menu with confirmation. Full item identities remain accessible behind compact brand/style or shortened title presentation. Converted drafts retain assignment repair against current order items, with no new upload or removal controls. Shopify commerce and existing authenticated private artwork/revision/conversion APIs are unchanged.

Verification: 43 synthetic browser assertions cover staged paste/drop/file intake, clipboard errors, explicit assignments, partial-batch retry identity, file selection while uploads are pending, isolated edit state, focus after save/failure, converted reassignment, unavailable previews, empty and populated drafts, long titles, and 393px/320px layouts. Fifteen owning draft service tests, Phase 1/2 contracts, syntax checks and local Pages preparation passed. The finish review's four material findings were corrected and checked. These checks do not establish real browser clipboard permission inside the authenticated Shopify embedding or live upload/purchase acceptance. Optional Product Register cleanup is deferred.

## Open Questions & Brainstorming

- Verify real saved drafts and invoice-sent drafts return the expected display name, address-name/email fallback, garment attributes, and presentment currency under the installed app's current customer-data approval. The query omits the customer relation and full addresses.
- Confirm draft-to-order line identity with real custom items and personalized attributes. Any ambiguous association stays unassigned for operator review; duplicate SKUs never justify guessing.
- Retention policy for deleted drafts and removed private artwork remains a later owner decision. This feature preserves bytes and records, with no destructive cleanup job.
- A separate quoting/invoicing product, if wanted later, needs a new scoped design and permission review.

## Technical Specification & Task Checklist

### Experience

- [x] Nested Draft Orders toggle, matching tile layout, status filters, search, cursor pagination, explicit permission/loading/error/empty states.
- [x] Compact two-row browse controls and responsive tiles: optional uncropped 16:9 mockup frame, shorter no-mockup tiles, positive artwork counts, conversion references and sync warnings.
- [x] Summaries render independently of previews. The draft scroller observes nearby tiles, uses the existing private URL cache, and limits tile preview requests to four. Static skeletons cover initial/search/filter loading; refresh failures retain results and cursors, and appended pages preserve existing tiles.
- [x] Wide focused draft-detail dialog with a fixed header, one inner body scroller, file list/inspector, mobile stacking, keyboard focus restoration and uncropped in-app artwork previews (deployed to Pages on 2026-10-01).
- [x] Explicit garment selections and named placements: front, back, left/right chest, left/right sleeve, other. Upload one or multiple files using one selected assignment; reassign each attachment afterward.
- [x] Print exports: PNG/SVG. Mockups: PNG/JPG/WebP. Maximum 50 MB per file and 100 active files per draft.
- [x] Converted drafts retain previews and allow assignment repair against the purchased order's current items. New uploads/removal happen through the normal purchased-order workflow.
- [x] Purchased-order detail keeps exact mockup associations, displays placement labels on draft artwork, and exposes an explicit reassignment warning when needed.

### Ownership and handoff

- Shopify owns draft status, invoice state, commerce, and the resulting `DraftOrder.order` relationship. Only `read_draft_orders` is added to the existing app scopes; no `write_draft_orders` or `read_customers` scope is added. See Shopify's [DraftOrder reference](https://shopify.dev/docs/api/admin-graphql/latest/objects/DraftOrder) and [draftOrders search/pagination reference](https://shopify.dev/docs/api/admin-graphql/latest/queries/draftOrders).
- D1 stores draft projections, file manifests, immutable item snapshots, assignment revisions, conversion progress, and operator audit events. R2 stores private file bytes. No draft or production writes use Redis.
- List requests retain Shopify's 25-draft newest-updated cursor query and response contract. Each nonempty page resolves its shop once, batches timestamp-guarded projection upserts, and reads active artwork metadata and target-date preparation in two shop-scoped queries. Detail/upload/conversion operations retain their existing paths.
- Authenticated `/order-manager/v1/drafts` routes use the existing partner identity boundary. Private previews reuse short-lived asset tickets; SVG responses retain sandbox and `nosniff` protections. Object keys never appear in draft DTOs.
- Upload IDs plus file checksums make retries reuse one asset identity and byte object. Assignment/removal require an expected revision. A removal that loses the conversion race cannot remove purchased artwork.
- On conversion, the same asset ID and R2 object are linked into the existing order manifest/link tables. All selected items must match uniquely by SKU, title, variant title, and all custom attributes. Within the same item kind, matching IDs are preferred only when that identity still matches. If any selection is ambiguous, the file transfers with `needs_review` and no guessed garment links.
- Draft create/update/delete webhooks use the existing raw-body HMAC/shop boundary. Draft IDs never become Order IDs or production projection records. Failed draft deliveries can be retried; repeated successful deliveries are deduplicated.
- `orders/paid` can repair known draft relationships or a matching draft in a bounded recent-conversion page. The existing five-minute cron rotates through 20 prepared drafts per run to recover missed/late delivery or interrupted promotion. Large backlogs may require multiple cron runs; handoff is eventual, not a promise of instantaneous delivery.
- Conversion attaches files and transfers an optional prepared target date after normal production enrollment. Migration `0013_production_planning.sql` adds revisioned, audited `draft_preparation`; authenticated date saves do not write Shopify draft commerce. The transfer uses the existing canonical order production metafield and compare-digest, preserves an existing date or recorded operator date edit/clear, and retries after interrupted delivery. Date-only drafts participate in paid-order and scheduled reconciliation. Clearing a draft date before conversion leaves no date to transfer. No date is required and no artwork validation or leave guard depends on it. Existing paid-order eligibility and intake gates remain authoritative.

### Source boundaries

- `order-manager-proxy/draft-orders.mjs`: queries, uploads, assignment validation, promotion, reconciliation.
- `order-manager-proxy/worker.js`: authenticated routing, shared asset tickets, draft webhook handling and paid/cron repair.
- `order-manager-proxy/migrations/0012_draft_artwork.sql`: draft records and additional order-link placement/review fields.
- `order-manager-web/draft-orders.js`, `draft-orders.css`, `index.html`: embedded draft workspace.
- `order-manager-web/web-shim.js`: authenticated browser API adapter; root `renderer.js` and `detail-overlay-enhancements.js`: purchased-order artwork labels and exact associations.
- `order-manager-proxy/draft-orders.test.mjs`: service and Worker boundary tests included in proxy `npm test`.
- The root renderer remains readable authority. Pages preparation copies it into the output bundle; the optimized tracked web fallback is preserved. The Electron shell is not extended by this embedded-web feature.

### Agent MCP

The December 10 full release is active. Production Worker `9341a4de-f663-448c-91aa-cf593e58000f` serves the Agent MCP at 100%. Production Pages deployment `8d32f938-e5ba-4ba1-a387-e714b513bd38` serves marker `1796957085486`. The staged Worker hash matches the tested complete Windows build, and all 140 Pages files match it on the canonical and immutable hosts. Live paid and invoice-sent draft reads and tool discovery passed. The owner connection uses the standing shop artwork role. The Worker retains its private OAuth KV binding and existing exact grants.

The opt-in Worker endpoint is `/order-manager/agent/v1/mcp`. Its draft and order tools include `read_status`, `list_assets`, `attach_mockup`, `replace_mockup`, `attach_print_file`, `replace_print_file`, and `reassign_artwork`. Reads use Shopify queries and D1 selects. Payment and recorded production remain separate. Both artwork roles keep original image bytes up to 50 MB for exact garment lines on drafts and Shopify orders. Artwork on a converted draft is targeted through its resulting order ID. If a viewer cannot render the format, the Draft Orders gallery still offers Download original. The attach returns a receipt that can be retried with the same idempotency key and arguments. Refresh the record and select the current garment lines if the draft changes or converts.

- Apply `0021_agent_mockup_receipts.sql` before rolling out the candidate Worker. Set `ORDER_AGENT_ORIGIN` to its HTTPS origin and configure `ORDER_AGENT_GRANTS` as a Worker secret. Each grant has `id`, `shop`, `tokenSha256`, `expiresAt`, and `records` entries with `kind`, `gid`, and specific `scopes`. The supported scopes are `status:read`, `assets:read`, `mockup:write`, `printfile:read`, `printfile:write`, and `order_mockup:write`. Exact order proof grants require the garment in their `mockupLineItemIds`. A grant with an exact order `printfile:write` scope can edit that order’s print files. Exact-only connections also need order read scopes to read through a verified conversion. Use a disposable record to verify writes.
- For the owner connection, set the `ORDER_AGENT_SHOP_ARTWORK_ROLE` Worker secret to JSON with the matching `grantId`, `shop`, and a boolean `paidMockupWrite`. The active authenticated grant gains status and artwork reads for exact drafts and orders in that shop, plus mockup attach, replace, and reassignment and explicitly designated print-file attach, replacement, and reassignment on editable drafts. Creation date and source are irrelevant for this role. An order link from Shopify enables converted-draft reads. A converted draft remains closed to new draft writes. For backward compatibility, `paidMockupWrite: true` opts this same owner into order artwork writes for both roles. Exact record, garment, artwork revision and retry checks apply. Private artwork storage does not initiate production or require a particular financial status.
- Keep the connected grant ID and token hash when enabling the role so existing OAuth sessions apply it on their next call. The grant must remain active. Removing the role binding removes standing access, and removing the grant revokes the connection. The narrower `automaticDrafts` rule remains available to explicitly configured grants and is limited to its approved creation dates, sources, and mockup actions.
- Separate exact draft and paid-order records can carry their own `expiresAt`. This preserves their expiration when the connector is renewed for automatic draft access.
- Make each access code as `pmo_` followed by the base64url encoding of 32 random bytes. Store only the SHA-256 of the complete code with the grant. For Codex, set `ORDER_AGENT_TOKEN` outside the conversation and `ORDER_AGENT_URL` to the MCP endpoint. For ChatGPT and Dot OAuth, bind a dedicated `OAUTH_KV` namespace. Removing the grant ends access for the code and existing OAuth connections.
- From the repository root, run `node order-manager-proxy/order-agent-client.mjs read_status status-input.json` with `{ "record": { "shop": "example.myshopify.com", "kind": "draft", "gid": "gid://shopify/DraftOrder/123" }, "includeGarments": true }`. To attach a local image, run `node order-manager-proxy/order-agent-client.mjs attach_mockup attach-input.json proof.tiff` with the same record and the returned `selectionVersion`, exact `lineItemIds`, `placement`, and `idempotencyKey` in the JSON. Select and authorize the local path before running the adapter. It sends the selected file as binary to the same Worker with the same grant.
- To swap a proof, use `replace_mockup` with the attachment arguments, the exact `assetId` from `list_assets`, and that proof’s `revision` as `assetRevision`. Keep the existing garment IDs and placement and use the current selection version from draft `read_status` or order `list_assets`. The Worker verifies the new image bytes before exchanging the active proof in one D1 transaction. The previous proof’s bytes and audit record stay private. The same idempotency key returns the replacement receipt on retry.
- Use `attach_print_file` to save an explicitly selected image on exact current garment lines and a selected placement. It saves an internal design asset through the existing Print file gallery. To verify it, call `list_assets` with `includePrintFiles: true` and permission to read print files.
- To replace a print file, use `replace_print_file` with its exact asset ID and revision from `list_assets` with `includePrintFiles: true`, its saved garment links and placement, and the current record’s selection version. The same verified storage and atomic swap protect retries and keep the original active if the replacement cannot commit. Authorized ChatGPT file references may use the OpenAI file CDN or signed, read-only links from the permitted storage host.
- Use `reassign_artwork` to repair a confirmed destination on an editable draft or Shopify order. Supply the exact asset ID, revision and role, the current garment IDs, and the current selection version. Omit placement to retain it or pass the confirmed placement. Use `sourcePlacement` to identify one association when a paid asset has distinct current placements. The original bytes stay the same. Review split or ambiguous lines before choosing the destination.
- Read garments, print charges, and artwork before any separately authorized unsent quote edit. An aggregate charge without a verified garment link is reported as unassigned. After the quote edit, read the draft again, use the current garment IDs, then read back the final quote and assets. A sent invoice or uncertain conversion needs operator review before a commerce change.
- On an exact Shopify order, `list_assets` includes the gallery’s order-level mockups as unassigned alongside garment-linked files. It reports current garment proof coverage. Use `preview_mockup` for proofs marked preview eligible. A format outside the inline preview support can still be downloaded as its private original in Order Manager. A garment without a linked proof requires review when unassigned images might cover it.
- Use `attach_mockup` or the one-garment compatibility tool `attach_order_mockup` to save an original proof for an exact order garment. Distinct proofs may coexist. The saved proof uses the existing private manifest and exact garment link. Order-level proofs from the older staff gallery remain viewable as unassigned; their gallery upload and delete paths do not store garment associations.
- Verify the tools against a disposable sent draft, including both alternative proofs for one garment. Open the existing Draft Orders gallery, then convert the fixture and verify the retained proof and links in the purchased order. The candidate adds no upload control for a direct payment-pending Order record.

### Release and acceptance

Production has `0023_order_artwork_mutations.sql` applied. It adds mutation receipts and protects order-side artwork edits from source reconciliation. Keep the migration in place on Worker rollback. Refresh connector tool definitions to pick up the expanded Shopify order inputs.

1. Run `npm run verify:phase2`, `cd order-manager-proxy && npm test`, `npm run docs:check`, and `npm run prepare:cloudflare`. Complete the existing Shopify app build and Wrangler dry-run release checks where those CLIs are available.
2. Apply D1 migration `0012_draft_artwork.sql` before deploying the Worker: the shared order-detail asset query now selects its added columns even while the feature flag is off. Use the registered cutover/release procedures in [Shopify candidate cutover](../runbooks/shopify-candidate-cutover.md).
3. Release `shopify.app.toml` with `read_draft_orders` and the `draft_orders/create`, `draft_orders/update`, and `draft_orders/delete` subscriptions. Approve the installed app's permission update and verify the grant; editing TOML alone does not grant access.
4. Deploy the Worker with the flag off first, then explicitly enable `DRAFT_ORDERS_ENABLED=1` after scope and migration verification. `keep_vars` is enabled: verify the actual deployed flag rather than assuming a local config edit changes it.
5. Publish the prepared Pages bundle through the registered production deployment command and verify its served release marker.
6. Prepare a real test draft with mockups and PNG/SVG print files assigned to several sizes and placements. Send the invoice in Shopify. Buy/pay the draft and confirm exactly one retained asset per upload, the correct purchased garment links, normal paid intake, and unchanged production readiness.
7. Repeat with a changed garment and duplicate custom items: files remain visible and flagged; manual reassignment repairs the links. Verify invalid auth, scope failure, deleted draft, retry, and mobile preview/upload behavior.
8. Verify source switching, ordinary Shopify orders, and existing manual artwork behavior. Graduate stable verified facts into current docs only after live acceptance.

- [x] Remote migration and permission approval.
- [x] Worker Wrangler dry-run compilation and Pages bundle preparation.
- [x] Shopify app build and live Worker/Pages/configuration releases.
- [ ] Real draft invoice/payment handoff and desktop/mobile acceptance.

## Progress Log

- **2026-07-21**: A broader quote/invoicing engine was proposed. Its separate-token, customer-creation, fee-builder, invoice-send, and production-init assumptions are superseded by this preparation-only scope.
- **2026-09-30**: Owner approved implementation of a nested draft tile view, explicit garment/placement assignments, mockups and PNG/SVG print exports, with invoices managed in Shopify. Implemented the authenticated D1/R2 preparation and order handoff candidate, with focused tests and a local Pages preview; live activation remains pending.

- **2026-09-30 release**: Owner authorized production deployment. Migration, Worker/Pages and Shopify notification configuration released successfully. Owner will test; further agent checks stopped at their request.
