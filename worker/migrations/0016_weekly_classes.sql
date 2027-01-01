-- 每位教練「平常的課」：每週固定星期幾、幾點、哪些學員。只供查看與排班參考，不是預約，也不扣堂。
-- 館外的場租教練不一定有系統資料，所以用教練名稱記，系統教練另外帶 coach_id。
CREATE TABLE weekly_classes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  coach_id INTEGER REFERENCES members (id),
  coach_name TEXT NOT NULL,
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6), -- 週一 = 0，跟 coach_shift_patterns 一致
  start_time TEXT NOT NULL, -- HH:MM
  students TEXT NOT NULL,
  course_type TEXT CHECK (course_type IN ('strength', 'pilates')),
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')),
  UNIQUE (coach_name, weekday, start_time, students)
);
