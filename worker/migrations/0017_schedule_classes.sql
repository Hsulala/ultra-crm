-- 館方每月 Google 班表上「實際約的課」：哪一天、幾點、哪位教練、上誰的課。只供查看，不扣堂、不算教練堂數
-- （堂數以合約頁的上課紀錄為準）。班表上的學員常常只寫名字，所以照班表的文字存，不一定對得到會員。
CREATE TABLE schedule_classes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  class_date TEXT NOT NULL,
  hour INTEGER NOT NULL CHECK (hour BETWEEN 0 AND 23), -- 班表的哪一列（整點）
  start_time TEXT NOT NULL, -- 實際開始時間 HH:MM，例如 10:30
  sheet TEXT NOT NULL, -- 班表的哪一頁：店內教練名稱，或 場租1～場租3、皮拉提斯
  coach_id INTEGER REFERENCES members (id), -- 店內教練；場租是 NULL
  coach_name TEXT, -- 班表上寫的教練；沒寫是 NULL
  area TEXT NOT NULL CHECK (area IN ('strength', 'pilates')),
  students TEXT NOT NULL,
  import_batch TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')),
  UNIQUE (class_date, hour, sheet)
);
-- 從班表匯入的預約，記下是哪一批（要整批收回時用）
ALTER TABLE bookings ADD COLUMN import_batch TEXT;
ALTER TABLE venue_bookings ADD COLUMN import_batch TEXT;
