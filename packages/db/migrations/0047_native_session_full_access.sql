-- aos:compat expand
-- 전체 권한 (permission mode `full`, packages/contracts/src/permission-mode.ts) of a main conversation: until when it lasts (an ISO
-- time) or 'forever'; NULL when it is off. A column of its own rather than a fifth value of permission_mode: widening that CHECK would
-- rebuild the table, and an older Control reading 'full' there would not know it. An older Control never reads this column, so during
-- a zero-downtime update its runs of such a conversation keep the mode stored beside it (auto) and ask as before.
ALTER TABLE native_sessions ADD COLUMN full_access_until text CHECK(full_access_until IS NULL OR full_access_until='forever' OR length(full_access_until) BETWEEN 20 AND 30);
