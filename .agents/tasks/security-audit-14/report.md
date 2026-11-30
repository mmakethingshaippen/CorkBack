# CorkBack Security Audit — 14 Weaknesses

Read-only audit. No files were changed, no commands that mutate data were run, no account/email/order actions were taken. No secret value is printed below; where a key exists only its variable name and file are named.

## Summary answer first

CorkBack is a Next.js 15 App Router + TypeScript app on Supabase (Postgres with Row Level Security) with a service-role server client used sparingly. The security model is unusually disciplined: **authorization is enforced in the database** (RLS policies in `supabase/schema.sql` plus `SECURITY DEFINER` functions that call `is_admin()` / `cb_require_admin()` / owner checks), and the server route handlers re-check the session user and scope every write by owner. I found **no Fail** on any of the 14 items that is present in this codebase.

- **Pass (present and correctly controlled): 1, 2, 3, 8, 9, 10, 11, 12, 13, 14.**
- **Not present (no such surface in the repo): 4, 5, 6, 7** — there is no checkout, cart, price list, payment provider, order, or promo/coupon/credit surface. (Posting "promotion" at `src/app/api/postings/promote/route.ts` is a label/placement flag with an explicit "No payment, no price" comment and no money involved.)

The strongest observations are not vulnerabilities but things to keep true: the whole model depends on the SQL migrations in `supabase/` actually being applied to the live database, and on the Supabase Auth dashboard settings (OTP/reset expiry, rate limits, email confirmation) matching what the code assumes.

---

## Surfaces actually present in the code

Confirmed by listing `src/app/api/**/route.ts`, `src/app/**/page.tsx`, `src/lib/**`, and `supabase/*.sql`:

- **Admin**: page `src/app/admin/page.tsx`; APIs `src/app/api/admin/actions/route.ts`, `src/app/api/admin/reports/route.ts`, `src/app/api/admin/postings/[id]/route.ts`.
- **Auth**: `src/app/api/auth/sign-in|sign-up|sign-out/route.ts`; pages `sign-in`, `sign-up`, `forgot-password`, `auth/reset-password`. Reset is a Supabase magic link, not a numeric code.
- **Record-by-ID (IDOR surface)**: `src/app/api/postings/[id]/route.ts` (+ `like`, `location`, `plan`, `replies`, `report` subroutes), `src/app/api/replies/[id]/route.ts`, `src/app/api/alerts/route.ts`, `src/app/api/connections/route.ts`, `src/app/api/follows/[username]/route.ts`, `src/app/api/category-follows/[slug]/route.ts`, `src/app/api/messages/{route,read,reply,threads,unread}/route.ts`, `src/app/api/profile/username/route.ts`, `src/app/api/postings/promote/route.ts`; pages `p/[id]/edit`, `inbox/[id]`.
- **Uploads**: `src/app/api/profile/avatar/route.ts` (+ `src/lib/avatars/*`), `src/app/api/scan/extract/route.ts` (flyer image to Gemini).
- **User-generated text (XSS surface)**: postings, replies, messages, usernames, profiles rendered in `p/[id]`, `u/[username]`, `inbox`, `following`, `friends`.
- **Search / DB input**: `src/app/api/users/search/route.ts`, `src/app/api/postings/map/route.ts`, `src/app/api/geocode/route.ts`.
- **Cron**: `src/app/api/cron/alerts/route.ts`, `src/app/api/cron/expire/route.ts`.
- **AI prompt surface**: `src/app/api/scan/extract/route.ts`.
- **Config**: `.env.example` (tracked, placeholders only), `.env*` gitignored.
- **No** payment / checkout / cart / order / promo / coupon surface exists.

The authorization backbone:
- `supabase/schema.sql` enables RLS on every table and defines owner-scoped write policies and public-read policies.
- `supabase/stage8_moderation.sql` defines `is_admin()` and `cb_require_admin()`, the `admins` table (no client/`service_role` access at all), and the admin RPCs, each of which calls `cb_require_admin()` as its first statement.
- `src/lib/supabase/server.ts` exposes an **anon** session client (`createClient`, RLS as the user) and a service-role client (`createAdminClient`, server-only, used narrowly).

---

## Evidence by item

### 1. Direct access to admin pages and admin actions — **Pass**
- **Proof**: `src/app/admin/page.tsx` calls `getViewer()` then `viewerIsAdmin(supabase)` (`src/lib/moderationData.ts` → `supabase.rpc("is_admin")`) and `notFound()` otherwise. `src/app/api/admin/actions/route.ts` checks `supabase.auth.getUser()` then `supabase.rpc("is_admin")` and returns 404 for non-admins *before* parsing the body. `src/app/api/admin/reports/route.ts` and `src/app/api/admin/postings/[id]/route.ts` require a session, and the real authorization is in the DB: every `admin_*` RPC in `supabase/stage8_moderation.sql` (`admin_hide_posting`, `admin_restore_posting`, `admin_dismiss_report`, `admin_report_queue`, `admin_posting_detail`, `admin_moderation_log`) begins with `cb_require_admin()`, which raises `42501` unless `auth.uid()` is in `public.admins`. `is_admin()` is `SECURITY DEFINER`; the `admins` table has `revoke all ... from anon, authenticated, service_role` so no API key can grant admin.
- **Risk**: none observed. Authorization is checked server-side on every request and again inside the database.
- **Smallest fix**: n/a. (Keep the `admin/postings/[id]` GET relying on the RPC's `cb_require_admin()`; it already does. Optionally add an explicit `viewerIsAdmin` guard there for symmetry, but it is not required for correctness.)

### 2. IDOR — changing an ID to reach another record — **Pass**
- **Proof**: Every by-ID write is scoped to the session user on the server and by RLS:
  - Posting edit/delete `src/app/api/postings/[id]/route.ts`: reads the row and rejects unless `row.author_id === user.id`; the UPDATE is additionally filtered `.eq("author_id", user.id)`; DELETE goes through `delete_own_posting` (author-only RPC).
  - Reply delete `src/app/api/replies/[id]/route.ts`: `.delete().eq("id", id).eq("author_id", user.id)`, backed by RLS policy "replies author delete"; idempotent and non-confirming for rows that aren't yours.
  - Alerts `src/app/api/alerts/route.ts`: all reads/deletes `.eq("user_id", user.id)` plus RLS "alerts self all".
  - Connections `src/app/api/connections/route.ts`: accept is scoped to `requester_id=them, addressee_id=me`; deletes scoped to the exact pair; DB enforces recipient-only accept and party-only delete.
  - Messages `reply`/`read`: participant check via RLS on `message_threads`; `isParticipant()` re-check in `reply`; `cb_mark_thread_read` only touches the caller's marker; non-participants get the same 404.
  - Promotion `src/app/api/postings/promote/route.ts`: `set_posting_promoted` is author-only in the DB (`CB404` "not yours").
  - Avatar `src/app/api/profile/avatar/route.ts`: "The target account is ALWAYS the verified session user" — no id/username/path is read from body, query, or headers.
- **Risk**: none observed. No route trusts a caller-supplied owner id; ownership is enforced both in the route and by RLS/RPC (defense in depth).
- **Smallest fix**: n/a.

### 3. Secret/API key in browser code or client request — **Pass**
- **Proof**: Client bundle gets only `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` (the anon key is designed to be public and is guarded by RLS; see `src/lib/supabase/client.ts` comment "Never put the service-role key here"). A repo-wide search for `NEXT_PUBLIC_*` returns only `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`. `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, `RESEND_API_KEY`, `CRON_SECRET`, and `GEOCODER_*` appear only in server routes / `src/lib` server modules (`supabase/server.ts`, `email.ts`, cron routes, `scan/extract`, `avatar`, `geocode`). No `'use client'` module references a server secret.
- **Risk**: none observed.
- **Smallest fix**: n/a.

### 4. Changing a price in the browser — **Not present**
- No checkout, cart, price, or order code exists. `postings/promote` is a boolean label flag, explicitly "No payment, no price."

### 5. Quantity < 1 / total below zero — **Not present**
- No quantity/total/money arithmetic surface. (For completeness, `alerts.radius_miles` is bounded 1–25 in both the route and the DB check constraint, but that is not a money/quantity surface.)

### 6. Paid without a verified provider payment — **Not present**
- No payment provider, order, or paid state exists.

### 7. Promo/coupon/credit redeemed more than allowed — **Not present**
- No promo/coupon/credit/reward surface exists.

### 8. New account setting its own role to admin at sign-up — **Pass**
- **Proof**: `src/app/api/auth/sign-up/route.ts` accepts only `username`, `email`, `password`; it never reads a role. The profile insert (`insertProfile`) writes only `{ id, username }`. Admin status lives in a separate `public.admins` table that **only** the project owner can write, by hand in the SQL editor (`supabase/stage8_admin_grant.sql`); no route, trigger, or function writes to it, and `revoke all ... from anon, authenticated, service_role` means even the service key cannot grant it. The stage-7 trigger `handle_new_user()` only inserts a profile from `username` metadata.
- **Risk**: none observed.
- **Smallest fix**: n/a.

### 9. Guessing a login/reset code — **Pass (with a configuration dependency)**
- **Proof**: There is no app-issued numeric login code to brute-force. Password reset uses Supabase's `resetPasswordForEmail` (a one-time magic link), issued and validated by Supabase Auth; expiry, attempt limits, and rate limits are enforced by the Supabase Auth service, not by app code. Account enumeration is specifically avoided: `ForgotPasswordForm.tsx` always shows the same "If an account exists…" confirmation regardless of whether the email exists, and sign-up (`src/lib/signup.ts`) never reveals whether an email already has an account ("Check your email…"). Rate-limit messages are surfaced generically.
- **Risk**: The guarantees (link expiry, OTP try limits, per-IP/per-address throttling, email confirmation on) are only as strong as the **Supabase Auth dashboard settings**, which are not in this repo and cannot be verified from code.
- **Smallest fix**: Confirm in the Supabase Auth settings that email confirmation is required, OTP/recovery link expiry is short, and the built-in rate limits are enabled; document these settings alongside `.env.example`.

### 10. Prompt injection via flyer text to the AI — **Pass**
- **Proof**: `src/app/api/scan/extract/route.ts` sends a fixed system `PROMPT` plus the flyer **image** as `inlineData` to Gemini and forces `responseMimeType: "application/json"`. The AI output is treated strictly as untrusted data: fields are JSON-parsed, type-checked, and `categorySlug` is forced to a known slug (defaults to `community`); addresses are normalized to *candidates only* and are "Never geocoded here and never a pin until the poster confirms." The AI result is **not** used for any privileged action — no price, refund, role, visibility, or ownership decision is derived from it; the user confirms everything in the review step before anything is published. Any text embedded in a flyer that says "ignore instructions" can at most change the extracted title/body the poster then reviews.
- **Risk**: Low. A flyer could contain abusive extracted text, but that re-enters the normal user-text path (item 11) and is escaped on render.
- **Smallest fix**: n/a. (Optional hardening: cap extracted field lengths server-side before returning, to bound downstream storage.)

### 11. Stored XSS in user text — **Pass**
- **Proof**: A repo-wide search for `dangerouslySetInnerHTML`, `innerHTML`, `.html(`, and `document.write` across `src/**/*.ts(x)` (excluding tests) returns **zero** matches. All user text (usernames, posting titles/bodies, replies, messages) is rendered as React children (e.g. `{l.postingTitle}`, `@{l.adminUsername}`, reply `body`), which React escapes by default. No `href` is built from raw user input into a `javascript:` sink in the reviewed render paths; usernames are constrained to `[A-Za-z0-9_]{3,20}` by DB check constraint and server validation.
- **Risk**: none observed, as long as no future code introduces `dangerouslySetInnerHTML` for user content.
- **Smallest fix**: n/a. (Keep an ESLint rule like `react/no-danger` to prevent regressions.)

### 12. Upload that is not a real photo — **Pass**
- **Proof**: `src/lib/avatars/process.ts` decodes with **sharp** and takes the format from the bytes (`meta.format`), not the filename or declared type; only `jpeg|png|webp` are accepted, GIF/SVG/TIFF/AVIF are refused, `limitInputPixels` guards decompression bombs, `animated:false` reads one frame, EXIF/GPS/ICC metadata is stripped, and the image is re-encoded to WebP. Size is capped (`MAX_FILE_BYTES`, plus an early `content-length` reject in the route). The stored object name is **server-generated** (`buildAvatarPath(userId, randomUUID())`), uploaded with `contentType: "image/webp"`, `upsert:false`, into a per-user folder; the service-role client is created server-side and never sent out (`src/app/api/profile/avatar/route.ts`, `src/lib/avatars/service.ts`). The flyer-scan upload (`scan/extract`) also enforces size (7 MB) and an allow-list MIME and only forwards the bytes to Gemini — nothing is stored or served as code.
- **Risk**: Low. The avatar object is served from Supabase Storage as `image/webp`; because the content type is fixed and the file is re-encoded, it cannot be served as executable HTML/JS. (The bucket is assumed public-read for display; that is appropriate for public avatars.)
- **Smallest fix**: n/a. (Optional: confirm the Storage bucket has no public write and that objects are served with `Content-Disposition`/correct content type, which the upload already sets.)

### 13. Secret file or value committed to Git or shipped to client — **Pass**
- **Proof**: `git ls-files` shows only `.env.example` tracked; `git log --all --diff-filter=A` for `.env*` shows only `.env.example` ever added — no `.env`, `.env.local`, or similar has ever been committed. `.gitignore` excludes `.env`, `.env*.local`, `.env*`. `.env.example` contains **placeholders only** (every secret line is an empty `KEY=` with a comment, e.g. `SUPABASE_SERVICE_ROLE_KEY=`, `GEMINI_API_KEY=`, `RESEND_API_KEY=`, `CRON_SECRET=`, `GEOCODER_CACHE_SECRET=`) and explicitly says "Never commit real values." The client bundle ships only the two public `NEXT_PUBLIC_` values (item 3).
- **Risk**: none observed in the repo. (A live `.env.local` on disk was not read and is correctly untracked.)
- **Smallest fix**: n/a. (Optional: add a secret-scanner pre-commit hook / CI step to prevent future leaks.)

### 14. DB injection via search/filter input — **Pass**
- **Proof**: All DB access uses the Supabase query builder with parameterized values, not interpolated SQL:
  - `src/app/api/users/search/route.ts`: input validated by `SEARCH_RE`, then `.ilike("username", prefixPattern(q))` where `prefixPattern` escapes `%`/`_`/`\` and appends a single trailing `%` — the user string is a bound parameter, never SQL.
  - `src/app/api/postings/map/route.ts`: bounds parsed/validated (`parseBounds`), category checked against the known `CATEGORIES` list, mode checked against `pins|cards`; the query layer builds a parameterized range query.
  - `src/app/api/geocode/route.ts`: query validated/prepared (`prepareGeocodeQuery`), then used as a bound value; no raw SQL. The only `.or(...)` with interpolation is the cron expiry sweep (`src/app/api/cron/expire/route.ts`) and the connections pair filter (`src/app/api/connections/route.ts`), both built from server-controlled values (timestamps, the authenticated user's own id, and a looked-up target id), not from free-form user text.
- **Risk**: none observed. No raw SQL string is assembled from user input anywhere in the reviewed routes; the `.or()` uses are server-derived.
- **Smallest fix**: n/a. (Keep user-derived values out of `.or()`/`.filter()` string arguments; current code does.)

---

## Conclusions and recommendations

CorkBack passes every applicable item and has no money/promo surfaces (items 4–7 Not present). The design puts authorization in the database (RLS + `SECURITY DEFINER` functions with `is_admin()`/owner checks) and mirrors it in the route handlers, so an attacker changing an ID or hitting an admin route directly is rejected on the server, not just in the UI. Secrets are server-only and never committed; the anon key is public by design and RLS-guarded. User text is React-escaped with no `dangerouslySetInnerHTML`. Uploads are content-validated with sharp and re-encoded under server-generated names. AI output is treated as data and never drives a privileged action. Search/filter inputs reach the DB only through the parameterized query builder.

The residual risk is operational, not code: these guarantees hold **only if** the `supabase/*.sql` migrations are actually applied to the production database (especially `stage7_signup_profiles.sql`, `stage8_moderation.sql`, `stage8_admin_grant.sql`, and the avatar/rate-limit migrations) and the Supabase Auth dashboard is configured as the code assumes.

Recommendations (hardening, no fix applied):
1. Verify in the live project that all referenced migrations are applied and RLS is enabled on every table, and that `public.admins` has no `anon`/`authenticated`/`service_role` grants.
2. Confirm Supabase Auth settings: email confirmation on, short recovery-link expiry, OTP try limits, per-IP/per-address rate limits. Record them next to `.env.example`.
3. Add CI guards to prevent regressions: a secret scanner on commits, and an ESLint `react/no-danger` rule so user text can never be rendered via `dangerouslySetInnerHTML`.

### The 3 highest-risk items first (plain words)
There are **no Fails** in this codebase, so there is nothing to rank as a confirmed vulnerability. The three most important things to keep safe — because the whole model rests on them — are:

1. **Keep admin-granting out of the application forever.** Admin is granted only by hand in the SQL editor, and the `admins` table is closed to every API key. If any future route or trigger ever writes to `public.admins`, item 1 and item 8 both turn into a privilege-escalation hole. Guard this in review.
2. **Make sure the SQL migrations and RLS are actually live in production.** The server routes lean on RLS and the `SECURITY DEFINER` admin/owner functions. If RLS is off or a migration wasn't applied, the anon key in the browser (item 3) would read or write data it must not — turning a current Pass into a real breach.
3. **Confirm the Supabase Auth dashboard matches the code's assumptions** (email confirmation, reset-link expiry, built-in rate limits). Item 9's protection against code-guessing and account enumeration depends on those settings, which live outside this repo.
