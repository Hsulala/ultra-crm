-- 教練簽到與場租票券
-- 簽到／掃卡時自動扣 1 堂，並在 contract_sessions 留一筆（第幾堂、哪一天），學員的「歷年上課日期」就是讀這張表。
-- booking_id／checkin_id 記下這一筆是哪次簽到或哪次入場造成的，更正或刪除時才能把堂數退回去。
ALTER TABLE bookings ADD COLUMN signed_at TEXT;
ALTER TABLE bookings ADD COLUMN signed_by_id INTEGER REFERENCES members (id);
ALTER TABLE contract_sessions ADD COLUMN booking_id INTEGER;
ALTER TABLE contract_sessions ADD COLUMN checkin_id INTEGER;
-- 場租學生入場時被扣票的合約（沒扣票就是空的）
ALTER TABLE checkins ADD COLUMN contract_id INTEGER;
CREATE INDEX ix_contract_sessions_booking ON contract_sessions (booking_id);
CREATE INDEX ix_contract_sessions_checkin ON contract_sessions (checkin_id);

-- 簽到後（completed）的預約仍然占用那個時段：教練同一時段不能再被重複預約。未到（no_show）與已取消會放出時段。
DROP INDEX ux_bookings_coach_slot_active;
DROP INDEX ux_bookings_venue_coach_slot_active;
CREATE UNIQUE INDEX ux_bookings_coach_slot_active ON bookings (coach_id, slot_date, slot_start_time) WHERE status IN ('booked', 'completed') AND coach_id IS NOT NULL;
CREATE UNIQUE INDEX ux_bookings_venue_coach_slot_active ON bookings (venue_coach_id, slot_date, slot_start_time) WHERE status IN ('booked', 'completed') AND venue_coach_id IS NOT NULL;
