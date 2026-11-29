'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const coupons = require('../lib/coupons');
const invoice = require('../lib/invoice');
const inventory = require('../lib/inventory');
const ledger = require('../lib/ledger');
const orders = require('../lib/orders');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');
const tax = require('../lib/tax');

function makeDb() {
  return {
    nextOrderId: 1001,
    nextSettlementId: 501,
    products: [{ id: 1, name: 'Rice', price: 100, stock: 10, reserved: 2 }],
    customers: [{
      id: 7,
      name: 'Test Customer',
      creditLimit: 1000,
      openingBalance: 0,
      totalBilled: 200,
      totalSettled: 50
    }],
    orders: [],
    settlements: [],
    auditLog: []
  };
}

test('coupon codes normalize, enforce thresholds, and cap discounts', () => {
  assert.equal(coupons.validate(' save10 ', 500).discount, 50);
  assert.equal(coupons.calculateDiscount(5000, 'SAVE10'), 150);
  assert.equal(coupons.calculateDiscount(400, 'FLAT50'), 50);
  assert.equal(coupons.validate('SAVE10', 499).valid, false);
  assert.equal(coupons.validate('DIWALI20', 2000).valid, false);
});

test('tax resolves HSN slabs and splits GST into CGST and SGST', () => {
  assert.equal(tax.getSlabPercent({ hsn: '1006' }), 5);
  assert.equal(tax.getSlabPercent({ hsn: 'unknown' }), 18);
  assert.deepEqual(tax.splitCgstSgst(20.01), { cgst: 10.01, sgst: 10 });
});

test('pricing apportions a coupon before calculating item-specific GST', () => {
  const result = pricing.computeTotals([
    { id: 1, name: 'Rice', hsn: '1006', price: 100, qty: 1 },
    { id: 2, name: 'Tea', hsn: '0902', price: 100, qty: 1 }
  ], 'WELCOME');

  assert.equal(result.subtotal, 200);
  assert.equal(result.discount, 10);
  assert.equal(result.tax, 21.85);
  assert.equal(result.cgst, 10.93);
  assert.equal(result.sgst, 10.92);
  assert.equal(result.total, 211.85);
  assert.deepEqual(result.lines.map(line => line.tax), [4.75, 17.1]);
});

test('inventory sellable quantity excludes reserved stock and reserve deducts physical stock', () => {
  const db = makeDb();
  assert.equal(inventory.getSellableStock(db.products[0]), 8);
  assert.deepEqual(inventory.check(db.products, [{ id: 1, qty: 7 }]), { ok: true });
  inventory.reserve(db.products, [{ id: 1, qty: 3 }]);
  assert.equal(db.products[0].stock, 7);
});

test('CURRENT BEHAVIOUR: inventory rejects an order for all remaining sellable units', () => {
  const db = makeDb();
  assert.deepEqual(inventory.check(db.products, [{ id: 1, qty: 8 }]), {
    ok: false,
    msg: 'Rice is out of stock (8 sellable available)'
  });
});

test('CURRENT BEHAVIOUR: inventory checks duplicate product lines independently', () => {
  const db = makeDb();
  assert.deepEqual(inventory.check(db.products, [
    { id: 1, qty: 5 },
    { id: 1, qty: 4 }
  ]), { ok: true });
});

test('Khata billing enforces the credit limit and updates the customer balance', () => {
  const db = makeDb();
  assert.equal(ledger.chargeOrderToKhata(db, 7, 100).ok, true);
  assert.equal(db.customers[0].totalBilled, 300);
  assert.equal(db.customers[0].balance, 250);
  assert.equal(ledger.chargeOrderToKhata(db, 7, 800).ok, false);
});

test('settlement records a numeric payment and lowers the balance', () => {
  const db = makeDb();
  const result = ledger.recordSettlement(db, 7, 25, 'cash', 'counter payment');
  assert.equal(result.ok, true);
  assert.equal(result.customer.totalSettled, 75);
  assert.equal(result.customer.balance, 125);
  assert.equal(db.settlements[0].amount, 25);
});

test('CURRENT BEHAVIOUR: string settlement amount concatenates into totalSettled', () => {
  const db = makeDb();
  const result = ledger.recordSettlement(db, 7, '25', 'cash', 'counter payment');
  assert.equal(result.customer.totalSettled, '5025');
  assert.equal(result.customer.balance, -4825);
  assert.equal(db.settlements[0].amount, 25);
});

test('orders receive sequential IDs, can be looked up, and reject repeat cancellation', () => {
  const db = makeDb();
  const order = orders.add(db, {
    date: '28/11/2026', customer: 'Test Customer', customerId: 7,
    paymentMode: 'khata', items: [], subtotal: 100, discount: 0, tax: 5, total: 105
  });

  assert.equal(order.id, 1001);
  assert.equal(orders.get(db, '1001'), order);
  assert.equal(orders.cancel(db, order.id, 'test').ok, true);
  assert.equal(db.customers[0].totalBilled, 95);
  assert.equal(orders.cancel(db, order.id, 'again').ok, false);
});

test('CURRENT BEHAVIOUR: cancelling an order with id-only items does not release inventory', () => {
  const db = makeDb();
  db.products[0].stock = 7;
  db.orders.push({
    id: 1001, date: '28/11/2026', status: 'completed', paymentMode: 'cash',
    items: [{ id: 1, sku: 'RICE-1', name: 'Rice', price: 100, qty: 3 }],
    subtotal: 300, discount: 0, tax: 15, total: 315
  });

  assert.equal(orders.cancel(db, 1001, 'return').ok, true);
  assert.equal(db.products[0].stock, 7);
  assert.equal(db.products[0].reserved, 2);
});

test('dashboard excludes cancelled orders from revenue and counts Khata receivables', () => {
  const db = makeDb();
  db.orders.push(
    { id: 1, date: '28/11/2026', status: 'completed', subtotal: 100, discount: 0, tax: 5, total: 105, items: [] },
    { id: 2, date: '28/11/2026', status: 'cancelled', subtotal: 50, discount: 0, tax: 2, total: 52, items: [] }
  );

  const summary = reports.getDashboardSummary(db);
  assert.equal(summary.grossRevenue, 105);
  assert.equal(summary.totalOrders, 2);
  assert.equal(summary.cancelledCount, 1);
  assert.equal(summary.totalKhataReceivable, 150);
});

test('invoice figures match the GST and coupon totals billed at checkout', () => {
  const itemList = [
    { id: 1, name: 'Rice', sku: 'RICE-1', hsn: '1006', price: 100, qty: 1 },
    { id: 2, name: 'Tea', sku: 'TEA-1', hsn: '0902', price: 200, qty: 1 }
  ];
  const totals = pricing.computeTotals(itemList, 'WELCOME');
  assert.equal(totals.subtotal, 300);
  assert.equal(totals.discount, 15);
  assert.equal(totals.tax, 38.95);
  assert.equal(totals.total, 323.95);

  const db = makeDb();
  const order = {
    id: 42, date: '28/11/2026', status: 'completed', customer: 'Test Customer',
    coupon: 'WELCOME', items: itemList, subtotal: totals.subtotal,
    discount: totals.discount, tax: totals.tax, total: totals.total
  };
  db.orders.push(order);

  const invoiceFigures = invoice.computeInvoiceFigures(order);
  assert.equal(invoiceFigures.subtotal, 300);
  assert.equal(invoiceFigures.discount, 15);
  assert.equal(invoiceFigures.tax, 38.95);
  assert.equal(invoiceFigures.cgst, 19.48);
  assert.equal(invoiceFigures.sgst, 19.47);
  assert.equal(invoiceFigures.total, 323.95);
  assert.deepEqual(invoiceFigures.rows.map(row => row.gstPercent), [5, 18]);

  const reconciliation = reports.getGstReconciliation(db);
  assert.equal(reconciliation.mismatchCount, 0);
  assert.deepEqual({
    ledgerDiscount: reconciliation.rows[0].ledgerDiscount,
    ledgerTax: reconciliation.rows[0].ledgerTax,
    ledgerTotal: reconciliation.rows[0].ledgerTotal,
    invoiceDiscount: reconciliation.rows[0].invoiceDiscount,
    invoiceTax: reconciliation.rows[0].invoiceTax,
    invoiceTotal: reconciliation.rows[0].invoiceTotal,
    delta: reconciliation.rows[0].delta
  }, {
    ledgerDiscount: 15,
    ledgerTax: 38.95,
    ledgerTotal: 323.95,
    invoiceDiscount: 15,
    invoiceTax: 38.95,
    invoiceTotal: 323.95,
    delta: 0
  });

  const html = invoice.render(order);
  assert.match(html, /GST %<\/th>/);
  assert.equal((html.match(/18%/g) || []).length, 1);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹38\.95/);
  assert.doesNotMatch(html, /<td>CGST<\/td>|<td>SGST<\/td>/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('invoice honors checkout coupon caps and uses the billed total', () => {
  const itemList = [
    { id: 1, name: 'Bulk item', sku: 'BULK-1', hsn: 'unknown', price: 5000, qty: 1 }
  ];
  const totals = pricing.computeTotals(itemList, 'SAVE10');
  const order = {
    id: 43,
    coupon: 'SAVE10',
    items: itemList,
    subtotal: totals.subtotal,
    discount: totals.discount,
    tax: totals.tax,
    total: totals.total
  };

  const invoiceFigures = invoice.computeInvoiceFigures(order);
  assert.deepEqual({
    checkoutDiscount: totals.discount,
    checkoutTax: totals.tax,
    checkoutTotal: totals.total,
    invoiceDiscount: invoiceFigures.discount,
    invoiceTax: invoiceFigures.tax,
    invoiceTotal: invoiceFigures.total
  }, {
    checkoutDiscount: 150,
    checkoutTax: 873,
    checkoutTotal: 5723,
    invoiceDiscount: 150,
    invoiceTax: 873,
    invoiceTotal: 5723
  });
});
