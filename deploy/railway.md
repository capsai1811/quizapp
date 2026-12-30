# Deploying on Railway

Not yet tried on a real Railway project. Check each step on first deploy.

1. Create a project from the GitHub repository and add a **MySQL** service (MariaDB 10.11+ also works).
2. On the app service set these variables:

   | Variable | Value |
   |---|---|
   | `NODE_ENV` | `production` |
   | `DATABASE_URL` | `${{MySQL.MYSQL_URL}}` |
   | `JWT_SECRET` | 48 random bytes, see `.env.example` |
   | `DEFAULT_PASSWORD` | password for new accounts |
   | `TRUST_PROXY` | `1` |
   | `BASE_PATH` | `/` |

3. Generate a domain (HTTPS is automatic). `railway.json` builds, migrates and starts the app.
4. Create the first faculty account once, from your machine with the Railway CLI:
   `railway ssh`, then `npm run setup:faculty -- EMP001 "Full Name"`.
5. If you use a `BASE_PATH`, change `healthcheckPath` in `railway.json` to match.

## Check after the first deploy

- Sign-in throttling uses the client IP. If every user seems to share one address, adjust `TRUST_PROXY`.
- Run **one** instance only: rate limits and caches are held in memory.

## Proctoring photos

Photos are files on the server's disk. Railway wipes the app's disk on every redeploy unless a **volume** is attached to the app service.

1. Attach a volume to the app service, for example at `/data`. Photos then go to `/data/photos` by themselves, or set `PHOTO_DIR`.
2. Railway's free plan allows one volume per project, and the database already uses it. Keeping photos therefore needs a plan with a second volume (Hobby). Check the current limits before choosing.

Without a volume the app still runs, but saved photos disappear at the next redeploy; the review screen then says the file is missing.

## Camera

Browsers allow the camera only over HTTPS (or on localhost). The Railway domain is HTTPS.

## Uploaded files and backups

Without a volume, uploaded files are lost at every redeploy. The Backup page in the app downloads the database and files as one zip and restores it; download one before a redeploy.

**Daily copy on your own computer:** set `BACKUP_TOKEN` on the app service (`${{secret(48)}}`), paste the same value into `backup-key.txt` in a folder on your computer, and run `node deploy/pull-backup.mjs https://<site> <that folder>` every day (Windows Task Scheduler). It keeps `quiz-backup-latest.zip` and `quiz-backup-previous.zip`; a failed download changes neither. Each download counts as Railway outbound traffic.

Team files and coding screenshots are in `FILE_DIR`, and need a volume just as photos do. `node deploy/backup.mjs` (see README.md) needs `mysqldump` on the app service and somewhere off the service to keep the result; neither has been set up or tried on Railway.
