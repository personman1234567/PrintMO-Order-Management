#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_DIR="$ROOT_DIR/order-manager-web"
OUT_DIR="$ROOT_DIR/dist/cloudflare-order-manager-web"
ZIP_FILE="$ROOT_DIR/dist/cloudflare-order-manager-web.zip"
SOURCE_RENDERER_HASH="$(node -e "const fs=require('fs'); const crypto=require('crypto'); process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$SRC_DIR/renderer.js")"

rm -rf "$OUT_DIR" "$ZIP_FILE"
mkdir -p "$OUT_DIR"

rsync -a \
  --exclude '.assetsignore' \
  --exclude 'shopify-mobile-preview.html' \
  --exclude '.DS_Store' \
  --exclude 'Assets/.DS_Store' \
  --exclude 'Assets/PrintMO_Orders.icns' \
  --exclude 'Assets/PrintMO_Orders.ico' \
  "$SRC_DIR"/ "$OUT_DIR"/

# renderer.js at the repository root is the readable source of truth. The web
# directory keeps the existing optimized fallback, so only the output artifact
# is replaced—never the tracked source file.
cp "$ROOT_DIR/renderer.js" "$OUT_DIR/renderer.js"

SHOPIFY_API_KEY_VALUE="${SHOPIFY_API_KEY:-}"
if [[ -z "$SHOPIFY_API_KEY_VALUE" ]]; then
  SHOPIFY_API_KEY_VALUE="$(cd "$ROOT_DIR" && node -e "require('dotenv').config({path:'.env'}); process.stdout.write(process.env.SHOPIFY_API_KEY || '')")"
fi
if [[ -z "$SHOPIFY_API_KEY_VALUE" ]]; then
  echo "SHOPIFY_API_KEY is required to prepare the embedded web app" >&2
  exit 1
fi
SHOPIFY_API_KEY="$SHOPIFY_API_KEY_VALUE" node -e "const fs=require('fs'); const file=process.argv[1]; const html=fs.readFileSync(file,'utf8'); if(!html.includes('__SHOPIFY_API_KEY__')) throw new Error('Shopify API key placeholder missing'); fs.writeFileSync(file, html.replace('__SHOPIFY_API_KEY__', process.env.SHOPIFY_API_KEY));" "$OUT_DIR/index.html"
node "$ROOT_DIR/scripts/cache-bust-html.js" "$OUT_DIR/index.html"
node "$ROOT_DIR/scripts/cache-bust-html.js" "$OUT_DIR/customer-order.html"
node "$ROOT_DIR/scripts/cache-bust-html.js" "$OUT_DIR/storefront-reports-preview.html"
node "$ROOT_DIR/scripts/build-placement-editor.js" --output "$OUT_DIR/placement-editor"
node "$ROOT_DIR/scripts/build-placement-editor.js" --browse-preview --output "$OUT_DIR/browse-preview"

if [[ "$SOURCE_RENDERER_HASH" != "$(node -e "const fs=require('fs'); const crypto=require('crypto'); process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$SRC_DIR/renderer.js")" ]]; then
  echo "Cloudflare preparation must not modify order-manager-web/renderer.js" >&2
  exit 1
fi

for required in storefront-setup.js storefront-management-workspace.mjs storefront-setup-workspace.mjs storefront-setup.css storefront-reports.js storefront-reports-workspace.mjs storefront-reports-model.mjs storefront-reports-pdf.mjs storefront-reports-pdf-worker.js storefront-reports.css storefront-reports-preview.html report-assets/Manrope-Regular.ttf report-assets/Manrope-Bold.ttf report-assets/printmo-logo.png report-assets/dr-dallas-logo.png report-assets/vendor/pdf-lib.min.js report-assets/vendor/fontkit.umd.min.js report-assets/vendor/pdf.mjs report-assets/vendor/pdf.worker.mjs report-assets/vendor/manifest.json order-load-state.js order-load-state.css Assets/prepared-order-robot.svg Assets/prepared-order-robot-still.svg supplier-result-model.js supplier-results.js order-actions.js order-actions.css mobile-order-actions.js mobile-order-actions.css order-action-model.js workspace-navigation.js draft-orders.js draft-orders.css index.html renderer.js web-shim.js storage-browser.js studio-activity-model.js studio-activity.css studio-usage-model.js studio-usage.js studio-usage.css receiving-review-model.js material-batch-ui.js blanks-batches.js production-planner-model.js production-run-checklist.js production-planner.js production-planner.css shelf-allocation.js shelf-allocation.css production-artwork-workspace.js production-artwork-workspace.css saved-sheet-prints.js saved-sheet-prints.css desktop.css mobile.css accessibility-hardening.css accessibility-hardening.js shopify-embedded-mobile.js shopify-preview.css shopify-preview.js order-detail-state.js detail-overlay-enhancements.js order-detail-split.css mobile-detail-summary.js mobile-order-detail.js mobile-order-detail.css order-board-model.js order-list-foundation.js order-list-workflows.js order-list-foundation.css mobile-order-model.js mobile-order-recognition.js mobile-order-workspace.js mobile-order-workspace.css order-garment-summary.js order-card-presentation.js order-card-presentation.css cart-garment-model.js cart-garment-view.js cart-garment-view.css Assets/order-preview-mark.svg; do
  if [[ ! -f "$OUT_DIR/$required" ]]; then
    echo "Missing required deploy file: $required" >&2
    exit 1
  fi
done

if command -v zip >/dev/null 2>&1; then
  (
    cd "$OUT_DIR"
    zip -qr "$ZIP_FILE" .
  )
fi

echo "Prepared Cloudflare upload folder:"
echo "  $OUT_DIR"
if [[ -f "$ZIP_FILE" ]]; then
  echo "Prepared Cloudflare upload zip:"
  echo "  $ZIP_FILE"
else
  echo "Skipped optional upload zip (zip utility not installed)."
fi
