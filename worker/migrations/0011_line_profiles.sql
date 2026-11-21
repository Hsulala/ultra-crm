-- LINE 自助登記：還沒成為學員／會員的人，用 LINE 登入後填姓名＋手機。
-- 這張表只證明「這個 LINE 帳號自稱是誰」，不等於會員；合約、InBody 等資料仍要櫃檯核對後連到 members 才開放。
-- 體驗課用「手機＋姓名」比對 trial_bookings，所以訪客就看得到自己的體驗預約。
CREATE TABLE line_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  line_user_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,          -- 只存數字（09xxxxxxxx）
  member_id INTEGER REFERENCES members (id) ON DELETE SET NULL,  -- 櫃檯核對後連到的會員；NULL = 待核對
  linked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))
);
CREATE INDEX ix_line_profiles_phone ON line_profiles (phone);
