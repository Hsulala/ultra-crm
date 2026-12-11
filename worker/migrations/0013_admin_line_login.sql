-- 後台帳號也可以用 LINE 登入：第一次用 LINE 登入時輸入一次帳密，就把這個 LINE 綁到該後台帳號。
-- 同一個 LINE 只能綁一個後台帳號（跟會員的 members.line_user_id 是分開的：教練可以用同一個 LINE 兩邊都綁）。
ALTER TABLE admin_users ADD COLUMN line_user_id TEXT;
ALTER TABLE admin_users ADD COLUMN line_display_name TEXT;
ALTER TABLE admin_users ADD COLUMN line_bound_at TEXT;
-- 最近一次登入（帳密或 LINE），給超級管理者在帳號管理看誰還在用
ALTER TABLE admin_users ADD COLUMN last_login_at TEXT;
CREATE UNIQUE INDEX ux_admin_users_line_user_id ON admin_users (line_user_id);
