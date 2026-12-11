-- 會員基本資料：電話、備註（櫃台查詢、聯絡用）。新增合約時填的「新學員電話」以前沒有地方存，現在存在這裡。
ALTER TABLE members ADD COLUMN phone TEXT;
ALTER TABLE members ADD COLUMN note TEXT;
CREATE INDEX ix_members_phone ON members (phone);

-- 會籍請假（出國、受傷等）：請假期間會籍暫停，會籍迄日順延請假的天數。
-- 提前回來（銷假）：end_date 改成實際最後一天、extended_days 依實際天數重算，多延的天數從會籍迄日扣回。
-- 刪除（建錯）：順延的天數全部扣回。
CREATE TABLE membership_leaves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL REFERENCES members (id),
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  planned_end_date TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('abroad', 'injury', 'other')),
  note TEXT,
  extended_days INTEGER NOT NULL CHECK (extended_days > 0),
  ended_early_at TEXT,
  created_by_admin_id INTEGER REFERENCES admin_users (id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')),
  CHECK (end_date >= start_date)
);
CREATE INDEX ix_membership_leaves_member ON membership_leaves (member_id, start_date);
