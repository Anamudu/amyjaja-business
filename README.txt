AMYJAJA BUSINESS MANAGEMENT — VERSION 0.19
CLOUD SYNCHRONISATION, EDIT/DELETE FIX AND SYNC STATUS
=====================================================

BASE VERSION
- Built from the Version 0.16 mobile-responsiveness source.
- Existing business calculations and IndexedDB record stores are retained.
- The app footer identifies this release as Version 0.19.

CLOUD DATA
- Firebase Email/Password Authentication.
- Firestore stores individual records under users/{uid}/{collection}/{recordId}.
- Supported collections: purchases, allocations, expenses, sales and payments.
- Record revisions and Firestore transactions protect against silently overwriting concurrent changes.
- Deletions are represented by revisioned tombstones to prevent stale devices from silently restoring deleted records.
- Local IndexedDB remains the working database; offline changes are queued for retry when connectivity returns.

SYNC STATUS DISPLAY
The Cloud synchronisation panel shows:
- Synced: the latest sync pass completed successfully.
- Syncing: an upload/download pass is in progress.
- Pending: changes are waiting to be sent.
- Sync issue: a sync error or conflict needs attention.
- Not signed in: this browser is not connected to an AMYJAJA account.
The panel also displays the local time of the last successful synchronisation.

INSTALLATION / DEPLOYMENT
1. Keep the existing StackBlitz package.json and project configuration unchanged.
2. Firebase Authentication must have Email/Password enabled.
3. Firestore security rules must be published from FIRESTORE_RULES.txt. Do not enable public database access.
4. For GitHub Pages, publish the app files to the repository root: index.html, app.js, styles.css, manifest.webmanifest and service-worker.js. Keep README.txt for documentation; FIRESTORE_RULES.txt is the rules reference.
5. Create an account on the first device. Use “Upload local records” only for a deliberate first-device migration of existing local records.
6. On other devices, sign in using the same AMYJAJA account. Do not use “Upload local records” on those devices.

IMPORTANT SAFETY NOTES
- Do not use “Upload local records” on multiple devices as a way to merge their data.
- If a conflict is reported, do not repeatedly upload, edit or delete the affected record. Preserve both copies and export JSON backups from the affected browsers before attempting recovery.
- A genuine concurrent edit conflict is intentionally not resolved by silently choosing one copy. The sync process pauses to protect the data.
- Keep regular manual JSON backups. Cloud synchronisation is an additional protection, not a substitute for backups.

TESTING STATUS (28 DECEMBER 2026)
The following live tests were reported successful by the user using Safari and Edge:
- A newly created purchase appeared in the other browser.
- A purchase created in Edge appeared in Safari.
- An edited purchase propagated to the other browser.
- A deleted purchase disappeared from the other browser.
- Both browsers showed the successful sync status after the tested operations.

These tests confirm the tested two-way purchase, edit and delete flows. They do not by themselves prove every offline-reconnection, simultaneous-edit, allocation, expense, sales or payment scenario. Continue using disposable test records until those scenarios have also been checked. Do not assume a “Synced” indicator proves an operation that has not yet been tested.

SECURITY RULES
See FIRESTORE_RULES.txt. Access is restricted to the authenticated user's own records in the five named collections.
