# Decisions

The choices the models and measures make, and why. Each one came out of a conversation and was read back to the person who owns the number.

## Returned lines are left out of revenue

Revenue, cost of goods and units sold count only lines that were not returned. Tobias wanted returns visible on their own, so they are a separate measure, returned revenue, and are not taken off sales a second time.

## An order still counts when it is returned

The count of orders, and so average order value, includes orders where lines came back. Mara's view was that an order taken is an order the team handled. Active customers works the same way: any order line in the period makes a customer active.

## A line counts once, as it was first sent

The shop system sometimes sends a line again with a new status. The first row is kept and later ones are ignored. The cost of that choice is that a line returned after it was first sent stays in revenue. Tobias accepted that until the shop system can send a proper returns file.

## A customer is where they are now

The customer table holds one row per customer, the latest. If a customer moves from North to South, all their past orders show under South. Nobody asked for history of where a customer used to be.

## Cost of goods uses the latest cost

The cost on an order line is units times the product's cost on the latest Monday list, not the cost on the day of the sale. Margin on old orders therefore moves a little when a cost changes. Tobias asked for it this way so the margin report matches the price list in front of him.

## Stock on hand is a balance

A day with no count for a product carries the last count forward, so every product has a figure for every day. For a month, a quarter or a year the figure is the one on the last day. It is never added up across days.

## Transfers between accounts are left in

Net cash flow adds up every bank row. A transfer between two of the business's own accounts is two rows that cancel out, so the total across accounts is right. Looked at one account at a time, the transfers show, which is what Tobias wants when he checks the tax reserve.
