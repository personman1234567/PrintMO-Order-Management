/* Receiving suggestions use saved usable quantities, never carrier delivery as receipt. */
((root, factory) => {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ReceivingReviewModel = api;
})(typeof window === 'undefined' ? globalThis : window, () => {
  const whole = value => (typeof value === 'number' || typeof value === 'string' && value.trim() !== '')
    && Number.isSafeInteger(Number(value)) && Number(value) >= 0;
  function fullAllocations(batch) {
    return (batch?.manifest || []).flatMap(line => {
      if (!line.itemKey || line.allocationConfirmed || !whole(line.expectedQty) || !whole(line.receivedQty)
        || Number(line.expectedQty) <= 0 || Number(line.receivedQty) < Number(line.expectedQty)) return [];
      const quantities = new Map();
      for (const entry of line.orderLines || []) {
        if (!entry.orderName || !whole(entry.expectedQty)) return [];
        quantities.set(entry.orderName, (quantities.get(entry.orderName) || 0) + Number(entry.expectedQty));
      }
      if (quantities.size < 2 || [...quantities.values()].reduce((sum, qty) => sum + qty, 0) !== Number(line.expectedQty)) return [];
      const entries = [...quantities].sort(([a], [b]) => a.localeCompare(b));
      return [{ itemKey: line.itemKey, label: line.title || line.sku || line.itemKey,
        allocations: Object.fromEntries(entries),
        signature: JSON.stringify([line.itemKey, Number(line.expectedQty), Number(line.receivedQty), entries]) }];
    });
  }
  function trackableReference(value) {
    const parts = String(value || '').split(',').map(part => part.trim().replace(/^#\s*/, ''));
    if (!parts.every(n => /^\d{5,12}$/.test(n)) || parts.join(',').length > 80 || new Set(parts).size !== parts.length) return '';
    return parts.join(',');
  }

  // Preselect only a complete, unique SKU/quantity match. An admin still reviews and saves membership.
  function suggestedMembers(item, orders) {
    if (!item?.linesComplete || item.linesTruncated || item.testOrder
      || !['processing', 'in_transit', 'out_for_delivery', 'partially_delivered', 'delivered', 'pickup_ready', 'picked_up'].includes(item.state)) return [];
    const quantities = new Map(), normalize = sku => String(sku || '').trim().toUpperCase();
    for (const invoice of item.invoices || []) {
      if (!invoice.linesComplete || invoice.linesTruncated || invoice.testOrder || invoice.state === 'canceled') return [];
      for (const line of invoice.lines || []) {
        const sku = normalize(line.sku);
        if (!sku || !Number.isSafeInteger(line.qtyOrdered) || line.qtyOrdered <= 0) return [];
        quantities.set(sku, (quantities.get(sku) || 0) + line.qtyOrdered);
      }
    }
    const demand = new Map(), owners = new Map(), selected = new Set();
    for (const order of orders) {
      if (!order.items.some(line => quantities.has(normalize(line.sku)))) continue;
      if (!order.orderId || selected.has(order.orderId)) return [];
      selected.add(order.orderId);
      for (const line of order.items) {
        const sku = normalize(line.sku);
        if (!quantities.has(sku) || !Number.isSafeInteger(line.qty) || line.qty <= 0) return [];
        if (owners.has(sku) && owners.get(sku) !== order.orderId) return [];
        owners.set(sku, order.orderId);
        demand.set(sku, (demand.get(sku) || 0) + line.qty);
      }
    }
    return [...quantities].every(([sku, qty]) => demand.get(sku) === qty) ? [...selected] : [];
  }

  // A carton says which SKUs travelled together. It never records a receipt.
  function shipmentState(box, invoice) {
    if (box.deliveredAt) return 'delivered';
    if (box.checkpoint === 'Delivery exception') return 'exception';
    if (box.checkpoint === 'Out for delivery') return 'out_for_delivery';
    if (box.checkpoint === 'Label created') return 'processing';
    if (['Departed facility', 'Arrived at facility', 'In transit'].includes(box.checkpoint)) return 'in_transit';
    // A sibling box's delivery scan cannot stand in for this box.
    if (invoice?.totalBoxes === 1 && ['in_transit', 'out_for_delivery', 'exception'].includes(invoice.state)) return invoice.state;
    return 'unknown';
  }

  function garmentShipments(entry, batch, orderId) {
    const reference = trackableReference(entry.supplierOrderNumber);
    const items = entry.supplierStatus?.items;
    if (!reference || !Array.isArray(items) || !Array.isArray(batch?.manifest)
      || trackableReference(batch.supplierOrderNumber) !== reference) return null;
    const numbers = reference.split(',');
    if (numbers.length !== items.length || numbers.some(n => !items.some(item => item?.orderNumber === n))) return null;
    const demand = new Map(), supply = new Map(), boxes = [], unassigned = [];
    const key = sku => String(sku || '').trim().toUpperCase();
    for (const item of items) {
      if (item.boxLinesComplete !== true || item.testOrder || !item.boxes?.length
        || item.totalBoxes !== item.boxes.length || item.linesTruncated) return null;
      for (const raw of item.boxes) {
        const { lines, ...tracking } = raw;
        if (!Array.isArray(lines) || !lines.length) return null;
        const invoice = item.invoices?.find(i => i.invoiceNumber === raw.invoiceNumber);
        const box = { ...tracking, orderNumber: item.orderNumber, state: shipmentState(raw, invoice), garments: [], qty: 0 };
        boxes.push(box);
        for (const line of lines) {
          const sku = key(line.sku);
          if (!sku || !Number.isSafeInteger(line.qtyShipped) || line.qtyShipped <= 0) return null;
          if (!supply.has(sku)) supply.set(sku, new Map());
          const byBox = supply.get(sku);
          byBox.set(box, (byBox.get(box) || 0) + line.qtyShipped);
        }
      }
    }
    // Check demand across the whole purchase, including other customers.
    for (const row of batch.manifest) {
      for (const part of row.orderLines || []) {
        const sku = key(part.sku || row.sku);
        if (!whole(part.expectedQty) || !Number(part.expectedQty)) return null;
        if (!demand.has(sku)) demand.set(sku, []);
        demand.get(sku).push({ orderId: part.orderId, garment: {
          sku, qty: Number(part.expectedQty), title: part.title || row.title,
          variantTitle: part.variantTitle || row.variantTitle || '',
          lineItemId: part.lineId?.startsWith('line:') ? part.lineId.slice(5) : ''
        } });
      }
    }
    let total = 0;
    for (const [sku, parts] of demand) {
      const locations = supply.get(sku);
      const expected = parts.reduce((sum, p) => sum + p.garment.qty, 0);
      const shipped = locations ? [...locations.values()].reduce((a, b) => a + b, 0) : 0;
      for (const part of parts) {
        if (part.orderId !== orderId) continue;
        const garment = part.garment;
        total += garment.qty;
        // Multiple customers can share one carton. For a split SKU, only a
        // single line consuming every shipped unit determines its distribution.
        if (!locations || shipped < expected || (locations.size > 1 && (parts.length !== 1 || shipped !== expected))) {
          unassigned.push(garment);
          continue;
        }
        for (const [box, quantity] of locations) {
          const qty = locations.size === 1 ? garment.qty : quantity;
          box.garments.push({ ...garment, qty });
          box.qty += qty;
        }
      }
    }
    if (!total) return null;
    const relevant = boxes.filter(box => box.qty);
    const states = new Set(relevant.map(box => box.state));
    const state = unassigned.length ? 'unconfirmed'
      : states.has('exception') ? 'exception'
      : states.size === 1 ? relevant[0].state
      : states.has('delivered') ? 'partially_delivered'
      : states.has('unknown') ? 'unknown' : 'in_transit';
    return { boxes: relevant, unassigned, total, state };
  }

  function confirmedPurchase(report, orders) {
    if (report?.testOrder !== false || report.operation !== 'order_placement' || report.outcome !== 'confirmed'
      || !report.poNumber || !orders.length || !Array.isArray(report.orderResults) || report.orderResults.length !== orders.length
      || !Array.isArray(report.supplierOrderNumbers)) return '';
    const ids = new Set(report.orderResults.filter(r => r.outcome === 'confirmed').map(r => r.orderId));
    if (ids.size !== orders.length || new Set(orders.map(o => o._gid)).size !== orders.length
      || orders.some(o => !o._gid || !ids.has(o._gid) || !o.blanksPo?.includes(report.poNumber))) return '';
    return trackableReference(report.supplierOrderNumbers.join(','));
  }

  function attentionReasons(batch) {
    const reasons = [];
    const missing = Math.max(0, Number(batch?.missingGarments) || 0);
    const readiness = Math.max(0, Number(batch?.pendingReadinessOrders) || 0);
    if (readiness) reasons.push(readiness + ' orders need readiness review');
    const pending = Math.max(0, Number(batch?.pendingAllocationLines) || 0);
    const state = batch?.supplierStatus?.state;
    if (missing) reasons.push(state === 'delivered' ? `Delivered · ${missing} still to check in` : `${missing} garments still to check in`);
    if (batch?.supplierStatus?.refreshFailed || state === 'unavailable') reasons.push('S&S update unavailable');
    if (state === 'unknown') reasons.push('Review S&S shipment');
    if (pending) reasons.push(`${pending} ${pending === 1 ? 'line needs' : 'lines need'} allocation confirmation`);
    if (['exception', 'canceled', 'not_found'].includes(state)) reasons.push({
      exception: 'Delivery exception', canceled: 'Supplier order canceled', not_found: 'Supplier order not found'
    }[state]);
    return reasons;
  }
  return { fullAllocations, attentionReasons, trackableReference, suggestedMembers, confirmedPurchase, garmentShipments };
});
