AMYJAJA BUSINESS MANAGEMENT — VERSION 0.16
==========================================

Version 0.16 improves mobile viewport sizing, horizontal navigation containment, dashboard card sizing, and form/report responsiveness. This is a presentation-only update. Business calculations, record structures, and database logic are unchanged.


Version 0.15 adds record editing and deletion for sales and customer payments, plus a clear-all-records control for preparing a browser for real business use.

SALES REGISTER
- Edit an existing sale's date, bale, yards, price per yard, initial payment, customer and reference.
- Recalculates sale total and outstanding balance when saved.
- Validates available bale yardage, including the yards from the sale being edited.
- Prevents revised sale totals from becoming less than the initial payment plus later payments.
- Delete a sale with confirmation. All later payment records linked to that sale are deleted together, and bale production, profitability, dashboard and reports recalculate from remaining records.

CUSTOMER PAYMENT HISTORY
- Edit additional payment records, including date, sale association, amount and note.
- Delete additional payment records with confirmation; the sale balance and dashboard recalculate.
- Initial payments entered with a sale can be edited by editing that sale. The payment history now also provides an Edit action for these entries.
- Initial payments can be deleted separately; this sets the sale's initial payment to zero without deleting the sale.
- Payment changes do not create additional sales revenue.

CLEAR ALL RECORDS
- Backup & Restore includes a Clear All Records action.
- It clears purchases, bale allocations, expenses, sales and payments from the current browser only, after confirmation.
- It does not delete the app or separately saved JSON backup files.
- This action must be used separately in each browser/device. It does not clear records on other devices.

COMPATIBILITY / DATA
- Keeps the existing IndexedDB database name and schema version, preserving records already stored in the browser.
- Keeps backup format version 4 and the existing JSON backup/restore structure.
- Existing app sections, calculations, reports and PDF export are retained.
- Service worker cache version updated to v15 so browsers can fetch the updated app files.

INSTALLATION
- Keep the existing StackBlitz package.json and project configuration. Replace only the six app files: index.html, app.js, styles.css, manifest.webmanifest and service-worker.js (five files; do not replace package.json).
- For GitHub Pages, upload/replace these same five files in the repository root and commit the changes.
- After publishing, reload the app. If an old version remains visible, close the app tab and reopen the GitHub Pages link so the updated service worker can activate.

IMPORTANT
- Create and save a fresh JSON backup before clearing or editing live business records.
- This ZIP changes the app source only; it does not contain or modify business records.
