# Source inventory

Nine tables from five systems. Each arrives as a CSV file with a header row. The first export held everything up to 28 October 2026. After that the systems that send changed rows send a file on any day something changed, and the two finance tabs come when somebody edits them. All times are UTC and all money is in US dollars.

## billing.customers

The billing system's customer list, one row per billing customer, sent again whenever a row changes. Tobin owns it. The latest row for a customer stands. A customer is created when a trial starts or a contract is signed, so most of them have never paid. The workspace id is empty on about one customer in twenty-five. Tarnbeck's own test accounts are in here: they have the company's email domain or carry QA or Demo in the name. A few companies signed up twice, once for each site, and appear as two customers with the same email domain. The billing email is personal data.

## billing.subscription_events

One row for everything that happens to a subscription: trial started, trial expired, subscription started, plan changed, seats changed, price changed, past due, cancellation scheduled, cancelled, reactivated. Tobin owns it. Rows are only ever added. Each row carries the terms in force after it: plan, billing interval, seats, price per seat, any discount and the day the discount ends. Now and then an event is typed in late, with an effective time in a month that has already closed: a handful in every thousand. A scheduled cancellation is notice, not the cancellation. The reason is empty on about one cancellation in five.

## billing.invoices

One row per invoice or credit note, sent again when it is paid, voided or written off. Tobin owns it. Yearly plans are invoiced twelve months up front. A change of seats or plan part way through a paid period raises a credit note for the old terms and an invoice for the new. Contract customers get a one-off onboarding fee with no subscription on it. Credit notes carry negative amounts. Voided invoices are dropped.

## finance.price_list

The pricing tab of Tobin's spreadsheet: the list price per seat for each plan and billing interval, with the dates it applied. The whole tab is sent when it changes. Enterprise has no list price because it is negotiated. The Crew rows show the rise on 1 July 2026.

## finance.customer_map

The matching tab of the same spreadsheet: billing customer id, CRM account id, a note and the day the row was typed. Tobin owns it. It is typed by hand, so an id is now and then wrong and matches nothing. The whole tab is sent when it changes.

## crm.accounts

One row per company the sales team knows, customers and prospects alike, sent again on any day it changes. Marisol owns it. Names are as a rep typed them: with or without the legal ending, in capitals, with a leading The. The website is pasted in any form. The country is a two-letter code on most rows and spelled out on the rest. The billing customer id is filled in on about seven customer accounts in ten, and a few are mistyped. About three companies in a hundred were entered twice. Industry is empty on about one account in eight. On a quiet day no file comes, so a week can pass without one.

## crm.opportunities

One row per deal, sent again on any day it changes. Marisol owns it. The export holds only what a deal looks like today: its stage, its amount, its close date. Until a deal is closed the close date is a forecast. The amount is the value of the first year and is empty on about one deal in eleven. A few deals point at an account that has since been deleted.

## product.usage_daily

The product analytics tool's daily rollup: one row per workspace per day it was used, with counts of active users, work orders raised and closed, preventive schedules run, mobile sessions, spare parts moves and reports opened. Ifeoma owns it. History starts on 1 September 2025. Every nightly file sends the last three days again with late counts put right, so the same workspace and day arrive up to three times. Trial workspaces and internal test workspaces are included.

## support.tickets

One row per support ticket, sent again when its status changes. Dermot owns it. The workspace is missing on about one ticket in seven and the topic on about one in fifteen. The sender's address is personal data. A file comes every day, so a day without one is worth a look.
