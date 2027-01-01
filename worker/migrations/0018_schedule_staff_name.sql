-- 排班可以直接寫名字：櫃檯人員不一定有後台帳號。SQLite 不能改 CHECK，所以整張表重建、資料照搬。
CREATE TABLE schedules_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_date TEXT NOT NULL,
  shift TEXT NOT NULL CHECK (shift IN ('morning', 'afternoon', 'evening')),
  coach_id INTEGER REFERENCES members (id),
  admin_user_id INTEGER REFERENCES admin_users (id),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')),
  staff_name TEXT, -- 沒有帳號的人員；教練、有帳號的人是 NULL
  CHECK ((coach_id IS NOT NULL) + (admin_user_id IS NOT NULL) + (staff_name IS NOT NULL) = 1)
);
INSERT INTO schedules_new (id, work_date, shift, coach_id, admin_user_id, status, created_at, updated_at)
  SELECT id, work_date, shift, coach_id, admin_user_id, status, created_at, updated_at FROM schedules;
DROP TABLE schedules;
ALTER TABLE schedules_new RENAME TO schedules;
