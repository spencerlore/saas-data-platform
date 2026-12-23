# Decisions

The choices the models and measures make, and why. Each came out of a conversation and was read back to the person who owns the number.

## Billing is the record for revenue

MRR, customers, seats and churn are worked out from the billing system's subscription events and nothing else. The CRM describes companies and deals. Where the CRM's amount for a deal and the subscription it led to disagree, the subscription is what the customer pays.

## MRR is the terms in force at the month end

Seats times price after discount, a yearly price divided by twelve, before tax. One-off fees and part-month adjustments are not in it. Invoiced is a separate measure that keeps each invoice at its full amount on the day it was issued, so a yearly plan lands in one month there and is spread over twelve in MRR. Revenue, said on its own, means MRR.

## A late entry counts from the day it was recorded

A billing event recorded more than three days after the end of the month it took effect in counts from the day it was recorded. Closed months therefore never restate. The cost is that a change shows a few days later than it really happened.

## A full refund within 14 days undoes the sale

When a customer's first payment is refunded in full within 14 days, the customer is left out of MRR, customers, churn and trial conversion altogether. The invoice and the credit note both stay in what was invoiced, where they cancel out.

## One movement per customer per closed month

Each customer's MRR at a month end is compared with the month before, and the net change gets one label. New customer: paying for the first time. Came back: paying again after a month at zero. Cancelled: down to zero. Price increase: more MRR on the same plan and seats, which covers a list price rise and a discount running out. Upgrade: any other rise. Downgrade: any fall that is not to zero. The open month has no movements until it closes.

## Notice of a cancellation is not a cancellation

A scheduled cancellation changes nothing. The subscription counts until the cancellation itself, at the end of the paid period. Churn is MRR reaching zero at a month end. Fewer seats or a cheaper plan is a downgrade.

## A company counts once

Two billing customers that share an email domain are one company signing up twice, and their subscriptions are added together. Shared mailbox providers do not count as a domain. A CRM account is tied to a billing customer by the first of these that finds one: finance's matching tab, the billing id typed into the CRM if it exists, the website domain against the billing email domain, the tidied name with the country. CRM accounts that share a website, or a name and country, are one company.

## Test accounts are flagged and kept out

A billing customer on Tarnbeck's own email domain, or with QA or Demo as a word in its name, is a test account. It stays in the customer table with a flag and is in no fact. The billing dashboard's count, which includes them, is rebuilt separately to show the difference.

## Retention is measured over a year

Net revenue retention is today's MRR from the customers who paid twelve months ago over what they paid then, with those who cancelled at zero. Gross revenue retention caps each customer at what they paid then. Both are read at a month end.

## A customer is described as they are now

Plan, sales motion, region and size on a company are today's. A Crew customer who moves to Factory shows as sales-led for all of its history. The signup quarter is the quarter of the first payment and does not move.

## Win rate is by count, in the period of closing

Deals won over deals won and lost, counted in the period they closed. A deal with no amount counts as a deal and adds nothing to pipeline or bookings. Bookings is the amount on a won deal on the day it closed.

## A trial converted if it paid within 30 days of ending

Trial conversion looks only at trials that ended at least 30 days ago, so the latest weeks are not marked down for trials that still have time. A trial activated if it closed five work orders within 14 days of starting, which can only be known for trials that started after the usage export begins.

## An active customer raised or closed a work order that week

Weeks start on Monday. Usage from a workspace that no billing customer points at cannot be tied to a company and is left out of the weekly usage table. The usage export sends each day up to three times, and the latest count stands.

## Nothing is dropped for want of a match

A ticket whose workspace and sender match no customer, and a deal whose account has gone from the CRM, are kept under a customer called Unmatched. An invoice with no subscription, such as an onboarding fee, is kept under No plan. Totals therefore agree with the sources whichever way they are split.

## The old customer counts are kept

The four counts the teams used to quote are rebuilt every night by their own rules: live subscriptions with test accounts in, CRM accounts with a deal won, workspaces used in the month, and customers invoiced in twelve months. They sit beside the agreed count so the gap can be explained.
