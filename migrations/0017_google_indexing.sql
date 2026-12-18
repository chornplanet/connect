CREATE TABLE google_indexing (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 200),
  source TEXT NOT NULL CHECK (length(trim(source)) BETWEEN 1 AND 80),
  validation TEXT NOT NULL CHECK (length(trim(validation)) BETWEEN 1 AND 80),
  trend TEXT NOT NULL CHECK (trend IN ('up', 'down', 'flat', 'unknown')),
  pages INTEGER NOT NULL CHECK (typeof(pages) = 'integer' AND pages BETWEEN 0 AND 9007199254740991),
  latest_status_date TEXT NOT NULL CHECK (
    latest_status_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date(latest_status_date) IS NOT NULL
    AND date(latest_status_date) = latest_status_date
  ),
  UNIQUE (latest_status_date, reason)
);
