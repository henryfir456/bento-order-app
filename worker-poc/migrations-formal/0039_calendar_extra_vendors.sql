PRAGMA foreign_keys = ON;

-- A day can offer a second (or further) vendor in the same meal; each
-- employee still places one order per day and picks the vendor. The
-- calendar_settings row stays the day's primary vendor; extra vendors live
-- here, each with its own close mode (A = same day 10:00, B = day before
-- 18:00). Additive only: existing days and orders are unchanged.
CREATE TABLE IF NOT EXISTS calendar_extra_vendors (
  order_date TEXT NOT NULL,
  vendor TEXT NOT NULL CHECK (length(trim(vendor)) > 0),
  mode TEXT NOT NULL DEFAULT 'A' CHECK (mode IN ('A', 'B')),
  updated_by_user_id TEXT REFERENCES users(user_id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (order_date, vendor)
);

-- Every vendor open on a day: the primary (when assigned) plus extras.
CREATE VIEW IF NOT EXISTS calendar_day_vendors AS
  SELECT order_date, vendor, mode, 1 AS is_primary
  FROM calendar_settings
  WHERE length(trim(vendor)) > 0
  UNION ALL
  SELECT e.order_date, e.vendor, e.mode, 0 AS is_primary
  FROM calendar_extra_vendors e
  WHERE NOT EXISTS (
    SELECT 1 FROM calendar_settings cs
    WHERE cs.order_date = e.order_date AND cs.vendor = e.vendor
  );
