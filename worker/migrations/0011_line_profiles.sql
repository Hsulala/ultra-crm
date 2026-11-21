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
  display_name TEXT,            -- LINE 暱稱（LIFF 取得，給櫃檯／教練辨認用）
  picture_url TEXT,             -- LINE 大頭貼
  member_hint TEXT,             -- 學員選填的會員編號／卡號（輔助核對，不當憑證）
  linked_by_admin_id INTEGER REFERENCES admin_users (id),
  linked_by_coach_id INTEGER REFERENCES members (id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))
);
CREATE INDEX ix_line_profiles_phone ON line_profiles (phone);

-- 教練幫自己的學員產生綁定碼：記下是哪位教練
ALTER TABLE binding_codes ADD COLUMN created_by_member_id INTEGER REFERENCES members (id);
