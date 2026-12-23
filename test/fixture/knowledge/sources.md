# Source inventory

Five tables from three systems. Each arrives as a CSV file with a header row. The first export held everything from 1 January 2025; after that a file arrives on the days noted below.

## shop.customers

The shop system's customer export. Tobias owns it. A row is sent whenever a customer is added or changed, so a customer who has moved region or changed name appears several times and the latest row is the one that stands. Names sometimes arrive with a stray space at the start or the end. The email column is personal data and is empty for about one customer in five. If nothing has arrived for 30 days something is wrong.

## shop.orders

The shop system's order lines, one row per line of an order, sent daily on the day the order is taken. Tobias owns it. The unit price is the price after any discount. Each line carries a status: placed, shipped or returned. Now and then a line is sent a second time a few days later with a different status. The first row for a line is the one that counts. More than 3 days without a file is a problem.

## shop.products

The whole product list with current costs, sent every Monday. Mara owns it, because she sets the price list. Each file replaces the one before. A product's cost changes now and then, and only the latest cost is used. There are four ranges, which the shop system calls categories: Fixings, Hand tools, Paint and Electrical.

## stock.levels

The warehouse's end of day count. Jo owns it. A day's file lists only the products whose level moved that day, so a product that did not sell has no row and its last count still stands. The very first count covers every product.

## bank.flows

The bank statement download, one row per payment. Tobias owns it. Money in is positive and money out is negative. There are three accounts: Operating, Savings and Tax reserve. Nothing arrives at weekends. The memo is missing on some rows. A transfer between two of the accounts arrives as two rows, one out and one in.
