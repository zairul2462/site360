# Site360 – setup (one time, about 5 minutes)

## A. Create the Supabase project
1. Go to https://supabase.com and click **Start your project**. Sign in with **GitHub** (same account as the portfolio).
2. Click **New project**:
   - Name: `site360`
   - Database password: make one and save it somewhere safe (you rarely need it)
   - Region: **Southeast Asia (Singapore)**
   - Plan: Free
3. Wait about 2 minutes while it sets up.

## B. Run the setup script
1. Left menu: **SQL Editor** > **New query**.
2. Open `D:\3D project\Site360\setup.sql` in Notepad, select all, copy, and paste it into the editor.
3. Click **Run**. You should see "Success. No rows returned".

## C. Turn off email confirmation
1. Left menu: **Authentication** > **Sign In / Providers** (or **Providers** > **Email**).
2. Keep **Email** enabled. Turn **Confirm email** OFF. Save.
   (New accounts still can't see anything until the owner approves them.)

## D. Send Claude two values
Left menu: **Project Settings** > **API** (or **API Keys**):
- **Project URL** (looks like `https://xxxx.supabase.co`)
- **anon public** key (or **Publishable** key, starts with `sb_publishable_` or `eyJ`)

Do NOT send the **service_role** / **secret** key. That one stays private.

## E. After Claude puts it online
1. Open https://zairul2462.github.io/site360/
2. **You sign up FIRST.** The first account becomes the owner.
3. Team members sign up after you and appear under **People** as pending. Set each one to viewer or editor.

## Notes
- Photos are shrunk to 5760 px wide on upload (about 3–5 MB), so the free 1 GB holds about 200–300 photos.
- A free project pauses after 7 days with no visits. Open the Supabase dashboard and click **Restore** if that happens.
- DJI 360: export photos as 360° JPG (2:1 shape) from the DJI app, not raw files.

## Update 2026-12-21: start view
Run this once in Supabase > SQL Editor:

```sql
alter table public.photos add column if not exists start_view real not null default 0;
```

## Update 2026-12-21: live updates
Run this once in Supabase > SQL Editor:

```sql
alter publication supabase_realtime add table public.photos;
```

## Update 2026-12-21: view-only share links
Run the block under "view-only share links" at the end of setup.sql once in Supabase > SQL Editor.
Then open a site and press "Share link" (owner only).
