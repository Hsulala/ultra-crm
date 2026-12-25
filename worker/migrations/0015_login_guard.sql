-- 後台登入：輸錯密碼的次數（存資料庫，換執行個體也算得到），以及最近一次改密碼的時間（之前登入的裝置要重新登入）
CREATE TABLE login_fails (
  key TEXT PRIMARY KEY, -- 來源｜帳號，或 來源｜*（這個來源的合計）
  n INTEGER NOT NULL,
  since INTEGER NOT NULL -- 這一輪從什麼時候開始算（毫秒）
);
ALTER TABLE admin_users ADD COLUMN password_changed_at TEXT;
