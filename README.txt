AMYJAJA PROTOTYPE — VERSION 0.7
================================

Version 0.7 adds the Sales Register while retaining purchases, bale allocation, bale production and expenses.

SALES REGISTER
- Records multiple sales against each bale.
- Requires at least one positive saved expense before a bale can be selected for sale.
- Records sale date, bale, yards sold, price per yard, total sale, payment received, optional customer and optional sale reference.
- Prevents selling more yards than the bale's recorded remaining quantity.
- Records later payments against a specific sale and prevents payments exceeding its outstanding balance.
- Payments reduce receivables but do not create additional sales revenue.

PROFITABILITY
- Cost per kg and cost per yard remain based on allocated fabric cost.
- Gross profit = sales revenue less cost of fabric sold.
- Expenses are allocated proportionally to sold yards for realised net profit.
- Remaining stock value is shown at fabric cost.
- Final net profit if the whole bale is sold = total revenue less full fabric cost and all bale expenses.

DATA / COMPATIBILITY
- IndexedDB database name remains amyjaja-local; schema upgraded to version 5 by adding sales and payments stores. Existing purchase, allocation and expense records are retained.
- Backup version 4 includes purchases, allocations, expenses, sales and payments. Older backup versions 1–3 remain restorable; they contain no sales/payment data.
- Local data remains per browser/device and does not sync automatically. Keep separate JSON backups.
- The app remains a development prototype. Test carefully before entering live business records.


VERSION 0.9 — REPORTS
- Adds purchase history, bale profitability, sales history, expense history, outstanding customer payments and remaining stock reports.
- Date filters apply to the record date; outstanding balances show current payments against sales made in the selected sale-date range.
- Export report data as CSV for Excel, or use Print / Save as PDF in the browser.
- Reports read existing IndexedDB records and do not modify business data.


VERSION 0.10 REPORT FIXES
- Improved Safari report print-window preparation and clearer fallback guidance.
- Print layout uses landscape pages for wide reports.
- Report tables have improved touch scrolling on mobile.

Version 0.11 print correction: PDF printing now creates a print-only report view in the current page and calls the browser print dialog. It does not open a new tab.


VERSION 0.14 — DIRECT PDF EXPORT
- Replaces the browser print-dialog dependency with direct PDF file generation.
- Creates a landscape, paginated PDF from the currently run report, including column headings, report period, generation date and all report rows.
- The PDF is downloaded directly; it does not open a blank tab or depend on the StackBlitz preview print dialog.
- Text is rendered with standard PDF fonts; unsupported special characters are converted to readable substitutes.


IMPORTANT: VERSION 0.14 SUPERSEDES THE PREVIOUS PRINT INSTRUCTIONS
The Reports screen now uses Download PDF. It creates the PDF file directly in the browser and does not call window.print(), open a popup tab, or depend on the StackBlitz preview print dialog. On iPhone, check Safari's Downloads list or the Files app for the generated PDF.
