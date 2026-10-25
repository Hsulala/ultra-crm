-- 圖文選單的「身分」改成資料：系統內建的身分（有自動判斷規則）第一次用到時自動寫入，老闆可以改名；
-- 也可以在後台自己新增身分（沒有自動規則，靠 richmenu_overrides 手動指定每個人）。
CREATE TABLE richmenu_identities (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  hint TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  -- 預設選單（還沒有身分的人看到的）：只會有一個，且一定是系統內建
  is_default INTEGER NOT NULL DEFAULT 0,
  -- 系統內建：有自動判斷規則，只能改名，不能刪
  is_system INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))
);

-- 手動指定某個人的身分（以 LINE 帳號為準，蓋過自動判斷）
CREATE TABLE richmenu_overrides (
  line_user_id TEXT PRIMARY KEY,
  identity TEXT NOT NULL REFERENCES richmenu_identities (key),
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))
);
CREATE INDEX ix_richmenu_overrides_identity ON richmenu_overrides (identity);
