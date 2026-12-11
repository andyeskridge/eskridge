# Recovery runbook

EmDash JSON export is useful for moving editorial content; it is insufficient for disaster recovery. Preserve raw D1 SQL, matching R2 objects and their metadata, the encryption key, application commit and lockfile, migration manifest, resource identities and deployment version together.

## Before schema changes or upgrades

1. Work from the clean commit identified by `deployment/release-ENV.json`. Record the deployed Worker version using `bunx wrangler deployments list --env ENV`.
2. Pause writes by setting runtime secret `SITE_READ_ONLY` to `1` on that Worker. Its middleware rejects publication, uploads, administration mutations and comment submissions. Verify `/health.json` reports `readOnly: true`; do not rely on a reminder alone. The scheduled handler also skips maintenance while this flag is set, so scheduled publishing cannot race the snapshot.
3. Set private `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `ENCRYPTION_KEY_FILE` (the matching key escrow file) and optional `BACKUP_DIRECTORY` outside the repository. Verify the escrowed key matches the deployed key and set `KEY_ESCROW_VERIFIED=1`. Run `bun run backup ENV`. The script captures raw D1 schema and exact SQL values (including FTS definitions, rowids and index data), copies every paginated R2 object, preserves object metadata, hashes SQL/media, copies the private encryption key, locked application and migration manifest, and writes a complete manifest only after all steps succeed.
4. Transfer the snapshot to encrypted off-machine storage with restricted access. It contains identities, private comment email, credentials and draft content. `.recovery` is ignored by Git. Retain the deployment ID alongside the snapshot. Confirm the escrowed key matches the deployed secret; Cloudflare does not return secret values.
5. Resume the cron and clear `SITE_READ_ONLY` only after the snapshot succeeds. For a migration, keep writes paused until migration and health checks complete. Set `RECOVERY_MANIFEST` to the matching fresh backup manifest before the deployment script applies a schema change. Never run parallel migrations; EmDash's database lock and CI concurrency are both required.

## Restoration rehearsal

1. Create a fresh D1 and R2 bucket with names beginning `eskridge-emdash-restore-`, plus a separate KV namespace and Worker. Keep this environment noindex and separate from production/staging IDs.
2. Set `RESTORE_DATABASE_ID`, `RESTORE_MEDIA_BUCKET`, account/API credentials and R2 S3 credentials. Run `bun scripts/restore.ts ABSOLUTE-PATH-TO-manifest.json`. It rejects the source resources, non-restoration names and nonempty D1 databases or R2 buckets, verifies SQL/media checksums, imports SQL, restores R2 metadata and reads each object back to verify it. SQL imports use a temporary, token-protected Worker bound only to the isolated D1 database. A single D1 batch preserves trigger bodies and deferred foreign keys; the helper is removed afterward. This avoids the bulk SQL import reset observed with the launch snapshot's FTS tables.
3. Extract `application.tar`, install the saved `bun.lock`, bind the isolated resources and set the saved encryption key on the isolated Worker. Build the **saved application version**, not current `main`. Core migration mode stays `check`. Check migration history, `PRAGMA quick_check` and `PRAGMA foreign_key_check` results. D1 does not permit `PRAGMA integrity_check`.
4. Verify published pages, private drafts, revisions, ordered references, approved/pending comment separation, private email, uploaded media and encryption-dependent settings. Passkeys are domain-bound: do not expect production passkeys to authenticate on a recovery domain. Use a controlled recovery administrator procedure, never expose development bypass on a deployed Worker.
5. Record the rehearsal date, database/media counts, checksum results and verified behavior in a private recovery report. The launch-state rehearsal is recorded below; repeat it after material schema or media changes rather than relying only on the existence of these scripts.

## Rollback

Before cutover, the existing site remains the rollback deployment. After cutover, switch the custom domain back to the recorded previous Worker/deployment if the rebuild fails. Preserve the new environment for diagnosis.

The September 29, 2026 launch switched `eskridge.dev` from `eskridge` to `eskridge-emdash-production`. The legacy deployment is `0aef86ad-d8f5-407f-a99a-8f5f3c72368d` with version `95895224-061d-4033-8912-706d5036bd86`; retain its resources through October 29, 2026. Temporary admin routes were removed after cutover. To restore the previous domain attachment, use the Cloudflare account's `PUT /workers/domains` endpoint with hostname `eskridge.dev`, service `eskridge`, its recorded zone ID and `override_existing_origin: true`. Confirm the legacy homepage renders afterward. Change the production custom-domain configuration before another deployment so CI does not attach the domain to the new Worker again.

The launch recovery rehearsal matched every application table's row count, passed D1 quick/foreign-key checks and rendered the restored Home, About, article, project and RSS in an isolated read-only, noindex Worker. Production media was empty. This verifies recovery of the launch state; recovery of uploaded media and owner authentication on a recovery domain still need their own rehearsal. The private SQL/key/application snapshot remains in ignored `.recovery`; it must also be retained in encrypted off-machine storage.

For an EmDash upgrade with compatible schemas, deploy the recorded prior Worker version and verify it checks the database successfully. If the prior application cannot use the upgraded schema, restore the complete pre-upgrade SQL/media/key snapshot into isolated replacement resources, bind the matching application, verify it, then switch traffic. Do not attempt a code-only rollback across incompatible schema versions or restore production in place without first proving the recovery copy.

## GitHub Actions snapshot using the existing deployment token

The **Encrypted EmDash backup** workflow is manual, runs only from `main`
through the production environment, and shares the deployment concurrency lock.
Start with **access-check** while the site is writable. It tests whether the
existing token can read the Worker, query the pinned D1 database and verify
the pinned R2 media bucket is empty. This mode does not export data. If the
token cannot list R2, or there are media objects, stop and use the full local
S3-compatible backup above. An access error is never treated as an empty bucket.

Before **snapshot**, separately verify that the production key escrow matches
the live Worker. Keep the recovery identity offline and set only its public
age recipient in the production environment variable
`EMDASH_BACKUP_AGE_RECIPIENT`. Provide the verified matching EmDash key via
the production environment secret `EMDASH_BACKUP_ESCROW_KEY`, never a workflow
input, file in the repository, or log. An unrelated replacement key does not
restore existing encrypted settings.

Pause writes as described above, verify read-only health, and record the full
Worker version ID that now serves 100% of traffic. Dispatch **snapshot** with
that version, the successful production Deploy EmDash run ID matching the
serving application, and the escrow verification checked. The workflow verifies
the release artifact and builds its clean source commit, then rechecks the
serving version, read-only health, and empty media bucket around the capture.
Snapshot mode does not change Cloudflare settings, apply migrations, or deploy.

The age-encrypted archive goes to the separate private Standard R2 bucket
`eskridge-emdash-private-recovery`, not a public repository artifact. The
workflow verifies there are no public endpoints and checks the encrypted
object by reading it back. Download it,
decrypt it on a private machine, and verify its manifest and checksums before
using the existing migration procedure. Keep the encrypted archive and
decryption identity in separate protected locations. Remove the temporary
GitHub environment escrow copy when no longer needed. If capture fails before
any migrations, clear the write pause rather than leaving the site read-only.

When the old escrow is lost and production has **no encrypted plugin settings**,
the separately authorized **release** mode can install a replacement and deploy.
Use the full serving version from access-check, the matching successful release
run ID, the replacement key as the temporary production environment escrow
secret, and a previously tested age recipient. Run development and CI checks
before dispatch. The job only pauses writes after validating the release
source, key format, pinned resources, writable health, empty R2, and zero
encrypted settings. It checks for encrypted settings again after the pause,
installs the replacement key, and writes a verified encrypted snapshot to private R2 before invoking
the normal migration guard. It resumes writes before the final live validation
only if the new Worker already passed the read-only smoke checks. Failures
before any migration or deploy attempt restore writes on the original site.
After a possible migration or deployment failure, inspect the backup and the
migration state before deciding whether to resume. Never rerun blindly.
