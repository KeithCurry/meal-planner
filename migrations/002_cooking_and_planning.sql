-- Adds what the December updates need. Run once in Supabase (the project the meal planner uses):
-- SQL Editor > New query > paste > Run. Safe to run again.
alter table grocery_items add column if not exists checked_at timestamptz;  -- "Checked off" section
alter table plan_meals add column if not exists servings smallint;          -- servings per dinner in a plan
alter table plan_meals add column if not exists day smallint;               -- 0 = Monday ... 6 = Sunday
alter table recipes add column if not exists rating smallint;               -- your 1-5 star rating
