CREATE TABLE IF NOT EXISTS snapshots (
  source TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  updated INTEGER NOT NULL,
  payload TEXT NOT NULL
);
