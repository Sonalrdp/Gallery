# Field & Frame Vault — Static HTML/CSS/JS Drive Gallery & Uploader

A zero-build, pure **HTML + CSS + Vanilla JavaScript** media gallery and uploader connected to Google Drive via **Google Apps Script**, protected by a salted SHA-256 encrypted login gate.

## Files

- `index.html` — Login gate, upload panel, gallery controls, settings modal, and media lightbox
- `styles.css` — Responsive editorial styling with light and dark themes
- `app.js` — Salted SHA-256 password verification, Google Apps Script client, 15-minute `localStorage` cache, upload queue, filtering/sorting, and lightbox
- `Code.gs` — Google Apps Script Web App backend (`verify`, paginated `list`, `upload`, and `getMediaData`)

---

## 1. Deploy the Google Apps Script (`Code.gs`)

1. Open [Google Apps Script](https://script.google.com/) and click **New project**.
2. Replace the default code in `Code.gs` with the contents of `Code.gs` from this folder and save (**Ctrl+S**).
3. Click **Deploy → New deployment**.
4. Click the gear icon next to **Select type** and choose **Web app**.
5. Configure:
   - **Execute as**: `Me (your Google account)`
   - **Who has access**: `Anyone`
6. Click **Deploy**, authorize Drive permissions when prompted, and copy the **Web app URL** (`https://script.google.com/macros/s/.../exec`).

> **Note on thumbnails & streaming**: Setting your target Google Drive folder sharing to **"Anyone with the link → Viewer"** lets thumbnails and videos load directly and quickly in the browser. For private folders, the lightbox falls back to `getMediaData` via Apps Script for images up to 10 MB.

---

## 2. Connect & Log In

1. Open `index.html` via a local static server (or deploy directly to GitHub Pages).
2. Paste your **Google Apps Script Web App URL**.
3. Paste your **Google Drive Folder URL** (e.g. `https://drive.google.com/drive/folders/<FOLDER_ID>`) or raw folder ID.
4. Enter your access password and click **Unlock & Connect**.

### How Password Encryption Works

- Your password is **never stored in plaintext** in `Code.gs`, `app.js`, or `index.html`.
- Both the frontend (`app.js`) and backend (`Code.gs`) verify only the **salted SHA-256 hex digest** (`AUTH_SALT + password`).
- To change the password later, edit `newPassword` inside `generatePasswordHash()` in `Code.gs`, run it in the Apps Script editor, and replace `AUTH_HASH` in `Code.gs` and `EXPECTED_AUTH_HASH` in `app.js`.

---

## 3. Deploy to GitHub Pages

This project includes `.github/workflows/deploy.yml` to publish only the static web files (`index.html`, `styles.css`, `app.js`, `manifest.json`, `icon.svg`) to GitHub Pages:

1. Upload or push the repository to GitHub on the `main` branch.
2. Open **Settings → Pages** in your GitHub repository.
3. Under **Build and deployment → Source**, choose **GitHub Actions**.
4. Every push to `main` (or manual run in the **Actions** tab) will deploy the site automatically.

---

## 4. Upload Limits

- Direct uploads from the **+ Upload** section convert files to Base64 and send them to `Code.gs`.
- Google Apps Script `doPost` limits request payloads, so individual uploads up to **25 MB** are recommended.
