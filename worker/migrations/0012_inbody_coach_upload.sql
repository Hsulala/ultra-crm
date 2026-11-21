-- 教練在 LINE 上傳 InBody：記下是哪位教練（會員）上傳的（後台上傳的仍記在 uploaded_by_admin_id）
ALTER TABLE inbody_records ADD COLUMN uploaded_by_member_id INTEGER REFERENCES members (id);
