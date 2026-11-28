# Deploying OpenTeX to Vercel & Enabling Google Account Sync

OpenTeX is a pure static Vite + WebAssembly LaTeX IDE — zero backend servers or databases required.

## 1. Deploy to Vercel

### Option A: GitHub + Vercel Dashboard (Recommended)
1. Push this repository to GitHub.
2. Go to [vercel.com/new](https://vercel.com/new) and import the repository.
3. Both the repository root (`vercel.json`) and `opentex/vercel.json` are pre-configured, so Vercel automatically builds `opentex/dist`, sets WASM/COOP headers, and configures SPA routes (`/project/:id`).
4. (Optional) Add `VITE_GOOGLE_CLIENT_ID` under **Project Settings → Environment Variables** for Google Sign-In & Drive Cloud Sync.
5. Click **Deploy**.

### Option B: Vercel CLI
```bash
cd opentex
npx vercel --prod
```

## 2. Enable Google Sign-In & Cross-Device Cloud Sync

OpenTeX stores each Google user's projects privately in their own Google Drive hidden **App Data folder** (`drive.appdata` scope — zero clutter in regular Drive, zero database server needed, supports binary figures & PDFs).

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create (or select) a project.
2. Go to **APIs & Services → Library**, search **Google Drive API**, and click **Enable**.
3. Go to **Google Auth Platform → Audience / OAuth consent screen**:
   - Choose **External** (or Internal), fill in app name (`OpenTeX`), and add your email under **Test users** (or publish the app for public access).
   - Add scopes: `openid`, `email`, `profile`, `https://www.googleapis.com/auth/drive.appdata`.
4. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application**
   - Under **Authorized JavaScript origins**, add:
     - `https://<your-project>.vercel.app` (your Vercel URL)
     - `http://localhost:5186` (for local testing)
5. Copy the generated **Client ID** (`xxxx.apps.googleusercontent.com`) and either:
   - Add `VITE_GOOGLE_CLIENT_ID=<your-client-id>` in Vercel **Environment Variables** and redeploy, **or**
   - Paste it directly into OpenTeX's **Sign in with Google → Connect Google OAuth** setup dialog.
