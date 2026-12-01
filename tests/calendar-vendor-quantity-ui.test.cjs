const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('multi-vendor calendar cells show each vendor its own portion count', () => {
  const view = fs.readFileSync(path.join(__dirname, '../src/features/calendar/calendarDays.jsx'), 'utf8');
  assert.match(view, /hasVendor && extraVendors\.length > 0 \?/);
  assert.match(view, /quantity: event\.vendorQuantity \?\? 0/);
  assert.match(view, /quantity: extra\.quantity \?\? 0/);
  assert.match(view, /aria-label=\{`\$\{vendor\} 便當數 \$\{quantity\}`\}/);
  // Single-vendor days keep the combined count.
  assert.match(view, /aria-label=\{`便當總數 \$\{event\.totalQuantity \?\? 0\}`\}/);
});
