# Publish one verified runtime tree

The recipient keeps transport metadata and the ZIP separate from expanded
runtime bytes. It creates the expanded package on the destination runtime
volume. The stopped package owner verifies the selected manifest and publishes
its runtime directory by rename, using the existing publication lock and
installation lease. A cross-volume or changed identity refuses publication.
Once the runtime directory has moved, an exact retry can verify and use its
original destination. The source manifest SHA still binds that retry.

The new autonomous worker checkpoints retirement and applies the same verified
package without copying runtime data, SQLite, or private configuration. The
new Desktop handoff reads manifests before retirement without expanding the
ZIP. It uses the manifested old Host in its immutable release directory and
materializes the target at most once through the stopped installation owner.

Rollback retains the existing shared data and private configuration and
verifies the existing previous release. Historical installer receipts and
backup artifacts remain readable and retain their original storage ownership.
The installer selects a copy-free recipient explicitly when using a pinned
external release builder.
