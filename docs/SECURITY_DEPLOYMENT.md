# PocketCare: security deployment checklist, backup and rollback

This guide is for whoever deploys PocketCare's security changes. It covers the Clerk → Firebase Auth integration, the locked-down Firestore rules, the Groq AI proxy and the scheduled-notification fix. Work through it in order. Nothing in this repo deploys automatically.

## Architecture

```
App (Clerk sign-in, unchanged UI)
 │
 ├─ POST {API}/token      Clerk session JWT ─► Worker verifies JWT (Clerk JWKS),
 │                                              loads user from Clerk API (verified emails,
 │                                              banned/locked), signs Firebase custom token
 │     ◄── custom token ── uid = Clerk user ID, claims.emails = verified emails
 │  signInWithCustomToken (Firebase session in memory only)
 │
 ├─ Firestore (client SDK) ─► rules: doc ID ∈ token.emails, provider == custom
 │     the app builds a minimal AI context from the user's OWN documents
 │
 └─ POST {API}/ai/chat    Clerk session JWT + {message, history, context}
                          ─► Worker: verify JWT → per-user rate limit → validate
                             → server-side system prompt → Groq (key = Worker secret)

GitHub Actions cron ─► scripts/send-cron-notifications.js (firebase-admin 13.10.0,
                       Admin SDK bypasses rules) ─► Expo push
```

`{API}` is the Cloudflare Worker in `server/firebase-token-worker`. The app only knows its URL, `EXPO_PUBLIC_POCKETCARE_API_URL`. No API key exists in the app.

## Free-tier compatibility

| Component | Plan | Usage |
|---|---|---|
| Firebase Auth (custom tokens) | Spark, free | Don't click "Upgrade to Identity Platform" |
| Firestore + rules | Spark, free | Backup costs about 1 read per document (Spark: 50k reads/day) |
| Cloudflare Worker | Free | 100k requests/day; about 1 per app start plus 1 per chat message |
| Worker rate-limit binding (`/token` and `/ai/chat`, 10/min per user each) | `[[ratelimits]]` in `wrangler.toml` | If deploy rejects it, delete the block; the Worker falls back to an in-memory limiter |
| Groq | Your Groq plan | Each user is capped at 10 chat requests per minute |
| GitHub Actions cron | Free | Unchanged schedule |

## Step 0 (urgent, do now): revoke the leaked service-account key

Commit `cacdbc3` (2026-04-08) added `pocketcare-personalcare-firebase-adminsdk-fbsvc-739e51a553.json` to the **public** GitHub repo. Deleting the file in `43e8f78` did not remove it from git history. That key has full Admin access to Firestore and **bypasses all security rules**. Treat it as compromised, whether or not the rules are deployed.

1. Google Cloud console → IAM & Admin → Service accounts → `firebase-adminsdk-fbsvc@pocketcare-personalcare.iam.gserviceaccount.com` → **Keys**.
2. Check whether the GitHub secret `FIREBASE_SERVICE_ACCOUNT_JSON` (used by the cron job) holds the key whose ID starts with `739e51a553`. If it does, or you're not sure: **Add key → JSON**, then paste the new JSON into GitHub → Settings → Secrets and variables → Actions → `FIREBASE_SERVICE_ACCOUNT_JSON`.
3. **Delete** the key whose ID starts with `739e51a553`. Delete any other keys you don't use, too.
4. Run the workflow manually (mode `deadlines`) to confirm the cron job still works.
5. Optional: remove the file from git history with `git filter-repo` and a force push. Revoking the key is what actually protects you; rewriting history alone does not.

Also restrict the public Firebase API keys in `firebaseConfig.ts` and `google-services.json` (Google Cloud → APIs & Services → Credentials). These keys are public by design, but restricting them to your Android package or SHA-1 and the Firebase APIs limits abuse.

## Pre-deployment checklist

- [ ] `cd security-tests && npm install && npm run emulator-test`: **198/198 pass**.
- [ ] `npx tsc --noEmit` in the project root and in `server/firebase-token-worker`: no errors.
- [ ] 2FA is on for your Cloudflare, Firebase/Google, Clerk, Groq and GitHub accounts.
- [ ] You have a **new Groq API key** ready. The current key sat in an `EXPO_PUBLIC_` variable, so any build made with it contains it. It now lives only in the git-ignored `server/firebase-token-worker/.dev.vars` for local testing.
- [ ] You've created a **new Firebase service-account key** just for the Worker (Project settings → Service accounts → Generate new private key).
- [ ] Firebase console → **Authentication → Get started** is done. No sign-in provider needs to be turned on.

## Step 1: Back up Firestore (read-only)

```bash
cd server/firestore-tools && npm install
GOOGLE_APPLICATION_CREDENTIALS=/secure/path/service-account.json node backup.js
```
- The backup is written to `backups/firestore-<project>-<timestamp>.json`, which git ignores. It contains **every user's personal data**: store it encrypted and offline, and delete it when you no longer need it.
- Check the "Documents per collection" summary the script prints.
- Optional sanity check: `node restore.js <file>` does a dry run against the live project and should report `differ: 0, missing: 0`.

## Step 2: Deploy the Worker

```bash
cd server/firebase-token-worker
npm install
npx wrangler login
# wrangler.toml: set CLERK_ISSUER to your Clerk Frontend API URL
npx wrangler secret put CLERK_SECRET_KEY
npx wrangler secret put FIREBASE_CLIENT_EMAIL
npx wrangler secret put FIREBASE_PRIVATE_KEY
npx wrangler secret put GROQ_API_KEY            # the NEW Groq key
npx wrangler deploy
```
Smoke tests (each should be rejected):
```bash
curl -s -X POST https://<worker>/token      # {"error":"missing_token"} 401
curl -s -X POST https://<worker>/ai/chat    # {"error":"missing_token"} 401
```

## Step 3: Fix the scheduled notifications

Nothing to configure here. The workflow now installs `firebase-admin@13.10.0`, and the script uses modular imports, tested on v13.10.0 and v14.6.0. It goes live when you merge the change. To check it, run the workflow manually: Actions → Scheduled Push Notifications → Run workflow → mode `deadlines`.

## Step 4: App build

- In `.env` and the **EAS environment**, set `EXPO_PUBLIC_POCKETCARE_API_URL=https://<worker>`.
- Remove any `EXPO_PUBLIC_GROQ_*` variables from EAS.
- Build a test version (not production). Then check: log in, open every module, add and edit an item in each, use AI chat (including a follow-up question), log out, log in as a second account, restart the app.
- The open rules are still live at this point, so the old app version keeps working too.

## Step 5: Roll out the app, then lock the rules

1. Publish the new app version and wait until users have updated. Older versions have no Firebase session, so they will lose access once step 2 below is done.
2. Deploy the rules:
   ```bash
   firebase deploy --only firestore:rules --project pocketcare-personalcare
   ```
   Use `--only firestore:rules`, not `--only firestore`: `firestore.indexes.json` doesn't exist.
3. In the console's Rules Playground, simulate an unauthenticated `get` on `/Tasks/<any email>`. It must be **denied**.
4. Repeat the app checks from step 4.

## Step 6: Revoke the old credentials

- Revoke the old Groq key in the Groq console.
- If you're replacing the service-account key the cron job uses, update the GitHub secret `FIREBASE_SERVICE_ACCOUNT_JSON` first, then delete the old key.

## Rollback strategy (never reopens the database)

**Never** restore the console's rules-history entry from before this deployment. That version is `allow read, write: if true` and exposes everyone's data. Every rollback below keeps data private.

| Situation | Action |
|---|---|
| Rules block a legitimate operation | **Fix forward.** Reproduce it in `security-tests/src/rules.test.ts`, patch `firestore.rules`, run the suite, redeploy with `--only firestore:rules`. Takes effect in about 1 minute. |
| Risk of exposure, or rules badly broken and no fix ready | **Lockdown:** `firebase deploy --only firestore:rules --config firebase.lockdown.json` denies all client access. The app stops working, but data stays intact and private, and the cron job (Admin SDK) still runs. Redeploy `firestore.rules` when it's fixed. |
| Worker bug | `cd server/firebase-token-worker && npx wrangler rollback` (choose the previous version). |
| Groq key leaked or abused | `npx wrangler secret put GROQ_API_KEY` with a new key, then revoke the old one. No app release needed. |
| Service-account key leaked | Delete it in Google Cloud IAM, create a new one, run `wrangler secret put FIREBASE_PRIVATE_KEY` and `FIREBASE_CLIENT_EMAIL`. |
| AI abuse or cost spike | Lower `limit` in `[[ratelimits]]` and redeploy, or set `GROQ_API_KEY` to an empty value. AI then answers "temporarily unavailable" and the rest of the app is unaffected. |
| New app build broken | Ship a fixed build. Don't fall back to an old build plus old rules: old builds can only work with public rules. |
| Data damaged | `node restore.js <backup> --only=<Collection>` does a dry run, then add `--apply`. It never deletes documents. |
| Cron broken | Revert the workflow and script commit. Any 13.x version works with both old and new script forms. |

## Tests

```bash
cd security-tests && npm install
npm run emulator-test   # Firestore + Auth emulators only; never touches production or Groq
```

| Suite | Tests | What it covers |
|---|---|---|
| `rules.test.ts` | 86 | Signed-out, cross-user, other sign-in methods, ownership tampering, validation, default deny, data preservation |
| `worker.test.ts` | 19 | Token exchange: forged, expired and wrong-issuer tokens, banned and unverified users, claims, per-user rate limit, end-to-end through the Auth emulator |
| `ai-proxy.test.ts` | 37 | Groq proxy: Clerk check, validation, size caps, per-user rate limit, Groq errors, timeout, secrecy |
| `integration.test.ts` | 35 | Every app module's real service code, cross-user protection, AI end-to-end, logout, account switch (including the offline cache), sign-in/sign-out running in order, restart, expiry |
| `provider.test.ts` | 9 | The real `FirebaseAuthProvider` React component: login, lost session, account switch, logout, restart, permanent and transient failures, foreground recovery |
| `cron.test.ts` | 12 | Every notification mode on pinned v13.10.0 and on v14; the original script failing on v14 (regression proof) |

## Known limitations

- **No CORS.** The Worker sends no CORS headers, so only the native Android/iOS app can call it, not a web build.

- **Email-named documents.** If a Clerk account is deleted and someone else later verifies the same email address, that person inherits the data. The fix is phase 2: migrate to documents named by user ID.
- **Stale email claims.** A user's verified-email list is fixed when they sign in. If they remove an email in Clerk, the change applies at the next sign-in (app restart).
- **Rate limit is per location.** The Cloudflare rate limit counts per Cloudflare location, not globally. There is no daily quota per user. Groq's own account limits still apply.
- **The AI context comes from the app.** A user could send a fake context, but it only affects their own answer, and the Worker never reads Firestore.

## Optional phase 2: user-ID documents

1. Back up (step 1).
2. Use an Admin-SDK script that only copies `X/{email}` → `X/{uid}`, taking the ID from `UDB/{email}.clerkUserId`.
3. Ship an app that writes to `X/{uid}` and falls back to reading `X/{email}`.
4. Add `match /X/{uid} { allow ...: if request.auth.uid == uid; }` rules.
5. After every user is on the new app, remove the email rules. Delete the old documents only after a verified backup.
