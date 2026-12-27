# Step-by-Step Guide: Put VaultDrive Online 100% Free (Zero Credit Cards, Zero Mac Storage Used)

With this setup:
- **Uploaded files & folders** are stored encrypted (`AES-256-GCM`) on **Backblaze B2** (10 GB free, private, no credit card).
- **Accounts, logins, folder structure, sharing & comments** are stored permanently on **Neon Postgres** (free database, no credit card).
- **The VaultDrive website** runs online with `https://` on **Render** (free plan, no credit card).
- **Zero files stay on your Mac.** Once live, you can upload from your phone or any computer.

*(Optional local backup rule: when deploying with [render.yaml](file:///Users/jerryzachariah/Documents/antigravity/elegant-tesla/render.yaml), you only need to paste **5 values**—`S3_REGION` and `https://` are handled automatically for Backblaze B2.)*

---

## Step 1: Create Your Free File Storage (Backblaze B2 — 10 GB Free)

1. Go to **`backblaze.com`** → sign up for a **Backblaze B2 Cloud Storage** free account (email verification only; no credit card required).
2. In the left menu, click **Buckets → Create a Bucket**:
   - **Bucket Unique Name:** type a unique lowercase name (example: `my-vaultdrive-2026`). Write this down as **`S3_BUCKET`**.
   - **Files in Bucket are:** keep **Private** (never set Public).
   - Leave other settings at their defaults and click **Create a Bucket**.
3. On your new bucket's card, copy the **Endpoint** (looks like `s3.us-east-005.backblazeb2.com` or `s3.us-west-004.backblazeb2.com`). Write this down as **`S3_ENDPOINT`**.
4. In the left menu, click **Application Keys → Add a New Application Key**:
   - **Name of Key:** `vaultdrive`
   - **Allow access to Bucket(s):** pick your new bucket (`my-vaultdrive-2026`).
   - **Type of Access:** **Read and Write**.
   - Click **Create New Key**.
5. Immediately copy BOTH keys shown (Backblaze shows `applicationKey` only once!):
   - **`keyID`** → write down as **`S3_ACCESS_KEY_ID`**
   - **`applicationKey`** → write down as **`S3_SECRET_ACCESS_KEY`**

---

## Step 2: Create Your Free Account Database (Neon Postgres)

1. Go to **`neon.tech`** → click **Sign Up** (you can sign in with GitHub or Google — no credit card required).
2. Create a new project named **`vaultdrive`** (leave Postgres version and region on defaults).
3. On the dashboard, click **Connect** and copy the **Connection String** (starts with `postgresql://...`). Write this down as **`DATABASE_URL`**.

---

## Step 3: Put the Code into a Private GitHub Folder (No Terminal Needed)

I already prepared a clean folder containing **only** the website code (no heavy `node_modules`, no local database, no secrets) at:
- [github-upload-ready](file:///Users/jerryzachariah/Documents/antigravity/elegant-tesla/github-upload-ready)

1. Go to **`github.com`** (create a free account or sign in).
2. Click the **`+`** button at top-right → **New repository**:
   - **Repository name:** `vaultdrive`
   - **Visibility:** select **Private** *(important so nobody sees your repo)*
   - Leave all checkboxes unticked and click **Create repository**.
3. On the next screen, click the blue link **`uploading an existing file`**.
4. Open the **`github-upload-ready`** folder on your Mac in Finder, press **`Cmd + A`** (Select All), and **drag all items** into the GitHub drop box.
5. Wait a few seconds for the upload list to finish, then click the green **Commit changes** button at the bottom.

---

## Step 4: Turn On the Live Website (Render Free)

1. Go to **`render.com`** → sign up with your **GitHub account** (no credit card required).
2. Click **New +** (top-right) → **Blueprint**.
3. Pick your private **`vaultdrive`** GitHub repository and click **Connect**.
4. Render reads [render.yaml](file:///Users/jerryzachariah/Documents/antigravity/elegant-tesla/render.yaml) and asks you for **5 values** — paste the ones you wrote down in Steps 1 & 2:
   - `DATABASE_URL` → your `postgresql://...` string from **Neon**
   - `S3_ENDPOINT` → your `s3....backblazeb2.com` from **Backblaze B2**
   - `S3_BUCKET` → your bucket name from **Backblaze B2**
   - `S3_ACCESS_KEY_ID` → your Backblaze `keyID`
   - `S3_SECRET_ACCESS_KEY` → your Backblaze `applicationKey`
5. Click **Apply / Deploy Blueprint**.
6. Wait ~3–5 minutes for Render to finish building. When it shows **Live**, click your new website link at the top left (looks like `https://vaultdrive-xxxx.onrender.com`).

---

## Step 5: First-Time Setup & Important Safety Step

1. **Back up your Encryption Master Key (takes 10 seconds):**
   - In Render, open your **vaultdrive** service → **Environment** tab.
   - Reveal **`VAULT_MASTER_KEY`** and save a copy in a safe place (Apple Passwords, 1Password, Bitwarden, etc.).
   - Because VaultDrive encrypts every file before sending it to Backblaze B2, keeping this key ensures you can always recover files even if you move hosts later.
2. **Open your live `https://vaultdrive-xxxx.onrender.com` URL:**
   - Create the first **Admin** account (anyone else can only join if you send them an Invite Code).
   - Open **Security → Two-Factor Auth (2FA)** and turn it on for extra safety.
   - Start uploading files and folders — they now stream directly to Backblaze B2!

*(Note: Render's free tier pauses after 15 minutes with zero visitors; the next time you open your link, wait ~30–50 seconds for it to wake up and reload.)*

