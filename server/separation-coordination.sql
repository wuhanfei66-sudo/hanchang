CREATE TABLE IF NOT EXISTS separation_leases (
  song TEXT PRIMARY KEY,
  worker TEXT NOT NULL,
  run TEXT NOT NULL,
  expires INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  stage TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS separation_handoffs (
  song TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS separation_helpers (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  party TEXT NOT NULL,
  name TEXT NOT NULL,
  device TEXT NOT NULL DEFAULT '',
  gpu INTEGER NOT NULL DEFAULT 0,
  available INTEGER NOT NULL DEFAULT 0,
  config TEXT NOT NULL DEFAULT '',
  last_seen INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  revoked INTEGER
);
CREATE TABLE IF NOT EXISTS separation_pair_codes (
  code_hash TEXT PRIMARY KEY,
  party TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS separation_staging (
  song TEXT NOT NULL,
  run TEXT NOT NULL PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS separation_self_claims (
  worker TEXT PRIMARY KEY,
  song TEXT NOT NULL,
  expires INTEGER NOT NULL
);
