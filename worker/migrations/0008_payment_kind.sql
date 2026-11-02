-- 收款類型：訂金／尾款／分期不再用品項名稱表示，品項只留商品本身，收款記在同一份合約底下。
ALTER TABLE revenue_details ADD COLUMN payment_kind TEXT NOT NULL DEFAULT 'full' CHECK (payment_kind IN ('full', 'deposit', 'balance', 'installment'));
