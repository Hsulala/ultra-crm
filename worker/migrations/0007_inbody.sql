-- InBody 體測紀錄：教練（或櫃台）上傳，學員只能看自己的。
-- 數字放 inbody_records（小、會進備份）；照片放 inbody_images（base64 文字，一列可達數百 KB，
-- 跟圖文選單的圖一樣不放進備份：單一 SQL 指令會超過 D1 的 100KB 上限）。
CREATE TABLE inbody_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL REFERENCES members (id),
  measured_on TEXT NOT NULL,
  weight REAL,
  skeletal_muscle REAL,
  body_fat_mass REAL,
  body_fat_pct REAL,
  bmi REAL,
  bmr INTEGER,
  visceral_fat INTEGER,
  inbody_score INTEGER,
  body_water REAL,
  note TEXT,
  has_image INTEGER NOT NULL DEFAULT 0,
  uploaded_by_admin_id INTEGER REFERENCES admin_users (id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))
);
CREATE INDEX ix_inbody_member ON inbody_records (member_id, measured_on);

CREATE TABLE inbody_images (
  record_id INTEGER PRIMARY KEY REFERENCES inbody_records (id) ON DELETE CASCADE,
  image_data TEXT NOT NULL,
  image_type TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))
);
