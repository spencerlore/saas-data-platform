# saas-data-platform

A whole data product for a business software startup, built the way I would set one up as its
first data hire: the conversations and the written definitions first, then the source files, the
models, a semantic layer, and at the end dashboards and a box you can type a question into.

It starts from one question with four answers. The board asked how many customers the company
has. The billing dashboard said 590, the CRM said 149, the product analytics tool said 692 and
the finance sheet said 723. Each was right by its own rule. The project gets to one number, 560,
that all four teams accept, and rebuilds the other four every night so anyone can see what each
rule let in.

The company is made up. Tarnbeck, which sells maintenance software to factories, its customers,
its sales reps and the five people I "interviewed" do not exist, and none of the names is meant
to be anyone real. The data is generated from a seed and is the same on every run. What is real
is the work: every number on a dashboard is worked out by SQL that runs here, from files that
arrive with the kinds of mess such files have.

It goes through five phases, and the repo is laid out the same way:

1. Knowledge collection: who needs what, and what the words mean. `knowledge/`
2. Ingestion: nine source tables, each with a contract. `sources/`
3. Modelling: staging, core and mart tables in SQL, with checks. `models/`
4. The semantic layer: every measure defined once. `semantic/`
5. Agents and automation: a question box, alerts and digests. `agent/`, `automation/`

Those folders hold everything about this one business. `platform/` is the runtime underneath,
which knows nothing about subscriptions.

## Use it

Needs Node 22.18 or newer, which runs the TypeScript as it is, so there is no build step. The
one dependency is DuckDB's Node binding.

```
npm install
```

The data comes in two sizes. `--scale full` is the business as I designed it: about 560 paying
customers and 142,000 source rows. The default, `small`, is a quarter of that, about 38,000
rows, and is what most of the tests run on. Everything quoted below is at full, which loads in
about two seconds.

Load the first export and run three more days. The demo opens on 28 October 2026 and the clock
can be moved on to 30 November. I have cut the step table for the first day and most of the
model lines for the second:

```
$ node src/cli.ts run --scale full --days 3
SaaS data platform: Tarnbeck, business software startup

28 Oct 2026 (the first load)
  ...
  Loads: 9 files, 9 loaded, 0 skipped, 0 quarantined, 0 rows rejected
  Tests: 72 passed, 0 failed
  Alerts: 3
    [warning] Cancellations cost more than the quarter before (for Tobin Eskerfield)
      MRR lost to cancellations rose 96% last quarter: $22.6K against $11.6K the quarter before. The alert is set for a rise of more than 50%. Too expensive accounts for $7.9K of the $11.0K rise. By plan it is Crew, up $10.1K.
    [warning] Support tickets jumped (for Dermot Vasko)
      Support tickets rose 65% last month: 411 against 249 the month before. The alert is set for a rise of more than 30%. Mobile sync accounts for 153 of the 162 rise.
    [warning] Win rate under a quarter (for Marisol Quennell)
      Win rate was 22.5% last quarter, under the alert line of 25.0%.

29 Oct 2026
  kind    status   step                                                detail              time
  ------  -------  --------------------------------------------------  ----------------  ------
  load    ok       landing/billing/customers/2026-10-29.csv            4 rows             21 ms
  load    ok       landing/billing/invoices/2026-10-29.csv             5 rows             20 ms
  load    ok       landing/billing/subscription_events/2026-10-29.csv  9 rows             17 ms
  load    ok       landing/crm/accounts/2026-10-29.csv                 1 row              12 ms
  load    ok       landing/crm/opportunities/2026-10-29.csv            7 rows             14 ms
  load    ok       landing/product/usage_daily/2026-10-29.csv          1,435 rows         18 ms
  load    ok       landing/support/tickets/2026-10-29.csv              26 rows            14 ms
  model   ok       staging.stg_billing_customers                       3,127 rows          8 ms
  ...
  model   ok       mart.fact_mrr_monthly                               10,990 rows        70 ms
  model   ok       mart.fact_customer_count                            70 rows            33 ms
  model   ok       mart.fact_usage_weekly                              111,772 rows       50 ms
  test    ok       tests                                               72 checks passed  204 ms
  alert   ok       alerts                                              No alerts          32 ms
  digest  skipped  digests                                             None due today      0 ms
  Loads: 7 files, 7 loaded, 0 skipped, 0 quarantined, 0 rows rejected
  Tests: 72 passed, 0 failed
  Alerts: none
...
```

Every day is the same job: load what arrived, rebuild the models, run the checks, raise alerts,
write any digest that is due. The three alerts on the first day are the three stories in the
data, described further down.

Each person I talked to gets a dashboard, laid out by rule from the questions they asked. On the
command line a tile is printed as text, with the rule that chose its shape and the question it
answers. Three of the chief executive's ten tiles:

```
$ node src/cli.ts dashboards --scale full --for ceo
Odalys Brennick (Co-founder and chief executive)
...
  Paying customers  [kpi, 3 of 12 wide]
    Why: One measure with no split and no time grain: a single figure. As of 28 Oct 2026, against a year earlier.
    Answers: "How many paying customers?" (Odalys Brennick)
    Paying customers: 560, against 313 a year before
    By month: 347  365  388  411  438  462  472  490  498  512  544  560

  Customers as each team counted by who counted  [bar, 4 of 12 wide]
    Why: Who counted has 5 values, within the 12 a bar chart can hold: a bar for each. As of 28 Oct 2026.
    Answers: "How did each team count customers?" (Odalys Brennick)
    Who counted                                Customers as each team counted
    -----------------------------------------  ------------------------------
    Platform: paying companies                                            560
    Billing dashboard: test accounts included                             590
    CRM: closed-won accounts only                                         149
    Product tool: workspaces and trials                                   692
    Finance sheet: invoiced in 12 months                                  723
...
  Yearly subscription revenue (ARR) by customer, top 10  [table, 6 of 12 wide]
    Why: Customer has 3664 values, more than the 12 a bar chart can hold: a table of the top 10. As of 28 Oct 2026.
    Answers: "Who are our biggest customers?" (Odalys Brennick)
    Customer                Yearly subscription revenue (ARR)
    ----------------------  ---------------------------------
    Tavezztav Moulding Ltd                             $68.1K
    Meloptfen Brewing                                  $50.5K
    Cidfen Tooling Inc                                 $44.9K
    ...
```

The other people are `finance`, `sales`, `product` and `cs`.

Ask a question. `--trace` shows every step it took and the SQL behind each. I have kept the
first of the SQL statements and cut the rest:

```
$ node src/cli.ts ask --scale full "Why did cancelled revenue go up last quarter?" --trace
Q: Why did cancelled revenue go up last quarter?
A: MRR lost to cancellations rose $11.0K (95.6%), from $11.6K in Q2 2026 to $22.6K in Q3 2026. By plan, Crew accounts for $10.1K of it. By billing term it is Billed monthly, up $10.0K; by sales motion, Self-serve, up $10.1K.

  Plan        Q2 2026  Q3 2026   Change
  ----------  -------  -------  -------
  Crew          $7.4K   $17.5K   $10.1K
  Factory       $3.0K    $3.9K  $945.30
  Starter       $1.2K    $1.2K       $9
  Enterprise        -        -        -

  Rests on:
    Interview: Dermot Vasko, head of customer success: Crew price letter (doc:interviews/cs#3)
    Interview: Odalys Brennick, chief executive: The board pack (doc:interviews/ceo#3)
    Interview: Marisol Quennell, head of sales: Outbound hires (doc:interviews/sales#3)
  ...

  Steps (answer kind: drivers)
    1. search_knowledge {"text":"Why did cancelled revenue go up last quarter?","limit":3}
       Found "Interview: Dermot Vasko, head of customer success: Crew price letter", "Interview: Odalys Brennick, chief executive: The board pack" and "Interview: Marisol Quennell, head of sales: Outbound hires". (1 ms)
    2. search_model {"question":"Why did cancelled revenue go up last quarter?"}
       Why MRR lost to cancellations changed, Q3 2026 against Q2 2026. (6 ms)
    3. compare_periods {"measure":"churned_mrr","current":{"from":"2026-07-01","to":"2026-09-30"},"previous":{"from":"2026-04-01","to":"2026-06-30"}}
       MRR lost to cancellations: $11.6K in Q2 2026, $22.6K in Q3 2026. (2 ms, 2 rows)
         with subscriptions_totals as (
           select
             sum(-f.mrr_delta) filter (where f.is_closed_month and f.movement_type = 'Cancelled') as churned_mrr
           from mart.fact_mrr_monthly f
           where f.month_end >= date '2026-07-01'
             and f.month_end <= date '2026-09-30'
         )
         select
           churned_mrr
         from subscriptions_totals
         ...
    4. find_drivers {"measure":"churned_mrr","dimensions":["plan","billing_term","sales_motion","industry","region","size_band","signup_source"]}
       Crew (plan) accounts for $10.1K of the $11.0K rise. (38 ms, 28 rows)
         ...
```

Two commands check the whole thing. `test` runs the checks on the models. `eval` puts 60
questions to the question box and compares each answer with what it should be:

```
$ node src/cli.ts test --scale full
...
ok      mart.fact_mrr_monthly            mrr_movements_add_up
ok      mart.fact_mrr_monthly            every_customer_has_every_month
ok      mart.fact_mrr_monthly            mrr_ties_to_subscriptions
...
ok      mart.fact_customer_count         platform_count_equals_paying_customers
ok      mart.fact_customer_count         every_month_has_every_rule

72 passed, 0 failed, as of 28 Oct 2026.

$ node src/cli.ts eval --scale full
result  case                       question                                               why
------  -------------------------  -----------------------------------------------------  ---
ok      offered-counts             How did each team count customers?
ok      offered-what-counts        What counts as a customer?
ok      story-price-rise           Why did cancelled revenue go up last quarter?
ok      story-outbound             Why did we lose more deals last quarter?
...
ok      open-stages                At which stage do deals die?
ok      open-people                How many people use it each week (WAU)?
ok      decline-unknown            What is the weather in Leeds?

60 passed, 0 failed.
```

The rest:

- `query --measures nrr,grr --sql` asks the semantic layer directly. There is an example further
  down.
- `catalog` lists every table in the warehouse with its row count.
- `lineage nrr` prints the path behind a measure, back to the source files and to who asked.
- `knowledge "price letter"` searches the glossary and the notes.
- `check` reads and validates the project files without loading anything.
- `--days N` runs N more days first, for any command. `--fault` breaks a delivery on the way in.
  `--db file.duckdb` keeps the warehouse in a file you can open with DuckDB afterwards.
- `--help` has the full list.

## The story in the data

Three things happen in 2026. They are planted in the generator, and they are there so the
dashboards and the question box have something to find.

- **A price rise.** On 1 July the Crew plan goes from $39 to $49 a seat for customers billed
  monthly. Crew on monthly billing loses 7 customers a month up to June, then 16, 17 and 12.
  MRR lost to cancellations goes from $11.6K in the second quarter to $22.6K in the third, and
  the reason billing records most is "Too expensive", up from $0.9K to $8.9K. The price rise
  itself adds $17.0K of MRR in July, so net revenue retention looks fine (103.3% in June, 103.8%
  in September) while gross retention falls from 84.6% to 80.7%. Ask: "Why did cancelled revenue
  go up last quarter?"
- **Two outbound reps.** Yusra Feldhane and Kasimir Orlund start on 4 May. Outbound pipeline
  goes from $0.5M in the second quarter to $1.2M in the third. The other lead sources close 72
  deals a quarter and win 24, as before. Outbound closes 6 and wins none, then closes 57 and
  wins 5. Deals lost go from 54 to 100 and the win rate from 30.8% to 22.5%. Ask: "Why did we
  lose more deals last quarter?" and then "Win rate by lead source last quarter".
- **A broken release.** Version 4.2 of the mobile app ships on 8 September and breaks offline
  sync until the 29th. Support tickets go from 249 in August to 411 in September, and the
  "Mobile sync" topic from 28 to 181. The share of active customers using the app falls from
  about 61% to 43% for two weeks and is back at 60% by the week of 12 October. Ask: "Why did
  support tickets jump last month?"

More arrives as the clock moves on. October closes on 1 November: gross retention for the month
comes in at 79.0%, under the 80% line, and an alert goes to the chief executive with her monthly
note. On 5 November finance adds two rows to its matching tab, and two CRM accounts with deals
won that nothing could tie to a billing customer are matched.

## 1. Knowledge collection

`knowledge/` is the record of the conversations, written before any SQL.

- `brief.md` says who the company is, what was wrong and what they asked for. The short version:
  four customer counts, the highest about five times the lowest, and nobody wrong by their own
  rule.
- `interviews/` has one note per person: what they want to know in their own words, the tool
  they live in, and where they disagree with a colleague about what a word means.
- `glossary.json` has 17 terms, each with its owner and the note that settled it.
- `questions.json` has the 38 questions people asked, each tied to measures and dimensions.
  Four are marked open, with what is missing.
- `sources.md` is the inventory of systems. `decisions.md` records each choice the models make.

The glossary is where the hard cases are. "Customer" meant three things. Sales meant any account
with a deal ever won. Finance meant anyone invoiced in the last twelve months. Product meant any
workspace. The chief executive settled it and owns it:

```json
{
  "id": "customer",
  "term": "Customer",
  "definition": "A company with MRR above zero at the end of the period. Internal test accounts are left out, and a company with two workspaces or two signups counts once. Sales used to count any account with a deal ever won, finance anyone invoiced in the last twelve months, and product any workspace.",
  "aliases": ["logo", "client", "subscriber", "paying customer"],
  "owner": "ceo",
  "source": "interviews/ceo",
  "measure": "paying_customers"
}
```

The same goes for "MRR" (the finance sheet added up what was invoiced in the month, so yearly
plans spiked), "churn" (the day the customer says so, the end of the paid period, or 30 days
without a login), "activated" and "net revenue retention". "Churn" still means two things, lost
revenue and lost customers, so the question box asks which one you mean. The questions are not
only a record: the dashboards are laid out from them, and a question typed as it was asked gets
the reading that was written down for it.

## 2. Ingestion

`sources/contracts/` has one contract per source table: its columns and types, its key, how it
arrives, which columns hold personal data, and how long it can go quiet before someone is told.
`sources/generate.ts` is the made-up company itself, which writes the files each system would
send.

The nine tables:

- `billing.customers`: one row per billing customer, sent again when it changes. Trials, test
  accounts and second signups are all in it.
- `billing.subscription_events`: everything that happens to a subscription, only ever added to.
  Each row carries the terms in force after it. Some are typed in late.
- `billing.invoices`: invoices and credit notes, sent again when paid, voided or written off.
- `finance.price_list` and `finance.customer_map`: two tabs of the finance spreadsheet, the
  second a hand-typed list of which CRM account is which billing customer.
- `crm.accounts` and `crm.opportunities`: companies and deals as they stand today, with no
  history.
- `product.usage_daily`: one row per workspace per day, with the last three days sent again
  every night.
- `support.tickets`: one row per ticket, some without a workspace or a topic.

A file is read as text and checked against its contract in SQL. Good rows go to a raw table that
is only ever added to. A row that breaks the contract goes to `ops.rejected_rows`, and a file
with more than a fifth of its rows bad is kept out whole. A file that arrives twice is skipped by
its hash. Everything is written to `ops.load_log`. Here the CRM export renames a column the
contract requires:

```
$ node src/cli.ts run --scale full --days 2 --fault rename_column:crm.opportunities:stage:deal_stage
...
30 Oct 2026
  ...
  load    ok       landing/crm/accounts/2026-10-30.csv                 2 rows                                                                                                       13 ms
  load    failed   landing/crm/opportunities/2026-10-30.csv            Quarantined: required column missing: stage (the file has a column the contract does not know: deal_stage)    2 ms
  ...
  Loads: 7 files, 6 loaded, 0 skipped, 1 quarantined, 0 rows rejected
  Tests: 72 passed, 0 failed
  Alerts: 1
    [problem] File problem: crm.opportunities (for Tobin Eskerfield)
      landing/crm/opportunities/2026-10-30.csv was not loaded. It has no stage column, which the crm.opportunities contract requires. It does have a column the contract does not know (deal_stage), so a column may have been renamed. Nothing from it reached the warehouse.
```

The models still build, on the deals as they stood the day before.

## 3. Modelling

`models/` is 22 SQL files in three layers. Each is one `select` under a short header, and the
header's description is a sentence a business person could read:

```sql
-- model: core.xref_customer
-- description: Matched CRM companies and workspaces to billing customers, so one company has one key whatever system it is seen in.
-- grain: one row per id in a source system: a billing customer, a CRM account or a workspace
-- depends: staging.stg_billing_customers, staging.stg_crm_accounts, staging.stg_customer_map
```

- `staging/` (9) casts and cleans, one model per source table: emails and websites are cut down
  to a domain, company names are tidied for matching, test accounts are flagged, voided invoices
  are dropped, and a billing event typed in more than three days after its month is dated to the
  day it was typed, so a closed month never moves.
- `core/` (10) is the conformed tables: the customer and plan dimensions, each subscription as a
  run of stretches with unchanged terms, and the facts for invoices, deals, trials and tickets.
- `mart/` (3) is what the balances read: MRR for every company at every month end since it first
  paid, kept at zero after it leaves; product usage by company, week and feature; and the five
  customer counts at each month end.

One company goes by a `cus_` id in billing, an `ACC-` id in the CRM and a `ws_` id in the
product. `core.xref_customer` gives all three one key. A workspace is tied to billing by the
workspace id on the billing customer. A CRM account is tied to a billing customer by the first
of four rules that finds one: finance's matching tab (58 accounts), the billing id typed into
the CRM if it exists in billing (562), the website's domain against the billing email's domain
(170), the tidied name with the country (43). Another 567 accounts are prospects billing has
never seen. Ten companies signed up twice in billing, once for each site, and are counted once.
The 26 internal test accounts stay in the customer table with a flag and are in no fact.

`models/tests.json` lists 72 checks. Most are keys, relationships and accepted values. Thirteen
are SQL files under `models/tests/` for the things that matter here: the movements in a month
add up to the change in MRR, MRR ties to the subscriptions paying that day, every invoice for a
new subscription or a renewal is for the terms in force when it was issued, every paying
customer resolves to one company, no test account reaches a fact, and the platform's customer
count is the same figure as the paying customers measure.

## 4. The semantic layer

`semantic/model.json` defines 7 facts, 19 dimensions and 25 measures. A measure is defined once,
with a label a non-specialist can read, a description, a format, which direction is good news,
its glossary term, and the words people use for it. Net revenue retention:

```json
{
  "name": "nrr", "label": "Revenue kept from last year's customers (NRR)", "format": "percent", "type": "ratio", "numerator": "base_now", "denominator": "base_year_ago",
  "description": "Today's MRR from the customers who were paying a year ago, over what they paid then. Those who have left count as zero. Above 100% means upgrades outweigh losses.",
  "synonyms": ["retention", "net revenue retention", "NDR", "net retention", "net dollar retention", "revenue retention"], "glossary": "nrr", "good": "up"
}
```

Its two parts are balances, read from the month-end snapshot. Asked for beside gross retention,
which caps each customer at what they paid a year ago, the layer compiles it to this and runs
it:

```
$ node src/cli.ts query --scale full --measures nrr,grr --sql
Revenue kept from last year's customers (NRR)  Revenue kept with upgrades left out (GRR)
---------------------------------------------  -----------------------------------------
                                       102.5%                                      79.0%

with subscriptions_last_day as (
  select
    max(f.month_end) as last_day
  from mart.fact_mrr_monthly f
  where f.month_end <= date '2026-10-28'
),
subscriptions_balance as (
  select
    sum(f.mrr) filter (where f.mrr_12m_ago > 0) as base_now,
    sum(f.mrr_12m_ago) as base_year_ago,
    sum(least(f.mrr, f.mrr_12m_ago)) as base_kept
  from mart.fact_mrr_monthly f
  join subscriptions_last_day latest on f.month_end = latest.last_day
)
select
  base_now / nullif(base_year_ago, 0) as nrr,
  base_kept / nullif(base_year_ago, 0) as grr
from subscriptions_balance
```

Nothing reaches the warehouse except through a query like this one: not the dashboards, not the
question box, not the alerts. So a number means the same thing wherever it shows up. The layer
knows that a balance is read at a date and never added up across months, that a ratio is worked
out after its parts are summed, and which dimensions a measure can be split by. Asked for
support tickets by lead source, it refuses and says why: lead source is a column of the sales
table, and tickets come from the support table.

## 5. Agents and automation

**The question box.** `platform/planner.ts` reads a typed question into an intent, and
`platform/agent.ts` carries it out with real calls and keeps every step. There are six kinds of
answer: a result, what drove a change between two periods, what a term means, where a measure
comes from, a request to say which of two things you meant, and a plain "I cannot answer that".

```
$ node src/cli.ts ask --scale full "What is our churn?"
Q: What is our churn?
A: That could mean more than one thing. Which of these did you mean?

  Did you mean:
    MRR lost to cancellations
    Customers lost per month
  ...
```

`agent/eval.json` holds 60 questions with the kind of answer each should get. For the 44 that
ask for figures it holds the query the question should become and SQL I wrote by hand against
the core and mart tables. The answer has to equal that SQL's rows.

**Alerts.** `automation/alerts.json` has eight rules. Five watch a measure: a rise in what
cancellations cost, a jump in tickets, a win rate under 25%, gross retention under 80%, and a
fall in customers active in the week. Three watch the plumbing: a file that is late, a check
that failed, a file that was not loaded. The opening day raises the three shown under "Use it".
The fourth waits for October to close. From `run --scale full --days 5`:

```
1 Nov 2026
  ...
  Alerts: 1
    [warning] Gross retention under 80% (for Odalys Brennick)
      Revenue kept with upgrades left out (GRR) was 79.0% at the end of last month, under the alert line of 80.0%.
```

**Digests.** `automation/digest.json` has four notes: the board figures and the month-end
figures on the first of each month, and sales and the product every Monday. The chief
executive's note on 1 November, from the same run:

```
  Digests: 2
    The month for the board: Oct 2026 (for Odalys Brennick)
      Yearly subscription revenue (ARR) was $3.4M at the end of last month, up 4.7% on the month before.
      There were 560 paying customers at the end of last month, up 2.9% on the month before.
      Net change in MRR was $12.5K last month, down 7.5% on the month before.
      By plan, the biggest move in yearly subscription revenue (ARR) was Factory, up $101.8K.
      1 alert for you since the last note: Gross retention under 80% (1 Nov).
    ...
```

Every sentence in an answer, an alert or a digest is a template, and every figure in one comes
from a query.

## How it works

A project is files: the folders above plus `project.json`. `platform/` reads them and runs them.
Module by module:

- `types.ts` the shapes everything agrees on. It does no work.
- `project.ts` reads the files into a project and checks them against each other, listing every
  problem at once.
- `ingest.ts` loads a day's files against their contracts and keeps the load log.
- `faults.ts` the things that go wrong with a delivery, applied to a day's files before loading.
- `models.ts` builds the models in dependency order and runs the checks.
- `semantic.ts` turns a query for measures into SQL.
- `catalog.ts` what is in the warehouse, and how many values each dimension has.
- `dashboards.ts` the layout rules: which chart a query gets and which tiles a person sees.
- `planner.ts` turns a typed question into an intent by matching words.
- `agent.ts` carries an intent out and writes the answer.
- `drivers.ts` what moved a measure between two periods, by each dimension.
- `knowledge.ts` search over the glossary and the notes (BM25).
- `lineage.ts` the path behind a measure, down to the source files and back to who asked.
- `automation.ts` the alerts and the digests.
- `words.ts` and `format.ts` how labels, values and periods are put into a sentence.
- `text.ts` CSV, dates as text, a hash, SQL quoting, a seeded random number generator.
- `platform.ts` ties it together: one warehouse and one clock, with `start()` and `advance()`.
- `engine-node.ts` the one file that touches Node: DuckDB's Node binding behind a small interface.
- `conformance.ts` the cases any engine behind that interface must pass.

`src/cli.ts` is the command line, and `src/files.ts` reads a project from disk.

The warehouse is DuckDB, in memory unless you pass `--db`. There is no clock and no randomness
anywhere in `platform/` or in the generator. The day is passed in, the models take "today" from
the latest day in the data, and anything random takes a seed. The same seed gives the same files
byte for byte and the same answers.

Apart from `engine-node.ts`, nothing in `platform/` uses Node. The same code runs in a browser
tab over DuckDB compiled to WebAssembly, generator and all, with nothing behind it. That is how
my website runs it. The browser adapter lives with the website, not in this repo, and
`conformance.ts` is the list of cases both adapters have to pass.

`platform/` is shared with two sister repos, `vc-fund-data-platform` and `retail-data-platform`,
which put a different made-up business on the same runtime. It is shared by copy: each repo holds
the same files. I chose a copy over a package so that each repo stands alone. You can clone one,
run `npm install` and have the whole thing, with nothing to resolve from anywhere else. The cost
is that a fix has to be copied to three places.

## Limits

- The question box is a keyword matcher. There is no language model in it. It knows the model's
  names and synonyms, the glossary, the values in the data and a fixed grammar for time, ranking
  and a few question shapes. It cannot do sums or differences of measures, thresholds ("over
  $5K"), questions about what did not happen, or anything worded with words it has not been
  given. A word it does not know is reported back, not guessed at. It reads the 60 eval questions
  correctly because I wrote the synonyms with them in mind; a stranger's phrasing will often miss.
- Nothing here has run on Microsoft Fabric or Power BI. It is DuckDB on generated files. The
  landing files and load log are the same idea as a lakehouse Files area loaded by a pipeline;
  staging, core and mart the same idea as bronze, silver and gold; `semantic/model.json` the
  same idea as a Power BI semantic model, with balances as semi-additive measures; the alerts
  and digests the same idea as Data Activator and report subscriptions. I have not built any of
  it there.
- Every model is rebuilt in full on every run. At 142,000 source rows that takes about a third
  of a second. Nothing is incremental, and I have not tried it at a size where that would matter.
- The semantic layer is my own small one. It handles sums, counts, averages, ratios, derived
  measures, balances and running totals over star-shaped joins, and nothing past that: no
  many-to-many, no role-playing dimensions, no row-level security.
- All the data is generated, and the mess in it is mess I planted. Real files are messy in ways I
  did not think of. The stories are written into the generator; nothing here discovered them.
- Retention is steered. In the months around the price rise the generator picks which customers
  leave, long-standing ones or new ones, so that gross retention follows a path I set: at or
  above 80% in September and under it when October closes. The cancellations, their reasons and
  their counts are planted too. The models and measures then work it out from the files like
  any other figure, but the figure is one I aimed for.
- The names of companies and sales reps are built from syllable lists or made up by hand. I have
  not searched for each one, so a match with something real is possible and would be a
  coincidence.
- MRR is not accounting revenue. Cash, what is overdue and deferred revenue are not modelled,
  and no source holds costs, so there is no cost of winning a customer and no profit.
- Monthly churn understates what is lost on yearly contracts, which can only leave at renewal.
- The CRM export has no history. Pipeline created restates when a rep edits a deal's amount, and
  there is no telling which stage a lost deal had reached.
- The usage export counts users per workspace per day, so people active in a week cannot be
  counted, only companies. Usage from a workspace that no billing customer points at is left
  out of the weekly table.
- A company's plan, sales motion, region and size are as they stand today. There is no history
  of them.
- Why-questions do not use every dimension. The reason for leaving, the movement type, the plan
  of a year ago and the signup quarter are marked as labels, so an answer names the plan and not
  the reason. The cancellations alert names both.
- A column the contract lets be empty can go missing without the file being refused. If the CRM
  renames `amount`, the file loads with a warning and that day's deals lose their amounts until
  they are sent again. Only a missing required column quarantines a file.
- A measure's condition filters its rows, not its groups, so a split can come back with a group
  that has no figure: the reasons chart has a "Not cancelled" bar with nothing in it.
- At the small size a week can pass with no deal won, and the weekly sales note then says
  bookings have no figure where it means none.
- Everything is in US dollars and UTC.
- Sources are CSV files handed to the loader. There are no connectors to a real billing system,
  CRM or support desk.
- On the command line a dashboard is text. The charts are drawn by the website.

## Tests

```
npm test
npx tsc --noEmit
```

842 tests. They take about a minute and a half, because most of them load a warehouse.

`test/platform/` tests the runtime on a small separate project, a made-up hardware wholesaler
under `test/fixture/`, so it is not being tested on the same business it was written for.

`test/project/` tests this project, at both sizes. The checks that matter most:

- The three stories are pinned to their figures: planted counts exactly, money within 10% of the
  round figure I designed for, retention within a point and a half, and within 0.6 of a point on
  the two month ends the alert turns on. If a change to the generator or a model moved the Crew
  cancellations or the outbound win rate, a test would say so.
- The headline measures are checked against SQL written by hand that goes back to the exports
  where it can: MRR from the raw subscription events without the models, the movements of a
  month against two month ends compared customer by customer, both retention figures, win rate
  and bookings from the CRM export, tickets, invoiced, active customers and trial conversion.
- The answers to the three story questions and the opening day's alerts are checked for their
  words: each has to name the plan, the lead source or the ticket topic first.
- `node src/cli.ts eval` runs all 60 cases through the question box, and a test does the same.
  Every question in `knowledge/questions.json`, typed as it was asked, has to be read as the
  measures, split and grain written down for it.
- Every day from 29 October to 30 November loads and builds at both sizes, the only alert in a
  clean run is the retention one on 1 November, and September's MRR is to the cent what it was
  on the first day. Five delivery faults are run and their outcomes checked.
- Each kind of planted mess is checked from both ends: that it is in the files, and that the
  models handle it. Test accounts reach no fact, a company that signed up twice counts once, a
  sale refunded in full never counts, notice of a cancellation ends nothing, and a usage day
  sent three times is counted once.
- Every dashboard tile returns rows, and each person gets at least three kinds of chart.
- The generator gives identical files on two runs, and uses nothing a browser lacks.

That the browser gives the same answers as Node is checked on the website's side, where the
WebAssembly engine is. Here there is only the list of cases it has to pass.

## Licence

MIT
