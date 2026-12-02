-- One-off data backfill.
--
-- Route26 (Sarah Ballingall's set-times fitness studio) was approved on
-- 1 December 2026 with contact_email '' — the guest experience wizard can reach
-- submit before the effect that seeds that field from the account address has
-- run. Every provider email reads contact_email directly (approval, a guest
-- booking alert, payout reminders), so until it is set she cannot be reached at
-- all. Set it to her proved account address (auth.users.email, the inbox that
-- confirmed the sign-up).
--
-- Scoped to that one provider, and only if it is still blank, so re-running is a
-- no-op and no provider who has set their own contact_email is touched. The code
-- fixes that stop new blanks arriving ship separately (PR #546 / the owner-email
-- fallback PR).
update public.service_providers sp
set contact_email = u.email,
    updated_at = now()
from auth.users u
where sp.id = '34191348-03d9-488f-b60f-332e6177b7e0'
  and u.id = sp.owner_id
  and coalesce(nullif(btrim(sp.contact_email), ''), '') = '';
