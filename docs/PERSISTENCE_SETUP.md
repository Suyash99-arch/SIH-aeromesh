# AeroMesh Persistent Backends Setup Guide (Neon + R2 / B2)

This guide configures free, non-expiring persistence for AeroMesh on Render (`PIPELINE_MODE=light`, `DEMO_SEED=true`) + Vercel (`https://sih-aeromesh-blond.vercel.app`):
- **External Postgres (Neon):** persists users, auth sessions, missions, detections, tracks, and metadata across Render restarts/sleeps.
- **S3-compatible Object Storage (Cloudflare R2 or Backblaze B2):** stores uploaded videos and published 3D artifacts directly from the browser via presigned URLs without exhausting Render's 512 MB RAM or ephemeral disk.

---

## 1. Neon Postgres Setup (Free Tier)

1. Go to [https://console.neon.tech](https://console.neon.tech) and sign in.
2. Click **Create project**:
   - **Project name:** `aeromesh-prod`
   - **Postgres version:** `16` (or default)
   - **Region:** choose the region closest to your Render service (e.g., `Singapore` / `Mumbai` / `US East`).
3. On the **Connection Details** panel:
   - Select **Connection string** (Pooled connection is fine; `sslmode=require` is included).
   - Copy the URL; it looks like:
     `postgresql://<user>:<password>@<ep-host>.aws.neon.tech/neondb?sslmode=require`
4. Keep this value ready for `DATABASE_URL` in Render (never commit it to git).

---

## 2. Object Storage Setup (Choose Cloudflare R2 **or** Backblaze B2)

### Option A: Cloudflare R2 (10 GB/month free, zero egress fees)
1. Open the Cloudflare Dashboard -> **R2 Object Storage** -> **Create bucket**.
2. **Bucket name:** `aeromesh-media` -> **Location:** Automatic -> **Create bucket**.
3. Open **R2 -> Manage R2 API Tokens -> Create API token**:
   - **Token name:** `aeromesh-render`
   - **Permissions:** `Object Read & Write`
   - **Specify bucket(s):** `aeromesh-media`
   - Copy **Access Key ID**, **Secret Access Key**, and your **S3 API Endpoint** (`https://<account-id>.r2.cloudflarestorage.com`).
4. Configure **CORS Policy** on `aeromesh-media` (**Settings -> CORS Policy -> Add CORS policy**):
   ```json
   [
     {
       "AllowedOrigins": [
         "https://sih-aeromesh-blond.vercel.app",
         "http://localhost:5173",
         "http://127.0.0.1:5173"
       ],
       "AllowedMethods": ["GET", "HEAD", "PUT", "POST", "DELETE"],
       "AllowedHeaders": ["*"],
       "ExposeHeaders": ["ETag", "Content-Range", "Content-Length"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

### Option B: Backblaze B2 (10 GB free)
1. Open Backblaze B2 Dashboard -> **Buckets -> Create a Bucket**:
   - **Bucket Unique Name:** `aeromesh-media-<unique>`
   - **Files in Bucket are:** `Private`
   - Note the **Endpoint** shown on the bucket card (e.g. `https://s3.us-west-004.backblazeb2.com`) and **Region** (e.g. `us-west-004`).
2. Go to **App Keys -> Add a New Application Key**:
   - **Allow access to Bucket(s):** select your bucket
   - **Type of Access:** `Read and Write`
   - Copy `keyID` (`S3_ACCESS_KEY_ID`) and `applicationKey` (`S3_SECRET_ACCESS_KEY`).
3. Configure **Bucket Settings -> CORS Rules** (S3-compatible API):
   ```json
   [
     {
       "corsRuleName": "aeromesh-vercel-and-local",
       "allowedOrigins": [
         "https://sih-aeromesh-blond.vercel.app",
         "http://localhost:5173",
         "http://127.0.0.1:5173"
       ],
       "allowedOperations": ["s3_get", "s3_head", "s3_put", "s3_post", "s3_delete"],
       "allowedHeaders": ["*"],
       "exposeHeaders": ["ETag", "Content-Range", "Content-Length"],
       "maxAgeSeconds": 3600
     }
   ]
   ```

---

## 3. Render Environment Variables

Open **Render Dashboard -> your AeroMesh API service -> Environment -> Add Environment Variable** and set:

| Variable | Example / Placeholder Value | Notes |
| :--- | :--- | :--- |
| `DATABASE_URL` | `postgresql://user:pass@ep-xyz.aws.neon.tech/neondb?sslmode=require` | From Neon |
| `SECRET_KEY` | `<64-char random hex string>` | Required in production for stable JWTs across restarts |
| `STORAGE_BACKEND` | `s3` | Enables S3/R2/B2 direct upload & presigned reads |
| `S3_ENDPOINT_URL` | `https://<account-id>.r2.cloudflarestorage.com` | Or B2 `https://s3.<region>.backblazeb2.com` |
| `S3_BUCKET` | `aeromesh-media` | Your bucket name |
| `S3_ACCESS_KEY_ID` | `<access-key-id>` | From R2 or B2 |
| `S3_SECRET_ACCESS_KEY` | `<secret-access-key>` | From R2 or B2 |
| `S3_REGION` | `auto` | Use `auto` for R2; exact region (e.g. `us-west-004`) for B2 |
| `S3_PUBLIC_BASE_URL` | *(optional)* `https://pub-xxx.r2.dev` | Leave unset to use private presigned GET URLs |
| `MAX_UPLOAD_MB` | `500` | Per-file upload cap |
| `STORAGE_QUOTA_PER_USER_MB` | `3072` | 3 GB per-user quota (9–10 missions of ~200 MB) |
| `BUCKET_SOFT_LIMIT_MB` | `9000` | 9 GB bucket guard to stay within 10 GB free tier |
| `DEMO_SEED` | `true` | Keeps the 3 demo missions working |
| `PIPELINE_ENABLED` | `false` | Keeps Render in light API mode |
| `PIPELINE_MODE` | `light` | Matches Render 512 MB RAM budget |

Click **Save Changes** (Render will redeploy automatically). Then verify `https://sih-aeromesh.onrender.com/api/v1/health` returns `"db": "ok"`, `"db_dialect": "postgres"`, `"storage": "s3"`, and `"demo_missions": 3`.
