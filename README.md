# Household Meal Planner

A static site (GitHub Pages) backed by Supabase. Features: recipe library with search, tags and cook-time filters; a weekly planner you can keep changing after it's confirmed; a grocery list with separate item names and quantities that you can edit; and a history of past weeks.

## 1. Supabase setup (free tier)

1. Create a project at supabase.com.
2. Open **SQL Editor**, paste the contents of `schema.sql`, and run it.
3. **Authentication > Sign In / Providers**: keep Email enabled. Turn off **Allow new users to sign up** so only accounts you create can log in.
4. **Authentication > Users > Add user**: create your account with your email and your household members' emails.
5. **Authentication > URL Configuration**: set **Site URL** to your GitHub Pages address, for example `https://yourname.github.io/meal-planner/`.
6. **Project Settings > API**: copy the Project URL and the `anon public` key into `config.js`.

### Database updates

When a change needs a new column, the SQL is in `migrations/`. Run each file once in **SQL Editor**, in number order:

- `001_grocery_quantity.sql`: gives grocery items a separate quantity.
- `002_cooking_and_planning.sql`: checked-off grocery items, servings and days per dinner, recipe ratings.

## 2. GitHub Pages

1. Create a repository (for example `meal-planner`) and push these files to it.
2. **Settings > Pages**: set Source to *Deploy from a branch*, branch `main`, folder `/ (root)`.
3. Open the Pages URL once it's live. Sign in with your email to receive a link.

## Notes

- The anon key is meant to be public. Row Level Security in `schema.sql` means each signed-in user can only read and write their own rows.
- Checking off a grocery item moves it to a "Checked off" section at the bottom, for everyone. That section clears when a new weekly plan starts.
- Changing a confirmed plan adds or takes away that dinner's ingredients on the grocery list. Amounts you've edited by hand are adjusted, not overwritten.
- Use the app for personal, household use only.
