-- Gives grocery items a separate quantity, so the list shows "black beans" with "2 cans" under it.
-- Run once in Supabase: SQL Editor > New query > paste > Run. Safe to run again.
-- Existing items keep working: the app splits "1 can beans" into name and quantity when it shows them.
alter table grocery_items add column if not exists quantity text;
