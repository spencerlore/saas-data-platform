// The questions people asked: each one can be answered by the model, is read back as itself by the question
// box, and has a tile on its asker's dashboard. Then the eight questions the page offers, and the eval file.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { runEvals } from '../../platform/agent.ts';
import { keywordPlanner } from '../../platform/planner.ts';
import type { Dashboard, PlannerContext } from '../../platform/types.ts';
import { start } from './start.ts';
import type { Started } from './start.ts';

describe('questions and dashboards', () => {
  let s: Started;
  before(async () => {
    s = await start('small');
  });
  after(async () => {
    await s.close();
  });
  const context = (): PlannerContext => ({ model: s.project.semantic, knowledge: s.project.knowledge, profile: s.platform.profile(), today: s.platform.today });

  test('every person asked questions, and every answered question is one the model can run', () => {
    const questions = s.project.knowledge.questions;
    assert.equal(questions.filter((q) => q.status === 'open').length, 4);
    for (const person of s.project.knowledge.people) {
      assert.ok(questions.filter((q) => q.askedBy === person.id && q.status === 'answered').length >= 5, person.id);
      assert.equal(questions.filter((q) => q.askedBy === person.id && q.priority === 1).length >= 2, true, person.id);
    }
    for (const q of questions.filter((x) => x.status === 'answered')) {
      const problems = s.platform.check({ measures: q.measures, dimensions: q.dimensions, time: q.grain ? { grain: q.grain } : undefined });
      assert.deepEqual(problems, [], q.id);
    }
    for (const q of questions.filter((x) => x.status === 'open')) assert.ok((q.note ?? '').length > 40, q.id);
  });

  test('every question is in the interview note of the person who asked it, word for word', () => {
    for (const q of s.project.knowledge.questions) {
      const note = s.project.knowledge.docs.find((d) => d.id === `interviews/${q.askedBy}`);
      assert.ok(note?.body.includes(`"${q.question}"`), `${q.id}: ${q.question}`);
    }
  });

  test('typed as it was asked, each answered question is read as the measures, split and grain written down for it', () => {
    for (const q of s.project.knowledge.questions.filter((x) => x.status === 'answered')) {
      const intent = keywordPlanner.plan(q.question, context());
      assert.equal(intent.kind, 'result', q.question);
      assert.deepEqual(intent.measures, q.measures, q.question);
      assert.deepEqual(intent.dimensions, q.dimensions ?? [], q.question);
      assert.equal(intent.time?.grain, q.grain, q.question);
      assert.deepEqual(intent.unmatched, [], q.question);
    }
  });

  test('each open question is declined with what is missing', async () => {
    for (const q of s.project.knowledge.questions.filter((x) => x.status === 'open')) {
      const turn = await s.platform.ask(q.question);
      assert.equal(turn.answer.kind, 'decline', q.question);
      assert.ok(turn.answer.text.startsWith('The data cannot answer that yet.'), turn.answer.text);
      assert.ok(turn.answer.text.includes((q.note as string).slice(0, 40)), q.question);
    }
  });

  test('the overview leads with ARR, MRR, paying customers and win rate, and opens on the five customer counts', async () => {
    const overview = s.platform.dashboards()[0];
    assert.equal(overview.id, 'overview');
    assert.deepEqual(overview.tiles.filter((t) => t.kind === 'kpi').map((t) => t.query.measures[0]), ['arr', 'mrr', 'paying_customers', 'win_rate']);
    const counts = overview.tiles.find((t) => t.question === 'ceo-counts');
    assert.equal(counts?.kind, 'bar');
    const data = await s.platform.tile(counts as NonNullable<typeof counts>);
    assert.deepEqual(data.result.rows.map((row) => row.counting_rule), [
      'Platform: paying companies',
      'Billing dashboard: test accounts included',
      'CRM: closed-won accounts only',
      'Product tool: workspaces and trials',
      'Finance sheet: invoiced in 12 months',
    ]);
  });

  test('each person has a dashboard with a tile for every question they asked, at least three kinds of chart, single figures first', () => {
    const boards = s.platform.dashboards();
    assert.equal(boards.length, 6);
    for (const person of s.project.knowledge.people) {
      const board = boards.find((b) => b.audience === person.id) as Dashboard;
      const asked = s.project.knowledge.questions.filter((q) => q.askedBy === person.id && q.status === 'answered');
      assert.deepEqual(board.tiles.map((t) => t.question).sort(), asked.map((q) => q.id).sort(), person.id);
      const kinds = new Set(board.tiles.map((t) => t.kind));
      assert.ok(kinds.size >= 3, `${person.id}: ${[...kinds].join(', ')}`);
      assert.equal(board.tiles[0].kind, 'kpi', person.id);
      for (const tile of board.tiles) assert.ok(tile.why.length > 20, tile.id);
    }
  });

  test('the charts are the ones the questions were shaped for', () => {
    const kindOf = (question: string): string | undefined => s.platform.dashboards().flatMap((b) => b.tiles).find((t) => t.question === question && t.id.startsWith(question.split('-')[0] === 'fin' ? 'finance' : ''))?.kind;
    const expected: Record<string, string> = {
      'ceo-counts': 'bar', 'ceo-arr': 'kpi', 'ceo-customers': 'kpi', 'ceo-arr-growth': 'line', 'ceo-customer-growth': 'area', 'ceo-retention': 'line',
      'ceo-mrr-by-plan': 'stacked', 'ceo-bridge': 'stacked', 'ceo-plan-revenue': 'bar', 'ceo-biggest': 'table',
      'fin-mrr': 'area', 'fin-grr': 'kpi', 'fin-invoiced': 'stacked', 'fin-churn-by-plan': 'stacked', 'fin-nrr-by-plan': 'bar',
      'sales-bookings': 'line', 'sales-win-rate': 'kpi', 'sales-pipeline': 'stacked', 'sales-lost': 'stacked', 'sales-win-by-source': 'bar', 'sales-win-by-rep': 'bar',
      'prod-active': 'line', 'prod-activation': 'kpi', 'prod-conversion': 'line', 'prod-features': 'bar', 'prod-features-weekly': 'line', 'prod-active-by-plan': 'line',
      'cs-churn': 'kpi', 'cs-tickets': 'line', 'cs-why-leave': 'bar', 'cs-cohorts': 'heatmap', 'cs-tickets-topic': 'stacked', 'cs-customers-by-plan': 'line', 'cs-seats': 'stacked',
    };
    for (const [question, kind] of Object.entries(expected)) assert.equal(kindOf(question), kind, question);
  });

  test('every tile on every dashboard returns rows, and every single figure has a value and a sparkline', async () => {
    for (const board of s.platform.dashboards()) {
      for (const tile of board.tiles) {
        const data = await s.platform.tile(tile);
        assert.ok(data.result.rows.length > 0, `${board.id} ${tile.id}`);
        const measure = tile.query.measures[0];
        assert.ok(data.result.rows.some((row) => typeof row[measure] === 'number'), `${board.id} ${tile.id} has no figure`);
        if (tile.kind === 'kpi') {
          assert.equal(typeof data.result.rows[0][measure], 'number', tile.id);
          assert.equal(typeof data.previous, 'number', `${tile.id} has nothing to compare with`);
          assert.ok((data.series ?? []).filter((p) => p.value !== null).length >= 6, tile.id);
        }
      }
    }
  });

  test('the cohort table is a full triangle: every signup quarter from its own quarter to the latest closed one', async () => {
    const tile = s.platform.dashboards().flatMap((b) => b.tiles).find((t) => t.question === 'cs-cohorts');
    const data = await s.platform.tile(tile as NonNullable<typeof tile>);
    const filled = data.result.rows.filter((row) => typeof row.logo_retention === 'number');
    // Eleven closed quarter ends, 2024 Q1 to 2026 Q3: 11 + 10 + ... + 1 cells.
    assert.equal(filled.length, 66);
    for (const row of filled) if (row.quarters_since_start === 0) assert.ok((row.logo_retention as number) > 0.8, JSON.stringify(row));
  });
});

for (const scale of ['small', 'full'] as const) {
  describe(`the question box at ${scale}`, () => {
    let s: Started;
    before(async () => {
      s = await start(scale);
    });
    after(async () => {
      await s.close();
    });

    test('How did each team count customers? Five counts, the agreed one among them', async () => {
      const turn = await s.platform.ask('How did each team count customers?');
      assert.equal(turn.answer.kind, 'result');
      assert.equal(turn.answer.tile?.kind, 'bar');
      assert.equal(turn.answer.result?.rows.length, 5);
      const platform = turn.answer.result?.rows.find((row) => row.counting_rule === 'Platform: paying companies');
      assert.equal(platform?.customers_by_rule, await s.measure('paying_customers'));
      assert.match(turn.answer.text, /^Finance sheet: invoiced in 12 months leads on customers as each team counted as of 28 Oct 2026 with \d+, .*CRM: closed-won accounts only is lowest with \d+\.$/);
    });

    test('What counts as a customer? The settled definition, who owns it and where it was settled', async () => {
      const turn = await s.platform.ask('What counts as a customer?');
      assert.equal(turn.answer.kind, 'definition');
      assert.match(turn.answer.text, /^Customer: A company with MRR above zero at the end of the period\./);
      assert.match(turn.answer.text, /Odalys Brennick \(co-founder and chief executive\) owns the definition, and it was settled in "Interview: Odalys Brennick, chief executive"\./);
      assert.equal(turn.answer.sources[0].ref, 'term:customer');
    });

    test('the three why questions are read as what moved a measure between the right two periods', async () => {
      const expected: [string, string, string, string][] = [
        ['Why did cancelled revenue go up last quarter?', 'churned_mrr', '2026-07-01', '2026-04-01'],
        ['Why did we lose more deals last quarter?', 'deals_lost', '2026-07-01', '2026-04-01'],
        ['Why did support tickets jump last month?', 'tickets', '2026-09-01', '2026-08-01'],
      ];
      for (const [question, measure, from, against] of expected) {
        const turn = await s.platform.ask(question);
        assert.equal(turn.answer.kind, 'drivers', question);
        assert.deepEqual(turn.answer.query?.measures, [measure]);
        assert.equal(turn.answer.query?.time?.from, from);
        const compared = turn.steps.find((step) => step.tool === 'compare_periods');
        assert.equal((compared?.input.previous as { from: string }).from, against);
        assert.doesNotMatch(turn.answer.text, /could not match/);
        assert.ok(turn.answer.followUps.length >= 2);
      }
    });

    test('Which plan brings in the most revenue? MRR by plan, biggest first', async () => {
      const turn = await s.platform.ask('Which plan brings in the most revenue?');
      assert.equal(turn.answer.kind, 'result');
      assert.deepEqual(turn.answer.query, { measures: ['mrr'], dimensions: ['plan'], orderBy: [{ field: 'mrr', dir: 'desc' }] });
      const rows = turn.answer.result?.rows ?? [];
      assert.deepEqual(rows.map((row) => row.plan).sort(), ['Crew', 'Enterprise', 'Factory', 'Starter']);
      for (let i = 1; i < rows.length; i++) assert.ok((rows[i - 1].mrr as number) >= (rows[i].mrr as number));
      assert.ok(turn.answer.text.startsWith(`${rows[0].plan} leads on monthly subscription revenue (MRR) as of 28 Oct 2026`));
    });

    test('Who are our biggest customers? ARR by customer, biggest first, every name made up', async () => {
      const turn = await s.platform.ask('Who are our biggest customers?');
      assert.equal(turn.answer.kind, 'result');
      assert.deepEqual(turn.answer.query?.dimensions, ['customer']);
      const rows = turn.answer.result?.rows ?? [];
      assert.ok(rows.length > 100);
      assert.ok((rows[0].arr as number) > (rows[9].arr as number));
      assert.ok(turn.answer.text.startsWith(`${rows[0].customer} leads on yearly subscription revenue (ARR)`));
      assert.equal(turn.answer.tile?.kind, 'table');
    });

    test('How is retention worked out? The path from the measure back to the billing export', async () => {
      const turn = await s.platform.ask('How is retention worked out?');
      assert.equal(turn.answer.kind, 'lineage');
      assert.match(turn.answer.text, /^Revenue kept from last year's customers \(NRR\) is worked out from base still paying and year-ago base, read from mart\.fact_mrr_monthly\./);
      assert.match(turn.answer.text, /raw\.billing__subscription_events \(from the billing system\)/);
    });

    test('a follow-up builds on the question before it', async () => {
      await s.platform.ask('MRR by plan');
      const turn = await s.platform.ask('and by region?');
      assert.equal(turn.answer.kind, 'result');
      assert.deepEqual(turn.answer.query?.dimensions, ['region']);
      assert.deepEqual(turn.answer.query?.measures, ['mrr']);
    });

    test('churn on its own is asked about, not guessed at', async () => {
      const turn = await s.platform.ask('What is our churn?');
      assert.equal(turn.answer.kind, 'clarify');
      assert.deepEqual(turn.answer.choices, ['MRR lost to cancellations', 'Customers lost per month']);
    });

    test('the eval file passes: every case gives the kind of answer, the query and the rows written down for it', async () => {
      const cases = s.project.evals;
      assert.ok(cases.length >= 50);
      assert.ok(cases.filter((c) => c.expect === 'result' && c.trustedSql !== undefined).length >= 40);
      const outcomes = await runEvals(s.agent(), cases);
      assert.deepEqual(outcomes.filter((o) => !o.passed).map((o) => `${o.id}: ${o.reason}`), []);
    });

    test('everything the platform itself suggests can be asked and answered', async () => {
      const offered = s.platform.suggestions();
      assert.ok(offered.length >= 8);
      for (const question of offered) {
        const turn = await s.platform.ask(question);
        assert.ok(['result', 'drivers', 'definition', 'lineage'].includes(turn.answer.kind), `${question}: ${turn.answer.kind}`);
      }
    });
  });
}
