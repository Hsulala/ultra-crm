-- 進館紀錄：櫃台掃會員卡 QR（或手動點名）就記一筆。只是紀錄，不扣堂數。
-- visit_date 是台北時間的日期，「本月來幾次」「上次來是哪天」都用它算（同一天來多次只算一天）。
CREATE TABLE checkins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL REFERENCES members (id),
  checked_in_at TEXT NOT NULL,
  visit_date TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('scan', 'manual')),
  -- 掃的當下會籍是否有效（過期仍會記錄，櫃台畫面會跳紅色警示）
  membership_ok INTEGER NOT NULL DEFAULT 1,
  admin_user_id INTEGER REFERENCES admin_users (id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))
);
CREATE INDEX ix_checkins_member ON checkins (member_id, visit_date);
CREATE INDEX ix_checkins_date ON checkins (visit_date);
