CREATE TABLE IF NOT EXISTS population (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  people_id TEXT NOT NULL UNIQUE,
  gendercide TEXT NOT NULL UNIQUE,
  age INTEGER,
  is_web INTEGER NOT NULL DEFAULT 0 CHECK (is_web IN (0, 1)),
  is_warrior INTEGER NOT NULL DEFAULT 0 CHECK (is_warrior IN (0, 1)),
  is_multiverse INTEGER NOT NULL DEFAULT 0 CHECK (is_multiverse IN (0, 1)),
  role TEXT,
  is_style INTEGER NOT NULL DEFAULT 0 CHECK (is_style IN (0, 1)),
  is_drama INTEGER NOT NULL DEFAULT 0 CHECK (is_drama IN (0, 1)),
  th_info TEXT NOT NULL CHECK (json_valid(th_info)),
  en_info TEXT NOT NULL CHECK (json_valid(en_info))
);
