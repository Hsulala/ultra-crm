-- 圖文選單管理（可選功能模組 richmenu）：每個身分最多一份草稿、一份已發布、最近兩份舊版（供還原）。
-- 圖片以 base64 文字存在這裡（LINE 規定 1MB 以內，D1 單列上限 2MB，放得下）。
CREATE TABLE richmenu_menus (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  identity TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'live', 'archived')),
  name TEXT NOT NULL,
  chat_bar_text TEXT NOT NULL DEFAULT '選單',
  layout TEXT NOT NULL,
  -- 每一格的動作（JSON 陣列，順序對應版型的格子）
  areas TEXT NOT NULL DEFAULT '[]',
  image_data TEXT,
  image_type TEXT,
  -- 發布到 LINE 後的選單 ID（草稿與舊版為 NULL）
  line_menu_id TEXT,
  published_by TEXT,
  published_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))
);
CREATE UNIQUE INDEX ux_richmenu_one_draft ON richmenu_menus (identity) WHERE status = 'draft';
CREATE UNIQUE INDEX ux_richmenu_one_live ON richmenu_menus (identity) WHERE status = 'live';
CREATE INDEX ix_richmenu_identity ON richmenu_menus (identity, status);
