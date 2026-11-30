# Paw-Split 🐾

A cat-themed app for splitting trip expenses with friends. Everyone signs in with their own account and joins a shared **circle** with a PIN. Expenses show up live on everyone's screen.

- Static front end (`index.html`, `style.css`, `app.js`), with no build step.
- Backend: a free [Supabase](https://supabase.com) project for accounts, database and realtime sync.

## How joining works

1. Sign up with email and password.
2. **Start a new circle** (trip name, currency, your name and cat). You get a 6-character PIN such as `K7X9QZ`.
3. Friends sign up, choose **Join with a PIN**, and either claim a cat you already added for them or join as a new one. You can also send them the invite link (it fills in the PIN).
4. Everyone can add expenses. Balances and "who pays whom" update for all members.

Only members of a circle can read or change its data. This is enforced by row-level security in the database (`supabase/schema.sql`), not only by the UI.

## Setup (about 5 minutes)

1. Create a free project at <https://supabase.com>.
2. Open **SQL Editor -> New query**, paste all of `supabase/schema.sql`, and run it.
3. Open **Project Settings -> API** and copy the **Project URL** and the **anon public** key into `config.js`. Do not use the `service_role` key.
4. Open **Authentication -> Providers -> Email**.
   - For the easiest start, turn **off** "Confirm email". Supabase's built-in email sender is limited to a few emails per hour, so confirmation emails can get stuck.
   - If you keep confirmation on, set **Authentication -> URL Configuration -> Site URL** to wherever you host the app.
5. Serve the folder over HTTP, for example `npx serve .`, and open the URL. It also works from `file://`, but invite links only work for friends once the app is hosted.

## Hosting for free

Any static host works, for example Netlify (drag and drop the folder), Cloudflare Pages or GitHub Pages. Add the hosted URL under **Authentication -> URL Configuration** in Supabase if you use email confirmation.

## Free plan notes

- Supabase pauses free projects after about a week with no activity. Restore it with one click in the dashboard. Data is kept.
- Amounts are stored as whole minor units (cents), so splits never drift by a fraction of a cent.

## Limits

- PINs are 6 characters (about 1 billion combinations) and join attempts need a signed-in account. That is fine for a trip, but treat a PIN like a shared password. Anyone who has it can join.
- Members can't be removed once they have joined or have expenses. Delete the expenses first (a cat that never joined can be removed).
