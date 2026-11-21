-- 教練「固定班型」：每週哪幾天上哪一班（weekday：週一 = 0 … 週日 = 6）。
-- 每月自動帶入，教練只需要在排班頁改例外（coach_unavailabilities）。
CREATE TABLE coach_shift_patterns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  coach_id INTEGER NOT NULL REFERENCES members (id),
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  shift TEXT NOT NULL CHECK (shift IN ('morning', 'afternoon', 'evening')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')),
  UNIQUE (coach_id, weekday, shift)
);
